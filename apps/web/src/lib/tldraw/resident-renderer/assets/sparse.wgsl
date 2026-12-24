// Prepend the unmodified exact soft-math.wgsl (native_mad).
// Arrays mirror native slot and exception ABI. Group ranges are count-based.
struct Range { group:u32,anchor:u32,phase:u32,first:u32,count:u32 };
struct Limits { groups:u32,slots:u32,capacity:u32,exceptions:u32 };
struct Meter { total:atomic<u32>, errors:atomic<u32> };

@group(0) @binding(0) var<storage,read> sections:array<u32>;       // 25 words per source point
@group(0) @binding(1) var<storage,read> groups:array<vec4<u32>>;   // [slot,slots,range,rangeCount]
@group(0) @binding(2) var<storage,read> ranges:array<Range>;       // 5 packed u32, stride 20
@group(0) @binding(3) var<storage,read> exceptional:array<vec4<u32>>;
@group(0) @binding(4) var<storage,read_write> prefix:array<u32>;   // groups words
@group(0) @binding(5) var<storage,read_write> blocks:array<u32>;   // ceil(groups/256) words
@group(0) @binding(6) var<storage,read_write> output:array<vec4<u32>>;
@group(0) @binding(7) var<storage,read_write> meter:Meter;
@group(0) @binding(8) var<uniform> limits:Limits;

var<workgroup> scratch:array<u32,256>;
const NONE=0xffffffffu;
fn refuse(){atomicAdd(&meter.errors,1u);}

fn sane(g:vec4<u32>)->bool{
 return g.x<=limits.slots&&g.y<=limits.slots-g.x&&g.y>0u
     &&g.z<=arrayLength(&ranges)&&g.w<=arrayLength(&ranges)-g.z;
}
fn valid(point:u32)->bool{
 return sections[25u*point]!=0u;
}
// Range ownership and search are both monotonic within a group. An explicit
// zero-count phase-0 range still means "not the default shallow join."
fn find_phase(cursor:ptr<function,u32>,end:u32,group:u32,anchor:u32,phase:u32)->u32 {
 if(*cursor>=end){return NONE;}
 let p=*cursor;
 let r=ranges[p];
 if(r.group!=group||r.anchor!=anchor||r.phase!=phase){return NONE;}
 *cursor=p+1u;
 return p;
}
fn extra_count(idx:u32)->u32 {
 if(idx==NONE){return 0u;}
 let r=ranges[idx];
 if(r.first>limits.exceptions||r.count>limits.exceptions-r.first){refuse();return 0u;}
 return r.count;
}
@compute @workgroup_size(64)
fn count_recipes(@builtin(global_invocation_id) inv:vec3<u32>){
 let gi=inv.x;
 if(gi>=limits.groups){return;}
 let group=groups[gi];
 if(!sane(group)){prefix[gi]=0u;refuse();return;}
 var cursor=group.z;
 let stop=group.z+group.w;
 var prev=false;
 var n=0u;
 for(var p=group.x;p<group.x+group.y;p++){
   if(!valid(p)){continue;}
   let before=find_phase(&cursor,stop,gi,p,0u);
   if(before!=NONE){n+=extra_count(before);}
   else if(prev){n+=1u;}
   n+=1u; // ordinary body at every valid sample
   n+=extra_count(find_phase(&cursor,stop,gi,p,1u));
   prev=true;
 }
 n+=extra_count(find_phase(&cursor,stop,gi,group.x+group.y,2u));
 if(cursor!=stop||n>limits.capacity){refuse();prefix[gi]=0u;return;}
 prefix[gi]=n;
}
fn inclusive_scan(lid:u32){
 for(var stride=1u;stride<256u;stride*=2u){
    var extra=0u;
    if(lid>=stride){extra=scratch[lid-stride];}
    workgroupBarrier();
    // Saturating arithmetic prevents a malformed batch from wrapping into capacity.
    let left=scratch[lid];
    let limit=limits.capacity+1u;
    scratch[lid]=select(left+extra,limit,extra>limit||left>limit-extra);
    workgroupBarrier();
 }
}
@compute @workgroup_size(256)
fn prefix_groups(@builtin(local_invocation_index) lid:u32,@builtin(workgroup_id) g:vec3<u32>){
 let i=g.x*256u+lid;
 var count=0u;
 if(i<limits.groups){count=prefix[i];}
 scratch[lid]=count;
 workgroupBarrier();
 inclusive_scan(lid);
 if(i<limits.groups){prefix[i]=scratch[lid]-count;}
 if(lid==255u){blocks[g.x]=scratch[lid];}
}
@compute @workgroup_size(256)
fn prefix_blocks(@builtin(local_invocation_index) lid:u32){
 let n=(limits.groups+255u)/256u;
 if(n>256u){if(lid==0u){refuse();}return;}
 var count=0u;
 if(lid<n){count=blocks[lid];}
 scratch[lid]=count;
 workgroupBarrier();
 inclusive_scan(lid);
 if(lid<n){blocks[lid]=scratch[lid]-count;}
 if(lid==255u){
   if(scratch[lid]>limits.capacity){refuse();}
   atomicStore(&meter.total,scratch[lid]);
 }
}
fn get_offset(group:u32)->u32{
 return prefix[group]+blocks[group/256u];
}
fn put_recipe(pos:ptr<function,u32>,bound:u32,v:vec4<u32>){
 let p=*pos;
 if(p>=bound||p>=limits.capacity){refuse();return;}
 output[p]=v;*pos=p+1u;
}
fn write_extra(pos:ptr<function,u32>,bound:u32,idx:u32,group:u32){
 if(idx==NONE){return;}
 let r=ranges[idx];
 let n=extra_count(idx);
 for(var j=0u;j<n;j++){
   let a=exceptional[r.first+j];
   if(a.w!=group||a.z>1u){refuse();return;}
   put_recipe(pos,bound,a);
 }
}
fn grain_value(k:u32)->f32{return bitcast<f32>(sections[k]);}
fn shallow_flip(now:u32,last:u32)->u32{
 let a=25u*now+1u; // current from.l then from.r
 let b=25u*last+13u; // previous to.l then to.r
 let dxA=grain_value(b)-grain_value(a);
 let dxB=grain_value(b+6u)-grain_value(a+6u);
 let dyA=grain_value(b+1u)-grain_value(a+1u);
 let dyB=grain_value(b+7u)-grain_value(a+7u);
 let cross=dyA*dyB;
 return u32(native_mad(dxA,dxB,cross)<0.0);
}
@compute @workgroup_size(64)
fn fill_recipes(@builtin(global_invocation_id) inv:vec3<u32>){
 let gi=inv.x;
 if(gi>=limits.groups||atomicLoad(&meter.errors)!=0u){return;}
 let group=groups[gi];
 if(!sane(group)){refuse();return;}
 var pos=get_offset(gi);
 var bound=atomicLoad(&meter.total);
 if(gi+1u<limits.groups){bound=get_offset(gi+1u);}
 var cursor=group.z;
 let stop=group.z+group.w;
 var prev=NONE;
 for(var p=group.x;p<group.x+group.y;p++){
   if(!valid(p)){continue;}
   let before=find_phase(&cursor,stop,gi,p,0u);
   if(before!=NONE){write_extra(&pos,bound,before,gi);}
   else if(prev!=NONE){put_recipe(&pos,bound,vec4(2u*p,2u*prev+1u,shallow_flip(p,prev),gi));}
   put_recipe(&pos,bound,vec4(2u*p,2u*p+1u,0u,gi));
   write_extra(&pos,bound,find_phase(&cursor,stop,gi,p,1u),gi);
   prev=p;
 }
 write_extra(&pos,bound,find_phase(&cursor,stop,gi,group.x+group.y,2u),gi);
 if(cursor!=stop||pos!=bound){refuse();}
}

// Exact ordered Pencil/Solid presentation over preverified packed masks.
// Input positions and optional retained grain IDs have the same top-left pixel origin.
struct Covered { l:i32,r:i32,y:i32,id:i32,status:u32,m0:u32,m1:u32,m2:u32,m3:u32,quad:u32,tail:u32 };
struct Config { width:u32,height:u32,cols:u32,hasGrain:u32 };
struct Errors { count:atomic<u32> };
@group(0) @binding(0) var<storage,read> masks:array<Covered>;
@group(0) @binding(1) var<storage,read> counts:array<u32>;
@group(0) @binding(2) var<storage,read> bases:array<u32>;
@group(0) @binding(3) var<storage,read> refs:array<u32>;
@group(0) @binding(4) var<storage,read> palette:array<vec2<u32>>;
@group(0) @binding(5) var grainId:texture_2d<u32>;
@group(0) @binding(6) var rendered:texture_storage_2d<rgba8unorm,write>;
@group(0) @binding(7) var<uniform> cfg:Config;
@group(0) @binding(8) var<storage,read_write> errors:Errors;

@group(0) @binding(9) var<storage,read> pencilPixels:array<u32>;

fn unpack(p:u32)->vec4<u32>{
 return vec4(p&255u,(p>>8u)&255u,(p>>16u)&255u,p>>24u);
}
fn d255(x:vec3<u32>)->vec3<u32>{
 return (x+((x+257u)>>vec3(8u)))>>vec3(8u);
}
fn solid(dst:vec4<u32>,rgba:vec4<u32>,coverage:u32)->vec4<u32>{
 let opacity=rgba.a*coverage/255u;
 let keep=255u-opacity;
 let src=rgba.rgb*coverage/255u;
 return vec4(d255(src*255u+dst.rgb*keep),opacity+dst.a*keep/255u);
}
fn refuse(){atomicAdd(&errors.count,1u);}
@compute @workgroup_size(16,4,1)
fn compose(@builtin(global_invocation_id) i:vec3<u32>){
 if(i.x>=cfg.width||i.y>=cfg.height){return;}
 let pixel=vec2<i32>(i.xy);
 if(pencilPixels[arrayLength(&pencilPixels)-1u]!=1u){textureStore(rendered,pixel,vec4(0.0));return;}
 let bin=i.y*cfg.cols+i.x/16u;
 let n=counts[bin];
 var last=0u;
 if(cfg.hasGrain!=0u){last=textureLoad(grainId,pixel,0).r;}
 if(last>=arrayLength(&palette)){refuse();return;}
 let pen=pencilPixels[i.y*cfg.width+i.x];
 if(pen>=arrayLength(&palette)){refuse();return;}
 if(pen>last){
   let rgba=palette[pen];if((rgba.y&65535u)!=2u||(rgba.x>>24u)!=255u){refuse();return;}
   last=pen;
 }
 if(n==0u&&last==0u){
    // Native slot zero starts opaque white, converted to transparent RGBA zero.
    textureStore(rendered,pixel,vec4(0.0));return;
 }
 var dst=unpack(palette[last].x);
 let base=bases[bin];
 if(n!=0u&&(base>arrayLength(&refs)||n>arrayLength(&refs)-base)){
   refuse();return;
 }
 for(var j=0u;j<n;j++){
    let pointer=refs[base+j];
    if(pointer==0u||pointer>arrayLength(&masks)){refuse();return;}
    let s=masks[pointer-1u];
    if(s.id<=0||s.status!=0u||s.y!=pixel.y){refuse();return;}
    let id=u32(s.id);
    if(id<=last||pixel.x<s.l||pixel.x>s.r){continue;}
    let x=u32(pixel.x-s.l);
    if(x>=16u||id>=arrayLength(&palette)){refuse();return;}
    let word=vec4(s.m0,s.m1,s.m2,s.m3)[x/4u];
    let coverage=(word>>(8u*(x&3u)))&255u;
    if(coverage==0u){continue;}
    let pal=palette[id];let kind=pal.y&255u;let brush=(pal.y>>8u)&255u;
    if(brush==2u&&kind==0u){
      dst=solid(dst,unpack(pal.x),coverage);
    }else {refuse();return;}
 }
 if(all(dst.rgb==vec3(255u))){textureStore(rendered,pixel,vec4(0.0));}
 else{textureStore(rendered,pixel,vec4(vec3<f32>(min(dst.rgb,vec3(255u)))/255.0,1.0));}
}

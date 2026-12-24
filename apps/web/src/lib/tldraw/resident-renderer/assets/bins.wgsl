struct Covered { l:i32,r:i32,y:i32,id:i32,status:u32,m0:u32,m1:u32,m2:u32,m3:u32,quad:u32,tail:u32 };
struct MaskMeter { used:atomic<u32>, refusals:atomic<u32> };
struct Config { rows:u32, cols:u32, width:i32, height:i32, cap:u32, maxBin:u32 };
struct Meta { activeCount:atomic<u32>, used:atomic<u32>, refused:atomic<u32>, unsupported:atomic<u32> };
@group(0) @binding(0) var<storage,read> coverage:array<Covered>;
@group(0) @binding(1) var<storage,read> cfg:Config;
@group(0) @binding(2) var<storage,read_write> count:array<atomic<u32>>;
@group(0) @binding(3) var<storage,read_write> bases:array<u32>;
@group(0) @binding(4) var<storage,read_write> activeList:array<u32>;
@group(0) @binding(5) var<storage,read_write> refs:array<u32>;
@group(0) @binding(6) var<storage,read_write> parts:Meta;

@group(0) @binding(7) var<storage,read_write> generated:MaskMeter;
fn paintable(s:Covered)->bool{return s.id!=0&&s.status==0u&&(s.m0|s.m1|s.m2|s.m3)!=0u;}
@compute @workgroup_size(64)
fn count_bins(@builtin(global_invocation_id) i:vec3<u32>){
 if(i.x>=min(cfg.rows,atomicLoad(&generated.used))){return;}
 let c=coverage[i.x];
 if(c.status!=0u){atomicAdd(&parts.unsupported,1u);return;}
 if(!paintable(c)){return;}
 let row=u32(c.y)*cfg.cols;
 let a=u32(max(0,c.l)/16);let b=u32(min(cfg.width-1,c.r)/16);
 for(var x=a;x<=b;x++){
  let bin=row+x;let n=atomicAdd(&count[bin],1u);
  if(n==0u){activeList[atomicAdd(&parts.activeCount,1u)]=bin;}
 }
}
@compute @workgroup_size(64)
fn reserve_bins(@builtin(global_invocation_id) i:vec3<u32>){
 if(i.x>=atomicLoad(&parts.activeCount)){return;}
 let bin=activeList[i.x];let n=atomicExchange(&count[bin],0u);
 if(n>cfg.maxBin){bases[bin]=0xffffffffu;atomicAdd(&parts.refused,1u);return;}
 let offset=atomicAdd(&parts.used,n);
 if(offset+n>cfg.cap){bases[bin]=0xffffffffu;atomicAdd(&parts.refused,1u);return;}
 bases[bin]=offset;
}
@compute @workgroup_size(64)
fn fill_bins(@builtin(global_invocation_id) i:vec3<u32>){
 if(i.x>=min(cfg.rows,atomicLoad(&generated.used))){return;}
 let c=coverage[i.x];if(!paintable(c)){return;}
 let row=u32(c.y)*cfg.cols;
 let a=u32(max(0,c.l)/16);let b=u32(min(cfg.width-1,c.r)/16);
 for(var x=a;x<=b;x++){
  let bin=row+x;let start=bases[bin];
  if(start!=0xffffffffu){refs[start+atomicAdd(&count[bin],1u)]=i.x+1u;}
 }
}
fn smaller(x:u32,y:u32)->bool{
 let a=coverage[x-1u];let b=coverage[y-1u];
 return a.quad<b.quad||(a.quad==b.quad&&a.tail<b.tail);
}
@compute @workgroup_size(64)
fn sort_bins(@builtin(global_invocation_id) i:vec3<u32>){
 if(i.x>=atomicLoad(&parts.activeCount)){return;}
 let bin=activeList[i.x];let base=bases[bin];let n=atomicLoad(&count[bin]);
 // The native half/row generation index is the same total stroke/subsegment order as C.
 for(var j=1u;j<n;j++){
  let key=refs[base+j];var k=j;
  while(k>0u&&smaller(key,refs[base+k-1u])){refs[base+k]=refs[base+k-1u];k--;}
  refs[base+k]=key;
 }
}

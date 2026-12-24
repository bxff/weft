// Resident buffers hold frozen native brush material. Only projected (f32 x,y)
// and compact stroke/tile descriptors change per camera. This prototype emits
// native section vertices for Pencil and Solid; no caps, joins, or triangles
// are yet displayed. Full original renderer remains the only presentation path.
struct Config { groups:u32, scale:f32 };
struct Vertex { x:f32,y:f32,u:f32,v:f32,t:f32,h:f32 };
struct Sample { x:f32,y:f32,r:f32,len:f32,threshold:f32 };
@group(0) @binding(0) var<storage,read> materials:array<u32>;
@group(0) @binding(1) var<storage,read> geometry:array<u32>;
@group(0) @binding(2) var<storage,read> points:array<u32>;
@group(0) @binding(3) var<storage,read> groups:array<u32>;
@group(0) @binding(4) var<storage,read_write> result:array<u32>;
@group(0) @binding(5) var<storage,read> cfg:Config;
@group(0) @binding(6) var<storage,read_write> rejects:atomic<u32>;

fn native_root(x:f32)->f32{
  let bits=bitcast<u32>(x);
  if((bits&0x7fffffffu)==0u){return x;}
  if((bits&0x7f800000u)==0x7f800000u||bits>=0x80000000u){return sqrt(x);}
  var e=i32((bits>>23)&255u)-127;
  var m=mantissa(bits);
  if((bits&0x7f800000u)==0u){
   let shift=23-i32(firstLeadingBit(m));m=m<<u32(shift);e=-126-shift;
  }
  if((e&1)!=0){m=m<<1u;e--;}
  // sqrt(m << 23) as a 48-bit restoring integer square root.
  let lo=m<<23u;let hi=m>>9u;var remain=0u;var root=0u;
  for(var n=23;n>=0;n--){
    let bit=u32(n*2);
    let pair=select((lo>>(bit&31u))&3u,(hi>>(bit&31u))&3u,bit>=32u);
    remain=(remain<<2u)|pair;
    let pivot=(root<<2u)|1u;
    root=root<<1u;
    if(remain>=pivot){remain=remain-pivot;root|=1u;}
  }
  if(4u*remain>4u*root+1u){root++;}
  var exponent=e/2+127;
  if(root==0x1000000u){root=root>>1u;exponent++;}
  return bitcast<f32>((u32(exponent)<<23)|(root&0x7fffffu));
}
fn native_div_signed(a:f32,b:f32)->f32{
 let absValue=bitcast<u32>(native_div_nonnegative(abs(a),b));
 return bitcast<f32>(absValue|(bitcast<u32>(a)&0x80000000u));
}
fn make_edge(s:Sample,nx:f32,ny:f32,side:f32,brush:u32)->Vertex{
 let radial=s.r*side;
 let ox=native_mad(nx,radial,s.x);let oy=native_mad(ny,radial,s.y);
 if(brush==2u){return Vertex(ox,oy,s.r,-radial,s.threshold,0.0);}
 let half=s.r*1.5;
 return Vertex(ox,oy,s.len*0.02,(-half)*side,s.threshold,half);
}
fn save(at:u32,v:Vertex){
 result[at+0u]=bitcast<u32>(v.x);result[at+1u]=bitcast<u32>(v.y);
 result[at+2u]=bitcast<u32>(v.u);result[at+3u]=bitcast<u32>(v.v);
 result[at+4u]=bitcast<u32>(v.t);result[at+5u]=bitcast<u32>(v.h);
}
@compute @workgroup_size(64)
fn sections(@builtin(global_invocation_id) i:vec3<u32>){
 if(i.x>=cfg.groups){return;}
 let g=groups[i.x*2u];let output=groups[i.x*2u+1u];
 let id=points[g]*4u;let n=points[g+3u];
 let offset=geometry[id];let brush=geometry[id+2u];
 if(brush!=0u&&brush!=2u){atomicAdd(&rejects,1u);return;}
 var travelled=bitcast<f32>(geometry[id+3u])*cfg.scale;
 var prev=Sample(0.0,0.0,0.0,0.0,0.0);
 for(var j=0u;j<n;j++){
  let p=g+4u+2u*j;let ix=offset+j*2u;
  let w=bitcast<f32>(materials[ix]);let pressure=bitcast<f32>(materials[ix+1u]);
  let x=bitcast<f32>(points[p]);let y=bitcast<f32>(points[p+1u]);
  let r=native_mad(w,cfg.scale,0.75)*0.5;
  var s=Sample(x,y,r,travelled,0.0);
  if(brush==0u){s.threshold=native_mad(pressure,165.0,35.0);}
  if(j==0u){prev=s;continue;}
  let dx=s.x-prev.x;let dy=s.y-prev.y;
  let dist=native_root(native_mad(dx,dx,dy*dy));
  if(dist==0.0){continue;}
  travelled=travelled+dist;s.len=travelled;
  let nx=native_div_signed(-dy,dist);let ny=native_div_signed(dx,dist);
  let at=25u*(output+j);result[at]=1u;
  save(at+1u,make_edge(prev,nx,ny,-1.0,brush));save(at+7u,make_edge(prev,nx,ny,1.0,brush));
  save(at+13u,make_edge(s,nx,ny,-1.0,brush));save(at+19u,make_edge(s,nx,ny,1.0,brush));
  prev=s;
 }
}

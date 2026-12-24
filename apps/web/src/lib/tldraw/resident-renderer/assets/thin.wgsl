// Exact GPU quad recipe replay. Resident section vertices came from
// sections.wgsl (from/to, 25 words per source point), not from a CPU trace.
// CPU bridge supplies literal vertices only for genuine cap/join geometry not
// referable to a resident section, and preserves original emission order.
struct Vertex { x:f32,y:f32,u:f32,v:f32,t:f32,h:f32 };
struct Section { l:Vertex,r:Vertex };
struct Tri { a:Vertex,b:Vertex,c:Vertex };
struct Frame { tri:Tri, stage:u32 };
struct Limits { quads:u32, width:i32, height:i32, triCap:u32 };
struct Meter { used:atomic<u32>, rejected:atomic<u32> };
@group(0) @binding(0) var<storage,read> sections:array<u32>;
@group(0) @binding(1) var<storage,read> literals:array<u32>;
@group(0) @binding(2) var<storage,read> recipes:array<vec4<u32>>;
@group(0) @binding(3) var<storage,read> tileContext:array<vec4<i32>>;
@group(0) @binding(4) var<storage,read_write> vertices:array<u32>;
@group(0) @binding(5) var<storage,read> cfg:Limits;
@group(0) @binding(6) var<storage,read_write> book:array<vec2<u32>>;
@group(0) @binding(7) var<storage,read_write> meter:Meter;

fn read_vertex(at:u32)->Vertex{
 return Vertex(bitcast<f32>(sections[at]),bitcast<f32>(sections[at+1u]),
      bitcast<f32>(sections[at+2u]),bitcast<f32>(sections[at+3u]),
      bitcast<f32>(sections[at+4u]),bitcast<f32>(sections[at+5u]));
}
fn resident(v:u32)->Section{
 let ordinal=v&0x3fffffffu;
 let ptr=25u*(ordinal>>1u)+1u+12u*(ordinal&1u);
 let a=read_vertex(ptr);let b=read_vertex(ptr+6u);
 if((v&0x40000000u)!=0u){return Section(b,a);}
 return Section(a,b);
}
fn restore(v:u32)->Section{
 let literal=(v>>31u)!=0u;
 let ordinal=v&0x3fffffffu;
 if(!literal){return resident(v);}
 let delta=ordinal*5u;
 var s=resident(literals[delta]);
 s.l.x=bitcast<f32>(literals[delta+1u]);s.l.y=bitcast<f32>(literals[delta+2u]);
 s.r.x=bitcast<f32>(literals[delta+3u]);s.r.y=bitcast<f32>(literals[delta+4u]);
 if((v&0x40000000u)!=0u){return Section(s.r,s.l);}
 return s;
}
fn save(at:u32,v:Vertex){
 vertices[at]=bitcast<u32>(v.x);vertices[at+1u]=bitcast<u32>(v.y);vertices[at+2u]=bitcast<u32>(v.u);
 vertices[at+3u]=bitcast<u32>(v.v);vertices[at+4u]=bitcast<u32>(v.t);vertices[at+5u]=bitcast<u32>(v.h);
}
fn triangle(at:u32,t:Tri){save(at,t.a);save(at+6u,t.b);save(at+12u,t.c);}
fn split_quad(q:vec4<u32>)->array<Tri,2>{
 let a=restore(q.x);let b=restore(q.y);
 if(q.z!=0u){return array(Tri(a.l,b.l,b.r),Tri(b.r,b.l,a.r));}
 return array(Tri(a.l,b.l,a.r),Tri(a.r,b.l,b.r));
}
@compute @workgroup_size(64)
fn decode_quad(@builtin(global_invocation_id) i:vec3<u32>){
 if(i.x>=cfg.quads){return;}
 let q=split_quad(recipes[i.x]);
 triangle(i.x*36u,q[0]);triangle(i.x*36u+18u,q[1]);
}

// The exact original Solid clipper is a depth-first traversal with
// order-sensitive diagonal choices. An explicit bounded stack preserves that
// recursion order; new triangle allocations remain private to this quad.
fn coord(v:Vertex,axis:u32)->f32{return select(v.x,v.y,axis!=0u);}
fn signed_ratio(a:f32,b:f32)->f32{
 let ratio=native_div_nonnegative(abs(a),abs(b));
 return bitcast<f32>(bitcast<u32>(ratio)|((bitcast<u32>(a)^bitcast<u32>(b))&0x80000000u));
}
fn intersect(a:Vertex,b:Vertex,axis:u32,bound:f32)->Vertex{
 let t=signed_ratio(bound-coord(a,axis),coord(b,axis)-coord(a,axis));
 var v=Vertex(native_mad(t,b.x-a.x,a.x),native_mad(t,b.y-a.y,a.y),
      native_mad(t,b.u-a.u,a.u),native_mad(t,b.v-a.v,a.v),0.0,0.0);
 if(axis!=0u){v.y=bound;}else{v.x=bound;}
 return v;
}
fn inside(v:Vertex)->bool{return v.x>=0.0&&v.x<=810.0&&v.y>=0.0&&v.y<=1080.0;}
fn discarded(g:Tri,box:vec4<f32>)->bool{
 return (g.a.x<box.x&&g.b.x<box.x&&g.c.x<box.x)||(g.a.x>box.z&&g.b.x>box.z&&g.c.x>box.z)||
     (g.a.y<box.y&&g.b.y<box.y&&g.c.y<box.y)||(g.a.y>box.w&&g.b.y>box.w&&g.c.y>box.w);
}
fn walk(init:Tri,solid:bool,box:vec4<f32>,storeIt:bool,addr:u32)->u32{
 if(discarded(init,box)){return 0u;}
 if(!solid||(inside(init.a)&&inside(init.b)&&inside(init.c))){
  if(storeIt){triangle(addr*18u,init);}return 1u;
 }
 var stack:array<Frame,6>;
 stack[0]=Frame(init,0u);var size=1u;var leaves=0u;
 while(size>0u){
  size--;let f=stack[size];let stage=f.stage;
  if(stage==4u){if(storeIt){triangle((addr+leaves)*18u,f.tri);}leaves++;continue;}
  let axis=stage/2u;let upper=(stage&1u)!=0u;
  let bound=select(0.0,select(810.0,1080.0,axis!=0u),upper);
  var a=f.tri.a;var b=f.tri.b;var c=f.tri.c;
  if(coord(b,axis)<coord(a,axis)){let old=a;a=b;b=old;}
  if(coord(a,axis)<=coord(c,axis)){let old=b;b=c;c=old;}
  else{let old=a;a=c;c=b;b=old;}
  if(coord(c,axis)<=coord(b,axis)){let old=b;b=c;c=old;}
  let x=coord(a,axis);let y=coord(b,axis);let z=coord(c,axis);
  let next=stage+1u;
  if((upper&&bound>z)||(!upper&&bound<x)){
   stack[size]=Frame(Tri(a,b,c),next);size++;
  }else if(upper&&bound>y){
   let ca=intersect(c,a,axis,bound);let cb=intersect(c,b,axis,bound);
   if(axis==0u){stack[size]=Frame(Tri(a,b,ca),next);stack[size+1u]=Frame(Tri(b,ca,cb),next);}
   else{stack[size]=Frame(Tri(b,ca,cb),next);stack[size+1u]=Frame(Tri(a,b,ca),next);}
   size+=2u;
  }else if(upper&&bound>x){
   stack[size]=Frame(Tri(a,intersect(a,c,axis,bound),intersect(a,b,axis,bound)),next);size++;
  }else if(!upper&&bound<y){
   let ab=intersect(a,b,axis,bound);let ac=intersect(a,c,axis,bound);
   stack[size]=Frame(Tri(ac,b,c),next);stack[size+1u]=Frame(Tri(ab,ac,b),next);size+=2u;
  }else if(!upper&&bound<z){
   stack[size]=Frame(Tri(intersect(c,a,axis,bound),intersect(c,b,axis,bound),c),next);size++;
  }
 }
 return leaves;
}
@compute @workgroup_size(64)
fn clip_quad(@builtin(global_invocation_id) i:vec3<u32>){
 if(i.x>=cfg.quads){return;}
 let recipe=recipes[i.x];let q=split_quad(recipe);let ctx=tileContext[recipe.w];let solid=ctx.z==2;
 let box=vec4<f32>(f32(max(0,-ctx.x)-2),f32(max(0,-ctx.y)-2),
                   f32(min(810,cfg.width-ctx.x)+2),f32(min(1080,cfg.height-ctx.y)+2));
 let n=walk(q[0],solid,box,false,0u);let m=walk(q[1],solid,box,false,0u);
 let base=atomicAdd(&meter.used,n+m);
 if(base+n+m>cfg.triCap){atomicAdd(&meter.rejected,1u);book[i.x]=vec2(0xffffffffu,0u);return;}
 book[i.x]=vec2(base,n+m);
 _=walk(q[0],solid,box,true,base);
 _=walk(q[1],solid,box,true,base+n);
}

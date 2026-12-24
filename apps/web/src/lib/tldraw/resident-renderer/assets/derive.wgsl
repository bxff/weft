struct Vertex { x:f32,y:f32,u:f32,v:f32,t:f32,h:f32 };
struct Tri { a:Vertex,b:Vertex,c:Vertex };
struct Seed {
  first:i32,last:i32,tx:i32,ty:i32,
  lx:f32,rx:f32,dl:f32,dr:f32,
  width:i32,height:i32,id:i32,brush:i32,
  u:f32,v:f32,du:f32,dv:f32,acrossU:f32,acrossV:f32,
  t:f32,h:f32,dt:f32,dh:f32,acrossT:f32,acrossH:f32,ox:i32,oy:i32,
};
struct Info { quads:u32,width:i32,height:i32,ox:i32,oy:i32,cap:u32 };
struct StageMeter { used:atomic<u32>,refusals:atomic<u32>,seeds:atomic<u32>,seedsRefused:atomic<u32> };
struct PackedSeed { seed:Seed,quad:u32,tail:u32,at:u32 };
@group(0) @binding(0) var<storage,read> triangles:array<u32>;
@group(0) @binding(1) var<storage,read> book:array<vec2<u32>>;
@group(0) @binding(2) var<storage,read> recipes:array<vec4<u32>>;
@group(0) @binding(3) var<storage,read> contexts:array<vec4<i32>>;
@group(0) @binding(4) var<storage,read_write> seedSlots:array<PackedSeed>;
@group(0) @binding(5) var<storage,read> params:Info;
@group(0) @binding(6) var<storage,read_write> stage:StageMeter;
fn vertex(at:u32)->Vertex{
 return Vertex(bitcast<f32>(triangles[at]),bitcast<f32>(triangles[at+1u]),bitcast<f32>(triangles[at+2u]),
     bitcast<f32>(triangles[at+3u]),bitcast<f32>(triangles[at+4u]),bitcast<f32>(triangles[at+5u]));
}
fn ordered(j:u32)->Tri {
 let p=j*18u;var a=vertex(p);var b=vertex(p+6u);var c=vertex(p+12u);
 if(b.y<a.y){let k=a;a=b;b=k;}
 if(c.y<b.y){let k=b;b=c;c=k;}
 if(b.y<a.y){let k=a;a=b;b=k;}
 return Tri(a,b,c);
}
fn limits(a:f32,b:f32,brush:i32,ty:i32)->vec2<i32>{
 if(b<=a){return vec2(0,-1);}
 var first=i32(floor(a+0.5));var last=i32(floor(b-0.5));
 if(brush==0){first=max(0,first);last=min(1079,last);}
 if(first>last||last+ty<0||first+ty>=params.height){return vec2(0,-1);}
 return vec2(first,last);
}
fn quotient(a:f32,b:f32)->f32{
 let f=native_div_nonnegative(abs(a),abs(b));
 return bitcast<f32>(bitcast<u32>(f)|((bitcast<u32>(a)^bitcast<u32>(b))&0x80000000u));
}
// One reciprocal per plane. IEEE exponent invariants bound this
// multiply's candidate within a few mantissa bins; integer division/remainder
// selects the correctly rounded quotient independently of that approximation.
fn corrected_hint(a:f32,b:f32,inv:f32)->f32{
 let A=bitcast<u32>(a);let B=bitcast<u32>(b);let aExp=(A>>23)&255u;let bExp=(B>>23)&255u;
 if(aExp==0u||aExp==255u||bExp==0u||bExp==255u||inv<8.271806125530277e-25||inv>1.2089258196146292e24){return quotient(a,b);}
 let q=abs(a)*inv;
 let Q=bitcast<u32>(q);let Qe=(Q>>23)&255u;
 if(Qe==0u||Qe==255u){return quotient(a,b);}
 let x=mantissa(A);let y=mantissa(B);
 var m=mantissa(Q);let adj=i32(x<y);
 var e=i32(aExp)-i32(bExp)+127-adj;
 if(e<1||e>254){return quotient(a,b);}
 let shift=i32(Qe)-e;
 if(shift>1||shift< -1){return quotient(a,b);}
 if(shift>0){m=m<<u32(shift);}
 if(shift<0){m=m>>u32(-shift);}
 var rem=i32((x<<u32(23+adj))-m*y);let den=i32(y);
 if(rem< -den||rem>=2*den){
    let change=rem/den;m=u32(i32(m)+change);rem=rem-change*den;
 }else if(rem>=den){m++;rem=rem-den;}
 if(rem<0){m--;rem=rem+den;}
 if(2*rem>den||(2*rem==den&&(m&1u)!=0u)){m++;}
 if(m>=0x1000000u){m=m>>1u;e++;}
 return bitcast<f32>(((A^B)&0x80000000u)|(u32(e)<<23)|(m&0x7fffffu));
}
fn grad(a:Vertex,b:Vertex,dy:f32,brush:i32)->Vertex{
 let inv=1.0/abs(dy);
 var t=0.0;var h=0.0;
 if(brush!=2){t=corrected_hint(b.t-a.t,dy,inv);h=corrected_hint(b.h-a.h,dy,inv);}
 return Vertex(corrected_hint(b.x-a.x,dy,inv),0.0,corrected_hint(b.u-a.u,dy,inv),corrected_hint(b.v-a.v,dy,inv),t,h);
}
fn sample_at(a:Vertex,d:Vertex,n:f32,brush:i32)->Vertex{
 var t=0.0;var h=0.0;
 if(brush!=2){t=native_mad(n,d.t,a.t);h=native_mad(n,d.h,a.h);}
 return Vertex(native_mad(n,d.x,a.x),0.0,native_mad(n,d.u,a.u),native_mad(n,d.v,a.v),t,h);
}
fn half_seeds(lim:vec2<i32>,start:Vertex,end:Vertex,anchor:Vertex,along:Vertex,upper:bool,ctx:vec4<i32>)->Seed{
 let side=grad(start,end,end.y-start.y,ctx.z);
 let longLeft=select(along.x>=side.x,along.x<=side.x,upper);
 var left=side;var right=along;
 if(longLeft){left=along;right=side;}
 let dy=f32(select(lim.x,lim.y,upper))+0.5-anchor.y;
 let aa=sample_at(anchor,left,dy,ctx.z);let bb=sample_at(anchor,right,dy,ctx.z);
 var across=Vertex(0.0,0.0,0.0,0.0,0.0,0.0);
 if(bb.x!=aa.x){across=grad(aa,bb,bb.x-aa.x,ctx.z);}
 // Upper single-row and every lower half evaluate these exact same
 // floating operands already. Reuse those already-rounded edge samples.
 var l=aa;var rx=bb.x;
 if(upper && lim.x!=lim.y){
    let startOffset=f32(lim.x)+0.5-anchor.y;
    l=sample_at(anchor,left,startOffset,ctx.z);rx=native_mad(startOffset,right.x,anchor.x);
 }
 return Seed(lim.x,lim.y,ctx.x,ctx.y,l.x,rx,left.x,right.x,params.width,params.height,ctx.w,ctx.z,
    l.u,l.v,left.u,left.v,across.u,across.v,l.t,l.h,left.t,left.h,across.t,across.h,params.ox,params.oy);
}
fn empty_one_row(lim:vec2<i32>,start:Vertex,end:Vertex,anchor:Vertex,longX:f32,upper:bool,ctx:vec4<i32>)->bool{
 if(lim.x>lim.y){return true;}
 if(lim.x!=lim.y){return false;}
 let y=lim.x;let py=y+ctx.y;
 if(y<0||y>=1080||py<0||py>=params.height){return true;}
 let shortX=quotient(end.x-start.x,end.y-start.y);
 let longLeft=select(longX>=shortX,longX<=shortX,upper);
 let dl=select(shortX,longX,longLeft);let dr=select(longX,shortX,longLeft);
 let offset=f32(y)+0.5-anchor.y;
 let lx=native_mad(offset,dl,anchor.x);let rx=native_mad(offset,dr,anchor.x);
 let x0=max(0,i32(lx+0.5));
 let x1=min(min(809,params.width-1-ctx.x),select(i32(floor(rx-0.5)),i32(rx-0.5),ctx.z==2));
 return x0>x1||x1+ctx.x<0||x0+ctx.x>=params.width;
}

fn append(s:Seed,quad:u32,ord:u32){
 let k=atomicAdd(&stage.seeds,1u);
 if(k>=arrayLength(&seedSlots)){atomicAdd(&stage.seedsRefused,1u);return;}
 // Storage for paintable/wide rows is reserved only after exact alpha evaluation.
 seedSlots[k]=PackedSeed(s,quad,ord,0u);
}
@compute @workgroup_size(64)
fn derive_stage(@builtin(global_invocation_id) i:vec3<u32>){
 let q=i.x;if(q>=params.quads){return;}
 let batch=book[q];if(batch.y==0u){return;}
 let ctx=contexts[recipes[q].w];let brush=ctx.z;
 for(var j=0u;j<batch.y;j++){
  let s=ordered(batch.x+j);if(s.a.y==s.c.y){continue;}
  let top=limits(s.a.y,s.b.y,brush,ctx.y);let foot=limits(s.b.y,s.c.y,brush,ctx.y);
  if(top.x>top.y&&foot.x>foot.y){continue;}
  let longX=quotient(s.c.x-s.a.x,s.c.y-s.a.y);
  let needTop=!empty_one_row(top,s.a,s.b,s.a,longX,true,ctx);
  let needFoot=!empty_one_row(foot,s.b,s.c,s.c,longX,false,ctx);
  if(!needTop&&!needFoot){continue;}
  let along=grad(s.a,s.c,s.c.y-s.a.y,brush);
  if(needTop){append(half_seeds(top,s.a,s.b,s.a,along,true,ctx),q,j*8192u);}
  if(needFoot){append(half_seeds(foot,s.b,s.c,s.c,along,false,ctx),q,j*8192u+4096u);}
 }
}

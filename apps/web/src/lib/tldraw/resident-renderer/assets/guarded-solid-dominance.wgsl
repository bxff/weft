// Reproduce the C helper's two roundings: float operands -> f64 product+sum -> f32.
// Limbs are little-endian. One dominant exact term keeps at least 43 bits of
// precision below the 53-bit guard; only a far-smaller term needs a sticky bit.
fn limb(x:vec3<u32>, n:i32)->u32{
  if(n<0||n>=3){return 0u;}return x[n];
}
fn left(x:vec3<u32>, k:i32)->vec3<u32>{
  if(k<=0){return x;}if(k>=96){return vec3(0u);}
  let n=k/32;let b=u32(k%32);var r=vec3(0u);
  for(var i=0;i<3;i++){r[i]=limb(x,i-n)<<b;if(b>0u){r[i]|=limb(x,i-n-1)>>(32u-b);}}
  return r;
}
fn right(x:vec3<u32>, k:i32)->vec3<u32>{
  if(k<=0){return x;}if(k>=96){return vec3(0u);}
  let n=k/32;let b=u32(k%32);var r=vec3(0u);
  for(var i=0;i<3;i++){r[i]=limb(x,i+n)>>b;if(b>0u){r[i]|=limb(x,i+n+1)<<(32u-b);}}
  return r;
}
fn raw_bit(x:vec3<u32>,n:i32)->u32{
  if(n<0||n>=96){return 0u;}return (x[n/32]>>u32(n%32))&1u;
}
fn top_bit(x:vec3<u32>)->i32{
  if(x.z!=0u){return 64+i32(firstLeadingBit(x.z));}
  if(x.y!=0u){return 32+i32(firstLeadingBit(x.y));}
  return i32(firstLeadingBit(x.x));
}
fn plus(a:vec3<u32>,b:vec3<u32>)->vec3<u32>{
  let x=a.x+b.x;let cx=u32(x<a.x);
  let by=a.y+b.y;let y=by+cx;let cy=u32(by<a.y||y<by);
  return vec3(x,y,a.z+b.z+cy);
}
fn minus(a:vec3<u32>,b:vec3<u32>)->vec3<u32>{
  let x=a.x-b.x;let cx=u32(a.x<b.x);
  let by=a.y-b.y;let y=by-cx;let cy=u32(a.y<b.y||by<cx);
  return vec3(x,y,a.z-b.z-cy);
}
fn less(a:vec3<u32>,b:vec3<u32>)->bool{
  return a.z<b.z || (a.z==b.z && (a.y<b.y || (a.y==b.y && a.x<b.x)));
}
fn align_with_sticky(a:vec3<u32>,distance:i32)->vec3<u32>{
  if(distance>=0){return left(a,distance);}
  let q=-distance;var r=right(a,q);
  if(any(left(r,q)!=a)){r.x|=1u;}
  return r;
}
fn round_to(a:vec3<u32>,places:i32)->vec3<u32>{
  if(places<=0){return a;}
  let high=left(right(a,places),places);
  let half=raw_bit(a,places-1);
  let sticky=any(left(right(a,places-1),places-1)!=a);
  if(half!=0u&&(sticky||raw_bit(a,places)!=0u)){return plus(high,left(vec3(1u,0u,0u),places));}
  return high;
}
fn exponent_value(bits:u32)->i32{
  let ex=i32((bits>>23)&255u);
  return select(ex-150,-149,ex==0);
}
fn mantissa(bits:u32)->u32{
  return (bits&0x7fffffu)|select(0u,0x800000u,(bits&0x7f800000u)!=0u);
}

// Exact signed magnitude arithmetic for most renderer dy/edge products.
// P has <=48 significant bits, C <=24. Alignment offsets [-15,39] fit:
// neither aligned operand can set bit63; their sum fits unsigned 64.
fn ml64(x:vec2<u32>,n:i32)->vec2<u32>{
 if(n<=0){return x;}if(n>=64){return vec2(0u);}
 if(n>=32){return vec2(0u,x.x<<u32(n-32));}
 return vec2(x.x<<u32(n),(x.y<<u32(n))|(x.x>>u32(32-n)));
}
fn mr64(x:vec2<u32>,n:i32)->vec2<u32>{
 if(n<=0){return x;}if(n>=64){return vec2(0u);}
 if(n>=32){return vec2(x.y>>u32(n-32),0u);}
 return vec2((x.x>>u32(n))|(x.y<<u32(32-n)),x.y>>u32(n));
}
fn mbit64(x:vec2<u32>,n:i32)->u32{
 if(n<0||n>=64){return 0u;}
 if(n<32){return (x.x>>u32(n))&1u;}
 return (x.y>>u32(n-32))&1u;
}
fn mtop64(x:vec2<u32>)->i32{
 if(x.y!=0u){return i32(firstLeadingBit(x.y))+32;}
 return i32(firstLeadingBit(x.x));
}
fn mplus64(x:vec2<u32>,y:vec2<u32>)->vec2<u32>{
 let lo=x.x+y.x;return vec2(lo,x.y+y.y+u32(lo<x.x));
}
fn mminus64(x:vec2<u32>,y:vec2<u32>)->vec2<u32>{
 return vec2(x.x-y.x,x.y-y.y-u32(x.x<y.x));
}
fn mless64(x:vec2<u32>,y:vec2<u32>)->bool{
 return x.y<y.y||(x.y==y.y&&x.x<y.x);
}
fn mround64(x:vec2<u32>,n:i32)->vec2<u32>{
 if(n<=0){return x;}
 if(n>=64){return vec2(0u);}
 var q=mr64(x,n);
 let low=n-1;
 if(mbit64(x,low)!=0u){
  let clipped=ml64(mr64(x,low),low);
  if((q.x&1u)!=0u||any(x!=clipped)){q=mplus64(q,vec2(1u,0u));}
 }
 return ml64(q,n);
}
fn mad64(product:vec2<u32>,add:u32,pe:i32,ce:i32,signP:u32,signC:u32)->f32{
 let base=min(pe,ce);
 let p=ml64(product,pe-base);
 let c=ml64(vec2(add,0u),ce-base);
 var sign=signP;
 var sum=vec2(0u);
 if(signP==signC){sum=mplus64(p,c);}
 else if(mless64(p,c)){sum=mminus64(c,p);sign=signC;}
 else{sum=mminus64(p,c);}
 var k=mtop64(sum);if(k<0){return 0.0;}
 sum=mround64(sum,k-52); // emulate f64 rounding even in the exact integer path
 k=mtop64(sum);
 let place=max(k-23,-149-base);
 if(place>=64){
  if(place==64&&mless64(vec2(0u,0x80000000u),sum)){return bitcast<f32>(sign|1u);}
  return bitcast<f32>(sign);
 }
 sum=mround64(sum,place);
 let high=mtop64(sum);if(high<0){return bitcast<f32>(sign);}
 let exp=high+base;if(exp>127){return bitcast<f32>(sign|0x7f800000u);}
 if(exp< -126){
   let raw=select(ml64(sum,base+149).x,mr64(sum,-149-base).x,base< -149);
   return bitcast<f32>(sign|raw);
 }
 let significand=select(ml64(sum,23-high).x,mr64(sum,high-23).x,high>=23);
 return bitcast<f32>(sign|(u32(exp+127)<<23)|(significand&0x7fffffu));
}
fn native_mad_f64_rounded(a:f32,b:f32,c:f32)->f32{
  let A=bitcast<u32>(a);let B=bitcast<u32>(b);let C=bitcast<u32>(c);
  let ma=mantissa(A);let mb=mantissa(B);let mc=mantissa(C);
  if(ma==0u||mb==0u||mc==0u||((A&0x7f800000u)==0x7f800000u)||((B&0x7f800000u)==0x7f800000u)||((C&0x7f800000u)==0x7f800000u)){
    return a*b+c;
  }
  let p0=(ma&65535u)*(mb&65535u);
  let p1=(ma>>16)*(mb&65535u)+(mb>>16)*(ma&65535u);
  let pL=p0+(p1<<16);let pH=(ma>>16)*(mb>>16)+(p1>>16)+u32(pL<p0);
  let product=vec3(pL,pH,0u);let add=vec3(mc,0u,0u);
  let pe=exponent_value(A)+exponent_value(B);let ce=exponent_value(C);
  if(ce-pe>=-15&&ce-pe<=39){
    return mad64(vec2(pL,pH),mc,pe,ce,(A^B)&0x80000000u,C&0x80000000u);
  }
  let base=max(pe+top_bit(product),ce+top_bit(add))-91;
  let p=align_with_sticky(product,pe-base);
  let q=align_with_sticky(add,ce-base);
  let ps=(A^B)&0x80000000u;let cs=C&0x80000000u;var sign=ps;var sum=vec3(0u);
  if(ps==cs){sum=plus(p,q);}
  else if(less(p,q)){sum=minus(q,p);sign=cs;}
  else{sum=minus(p,q);}
  var high=top_bit(sum);
  if(high<0){return 0.0;}
  sum=round_to(sum,high-52);
  high=top_bit(sum);
  let place=max(high-23,-149-base);
  sum=round_to(sum,place);
  let shift=top_bit(sum);
  if(shift<0){return bitcast<f32>(sign);}
  let exp=shift+base;
  if(exp>127){return bitcast<f32>(sign|0x7f800000u);}
  let sig=right(sum,place).x;
  if(exp< -126){return bitcast<f32>(sign|sig);}
  return bitcast<f32>(sign|(u32(exp+127)<<23)|(right(sum,shift-23).x&0x7fffffu));
}
// Correct the approximate hardware quotient with mantissa quotient/remainder.
fn native_div_nonnegative(a:f32,b:f32)->f32{
  let q=a/b;
  if(q==0.0||q>=3.402823e38||!(q>0.0)){return q;}
  let A=bitcast<u32>(a);let B=bitcast<u32>(b);let Q=bitcast<u32>(q);
  if((A&0x7f800000u)==0u||(B&0x7f800000u)==0u){return q;}
  let x=mantissa(A);let y=mantissa(B);
  var m=mantissa(Q);
  let adj=i32(x<y);
  var e=i32((A>>23)&255u)-i32((B>>23)&255u)+127-adj;
  if(e<1||e>254){return q;}
  let shift=i32((Q>>23)&255u)-e;
  if(shift>0){m=m<<u32(shift);}
  if(shift<0){m=m>>u32(-shift);}
  var rem=i32((x<<u32(23+adj))-m*y);let den=i32(y);
  if(rem>=den||rem< -den){
    let delta=rem/den;m=u32(i32(m)+delta);rem=rem-delta*den;
  }
  if(rem<0){m--;rem=rem+den;}
  if(2*rem>den||(2*rem==den&&(m&1u)!=0u)){m++;}
  if(m>=0x1000000u){m=m>>1u;e++;}
  return bitcast<f32>((u32(e)<<23)|(m&0x7fffffu));
}
// One final f32 multiply by the exact integer 255, then a truncating cast.
// Do both in integers so the compiler cannot fold the preceding subtraction.
fn alpha_from_fraction(x:f32)->u32{
  let b=bitcast<u32>(x);
  if(!(x>0.0)){return 0u;}
  let p=mantissa(b)*255u;
  let places=max(0,i32(firstLeadingBit(p))-23);
  var rounded=p>>u32(places);
  if(places>0){
   let half=1u<<u32(places-1);
   let low=p&((1u<<u32(places))-1u);
   if(low>half||(low==half&&(rounded&1u)!=0u)){rounded++;}
  }
  let e=exponent_value(b)+places;
  if(e< -31){return 0u;}
  if(e<0){return rounded>>u32(-e);}
  return rounded<<u32(e);
}

// Exact GPU quad recipe replay. Resident section vertices came from
// sections.wgsl (from/to, 25 words per source point), not from a CPU trace.
// CPU bridge supplies literal vertices only for genuine cap/join geometry not
// referable to a resident section, and preserves original emission order.
fn dominance_mode(a:f32,b:f32,c:f32)->u32 {
 let A=bitcast<u32>(a);let B=bitcast<u32>(b);let C=bitcast<u32>(c);
 let ea=i32((A>>23u)&255u);let eb=i32((B>>23u)&255u);let ec=i32((C>>23u)&255u);
 let delta=ec-ea-eb+127;
 if(min(ea,min(eb,ec))<=0||max(ea,max(eb,ec))>=255||delta<6){return 0u;}
 // For delta>=28 the product is < one quarter of the smaller adjacent
 // ULP of c. Both exact→f32 and f64→f32 yield exactly the original c.
 if(delta>=28){return 2u;}
 let ma=(A&0x7fffffu)|0x800000u;let mb=(B&0x7fffffu)|0x800000u;
 let p0=(ma&65535u)*(mb&65535u);
 let p1=(ma>>16u)*(mb&65535u)+(mb>>16u)*(ma&65535u);
 let pl=p0+(p1<<16u);let ph=(ma>>16u)*(mb>>16u)+(p1>>16u)+u32(pl<p0);
 let k=delta+21;
 let margin=1u<<u32(delta-4);
 if(k<32){
   let step=1u<<u32(k);let r=pl&(step-1u);
   return u32(r>margin&&r<step-margin);
 }
 if(k==32){
   return u32(pl>margin&&pl<=0xffffffffu-margin);
 }
 let maskHi=(1u<<u32(k-32))-1u;
 let hi=ph&maskHi;
 return u32((hi!=0u||pl>margin)&&(hi!=maskHi||pl<=0xffffffffu-margin));
}

fn native_mad(a:f32,b:f32,c:f32)->f32{
 let ea=i32((bitcast<u32>(a)>>23u)&255u);
 let eb=i32((bitcast<u32>(b)>>23u)&255u);
 let ec=i32((bitcast<u32>(c)>>23u)&255u);
 let delta=ec-ea-eb+127;
 if(min(ea,min(eb,ec))>0&&max(ea,max(eb,ec))<255&&delta>= -27&&delta<=5){
   let m=fma(a,b,c);
   let ex=(bitcast<u32>(m)>>23u)&255u;
   if(ex>0u&&ex<255u){return m;}
 }
 let mode=dominance_mode(a,b,c);
 if(mode==2u){return c;}
 if(mode==1u){
   let m=fma(a,b,c);let ex=(bitcast<u32>(m)>>23u)&255u;
   if(ex>0u&&ex<255u){return m;}
 }
 return native_mad_f64_rounded(a,b,c);
}
struct Vertex { x:f32,y:f32,u:f32,v:f32,t:f32,h:f32 };
struct Section { l:Vertex,r:Vertex };
struct Tri { a:Vertex,b:Vertex,c:Vertex };
struct Frame { tri:Tri, stage:u32 };
struct Limits { quads:u32, width:i32, height:i32, triCap:u32 };
struct Meter { used:atomic<u32>, rejected:atomic<u32> };
struct Seed {
  first:i32,last:i32,tx:i32,ty:i32,
  lx:f32,rx:f32,dl:f32,dr:f32,
  width:i32,height:i32,id:i32,brush:i32,
  u:f32,v:f32,du:f32,dv:f32,acrossU:f32,acrossV:f32,
  t:f32,h:f32,dt:f32,dh:f32,acrossT:f32,acrossH:f32,ox:i32,oy:i32,
};
struct Covered { l:i32,r:i32,y:i32,id:i32,status:u32,m0:u32,m1:u32,m2:u32,m3:u32,quad:u32,tail:u32 };

struct Bounds { quads:u32,width:i32,height:i32,triCap:u32,ox:i32,oy:i32,seedCap:u32,maskCap:u32 };
struct Meters { used:atomic<u32>,refusals:atomic<u32>,seeds:atomic<u32>,seedsRefused:atomic<u32>,
 clipUsed:atomic<u32>,clipRefused:atomic<u32>,ownerRefused:atomic<u32>,recipeCount:atomic<u32> };
@group(0) @binding(0) var<storage,read> sections:array<u32>;
@group(0) @binding(1) var<storage,read> literals:array<u32>;
@group(0) @binding(2) var<storage,read> recipes:array<vec4<u32>>;
@group(0) @binding(3) var<storage,read> tileContext:array<vec4<i32>>;
@group(0) @binding(4) var<storage,read_write> coverage:array<Covered>;
@group(0) @binding(5) var<uniform> params:Bounds;
@group(0) @binding(6) var<storage,read> lattice:array<u32>;
@group(0) @binding(7) var<storage,read_write> stage:Meters;
// The combined buffer is one bind slot and never contains triangle or seed packets.
// Slots 0..63 counts; 64..127 row bases; 128..191 scatter cursors;
// 192..255 group bases; 256..319 chunk limits; 320 total workgroups; 321.. IDs.
const WORK_HEAD:u32=321u;
@group(0) @binding(8) var<storage,read_write> owners:array<atomic<u32>>;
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
fn split_quad(q:vec4<u32>)->array<Tri,2>{
 let a=restore(q.x);let b=restore(q.y);
 if(q.z!=0u){return array(Tri(a.l,b.l,b.r),Tri(b.r,b.l,a.r));}
 return array(Tri(a.l,b.l,a.r),Tri(a.r,b.l,b.r));
}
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
fn walk(init:Tri,solid:bool,box:vec4<f32>,quad:u32,begin:u32,ctx:vec4<i32>)->u32{
 if(discarded(init,box)){return 0u;}
 if(!solid||(inside(init.a)&&inside(init.b)&&inside(init.c))){
  derive_local(init,quad,begin,ctx);return 1u;
 }
 var stack:array<Frame,6>;
 stack[0]=Frame(init,0u);var size=1u;var leaves=0u;
 while(size>0u){
  size--;let f=stack[size];let stage=f.stage;
  if(stage==4u){derive_local(f.tri,quad,begin+leaves,ctx);leaves++;continue;}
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
fn limits(a:f32,b:f32,brush:i32,ty:i32)->vec2<i32>{
 if(b<=a){return vec2(0,-1);}
 var first=i32(floor(a+0.5));var last=i32(floor(b-0.5));
 if(false){first=max(0,first);last=min(1079,last);}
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
 if(false){t=corrected_hint(b.t-a.t,dy,inv);h=corrected_hint(b.h-a.h,dy,inv);}
 return Vertex(corrected_hint(b.x-a.x,dy,inv),0.0,corrected_hint(b.u-a.u,dy,inv),corrected_hint(b.v-a.v,dy,inv),t,h);
}
fn sample_at(a:Vertex,d:Vertex,n:f32,brush:i32)->Vertex{
 var t=0.0;var h=0.0;
 if(false){t=native_mad(n,d.t,a.t);h=native_mad(n,d.h,a.h);}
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
 let x1=min(min(809,params.width-1-ctx.x),select(i32(floor(rx-0.5)),i32(rx-0.5),true));
 return x0>x1||x1+ctx.x<0||x0+ctx.x>=params.width;
}

fn sort_local(s:Tri)->Tri {
 var a=s.a;var b=s.b;var c=s.c;
 if(b.y<a.y){let k=a;a=b;b=k;}
 if(c.y<b.y){let k=b;b=c;c=k;}
 if(b.y<a.y){let k=a;a=b;b=k;}
 return Tri(a,b,c);
}
fn derive_local(original:Tri,q:u32,ordinal:u32,ctx:vec4<i32>){
 let s=sort_local(original); if(s.a.y==s.c.y){return;} let brush=ctx.z;
  let top=limits(s.a.y,s.b.y,brush,ctx.y);let foot=limits(s.b.y,s.c.y,brush,ctx.y);
  if(top.x>top.y&&foot.x>foot.y){return;}
  let longX=quotient(s.c.x-s.a.x,s.c.y-s.a.y);
  let needTop=!empty_one_row(top,s.a,s.b,s.a,longX,true,ctx);
  let needFoot=!empty_one_row(foot,s.b,s.c,s.c,longX,false,ctx);
  if(!needTop&&!needFoot){return;}
  let along=grad(s.a,s.c,s.c.y-s.a.y,brush);
  if(needTop){write_seed(half_seeds(top,s.a,s.b,s.a,along,true,ctx),q,ordinal*8192u);}
  if(needFoot){write_seed(half_seeds(foot,s.b,s.c,s.c,along,false,ctx),q,ordinal*8192u+4096u);}
}
fn perm(x:i32,y:i32)->i32{return i32(lattice[u32((y&255)*256+(x&255))]>>8u);}
fn noise(x:f32,y:f32)->i32 {
 let i=i32(x)-i32(x<0.0);let j=i32(y)-i32(y<0.0);
 let wx=i32((x-f32(i))*255.0);let wy=i32((y-f32(j))*255.0);
 let a=perm(i,j)*(255-wx)+perm(i+1,j)*wx;
 let b=perm(i,j+1)*(255-wx)+perm(i+1,j+1)*wx;
 return (a*(255-wy)+b*wy)>>16;
}

fn mask_rows(s:Seed,quad:u32,ordinal:u32){
  var lx=s.lx;var rx=s.rx;var lu=s.u;var lv=s.v;var lt=s.t;var lh=s.h;
  for(var y=s.first;y<=s.last;y++){
    let tag=ordinal+u32(y-s.first);
    var span=Covered(0,0,0,0,0u,0u,0u,0u,0u,quad,tag);
    let py=y+s.ty;
    if(y>=0 && y<1080 && py>=0 && py<s.height){
      let x0=max(0,i32(lx+0.5));
      let right=rx-0.5;
      let x1=min(min(809,s.width-1-s.tx),select(i32(floor(right)),i32(right),true));
      if(x0<=x1 && x1+s.tx>=0 && x0+s.tx<s.width){
        let begin=select(x0,max(x0,-s.tx),x1-x0>=16);
        var start=begin;
        span=Covered(start+s.tx,min(x1,start+15)+s.tx,py,s.id,0u,0u,0u,0u,0u,quad,tag);
        {
          let dx=f32(x0)+0.5-lx;
          var u=native_mad(dx,s.acrossU,lu);
          var v=native_mad(dx,s.acrossV,lv);
          var t=0.0;
          var h=0.0;
          if(false){t=native_mad(dx,s.acrossT,lt);h=native_mad(dx,s.acrossH,lh);}
          var words=vec4(0u);
          for(var x=x0;x<=x1;x++){
            if(x<begin){u=u+s.acrossU;v=v+s.acrossV;if(false){t=t+s.acrossT;h=h+s.acrossH;}continue;}
            var alpha=0u;
            if(true){
              let d=abs(v);let clear=u-0.75;
              if(d<=u){
                if(d<clear){alpha=255u;}
                else{
                  let q=native_div_nonnegative(d-clear,u-clear);
                  let inv=native_mad(q,-1.0,1.0);
                  alpha=alpha_from_fraction(inv);
                }
              }
            }else{
              var threshold=t;
              if(h>2.0){
                let distance=native_div_nonnegative(abs(v),h);
                if(distance>1.0){threshold=threshold*0.0;}
                else if(distance>=0.5){
                  let w=(distance-0.5)*2.0;
                  threshold=threshold*native_mad(-w*w,native_mad(-w,2.0,3.0),1.0);
                }
              }
              let bx=(x+s.tx-s.ox)&255;
              let by=(y+s.ty-s.oy)&255;
              let level=i32(lattice[u32(by*256+bx)]&255u);
              if(f32(level+(noise(u,v)>>3))<=threshold){alpha=255u;}
            }
            let j=x-start;
            words[j/4]|=alpha<<(8u*u32(j&3));
            u=u+s.acrossU;v=v+s.acrossV;if(false){t=t+s.acrossT;h=h+s.acrossH;}
            if(j==15||x==x1){
                span.m0=words.x;span.m1=words.y;span.m2=words.z;span.m3=words.w;
                emit_row(span);
                start=x+1;
                words=vec4(0u);
                span=Covered(start+s.tx,min(x1,start+15)+s.tx,py,s.id,0u,0u,0u,0u,0u,quad,tag);
            }
          }
          lx=lx+s.dl;rx=rx+s.dr;lu=lu+s.du;lv=lv+s.dv;if(false){lt=lt+s.dt;lh=lh+s.dh;}
          continue;
        }
      }
    }

    lx=lx+s.dl;rx=rx+s.dr;lu=lu+s.du;lv=lv+s.dv;if(false){lt=lt+s.dt;lh=lh+s.dh;}
  }
}



fn emit_row(span:Covered){
 if((span.m0|span.m1|span.m2|span.m3)==0u){return;}
 let dst=atomicAdd(&stage.used,1u);
 if(dst>=params.maskCap||dst>=arrayLength(&coverage)){atomicAdd(&stage.refusals,1u);return;}
 coverage[dst]=span;
}
fn write_seed(s:Seed,q:u32,order:u32){
 let n=atomicAdd(&stage.seeds,1u);
 if(n>=params.seedCap){atomicAdd(&stage.seedsRefused,1u);return;}
 mask_rows(s,q,order);
}
fn get_quad(q:u32)->bool {return q<atomicLoad(&stage.recipeCount)&&q<params.quads&&q<arrayLength(&recipes);}
fn quad_owner(ctx:vec4<i32>)->u32{
 if(ctx.x< -810||ctx.y< -1080||(ctx.z!=0&&ctx.z!=2)){return 64u;}
 let a=u32((ctx.x+810)/810);let b=u32((ctx.y+1080)/1080);
 if(a>=6u||b>=6u||b*6u+a>=32u){return 64u;}
 return b*6u+a+select(0u,32u,ctx.z==2);
}
fn run_quad(q:u32){
 if(!get_quad(q)){return;}
 let src=recipes[q];if(src.w>=arrayLength(&tileContext)){atomicAdd(&stage.ownerRefused,1u);return;}
 let ctx=tileContext[src.w];if(ctx.z!=2){atomicAdd(&stage.ownerRefused,1u);return;}
 let box=vec4<f32>(f32(max(0,-ctx.x)-2),f32(max(0,-ctx.y)-2),
   f32(min(810,params.width-ctx.x)+2),f32(min(1080,params.height-ctx.y)+2));
 let pair=split_quad(src);
 let n=walk(pair[0],true,box,q,0u,ctx);
 let m=walk(pair[1],true,box,q,n,ctx);
 let prev=atomicAdd(&stage.clipUsed,n+m);
 // The former triangle/seed caps remain semantic whole-pose gates even
 // though all intermediate vertices and seeds are invocation-local.
 if(prev+n+m>params.triCap){atomicAdd(&stage.clipRefused,1u);}
}
@compute @workgroup_size(64)
fn stream_quad(@builtin(global_invocation_id) i:vec3<u32>){run_quad(i.x);}
@compute @workgroup_size(64)
fn tile_count(@builtin(global_invocation_id) i:vec3<u32>){
 if(!get_quad(i.x)){return;}
 let t=recipes[i.x].w;if(t>=arrayLength(&tileContext)){atomicAdd(&stage.ownerRefused,1u);return;}
 let k=quad_owner(tileContext[t]);if(k>=64u){atomicAdd(&stage.ownerRefused,1u);return;}
 atomicAdd(&owners[k],1u);
}
@compute @workgroup_size(1)
fn tile_prefix(){
 var base=0u;var g=0u;
 for(var k=0u;k<64u;k++){
   let n=atomicLoad(&owners[k]);let chunks=(n+63u)/64u;
   atomicStore(&owners[64u+k],base);atomicStore(&owners[192u+k],g);
   atomicStore(&owners[256u+k],chunks);
   base+=n;g+=chunks;
 }
 atomicStore(&owners[320u],g);
 if(base!=atomicLoad(&stage.recipeCount)||base+WORK_HEAD>arrayLength(&owners)){atomicAdd(&stage.ownerRefused,1u);}
}
@compute @workgroup_size(64)
fn tile_fill(@builtin(global_invocation_id) i:vec3<u32>){
 if(!get_quad(i.x)){return;}
 let t=recipes[i.x].w;if(t>=arrayLength(&tileContext)){return;}
 let k=quad_owner(tileContext[t]);if(k>=64u){return;}
 let dst=atomicAdd(&owners[128u+k],1u);
 let pos=WORK_HEAD+atomicLoad(&owners[64u+k])+dst;
 if(dst>=atomicLoad(&owners[k])||pos>=arrayLength(&owners)){atomicAdd(&stage.ownerRefused,1u);return;}
 atomicStore(&owners[pos],i.x);
}
@compute @workgroup_size(64)
fn stream_tile(@builtin(workgroup_id) group:vec3<u32>,@builtin(local_invocation_id) lane:vec3<u32>){
 let g=group.x+atomicLoad(&owners[192u+32u]);if(g>=atomicLoad(&owners[320u])){return;}
 // Binary search the last group base at or below target. Many stock tiles
 // are empty, so search their cumulative upper rather than duplicate bases.
 var lo=0u;var hi=64u;
 for(var k=0u;k<7u;k++){
   if(lo>=hi){break;}
   let mid=(lo+hi)>>1u;
   let end=atomicLoad(&owners[192u+mid])+atomicLoad(&owners[256u+mid]);
   if(g<end){hi=mid;}else{lo=mid+1u;}
 }
 if(lo>=64u){atomicAdd(&stage.ownerRefused,1u);return;}
 let j=(g-atomicLoad(&owners[192u+lo]))*64u+lane.x;
 if(j>=atomicLoad(&owners[lo])){return;}
 let pos=WORK_HEAD+atomicLoad(&owners[64u+lo])+j;
 if(pos>=arrayLength(&owners)){atomicAdd(&stage.ownerRefused,1u);return;}
 let q=atomicLoad(&owners[pos]);if(!get_quad(q)){atomicAdd(&stage.ownerRefused,1u);return;}
 let t=recipes[q].w;
 if(t>=arrayLength(&tileContext)){atomicAdd(&stage.ownerRefused,1u);return;}
 if(quad_owner(tileContext[t])!=lo){atomicAdd(&stage.ownerRefused,1u);return;}
 run_quad(q);
}

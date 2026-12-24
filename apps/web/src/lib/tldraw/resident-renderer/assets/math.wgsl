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
fn native_mad(a:f32,b:f32,c:f32)->f32{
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

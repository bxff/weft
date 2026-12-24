/** Private exact partition planner. Estimate work only; do not cull any input. */
export function planSource(bytes:Uint8Array,n:number){
  if(n<3||n>10000||bytes.byteLength<64*n||(bytes.byteOffset%8))throw Error('Invalid balance source')
  const raw=new Float64Array(bytes.buffer,bytes.byteOffset,n*8);
  const u=new Uint32Array(bytes.buffer,bytes.byteOffset,n*16);
  const plan=new Float64Array(n*6)
  for(let i=0;i<n;i++){
    const j=8*i,k=6*i;
    plan[k]=raw[j];plan[k+1]=raw[j+1];plan[k+2]=raw[j+2];plan[k+3]=raw[j+3];
    plan[k+4]=raw[j+5];plan[k+5]=u[i*16+13];
    for(let a=k;a<k+6;a++)if(!Number.isFinite(plan[a]))throw Error('Unqualified balance input')
  }
  return plan
}
export function distribute(plan:Float64Array,lanes:number,v:{width:number,height:number;x:number;y:number;scale:number}){
  const n=plan.length/6;
  if(lanes<1||lanes>n||!Number.isSafeInteger(lanes))throw Error('Invalid balance lane count')
  if(lanes===1)return [[0,n]] as const
  const prefix=new Float64Array(n+1)
  for(let i=0;i<n;i++){
    const j=i*6,a=plan[j],b=plan[j+1],c=plan[j+2],d=plan[j+3],radius=plan[j+4],samples=plan[j+5];
    const left=Math.floor(a*v.scale+v.x),top=Math.floor(b*v.scale+v.y),
          right=Math.ceil(c*v.scale+v.x),bottom=Math.ceil(d*v.scale+v.y),margin=radius*v.scale/8+2;
    let estimate=1;
    if(!(right < -margin||left>v.width+margin||bottom< -margin||top>v.height+margin)){
      const tx=v.x+Math.floor((Math.max(0,left)-v.x)/810)*810;
      const ty=v.y+Math.floor((Math.max(0,top)-v.y)/1080)*1080;
      const xx=Math.max(0,Math.ceil((Math.min(v.width,right)-tx)/810));
      const yy=Math.max(0,Math.ceil((Math.min(v.height,bottom)-ty)/1080));
      estimate+=xx*yy*(samples+8); // captures mesh points + setup/cap overhead
    }
    prefix[i+1]=prefix[i]+estimate;
  }
  const parts:[number,number][]=[];
  let start=0;
  for(let i=1;i<lanes;i++){
    const wanted=prefix[n]*i/lanes;
    let l=start+1,h=n-(lanes-i)
    while(l<h){const j=(l+h)>>>1;if(prefix[j]<wanted)l=j+1;else h=j}
    if(l>start+1&&prefix[l]-wanted>wanted-prefix[l-1])l--;
    parts.push([start,l]);start=l;
  }
  parts.push([start,n])
  return parts;
}

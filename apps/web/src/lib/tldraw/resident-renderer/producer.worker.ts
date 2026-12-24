/** Exact native geometry worker: one immutable native command geometry generation. */
import projectBinary from './assets/project.wasm?url'
import thinBinary from './assets/thin.wasm?url'
import fusedBinary from './assets/fused.wasm?url'

export type View={width:number;height:number;x:number;y:number;scale:number}
export type Geometry={header:number;count:number;firstId?:number;geometry:Uint8Array;palette:Uint32Array;paper:Uint32Array}
export type PoseTape={p:Uint32Array;groups:Uint32Array;mesh:Int32Array;slots:number;sg:Uint32Array;r:Uint32Array;q:Uint32Array;l:Uint32Array;maxQuads:number}
type Native=Record<string,any>&{memory:WebAssembly.Memory}
async function wasm(url:string){
 const r=await fetch(url);if(!r.ok)throw Error('Resident native worker asset not loaded')
 return (await WebAssembly.instantiate(await r.arrayBuffer(),{env:{sin:Math.sin,cos:Math.cos,atan2:Math.atan2}})).instance.exports as Native
}
const engines=Promise.all([wasm(projectBinary),wasm(thinBinary)])
type Range=readonly [number,number]
type Loaded={w:Native;h:number;start:number}
let scene:{project:Loaded;thin:Loaded;count:number;firstId:number;materials:Uint32Array;owner:number;fused:boolean}|null=null
function reserve(w:Native,n:number){
 if(n>72*1024*1024)throw RangeError('Resident per-worker memory bound')
 if(w.memory.buffer.byteLength<n)w.memory.grow(Math.ceil((n-w.memory.buffer.byteLength)/65536))
}
function attach(w:Native,g:Geometry):Loaded{
 const h=(w.heap()+15)&~15,start=(h+g.geometry.byteLength+15)&~15;
 reserve(w,start);
 new Uint8Array(w.memory.buffer,h,g.geometry.byteLength).set(g.geometry);
 const data=new Uint32Array(w.memory.buffer);
 for(let j=0;j<g.count;j++)data[h/4+j*16+12]+=h-g.header;
 return {w,h,start}
}
declare const self: { onmessage: ((event: MessageEvent) => void) | null; postMessage(message: unknown, transfer?: Transferable[]): void }
self.onmessage=async(e)=>{
 const {seq,cmd,g,v,trace,owner,limits,omitAssets,fused}=e.data as {seq:number;cmd:string;g:Geometry;v:View;trace?:boolean;owner:number;limits?:Range;omitAssets?:boolean;fused?:boolean}
 const entered=trace?performance.now():0
 try{
   if(cmd==='load'){
    const [project,thin]=await engines
    const br=new Uint32Array(g.geometry.buffer,g.geometry.byteOffset,g.geometry.byteLength/4),f=new Float64Array(g.geometry.buffer,g.geometry.byteOffset,g.geometry.byteLength/8)
    const a=new Uint32Array((g.count+1)*4), af=new Float32Array(a.buffer),mat=new Float32Array((g.geometry.byteLength-g.count*64)/24)
    let pos=0;const firstId=g.firstId??1
    for(let i=0;i<g.count;i++){
      const ptr=(br[i*16+12]-g.header)/8,n=br[i*16+13],brush=br[i*16+14],id=br[i*16+15]
      if(id!==firstId+i||(brush!==0&&brush!==2)||n<2||!Number.isSafeInteger(ptr)||ptr<g.count*8||ptr+n*6>f.length)
       throw Error('Native ordered stroke unsupported')
      const at=(i+1)*4;a[at]=pos;a[at+1]=n;a[at+2]=brush;af[at+3]=f[i*8+4]
      for(let j=0;j<n;j++){
       mat[pos++]=f[ptr+j*6+4]*.25;mat[pos++]=f[ptr+j*6+5]/255
      }
    }
    const useFused=fused===true
    if(useFused){
      const engine=await wasm(fusedBinary),attached=attach(engine,g)
      scene={project:attached,thin:attached,count:g.count,firstId,materials:a,owner,fused:true};
    }else scene={project:attach(project,g),thin:attach(thin,g),count:g.count,firstId,materials:a,owner,fused:false};
    if(omitAssets)self.postMessage({seq,ok:true,owner,fused:useFused})
    else self.postMessage({seq,ok:true,owner,fused:useFused,assets:{header:a.slice(),material:mat,firstId}},[mat.buffer])
    return
   }
   if(!scene||scene.owner!==owner)throw Error('Stale resident worker owner')
   const {project,thin,count,firstId,materials}=scene
   const [lo,hi]=limits??[0,count];
   if(!Number.isSafeInteger(lo)||!Number.isSafeInteger(hi)||lo<0||hi>count||lo>=hi)throw Error('Unqualified contiguous range')
   const size=hi-lo,idFrom=firstId+lo,idEnd=firstId+hi
   const pc=1_140_000,rCap=100_000,qCap=120_000,lCap=75_000,gCap=40_000
   const eAddr=thin.start,lAddr=eAddr+qCap*16,rAddr=lAddr+lCap*20,gAddr=rAddr+rCap*20

   if(scene.fused){
      const pAddr=gAddr+gCap*16,dAddr=pAddr+pc*4,mAddr=dAddr+gCap*8,sAddr=mAddr+gCap*16;
      reserve(thin.w,sAddr+gCap*16);
      const st=performance.now(),w=thin.w;
      w.xy_project_exception_frame(thin.h+lo*64,size,v.width,v.height,v.x,v.y,v.scale,eAddr,qCap,rAddr,rCap,lAddr,lCap,gAddr,gCap,pAddr,pc,dAddr,mAddr,sAddr,gCap);
      const geometry=trace?performance.now():0;
      const n=w.xy_projected_words(),groups=w.xy_groups(),slots=w.xy_slots(),qN=w.xy_quads(),rN=w.xy_ranges(),lN=w.xy_literals();
      if(w.xy_refused()||n>pc||groups>gCap||qN>qCap||rN>rCap||lN>lCap)throw RangeError('Fused exact projected tape refused');
      const u=new Uint32Array(w.memory.buffer),
        p=u.slice(pAddr/4,pAddr/4+n),desc=u.slice(dAddr/4,dAddr/4+groups*2),
        mesh=new Int32Array(w.memory.buffer,mAddr,groups*4).slice(),sg=u.slice(sAddr/4,sAddr/4+groups*4),
        r=u.slice(rAddr/4,rAddr/4+rN*5),q=u.slice(eAddr/4,eAddr/4+qN*4),l=u.slice(lAddr/4,lAddr/4+lN*5);
      // Preserve original point/slot/range custody checks on the unchanged
      // native scene, including same-owner and contiguous stroke IDs.
      let cursor=0,total=0,ranges=0;
      for(let k=0;k<groups;k++){
        if(desc[k*2]!==cursor||desc[k*2+1]!==total||sg[k*4]!==total||sg[k*4+2]!==ranges||cursor+4>n)
         throw Error('Fused descriptor invalid')
        const id=p[cursor],npoints=p[cursor+3],brush=materials[(id-firstId+1)*4+2];
        if(id<idFrom||id>=idEnd||mesh[k*4+3]!==id||mesh[k*4+2]!==brush||
           mesh[k*4]!== (p[cursor+1]|0)||mesh[k*4+1]!== (p[cursor+2]|0)||sg[k*4+1]!==npoints)
         throw Error('Fused owner or size mismatch')
        const top=ranges+sg[k*4+3];if(top>rN)throw Error('Fused range bounds');
        for(;ranges<top;ranges++)if(r[ranges*5]!==k)throw Error('Fused range owner mismatch')
        total+=npoints;cursor+=4+2*npoints
      }
      if(cursor!==n||total!==slots||ranges!==rN)throw Error('Fused full tape custody failed');
      const grouped=trace?performance.now():0,posted=performance.now();
      const tape:PoseTape={p,groups:desc,mesh,slots,sg,r,q,l,maxQuads:2*slots+qN};
      const stats=trace?{origin:performance.timeOrigin,entered,st,projected:st,described:st,geometry,grouped,posted,
        fused:true,bytes:[tape.p,tape.groups,tape.mesh,tape.sg,tape.r,tape.q,tape.l].reduce((s,b)=>s+b.byteLength,0)}:undefined
      self.postMessage({seq,ok:true,owner,limits,tape,cpu:posted-st,stats},[p.buffer,desc.buffer,mesh.buffer,sg.buffer,r.buffer,q.buffer,l.buffer])
      return
   }
   reserve(project.w,project.start+pc*4);reserve(thin.w,gAddr+gCap*16)
   const st=performance.now()
   const n=project.w.project_frame(project.h+64*lo,size,v.width,v.height,v.x,v.y,v.scale,project.start,pc)
   const projected=trace?performance.now():0
   if(n>pc)throw RangeError('Projected point tape capacity')
   const points=new Uint32Array(project.w.memory.buffer,project.start,n)
   const desc=new Uint32Array(Math.min(n/2,2*gCap)),mesh=new Int32Array(4*gCap)
   let groups=0,slots=0
   for(let i=0;i<points.length;){
     if(i+4>points.length||groups>=gCap||points[i]<idFrom||points[i]>=idEnd)throw Error('Invalid point tape')
     const n=points[i+3], t=i+4+2*n
     if(t>points.length)throw Error('Invalid section length')
     desc[groups*2]=i;desc[groups*2+1]=slots;
     mesh[groups*4]=points[i+1];mesh[groups*4+1]=points[i+2];mesh[groups*4+2]=materials[(points[i]-firstId+1)*4+2];mesh[groups*4+3]=points[i]
     slots+=n;groups++;i=t
   }
   const described=trace?performance.now():0
   thin.w.xy_exception_frame(thin.h+64*lo,size,v.width,v.height,v.x,v.y,v.scale,eAddr,qCap,rAddr,rCap,lAddr,lCap,gAddr,gCap)
   if(thin.w.xy_refused()||thin.w.xy_slots()!==slots||thin.w.xy_groups()!==groups)throw RangeError('Sparse exception generation refused')
   const geometry=trace?performance.now():0
   const qN=thin.w.xy_quads(),lN=thin.w.xy_literals(),rN=thin.w.xy_ranges()
   const params=new Uint32Array(thin.w.memory.buffer,gAddr,groups*4)
   const ranges=new Uint32Array(thin.w.memory.buffer,rAddr,rN*5)
   const sg=new Uint32Array(groups*4);let cursor=0;
   for(let g=0;g<groups;g++){
      const from=cursor;while(cursor<rN&&ranges[cursor*5]===g)cursor++;
      sg.set([params[g*4],params[g*4+1],from,cursor-from],g*4)
   }
   if(cursor!==rN)throw Error('Sparse range owner mismatch')
   const grouped=trace?performance.now():0
   const tape:PoseTape={p:points.slice(),groups:desc.slice(0,2*groups),mesh:mesh.slice(0,4*groups),slots,sg,r:ranges.slice(),q:new Uint32Array(thin.w.memory.buffer,eAddr,qN*4).slice(),l:new Uint32Array(thin.w.memory.buffer,lAddr,lN*5).slice(),maxQuads:2*slots+qN}
   const posted=performance.now()
   const stats=trace?{origin:performance.timeOrigin,entered,st,projected,described,geometry,grouped,posted,bytes:[tape.p,tape.groups,tape.mesh,tape.sg,tape.r,tape.q,tape.l].reduce((s,b)=>s+b.byteLength,0)}:undefined
   self.postMessage({seq,ok:true,owner,limits,tape,cpu:posted-st,stats},[tape.p.buffer,tape.groups.buffer,tape.mesh.buffer,sg.buffer,tape.r.buffer,tape.q.buffer,tape.l.buffer])
 }catch(e){self.postMessage({seq,ok:false,why:String(e)})}
}

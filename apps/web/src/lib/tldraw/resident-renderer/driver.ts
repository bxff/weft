import {planSource,distribute} from './balance-plan'
import sections from './assets/sections.wgsl?raw'
import thin from './assets/thin.wgsl?raw'
import derive from './assets/derive.wgsl?raw'
import masks from './assets/masks.wgsl?raw'
import math from './assets/math.wgsl?raw'
import sparse from './assets/sparse.wgsl?raw'
import bins from './assets/bins.wgsl?raw'
import compose from './assets/compose.wgsl?raw'
import directGuarded from './assets/direct-guarded.wgsl?raw'
import dominancePencil from './assets/guarded-pencil-dominance.wgsl?raw'
import dominanceSolid from './assets/guarded-solid-dominance.wgsl?raw'
import directCompose from './assets/direct-compose.wgsl?raw'
import directSeal from './assets/direct-seal.wgsl?raw'
import directRoute from './assets/direct-route.wgsl?raw'
import directSolid from './assets/direct-solid.wgsl?raw'
import directPrefix from './assets/direct-prefix.wgsl?raw'
import directIndirect from './assets/direct-indirect.wgsl?raw'
const directCounts = `
@group(0) @binding(0) var<storage,read> original:array<u32>;
@group(0) @binding(1) var<storage,read_write> stage:array<u32>;
@compute @workgroup_size(1) fn init_direct(){
  stage[7]=select(original[0],0u,original[1]!=0u);
  if(original[1]!=0u){stage[6]=1u;}
}
@compute @workgroup_size(1) fn seal_stream(){
  if(stage[1]!=0u||stage[3]!=0u||stage[5]!=0u||stage[6]!=0u){stage[0]=0u;}
}
`
import { triStride, flagOnly } from './assets/gpu-layout'
import type { Geometry, PoseTape, View } from './producer.worker'

const summary=()=>({
 loads:0,attempts:0,built:0,shown:0,rejected:0,why:{},measure:[],bytesMax:0
 })

const kernel=`
struct Stat {count:u32,err:u32};
@group(0) @binding(0) var<storage,read> stat:Stat;
@group(0) @binding(1) var<storage,read_write> q:array<u32>;
@group(0) @binding(2) var<storage,read_write> d:array<u32>;
@compute @workgroup_size(1)
fn counts(){
 q[0]=select(min(q[0],stat.count),0u,stat.err!=0u);
 d[0]=q[0];
}
`
const BYTES_LIMIT=320*1024*1024
const texSize=(w:number,h:number)=>w*h*4

function geometryParts(g:Geometry,n:number):Geometry[]{
 if(n===1)return [g]
 const h=new Uint32Array(g.geometry.buffer,g.geometry.byteOffset,g.geometry.byteLength/4)
 return Array.from({length:n},(_,i)=>{
   const lo=Math.floor(i*g.count/n),hi=Math.floor((i+1)*g.count/n),count=hi-lo
   const a=h[lo*16+12]-g.header,b=hi===g.count?g.geometry.byteLength:h[hi*16+12]-g.header
   const w=new Uint8Array(count*64+b-a),dest=new Uint32Array(w.buffer)
   w.set(g.geometry.subarray(lo*64,hi*64));w.set(g.geometry.subarray(a,b),count*64)
   for(let j=0;j<count;j++)dest[j*16+12]=count*64+dest[j*16+12]-g.header-a
   return {...g,header:0,count,firstId:lo+1,geometry:w}
 })
}
function joinAssets(parts:any[]){
 if(parts.length===1)return parts[0]
 const h=new Uint32Array(parts.reduce((n,a)=>n+(a.header.length-4),4)),m=new Float32Array(parts.reduce((n,a)=>n+a.material.length,0))
 let pos=0,x=4
 for(const a of parts){
    h.set(a.header.subarray(4),x);m.set(a.material,pos)
    for(let i=4;i<a.header.length;i+=4)h[x+i-4]+=pos
    x+=a.header.length-4;pos+=a.material.length
 }
 return {header:h,material:m}
}
function joinTapes(tapes:PoseTape[]):PoseTape{
 if(tapes.length===1)return tapes[0]
 const total=(k:keyof PoseTape)=>tapes.reduce((v,t)=>v+(t[k] as Uint32Array).length,0)
 const out:PoseTape={p:new Uint32Array(total('p')),groups:new Uint32Array(total('groups')),mesh:new Int32Array(total('mesh')),sg:new Uint32Array(total('sg')),
  slots:0,r:new Uint32Array(total('r')),q:new Uint32Array(total('q')),l:new Uint32Array(total('l')),maxQuads:0}
 let p=0,g=0,range=0,q=0,l=0,slots=0
 for(const a of tapes){
   out.p.set(a.p,p);out.groups.set(a.groups,2*g);out.mesh.set(a.mesh,4*g);out.sg.set(a.sg,4*g)
   for(let i=0;i<a.groups.length;i+=2){out.groups[2*g+i]+=p;out.groups[2*g+i+1]+=slots}
   for(let i=0;i<a.sg.length;i+=4){out.sg[4*g+i]+=slots;out.sg[4*g+i+2]+=range}
   out.r.set(a.r,5*range)
   for(let i=0;i<a.r.length;i+=5){const j=5*range+i;out.r[j]+=g;out.r[j+1]+=slots;out.r[j+3]+=q}
   out.q.set(a.q,4*q)
   const ref=(word:number)=>((word&0xc0000000)|((word&0x3fffffff)+((word>>>31)?l:2*slots)))>>>0
   for(let i=0;i<a.q.length;i+=4){const j=4*q+i;out.q[j]=ref(out.q[j]);out.q[j+1]=ref(out.q[j+1]);out.q[j+3]+=g}
   out.l.set(a.l,5*l)
   for(let i=0;i<a.l.length;i+=5)out.l[5*l+i]=ref(out.l[5*l+i])
   p+=a.p.length;g+=a.groups.length/2;range+=a.r.length/5;q+=a.q.length/4;l+=a.l.length/5;slots+=a.slots;out.maxQuads+=a.maxQuads
 }
 out.slots=slots;return out
}
export function startResident(onLost:()=>void){
 const benchmark=import.meta.env.MODE==='benchmark'&&location.hostname==='127.0.0.1'
 const probe=(name:string)=>benchmark&&(window as any)[name]===true
 const metrics=summary() as any
 const flags=()=>benchmark?((window as any).__residentGPU??=metrics):metrics
 function refusal(why:string){const f=flags();f.rejected++;f.why[why]=(f.why[why]??0)+1}
 const lanes=benchmark?Math.max(1,Math.min(3,Number((window as any).__weftResidentLanes)||1)):2
 const maxPending=!benchmark||probe('__weftResidentTwo')?2:1
 const directMode=benchmark?(window as any).__weftResidentDirect:'guarded'
 const useDirect=directMode==='guarded'
 const dominance=useDirect&&(!benchmark||probe('__weftDominanceMath'))
 const traceTransport=probe('__weftTraceTransport')
 const fused=!benchmark||probe('__weftFusedProducer')
 const weighted=!benchmark||probe('__weftWeightedLanes')
 const benchNoPrefetch=!benchmark||probe('__weftNoPrefetch')
 const transportRows:any[]=[]
 if(traceTransport)(window as any).__weftWorkerTransport=transportRows
 const requestPreferred=!benchmark||probe('__weftNativeBgra')
 const bitmapMode=probe('__weftResidentBitmap')
 const configured=new WeakSet<object>()
 let stopped=false,testRefuse=false,gpu:any,active:any,qid=0
 const workers=Array.from({length:lanes},()=>new Worker(new URL('./producer.worker.ts',import.meta.url),{type:'module'}))
 let resolveWorker=new Map<number, (v:any)=>void>()
 const run=(cmd:string,args:Record<string,unknown>,transfer:Transferable[]=[],lane=0)=>new Promise<any>((done)=>{
  if(stopped){done({ok:false,why:'disposed'});return}
  const seq=++qid;resolveWorker.set(seq,done);
  const trace=traceTransport&&cmd==='pose';
  if(trace){
    const sent=performance.now(),fn=resolveWorker.get(seq)!;
    resolveWorker.set(seq,(v:any)=>fn({...v,hostTiming:{seq,lane,sent,received:performance.now()}}));
  }
  workers[lane].postMessage({seq,cmd,...args,trace},transfer);
 })
 for(const worker of workers){
 worker.onmessage=(e)=>{const f=resolveWorker.get(e.data.seq);resolveWorker.delete(e.data.seq);f?.(e.data)}
 worker.onerror=(e)=>{for(const f of resolveWorker.values())f({ok:false,why:String(e.message)});resolveWorker.clear()}
 }
 const ready=(async()=>{
  const adapter=await (navigator as any).gpu?.requestAdapter({powerPreference:'high-performance'})
  if(!adapter||adapter.info?.vendor!=='apple'||!adapter.info?.architecture?.startsWith('metal'))throw Error('Exact resident rendering requires a qualified Apple Metal adapter')
  const timing=probe('__weftResidentGpuTiming')&&adapter.features.has('timestamp-query')
  const bgra=requestPreferred&&(navigator as any).gpu.getPreferredCanvasFormat()==='bgra8unorm'&&adapter.features.has('bgra8unorm-storage')
  const canvasFormat=bgra?'bgra8unorm':'rgba8unorm'
  const dev=await adapter.requestDevice({requiredFeatures:[...(timing?['timestamp-query']:[]),...(bgra?['bgra8unorm-storage']:[])]})
  flags().canvasFormat=canvasFormat
  flags().canvasFormatRequested=requestPreferred
  // Each shader still reads/writes logical RGBA; WebGPU's storage format
  // handles native channel byte ordering. Pixel reference checks mandatory.
  const perCanvas=(source:string)=>source.replace('texture_storage_2d<rgba8unorm,write>','texture_storage_2d<'+canvasFormat+',write>')
  if(stopped){dev.destroy();throw Error('disposed')}
  gpu=dev
  void dev.lost.then(()=>{const early=stopped;stopped=true;for(const fn of resolveWorker.values())fn({ok:false,why:'device lost'});resolveWorker.clear();if(!early)onLost()})
  const make=async(src:string,entryPoint:string,layout:any='auto')=>{
   const module=dev.createShaderModule({code:src}),err=(await module.getCompilationInfo()).messages.filter((m:any)=>m.type==='error')
   if(err.length)throw Error(entryPoint+': '+err[0].message)
   return dev.createComputePipelineAsync({layout,compute:{module,entryPoint}})
  }
  const sparseLayout=dev.createBindGroupLayout({entries:Array.from({length:9},(_,binding)=>({binding,visibility:4,buffer:{type:binding===8?'uniform':binding<4?'read-only-storage':'storage'}}))})
  const binLayout=dev.createBindGroupLayout({entries:Array.from({length:8},(_,binding)=>({binding,visibility:4,buffer:{type:binding<2?'read-only-storage':'storage'}}))})
  const sp=dev.createPipelineLayout({bindGroupLayouts:[sparseLayout]}),bp=dev.createPipelineLayout({bindGroupLayouts:[binLayout]})
  const projects=await Promise.all([
   make(math+sections,'sections'),make(math+thin,'clip_quad'),make(math+derive,'derive_stage'),
   make(math+masks,'mask_stage'),make(math+masks,'derive_groups'),make(perCanvas(compose),'compose'),make(kernel,'counts'),
   ...['count_recipes','prefix_groups','prefix_blocks','fill_recipes'].map(n=>make(math+sparse,n,sp)),
   ...['count_bins','reserve_bins','fill_bins','sort_bins'].map(n=>make(bins,n,bp))
  ])
  // Core WGSL allows unfused implementation. Prove an explicit GPU
  // runtime witness on the only admitted Apple/Metal benchmark path;
  // do not select even this scoped guarded build if it fails.
  async function admitsFma(){
   const inputs=Uint32Array.of(0x3f800001,0x3f7ffffe,0xbf7fffff,0x3fc00001,0x3e000003,0x43004d2f,0x3f800001,0x3f800003,0x4e000000,0x3fe3e2af,0x3fd6b44f,0x47000000)
   const expected=Uint32Array.of(0x337ffffc,0x43007d2f,0x4e000000,0x470002fc)
   const ins=dev.createBuffer({size:inputs.byteLength,usage:128|8}),outs=dev.createBuffer({size:expected.byteLength,usage:128|4}),match=dev.createBuffer({size:expected.byteLength,usage:1|8});
   try{
    dev.queue.writeBuffer(ins,0,inputs)
    const math=dominance?dominancePencil:directGuarded
    const source=math.slice(0,math.indexOf('struct Vertex'))+`

     @group(0) @binding(0) var<storage,read> w:array<u32>;
     @group(0) @binding(1) var<storage,read_write> a:array<u32>;
     @compute @workgroup_size(1) fn witness(@builtin(global_invocation_id) i:vec3<u32>){
       let q=i.x*3u; a[i.x]=bitcast<u32>(native_mad(bitcast<f32>(w[q]),bitcast<f32>(w[q+1u]),bitcast<f32>(w[q+2u])));
     }`
    const test=await make(source,'witness'),bg=dev.createBindGroup({layout:test.getBindGroupLayout(0),
      entries:[{binding:0,resource:{buffer:ins}},{binding:1,resource:{buffer:outs}}]})
    const e=dev.createCommandEncoder(),cp=e.beginComputePass();cp.setPipeline(test);cp.setBindGroup(0,bg);cp.dispatchWorkgroups(expected.length);cp.end()
    e.copyBufferToBuffer(outs,0,match,0,expected.byteLength);dev.queue.submit([e.finish()]);await match.mapAsync(1)
    const valid=new Uint32Array(match.getMappedRange()).every((v,i)=>v===expected[i]);match.unmap();return valid
   }catch{return false}finally{ins.destroy();outs.destroy();match.destroy()}
  }
  const fmaCapable=useDirect&&await admitsFma()
  flags().directRequested=directMode??'off'
  flags().arithmetic=dominance&&fmaCapable?'dominance-guarded-v1':dominance?'rejected-witness':'prior';
  flags().directCapability=!useDirect?'off':fmaCapable?'witness pass':'witness fail: exact renderer'
  if(!benchmark&&!fmaCapable)throw Error('Exact guarded arithmetic witness refused')
  const direct=fmaCapable?await Promise.all([
   make(directCounts,'init_direct'),make(directRoute,'groups_count'),make(directPrefix,'tile_prefix'),
   make(directRoute,'groups_fill'),make(directIndirect,'brush_dispatch'),
   make(dominance?dominancePencil:directGuarded,'stream_tile'),make(dominance?dominanceSolid:directSolid,'stream_tile'),
   make(directCounts,'seal_stream'),make(directSeal,'seal_direct'),make(perCanvas(directCompose),'compose')
  ]):null
  return {dev,projects,sparseLayout,binLayout,timing,direct,canvasFormat}
 })()
 void ready.catch(()=>{
    if(benchmark||stopped)return
    stopped=true
    for(const worker of workers)worker.terminate()
    for(const fn of resolveWorker.values())fn({ok:false,why:'adapter not qualified'})
    resolveWorker.clear()
    gpu?.destroy()
 })
 function release(){
  if(!active)return
  for(const b of active.retired??[])b.destroy()
  for(const b of active.buffers.values())b.destroy()
  for(const off of active.offscreen??[])off?.getContext('webgpu')?.unconfigure?.()
  active.image?.destroy(); active.grain?.destroy();active=null
 }
 let gen=0
 async function load(g:Geometry){
  const owner=++gen, {dev}=await ready
  const plan=weighted&&g.geometry.byteLength*lanes*2<=64*1024*1024?planSource(g.geometry,g.count):undefined
  const parts=plan?Array.from({length:lanes},()=>({...g,geometry:g.geometry.slice()})):geometryParts(g,lanes)
  const all=await Promise.all(parts.map((v,i)=>run('load',{owner,fused,omitAssets:!!plan&&i>0,g:{...v,palette:null,paper:null}},[v.geometry.buffer],i)))
  const failure=all.find(r=>!r.ok)
  if(failure||stopped||owner!==gen||all.some(item=>item.owner!==owner||item.fused!==fused))throw Error(failure?.why??'Superseded resident scene')
  const assets=plan?all[0].assets:joinAssets(all.map(r=>r.assets))
  release();active={owner,plan,buffers:new Map<string,any>(),retired:[],offscreen:[],live:0}
  const a=active
  function immutable(k:string,data:ArrayBufferView){
   const b=dev.createBuffer({size:Math.max(16,data.byteLength),usage:128|8|(k==='palette'&&useDirect?4:0)});
   if(data.byteLength)dev.queue.writeBuffer(b,0,data)
   a.buffers.set(k,b);a.live+=Math.max(16,data.byteLength)
  }
  immutable('header',assets.header);immutable('material',assets.material)
  immutable('paper',g.paper);immutable('palette',g.palette)
  a.grain=dev.createTexture({size:[1,1],format:'r32uint',usage:4});
  flags().loads++;flags().fusedProducer=fused;flags().balance=plan?'pose-weighted':'stroke-count'
  return owner
 }
 function pose(v:View){
    const began=traceTransport?performance.now():0
    const a=active,owner=a?.owner;
    const parts=a?.plan?distribute(a.plan,lanes,v):undefined;
    const planned=traceTransport?performance.now():0;
    return Promise.all(workers.map((_,i)=>run('pose',{v,owner,limits:parts?.[i]},[],i))).then(arr=>{
       if(a!==active||arr.some((z,i)=>z.ok&&(z.owner!==owner||(parts&&
           (z.limits?.[0]!==parts[i][0]||z.limits?.[1]!==parts[i][1])))))return {ok:false,why:'Obsolete worker generation/range'};
       const fail=arr.find(a=>!a.ok);if(fail)return fail
       const start=performance.now();
       try{
         const tape=joinTapes(arr.map(r=>r.tape)),done=performance.now();
         return {ok:true,cpu:Math.max(...arr.map(a=>a.cpu)),tape,merge:done-start,trace:traceTransport?{
           began,planned,parts,joinStart:start,joined:done,lanes:arr.map(a=>({...a.hostTiming,worker:a.stats}))}:undefined};
       }
       catch(e){return {ok:false,why:String(e)}}
    })
 }
 let held:{key:string;done:boolean;p:Promise<any>}|undefined
 const key=(v:View,owner:number)=>[owner,v.width,v.height,v.x,v.y,v.scale].join('/')
 function prefetch(v:View,owner:number,actual=false){
    if(benchNoPrefetch&&!actual)return
    if(stopped||!active||active.owner!==owner)return
    const k=key(v,owner)
    if(held&&(!held.done||held.key===k))return
    const item={key:k,done:false,p:pose(v)}
    held=item;void item.p.then(()=>{item.done=true})
 }
 async function take(v:View,owner:number){
    const k=key(v,owner)
    if(held?.key!==k&&held&&!held.done)await held.p
    prefetch(v,owner,true)
    const item=held
    if(!item||item.key!==k)throw Error('Exact prefetch not available')
    const source=await item.p
    if(held===item)held=undefined
    return source
 }
 let busy=0
 async function prepare(view:View,owner:number,canvas:HTMLCanvasElement,slot:number,onEnqueued?:()=>void){
  const a=active,f=flags()
  if(testRefuse){testRefuse=false;refusal('Synthetic unsupported input');return null}
  if(!a||a.owner!==owner||stopped||busy>=maxPending)return null
  f.attempts++; const begin=performance.now();busy++
  let scope=false
  try{
   if(view.width*view.height>4_200_000||view.width<64||view.height<64||!Number.isFinite(view.scale)||view.scale<=0||view.scale>2.1||
      Math.max(Math.abs(view.x),Math.abs(view.y))>65536)throw Error('Viewport not admitted')
   const {dev,projects,sparseLayout,binLayout,timing,direct,canvasFormat}=await ready
   const gpuReadyAt=traceTransport?performance.now():0
   const heldKind=!held?'none':held.key===key(view,owner)?(held.done?'same-ready':'same-pending'):(held.done?'other-ready':'other-pending')
   const msg=await (maxPending===1?take(view,owner):pose(view));const prepared=performance.now()
   if(stopped||a!==active||!msg.ok)throw Error(msg.why??'Superseded pose')
   const t=msg.tape as PoseTape,g=t.groups.length/2;
   if(!g||g>40000||t.maxQuads>690000||t.slots>300000)throw Error('Graph capacity refused')
   const [sect,clip,der,mask,indP,render,countP]=projects,sp=projects.slice(7,11),bp=projects.slice(11,15)
   const cols=Math.ceil(view.width/16),cell=cols*view.height
   const seeds=775000,triCap=t.maxQuads*2+8192,maskCap=550000,maxRefs=2*maskCap
   const U=128|8|4 // storage, copy to, copy from
   const buffer=(k:string,size:number,usage=U)=>{
    size=Math.max(16,(size+3)&~3)
    let b=a.buffers.get(k);if(b&&b.size>=size)return b
    const deferred=b&&busy>1;
    if(a.live+(size-(deferred?0:b?.size??0))>BYTES_LIMIT)throw Error('Total GPU scratch cap')
    if(size>dev.limits.maxBufferSize||((usage&128)!==0&&size>dev.limits.maxStorageBufferBindingSize))throw Error('GPU buffer limit')
    if(b){if(deferred)a.retired.push(b);else b.destroy()}
    a.live+=size-(deferred?0:b?.size??0)
    b=dev.createBuffer({size,usage});a.buffers.set(k,b);return b
   }
   function put(k:string,tape:ArrayBufferView,usage=U){
    const b=buffer(k,tape.byteLength,usage)
    if(tape.byteLength)dev.queue.writeBuffer(b,0,tape)
    return b
   }
   dev.pushErrorScope('validation');scope=true
   const back=bitmapMode?(a.offscreen[slot]??=new OffscreenCanvas(view.width,view.height)):canvas
   const paintContext=back.getContext('webgpu') as any
   if(!paintContext)throw Error('No exact canvas context')
   if(back.width!==view.width||back.height!==view.height||!configured.has(back)){
      back.width=view.width;back.height=view.height
      paintContext.configure({device:dev,format:canvasFormat,alphaMode:'premultiplied',usage:16|8|1})
      configured.add(back)
   }
   // Compute straight into the hidden candidate. No visible content is altered
   // until the complete native graph and meter readback both succeed.
   const image=paintContext.getCurrentTexture()
   const sec=buffer('sections-output',t.slots*100),recipe=buffer('recipe-output',t.maxQuads*16),tri=direct?null:buffer('tri-output',triCap*triStride),
    book=direct?null:buffer('book',t.maxQuads*8),seed=direct?null:buffer('seed',seeds*116),coverage=buffer('coverage',maskCap*44)
   const args=put('sect-args',new Uint32Array([g,new Uint32Array(Float32Array.of(view.scale).buffer)[0]]))
   const qargs=put('clip-args',Uint32Array.of(t.maxQuads,view.width,view.height,triCap))
   const dargs=put('derive-args',Uint32Array.of(t.maxQuads,view.width,view.height,view.x,view.y,maskCap))
   const bargs=put('bins-args',Uint32Array.of(maskCap,cols,view.width,view.height,maxRefs,128))
   const rgbaArgs=put('rgba-args',Uint32Array.of(view.width,view.height,cols,0),64|8)
   const sargs=put('sparse-args',Uint32Array.of(g,t.slots,t.maxQuads,t.q.length/4),64|8)
   const reject=buffer('rejection',4),sCount=buffer('sparse-meter',8),qMeter=buffer('clip-meter',8),dMeter=buffer('derive-meter',16),binMeter=buffer('bins-meter',16),rMeter=buffer('rgba-meter',4)
   const count=buffer('count',cell*4),offset=buffer('offsets',cell*4),liveBins=buffer('live-bins',cell*4),refs=buffer('refs',maxRefs*4)
   const indirect=buffer('indirect',12,128|256|8)
   const names=['points','groups','context','sparse-groups','sparse-ranges','sparse-exceptions','sparse-literals']
   const slices:ArrayBufferView[]=[t.p,t.groups,t.mesh,t.sg,t.r,t.q,t.l]
   let uploaded:any[]
   if(probe('__weftResidentPacket')){
     // Preserve each shader's original array, but serialize one immutable
     // alignment-safe writeBuffer per pose rather than seven queues.
     let size=0;const a=dev.limits.minStorageBufferOffsetAlignment
     const spans=slices.map(x=>{const off=Math.ceil(size/a)*a,n=Math.max(16,x.byteLength);size=off+n;return {offset:off,size:n}})
     if(size>8*1024*1024)throw Error('Pose packet ingress cap')
     const bytes=new Uint8Array(size)
     for(let j=0;j<slices.length;j++){const x=slices[j];bytes.set(new Uint8Array(x.buffer,x.byteOffset,x.byteLength),spans[j].offset)}
     const packet=put('aligned-pose-packet',bytes)
     uploaded=spans.map(r=>({__range:true,buffer:packet,...r}))
   }else uploaded=slices.map((x,i)=>put(names[i],x))
   const [p,groups,ctx,sg,range,except,lit]=uploaded,pref=buffer('sparse-prefix',g*4),blocks=buffer('sparse-blocks',Math.ceil(g/256)*4)
   const header=a.buffers.get('header'),material=a.buffers.get('material'),paper=a.buffers.get('paper'),pal=a.buffers.get('palette')
   const paperBytes=pal.size,penBytes=view.width*view.height*4
   const d=direct?{
     cfg:put('direct-config',Uint32Array.of(t.maxQuads,view.width,view.height,triCap,view.x,view.y,seeds,maskCap),64|8),
     meter:buffer('direct-meter',32),owner:buffer('direct-owner',(321+t.maxQuads)*4),
     groups:buffer('direct-groups',16*g),dispatch:buffer('direct-dispatch',24,128|256|8),
     pen:buffer('direct-pen',penBytes+paperBytes+4)
   }:null
   // Because GPU buffers may be reused at a later smaller viewport, reserve
   // the actual shader arrayLength-sized pen slot to test/seal its last word.
   const penSealAt=d?d.pen.size-4:0
   const baseRead=d?96:56
   const read=buffer('meter-read-'+slot,baseRead+(timing?16:0),1|8)
   const bind=(layout:any,resources:any[])=>dev.createBindGroup({layout,entries:resources.map((b,binding)=>({binding,resource:b.__range?{buffer:b.buffer,size:b.size,offset:b.offset}:{buffer:b}}))})
   const auto=(p:any,b:any[])=>bind(p.getBindGroupLayout(0),b)
   const e=dev.createCommandEncoder()
   for(const b of [reject,sCount,qMeter,dMeter,binMeter,rMeter,count,offset,...(flagOnly?[]:[sec])])e.clearBuffer(b)
   if(d){
     e.clearBuffer(d.meter);e.clearBuffer(d.owner,0,321*4);e.clearBuffer(d.pen,0,penBytes)
     // Do not recycle an old acceptance word. Both shader and receipt check
     // this sentinel only after all raster/blend ownership votes are available.
     e.clearBuffer(d.pen,penSealAt,4)
     e.copyBufferToBuffer(pal,0,d.pen,penBytes,paperBytes)
   }
   const qs=timing?dev.createQuerySet({type:'timestamp',count:2}):null
   const pass=e.beginComputePass(qs?{timestampWrites:{querySet:qs,beginningOfPassWriteIndex:0,endOfPassWriteIndex:1}}:{})
   const dispatch=(p:any,b:any,n:number)=>{pass.setPipeline(p);pass.setBindGroup(0,b);pass.dispatchWorkgroups(n)}
   dispatch(sect,auto(sect,[material,header,p,groups,sec,args,reject]),Math.ceil(g/64))
   const spBind=bind(sparseLayout,[sec,sg,range,except,pref,blocks,recipe,sCount,sargs])
   for(let i=0;i<4;i++)dispatch(sp[i],spBind,[Math.ceil(g/64),Math.ceil(g/256),1,Math.ceil(g/64)][i])
   const at=(p:any,values:any[],slots:number[])=>dev.createBindGroup({layout:p.getBindGroupLayout(0),entries:slots.map(binding=>{
      const v=values[binding];return {binding,resource:v.__range?{buffer:v.buffer,size:v.size,offset:v.offset}:{buffer:v}}
   })})
   let color=render
   if(d&&direct){
      const [init,route,prefix,fill,ids,pen,solid,clean,seal,draw]=direct
      dispatch(init,auto(init,[sCount,d.meter]),1)
      const routing=[pref,blocks,ctx,sargs,d.meter,d.owner,d.groups]
      dispatch(route,at(route,routing,[0,1,2,3,4,5,6]),Math.ceil(g/64))
      dispatch(prefix,at(prefix,[null,null,null,null,null,null,null,d.meter,d.owner],[7,8]),1)
      dispatch(fill,at(fill,routing,[3,4,5,6]),Math.ceil(g/64))
      dispatch(ids,auto(ids,[d.owner,d.dispatch]),1)
      const forTool=(out:any)=>[sec,lit,recipe,ctx,out,d.cfg,paper,d.meter,d.owner]
      pass.setPipeline(pen);pass.setBindGroup(0,auto(pen,forTool(d.pen)));pass.dispatchWorkgroupsIndirect(d.dispatch,0)
      pass.setPipeline(solid);pass.setBindGroup(0,auto(solid,forTool(coverage)));pass.dispatchWorkgroupsIndirect(d.dispatch,12)
      dispatch(clean,at(clean,[null,d.meter],[1]),1)
      color=draw
   }else{
   dispatch(countP,auto(countP,[sCount,qargs,dargs]),1)
   dispatch(clip,auto(clip,[sec,lit,recipe,ctx,tri,qargs,book,qMeter]),Math.ceil(t.maxQuads/64))
   dispatch(der,auto(der,[tri,book,recipe,ctx,seed,dargs,dMeter]),Math.ceil(t.maxQuads/64))
   dispatch(indP,dev.createBindGroup({layout:indP.getBindGroupLayout(0),entries:[[0,seed],[3,dMeter],[4,indirect]].map(([binding,buffer])=>({binding,resource:{buffer}}))}),1)
   pass.setPipeline(mask);pass.setBindGroup(0,auto(mask,[seed,coverage,paper,dMeter]));pass.dispatchWorkgroupsIndirect(indirect,0)
   }
   const b=bind(binLayout,[coverage,bargs,count,offset,liveBins,refs,binMeter,d?.meter??dMeter])
   for(let i=0;i<4;i++)dispatch(bp[i],b,Math.ceil((i%2===0?maskCap:cell)/64))
   if(d&&direct)dispatch(direct[8],auto(direct[8],[d.meter,binMeter,d.pen]),1)
   const rgba=dev.createBindGroup({layout:color.getBindGroupLayout(0),entries:[
    ...[coverage,count,offset,refs,pal].map((buffer,binding)=>({binding,resource:{buffer}})),
    {binding:5,resource:a.grain.createView()},{binding:6,resource:image.createView()},
    {binding:7,resource:{buffer:rgbaArgs}},{binding:8,resource:{buffer:rMeter}},...(d?[{binding:9,resource:{buffer:d.pen}}]:[]),
   ]})
   pass.setPipeline(color);pass.setBindGroup(0,rgba);pass.dispatchWorkgroups(Math.ceil(view.width/16),Math.ceil(view.height/4))
   pass.end()
   let offsetRead=0
   for(const [b,size] of [[reject,4],[sCount,8],[qMeter,8],[dMeter,16],[binMeter,16],[rMeter,4]]){
     e.copyBufferToBuffer(b,0,read,offsetRead,size);offsetRead+=size
   }
   if(d){
     e.copyBufferToBuffer(d.meter,0,read,56,32);
     e.copyBufferToBuffer(d.pen,penSealAt,read,88,4)
   }
   if(qs){
      const written=buffer('timestamp-'+slot,256,512|4)
      e.resolveQuerySet(qs,0,2,written,0);e.copyBufferToBuffer(written,0,read,baseRead,16)
   }
   const pane=(window as any).__weftDawnTracePane
   const stamp=probe('__weftDawnTrace')&&(pane===0||pane===1)?'weft.dawn.'+pane+'.'+f.attempts:''
   const commands=e.finish();
   if(stamp)performance.mark(stamp+'.submitBegin')
   dev.queue.submit([commands])
   if(stamp)performance.mark(stamp+'.submitEnd')
   qs?.destroy()
   const enqueued=performance.now()
   const validation=dev.popErrorScope();scope=false
   // Ask for fault validation and the same pose's counter readback together.
   // Neither the hidden target nor the application camera may present until both complete.
   const receiptProbe=probe('__weftResidentReceiptProbe')&&traceTransport
   let validated=0,mapReady=0;
   const mapping=read.mapAsync(1);
   // This is a launch edge only, not an acceptance: still return only after
   // actual same-generation validated map and full native receipt below.
   if(onEnqueued)queueMicrotask(onEnqueued);
   const [error]=await (receiptProbe?Promise.all([
      validation.then((result:any)=>{validated=performance.now();return result}),
      mapping.then(()=>{mapReady=performance.now();if(stamp)performance.mark(stamp+'.map');})
   ]):Promise.all([validation,mapping]))
   const mapped=read.getMappedRange(),x=[...new Uint32Array(mapped,0,14)]
   const gpuMs=timing?Number(new BigUint64Array(mapped,baseRead,2)[1]-new BigUint64Array(mapped,baseRead,2)[0])/1e6:null
   const votes=d?[...new Uint32Array(mapped,56,9)]:null
   read.unmap()
   if(error)throw Error(String(error.message))
   const done=performance.now()
   if(stopped||a!==active)throw Error('Stale resident scene')
   if(x[0]||!x[1]||x[1]>t.maxQuads||x[2]||x[4]||x[6]||x[8]||x[11]||x[12]||x[13])throw Error('Exact meters refused: '+[0,2,4,6,8,11,12,13].map(i=>x[i]).join('/'))
   if(votes&&(votes[1]||votes[3]||votes[5]||votes[6]||votes[7]!==x[1]||votes[8]!==1))throw Error('Direct native whole-pose refused '+votes.join('/'))
   if(d)f.directMode=directMode
   f.built++;f.bytesMax=Math.max(f.bytesMax,a.live+texSize(view.width,view.height))
   if(traceTransport&&transportRows.length<1400&&msg.trace)transportRows.push({
      origin:performance.timeOrigin, owner, slot, view:[view.width,view.height,view.x,view.y,view.scale],
      kind:heldKind, begin, gpuReadyAt, prepared, enqueued, done, path:directMode??'off',
      validated:receiptProbe?validated:null,mapReady:receiptProbe?mapReady:null,gpuActiveMs:gpuMs, ...msg.trace
   })
   if(benchmark&&f.measure.length<1400)f.measure.push({worker:msg.cpu,merge:msg.merge,gpuMs,transport:prepared-begin,submit:enqueued-prepared,completion:done-enqueued})
   return {directMode:d?directMode:null,arithmetic:d?flags().arithmetic:null,show(front?:HTMLCanvasElement){
      if(stopped||a!==active)return false
      if(bitmapMode){
         if(!front||!('transferToImageBitmap' in back))return false
         const c=front.getContext('bitmaprenderer')
         if(!c)return false
         let bitmap:ImageBitmap|undefined
         try{
            bitmap=(back as OffscreenCanvas).transferToImageBitmap()
            if(bitmap.width!==view.width||bitmap.height!==view.height)throw Error('Exact bitmap size changed')
            if(front.width!==view.width)front.width=view.width
            if(front.height!==view.height)front.height=view.height
            c.transferFromImageBitmap(bitmap);bitmap=undefined
         }catch(err){bitmap?.close();refusal('Exact bitmap adoption refused: '+String(err));return false}
      }
      f.shown++;return true
   }}
  }catch(e){if(scope&&gpu){try{await gpu.popErrorScope()}catch{}}refusal(String(e).replace(/^Error: /,''));return null}
  finally{busy--;if(!busy&&a===active){for(const b of a.retired){a.live-=b.size;b.destroy()}a.retired.length=0}}
 }
 return {load,prepare,prefetch,injectForProof(kind:'unsupported'|'loss'){
   if(kind==='loss')gpu?.destroy();else testRefuse=true
 },dispose(){stopped=true;gen++;release();for(const w of workers)w.terminate();for(const f of resolveWorker.values())f({ok:false,why:'disposed'});resolveWorker.clear();gpu?.destroy()}}
}

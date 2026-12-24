// Each worker owns its WASM heap. No cross-origin isolation or SharedArrayBuffer needed.
import binary from './tight-band.wasm?url&inline'
type API={memory:WebAssembly.Memory;heap():number;event_band:(...args:number[])=>number}
const m=new WebAssembly.Module(Uint8Array.from(atob(binary.slice(binary.indexOf(',')+1)),c=>c.charCodeAt(0)))
export function makeLane(){
const w=new WebAssembly.Instance(m,{env:{sin:Math.sin,cos:Math.cos,atan2:Math.atan2}}).exports as API
let cap=16384,header=0,count=0,first=0
function reserve(end:number){if(end>40*1024*1024)throw Error('Command worker memory cap');if(end>w.memory.buffer.byteLength)w.memory.grow(Math.ceil((end-w.memory.buffer.byteLength)/65536))}
 return {
   load(d:any){count=d.count;header=Math.ceil(w.heap()/8)*8;first=header+d.geometry.byteLength
     const delta=header-d.header
     reserve(first);new Uint8Array(w.memory.buffer,header,d.geometry.byteLength).set(new Uint8Array(d.geometry))
     if(delta){
         const packed=new Uint32Array(w.memory.buffer);
         for(let i=0;i<count;i++)packed[header/4+i*16+12]+=delta;
     }},
   run(d:any){
   const {width,height,lo,hi,x,y,scale}=d,total=Math.ceil(width/16)*(hi-lo),tail=first+4*total,pool=Math.ceil((tail+4*total)/16)*16
   function capture(){reserve(pool+(cap+1024)*16);return w.event_band(header,count,width,height,x,y,scale,first,tail,pool,cap,lo,hi)}
   let used=capture();while(used>cap){if(used>=(1<<20))throw Error("Tight commands exceed GPU index range");cap=2**Math.ceil(Math.log2(used));used=capture()}

     const rows=Math.ceil((used+1)/1024)
     return {heads:new Uint32Array(w.memory.buffer,first,(tail-first)/4),commands:new Uint32Array(w.memory.buffer,pool,rows*4096),lo,hi,rows}
   }
 }}

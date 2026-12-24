import { fairCommandLanes } from './fair-command-lanes'
import type {NativeCamera} from '@weft/rm-ink/paper-pro'
export type Band={lo:number;hi:number;heads:Uint32Array;commands:Uint32Array;rows:number}
export function commandBands(){
 const fairness=fairCommandLanes()
 const metrics={ready:false,isolated:globalThis.crossOriginIsolated, hw:navigator.hardwareConcurrency,loaded:0,prepared:0,finished:0,timeout:0,failed:"",notReady:0,stage:[] as number[], quota:6,peers:0,waits:[] as number[], elapsed:[] as number[]}
 if(import.meta.env.MODE==="benchmark")(globalThis as any).__bands=metrics

 type Lane={worker:Worker, flags:Int32Array<SharedArrayBuffer>,chunk:Uint32Array<SharedArrayBuffer>}
 let lanes:Lane[]=[], ys:number[]=[], dead=false
 function clear(){fairness.clear();for(const l of lanes)l.worker.terminate();lanes=[];ys=[];dead=false}
 function load(g:()=>Uint8Array,h:number,n:number){
   metrics.loaded=n;clear(); if(!globalThis.crossOriginIsolated||typeof SharedArrayBuffer==='undefined'||n<1800||navigator.hardwareConcurrency<8)return
   const bytes=g();if(bytes.byteLength*6>96*1024*1024)return;fairness.load()
   try{
    const floats=new Float64Array(bytes.buffer,bytes.byteOffset,bytes.byteLength/8)
    ys=Array.from({length:n},(_,i)=>(floats[8*i+1]!+floats[8*i+3]!)/2).sort((a,b)=>a-b)
    const geometry=new SharedArrayBuffer(bytes.byteLength);new Uint8Array(geometry).set(bytes)
    metrics.ready=true;const msg={geometry,header:h,count:n,kind:'load'}
    for(let i=0;i<6;i++){
      const flags=new Int32Array(new SharedArrayBuffer(64)),chunk=new Uint32Array(new SharedArrayBuffer(12*1024*1024))
      const worker=new Worker(new URL('./command-band.worker.ts',import.meta.url),{type:'module'})
      worker.onerror=(e)=>{metrics.failed=e.message};worker.onmessage=(e)=>{metrics.failed=e.data};lanes.push({worker,flags,chunk});worker.postMessage({...msg,flags:flags.buffer,chunk:chunk.buffer})
    }
   }catch{clear();dead=true}
 }
 function lower(x:number){let l=0,r=ys.length;while(l<r){const m=(l+r)>>>1;if(ys[m]!<x)l=m+1;else r=m}return l}
 function prepare(v:NativeCamera,stage?:(b:Band,i:number,n:number)=>void):Promise<Band[]>|undefined{
   const {others,total:fairTotal}=fairness.active()
   const requested=import.meta.env.MODE==='benchmark'?(globalThis as any).__weftForcedRowLanes:undefined
   const total=Number.isSafeInteger(requested)&&requested>=3&&requested<=6?requested:fairTotal
   metrics.peers=others;metrics.quota=total
   const active=lanes.slice(0,total)
   for(const l of active)if(Atomics.load(l.flags,0)===-2)Atomics.store(l.flags,0,1)
   metrics.prepared++;if(total<2||dead||typeof (Atomics as any).waitAsync!=='function'||active.some(l=>Atomics.load(l.flags,0)!==1)){metrics.notReady++;metrics.stage=active.map(l=>Atomics.load(l.flags,0));return}
   const lo=lower(-v.y/v.scale),hi=lower((v.height-v.y)/v.scale),n=active.length
   const edges=[0,...Array.from({length:n-1},(_,i)=>Math.max(0,Math.min(v.height,Math.round(ys[Math.min(ys.length-1,lo+Math.floor((i+1)*(hi-lo)/n))]!*v.scale+v.y)))),v.height]
   const msg=(i:number)=>({...v,lo:edges[i],hi:edges[i+1]})
   try{
    for(const [i,l] of active.entries()){Atomics.store(l.flags,0,0);l.worker.postMessage(msg(i))}
    const start=performance.now()
    const begin=performance.now()
    const settle=async(l:Lane,i:number)=>{
        const r=(Atomics as any).waitAsync(l.flags,0,0,100)
        if(r.async)await r.value
        if(Atomics.load(l.flags,0)!==1){metrics.timeout++;throw Error('Retained command worker not ready')}
        const b:Band={lo:edges[i]!,hi:edges[i+1]!,rows:l.flags[3]!,
            heads:l.chunk.subarray(0,l.flags[1]),commands:l.chunk.subarray(l.flags[1],l.flags[1]!+l.flags[2]!)}
        stage?.(b,i,n)
        return b
    }
    return Promise.all(active.map(settle)).then(bands=>{
        metrics.finished++;metrics.waits.push(performance.now()-begin);metrics.elapsed.push(performance.now()-start)
        if(metrics.waits.length>1000){metrics.waits.shift();metrics.elapsed.shift()}
        return bands
    })
  }catch{clear();dead=true}
 }
 return {prepare,load,clear}
}

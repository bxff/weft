import {makeLane} from './command-band-lane'
const w=makeLane()
let flag:Int32Array, chunk:Uint32Array
self.onmessage=({data:d})=>{
 try{
   if(d.kind==='load'){
     flag=new Int32Array(d.flags);chunk=new Uint32Array(d.chunk);w.load(d);(Atomics.store(flag,0,1),Atomics.notify(flag,0));return
   }
   const b=w.run(d), off=b.heads.length
   if(off+b.commands.length>chunk.length){Atomics.store(flag,0,-2);Atomics.notify(flag,0);postMessage('12MiB row cap exceeded; falling back for this pose');return}
   chunk.set(b.heads);chunk.set(b.commands,off);flag[1]=off;flag[2]=b.commands.length;flag[3]=b.rows;(Atomics.store(flag,0,1),Atomics.notify(flag,0))
 }catch(err){if(flag)(Atomics.store(flag,0,-1),Atomics.notify(flag,0));postMessage(String(err))}
}

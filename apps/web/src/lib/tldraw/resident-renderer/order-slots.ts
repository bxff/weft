/** Benchmark-only queue. A receipt cannot overtake an admitted earlier pose. */
export function orderedReceipts(){
  const q=new Map<number,{value?:()=>void}>()
  let draining=false
  return {
    admit(id:number){
      if(q.has(id)||q.size>=2)throw Error('Exact pose slot capacity')
      q.set(id,{})
    },
    complete(id:number,value:()=>void){
      const entry=q.get(id)
      if(!entry)throw Error('Unknown active pose receipt')
      if(entry.value)throw Error('Duplicate active pose receipt')
      entry.value=value
      if(draining)return 0
      draining=true
      let count=0
      try{
        while(q.size){
          const [first,item]=q.entries().next().value!
          if(!item.value)break
          q.delete(first)
          count++
          item.value()
        }
      }finally{draining=false}
      return count
    },
    clear(){q.clear()},
  }
}

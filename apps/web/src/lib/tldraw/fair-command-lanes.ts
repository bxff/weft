// Local diagnostic admission lease across same-origin visible editor windows.
// Idle/hidden pages don't reserve workers. Arbitrary documents keep full fidelity.
export function fairCommandLanes() {
    const id = crypto.randomUUID(), peers = new Map<string, {active: boolean; seen: number}>()
    let bus: BroadcastChannel | undefined, pulse: ReturnType<typeof setInterval> | undefined
    const signal = (type: 'join' | 'tick' | 'leave') => bus?.postMessage({
        id, type, active: document.visibilityState === 'visible',
    })
    function listen(event: MessageEvent) {
        const {id:other, type, active} = event.data ?? {}
        if(typeof other!=='string'||other===id||typeof active!=='boolean')return
        if(type==='leave')peers.delete(other)
        else if(type==='join'||type==='tick'){
            peers.set(other,{active,seen:performance.now()})
            if(type==='join')signal('tick')
        }
    }
    const visibility=()=>signal('tick'), goodbye=()=>signal('leave')
    return {
        load() {
            if(bus || typeof BroadcastChannel==='undefined' || typeof document==='undefined')return
            bus=new BroadcastChannel('weft-bench-visible-ordered-renderers')
            bus.addEventListener('message',listen)
            addEventListener('pagehide',goodbye)
            document.addEventListener('visibilitychange',visibility)
            signal('join');pulse=setInterval(()=>signal('tick'),300)
        },
        active() {
            if(!bus)return {others:0,total:6}
            let others=0
            for(const [other,p] of peers){
                if(performance.now()-p.seen>1400)peers.delete(other)
                else if(p.active)others++
            }
            const allowance=Math.max(2,navigator.hardwareConcurrency-4)
            return {others,total:Math.min(6,Math.floor(allowance/(others+1)))}
        },
        clear(){
            if(!bus)return
            signal('leave');bus.close();bus=undefined;peers.clear()
            if(pulse)clearInterval(pulse)
            removeEventListener('pagehide',goodbye)
            document.removeEventListener('visibilitychange',visibility)
        },
    }
}

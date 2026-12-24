// Benchmark-only camera API. The app exposes this only in a loopback benchmark build.
export type CameraPose = { x: number; y: number; z: number }
export type CameraViewport = { width: number; height: number; dpr: number }
export type CameraDriver = {
    get(): CameraPose
    set(pose: CameraPose): void
    viewport(): CameraViewport
}
export type CameraPhase = 'pan' | 'zoom'
export type CameraPath = {
    phase: CameraPhase
    viewport: CameraViewport
    startEpochMs: number
    durationMs: number
    initial: CameraPose
    frameBudgetMs: number
    traceView?: number
    markPublished?: boolean
}

declare global {
    interface Window {
        __weftNotebookCamera?: CameraDriver
    }
}

// Serialized by Playwright. Keep this function self-contained: no module closure or IPC in the loop.
export async function runNotebookCameraPath(plan: CameraPath) {
    const driver = window.__weftNotebookCamera
    if (!driver) throw Error('Benchmark camera unavailable')
    if (document.visibilityState !== 'visible') throw Error('Benchmark requires a visible page')
    const viewport = driver.viewport()
    for (const k of ['width', 'height', 'dpr'] as const) {
        if (viewport[k] !== plan.viewport[k]) throw Error('Unmatched ' + k + ': ' + viewport[k] + ' vs ' + plan.viewport[k])
    }
    if (performance.timeOrigin + performance.now() >= plan.startEpochMs - 150) {
        throw Error('Not enough lead time to settle initial camera')
    }
    driver.set(plan.initial)
    const atomic=(window as any).__weftAtomicCommits as any[]|undefined
    const initialCommits=atomic?.length??0
    const at = (time: number) => performance.timeOrigin + time
    const samples: Array<{ elapsedMs: number; requested: CameraPose; applied: CameraPose }> = []
    const mismatches: number[] = []
    const ink=document.querySelector<HTMLCanvasElement>('[data-retained-page-ink] canvas[data-camera]')
    const inkFrames:Array<{elapsedMs:number;actual:string}>=[]
    let observed=ink?.dataset.camera
    const view = plan.traceView ?? 0
    const start=() => performance.mark('weft.motion.'+view+'.start')
    const stop=() => performance.mark('weft.motion.'+view+'.end')
    let lastPublication=observed, publishing=false
    const observer=plan.markPublished&&ink?new MutationObserver(()=>{
        const n=ink.dataset.camera
        if(publishing&&n&&lastPublication!==n){lastPublication=n;performance.mark('weft.ink.'+view)}
    }):null
    if(observer&&ink) observer.observe(ink,{attributes:true,attributeFilter:['data-camera']})
    let pending:{key:string,t:number}[]=[]
    const ages:number[]=[]
    // Observe successive *published full ink poses*, not only tldraw camera updates.
    const observe=(t:number)=>{
        const actual=ink?.dataset.camera
        if(!actual||actual===observed)return
        observed=actual;inkFrames.push({elapsedMs:t,actual})
        const vi=JSON.parse(actual)
        const key=vi.x+','+vi.y
        const request=pending.findLast(v=>v.key===key)
        if(request)ages.push(t-request.t)
    }
    await new Promise<void>((resolve, reject) => {
        function draw(time: number) {
            try {
                if (document.visibilityState !== 'visible') throw Error('Page became hidden during the camera path')
                const elapsedMs = at(time) - plan.startEpochMs
                if (elapsedMs < 0) {
                    requestAnimationFrame(draw)
                    return
                }
                if (elapsedMs >= plan.durationMs) {
                    publishing=false;stop();observer?.disconnect();resolve()
                    return
                }
                // Two full cycles independent of achieved frame rate. No waiting on input IPC,
                // and no shortening the scene excursion when a renderer falls behind.
                const angle = (elapsedMs / plan.durationMs) * 4 * Math.PI
                const { x, y, z } = plan.initial
                let requested: CameraPose
                if (plan.phase === 'pan') {
                    requested = { x: x + Math.sin(angle) * 180 / z, y: y - (1 - Math.cos(angle)) * 150 / z, z }
                } else {
                    const zoom = z * (1 + (1 - Math.cos(angle)) * 0.30)
                    requested = {
                        // Stable focal point: middle of the visible canvas.
                        x: x + (viewport.width / 2) * (1 / zoom - 1 / z),
                        y: y + (viewport.height / 2) * (1 / zoom - 1 / z),
                        z: zoom,
                    }
                }
                if(!samples.length){publishing=true;start()}
                observe(elapsedMs)
                pending.push({key:Math.round(requested.x*requested.z*viewport.dpr)+','+Math.round(requested.y*requested.z*viewport.dpr),t:elapsedMs})
                driver.set(requested)
                const applied = driver.get()
                if (Math.abs(applied.x - requested.x) > 0.000001 ||
                    Math.abs(applied.y - requested.y) > 0.000001 ||
                    Math.abs(applied.z - requested.z) > 0.000001) mismatches.push(samples.length)
                samples.push({ elapsedMs, requested, applied })
                requestAnimationFrame(draw)
            } catch (error) { reject(error) }
        }
        requestAnimationFrame(draw)
    })
    if (samples.length < 8) throw Error('Insufficient camera samples')
    const intervalsMs = samples.slice(1).map((sample, i) => sample.elapsedMs - samples[i]!.elapsedMs)
    const sorted = [...intervalsMs].sort((a, b) => a - b)
    const q = (p: number) => sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]!
    // Include leading/trailing gaps; otherwise missing many frames at the ends could be invisible.
    const nominalSlots = Math.round(plan.durationMs / plan.frameBudgetMs)
    return {
        phase: plan.phase, viewport, frameBudgetMs: plan.frameBudgetMs,
        requestedStartEpochMs: plan.startEpochMs, targetDurationMs: plan.durationMs,
        p50Ms: q(0.50), p95Ms: q(0.95), p99Ms: q(0.99), maxMs: sorted.at(-1)!,
        leadingGapMs: samples[0]!.elapsedMs, trailingGapMs: plan.durationMs - samples.at(-1)!.elapsedMs,
        nominalSlots, callbackCount: samples.length,
        missedSlotsEstimate: Math.max(0, nominalSlots - samples.length),
        gapsOverOneAndAHalfSlots: intervalsMs.filter(ms => ms > plan.frameBudgetMs * 1.5).length,
        cameraMismatches: mismatches, atomic:atomic?.slice(initialCommits).filter(pose=>performance.timeOrigin+pose.inputAt>=plan.startEpochMs),samples,
        ink:ink ? {observed:inkFrames.length, sampleCount:samples.length, frames:inkFrames, ages,
          medianAge:ages.length?[...ages].sort((a,b)=>a-b)[Math.floor(ages.length/2)]:null,
          p95Age:ages.length?[...ages].sort((a,b)=>a-b)[Math.ceil(.95*ages.length)-1]:null}:null,
    }
}

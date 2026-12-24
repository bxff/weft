// Production editor with synthetic pages in a disposable, loopback-only encrypted relay.
import { chromium, type Browser, type Page } from '@playwright/test'
import { createHash } from 'node:crypto'
import { button, canvas, createLibrary, login, unlock } from '../../../e2e/notebook'
import { startTestRelay } from '../../../e2e/test-relay'
import { pageMarker, seedBenchmarkNotebook } from './notebook-fixture'
import { runNotebookCameraPath, type CameraPhase, type CameraViewport } from './surface-camera.local'
import { buildStockNotebookControl } from './notebook-stock-control'

function number(name: string, fallback: number, min: number, max: number) {
    const value = Number(process.env[name] ?? fallback)
    if (!Number.isSafeInteger(value) || value < min || value > max) throw Error(name + ' must be ' + min + '–' + max)
    return value
}

const pageCount = number('WEFT_BENCH_PAGES', 96, 1, 300)
const light = number('WEFT_BENCH_ORDINARY_STROKES', 120, 24, 2000)
const dense = number('WEFT_BENCH_DENSE_STROKES', 10000, light + 1, 30000)
const points = number('WEFT_BENCH_POINTS', 24, 6, 32)
const trials = number('WEFT_BENCH_RUNS', 3, 1, 12)
const requireHz = number('WEFT_BENCH_MIN_HZ', 0, 0, 240)
const scale = number('WEFT_BENCH_DPR', 2, 1, 2)
const headed = process.env.WEFT_BENCH_HEADED === '1'
const matchStock = process.env.WEFT_BENCH_MATCH_STOCK === '1'
const pathDurationMs = number('WEFT_BENCH_PATH_MS', 2400, 1200, 12000)
const split = process.env.WEFT_BENCH_SPLIT === '1'
const oneFootprint = process.env.WEFT_ONE_FOOTPRINT==='1'
const offscreenTransport=!headed&&process.env.WEFT_OFFSCREEN_TRANSPORT==='1'
const windowCount = offscreenTransport?2:split&&!oneFootprint?number('WEFT_BENCH_WINDOWS', 2, 2, 3):1
if (split && !headed) throw Error('Split mode needs real, visible browser windows')
const channel = process.env.WEFT_BENCH_CHANNEL ?? 'chrome'
const output = process.env.WEFT_BENCH_JSON
const capture = process.env.WEFT_BENCH_CAPTURE
const style = process.env.WEFT_BENCH_STYLE ?? 'notes'
const pens = process.env.WEFT_BENCH_PENS ?? 'mixed'
if (pens !== 'mixed' && pens !== 'grain') throw Error('WEFT_BENCH_PENS must be mixed or grain')
if (style !== 'notes' && style !== 'overdraw') throw Error('WEFT_BENCH_STYLE must be notes or overdraw')
const name = 'Synthetic benchmark notebook'
// Same exact active page (including page marker) for both windows and both notebook sizes.
const densePages = [...new Set([0, Math.min(1,pageCount-1),pageCount-1])]
const sizes = Array.from({ length: pageCount }, (_, i) => densePages.includes(i) ? dense : light)
const retained = '[data-retained-page-ink] canvas[data-weft-paper-pro-ink][data-camera]'

function quantile(values: number[], fraction: number) {
    const sorted = [...values].sort((a, b) => a - b)
    return sorted[Math.max(0, Math.ceil(fraction * sorted.length) - 1)]!
}

async function ready(page: Page, pageId: string, number: number) {
    const readyAt = await page.waitForFunction(({ pageId, label, retained }) => {
        if (!location.hash.endsWith('/' + pageId)
            || document.querySelector('.wf-page-trigger')?.getAttribute('aria-label') !== label) return
        if (Array.from(document.querySelectorAll('.wf-editor-opening')).some(node => node.getClientRects().length)) return
        if (!document.querySelector(retained)?.getClientRects().length) return
        const start = (window as unknown as { weftBenchClickedAt?: number }).weftBenchClickedAt
        if (start !== undefined) return Math.max(0.01, performance.now() - start)
    }, { pageId, label: 'Page ' + number, retained })
    try { return await readyAt.jsonValue() as number }
    finally { await readyAt.dispose() }
}

async function bitmap(page: Page, expected: number) {
    // Readback is once per page outside the measured open/switch/motion intervals.
    const stamp = await page.locator(retained).evaluate((node, marker) => {
        const surface = node as HTMLCanvasElement
        const view = JSON.parse(surface.dataset.camera!) as { x: number; y: number; scale: number }
        const preview = document.createElement('canvas')
        preview.width = 256
        preview.height = 192
        const ctx = preview.getContext('2d', { willReadFrequently: true })!
        ctx.drawImage(surface, 0, 0, preview.width, preview.height)
        const pixels = ctx.getImageData(0, 0, preview.width, preview.height).data
        let ink = 0
        for (let i = 0; i < pixels.length; i += 4) {
            if (pixels[i + 3]! > 16 && Math.min(pixels[i]!, pixels[i + 1]!, pixels[i + 2]!) < 225) ink++
        }
        const previewPng = preview.toDataURL()
        let decoded = 0
        // Decode the marker from the retained surface in page coordinates,
        // not a screenshot hash that changes with camera position and grain.
        const top = Math.round(view.y + (marker.y + marker.length * 0.16) * view.scale)
        const w = Math.max(5, Math.round(marker.step * view.scale * 0.65))
        const h = Math.max(4, Math.round(marker.length * view.scale * 0.68))
        for (let bit = 0; bit < marker.bits; bit++) {
            const left = Math.round(view.x + (marker.x + bit * marker.step) * view.scale - w / 2)
            if (left < 0 || top < 0 || left + w > surface.width || top + h > surface.height) {
                throw Error('Benchmark marker is not inside the viewport')
            }
            ctx.clearRect(0, 0, w, h)
            ctx.drawImage(surface, left, top, w, h, 0, 0, w, h)
            const rgba = ctx.getImageData(0, 0, w, h).data
            let blue = 0
            for (let i = 0; i < rgba.length; i += 4) {
                if (rgba[i + 3]! > 24 && rgba[i + 2]! > Math.max(rgba[i]!, rgba[i + 1]!) + 24) blue++
            }
            if (blue > Math.max(3, h * 0.1)) decoded |= 1 << bit
        }
        return { ink, total: preview.width * preview.height, decoded, camera: view, previewPng }
    }, pageMarker)
    if (stamp.ink < 8) throw Error('Retained surface has no visible ink sample on page ' + expected)
    if (style === 'notes' && stamp.ink / stamp.total > 0.65) throw Error('Notes fixture overfilled page ' + expected)
    if (stamp.decoded !== expected) throw Error('Expected visible ink marker ' + expected + ', got ' + stamp.decoded)
    return {
        inkCoverage: stamp.ink / stamp.total, camera: stamp.camera,
        previewSha256: createHash('sha256').update(stamp.previewPng).digest('hex'),
    }
}

async function idleCadence(page: Page) {
    return page.evaluate(async () => {
        const frames: number[] = []
        for (let i = 0; i < 121; i++) frames.push(await new Promise<number>(requestAnimationFrame))
        return frames.slice(1).map((timestamp, i) => timestamp - frames[i]!)
    })
}

async function motion(page: Page, phase: 'pan' | 'zoom', frameBudget: number) {
    const box = (await canvas(page).boundingBox())!
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.evaluate(selector => {
        const get = () => document.querySelector<HTMLCanvasElement>(selector)?.dataset.camera
        let wheelEvents = 0
        const listen = () => { wheelEvents++ }
        document.addEventListener('wheel', listen, { capture: true, passive: true })
        const started = {
            enabled: true, frames: [] as number[], cameras: new Set<string>(), changes: 0, previous: '',
            stop: () => {
                document.removeEventListener('wheel', listen, true)
                return wheelEvents
            },
        }
        Object.assign(window, { notebookBenchmarkMotion: started })
        const capture = (time: number) => {
            if (!started.enabled) return
            started.frames.push(time)
            const view = get()
            if (view) {
                started.cameras.add(view)
                if (started.previous && started.previous !== view) started.changes++
                started.previous = view
            }
            requestAnimationFrame(capture)
        }
        requestAnimationFrame(capture)
    }, retained)
    if (phase === 'zoom') await page.keyboard.down('Control')
    try {
        for (let i = 0; i < 80; i++) {
            await page.mouse.wheel(0, (Math.floor(i / 10) % 2 ? -1 : 1) * (phase === 'zoom' ? 24 : 66))
            await Bun.sleep(5)
        }
    } finally {
        if (phase === 'zoom') await page.keyboard.up('Control')
    }
    const result = await page.evaluate(() => {
        const state = (window as unknown as {
            notebookBenchmarkMotion: { enabled: boolean; frames: number[]; cameras: Set<string>; changes: number; stop(): number }
        }).notebookBenchmarkMotion
        state.enabled = false
        return { frames: state.frames, timeOrigin: performance.timeOrigin, cameraStates: state.cameras.size, cameraChanges: state.changes, wheelEvents: state.stop(), visible: document.visibilityState }
    })
    const intervalsMs = result.frames.slice(1).map((timestamp, i) => timestamp - result.frames[i]!)
    if (result.visible !== 'visible' || result.cameraStates < 5 || result.wheelEvents < 5 || intervalsMs.length < 40) {
        throw Error('Gesture was not sufficiently exercised: ' + phase + ' (' + result.cameraStates + ' camera states)')
    }
    return {
        phase, firstFrameAt: result.timeOrigin + result.frames[0]!,
        lastFrameAt: result.timeOrigin + result.frames.at(-1)!,
        cameraStates: result.cameraStates, cameraChanges: result.cameraChanges, wheelEvents: result.wheelEvents, intervalsMs,
        p50Ms: quantile(intervalsMs, 0.5), p95Ms: quantile(intervalsMs, 0.95), p99Ms: quantile(intervalsMs, 0.99),
        late: intervalsMs.filter(ms => ms > frameBudget * 1.5).length,
        missedSlotsEstimate: intervalsMs.reduce((count, ms) => count + Math.max(0, Math.round(ms / frameBudget) - 1), 0),
    }
}

async function tileWindows(browser: Browser, pages: Page[]) {
    const workArea = await pages[0].evaluate(() => {
        const screenPosition = screen as Screen & { availLeft?: number; availTop?: number }
        return { left: screenPosition.availLeft ?? 0, top: screenPosition.availTop ?? 0,
            width: screen.availWidth, height: screen.availHeight }
    })
    const countForGeometry=oneFootprint?2:pages.length
    const width = Math.floor((workArea.width - 8 * (countForGeometry - 1)) / countForGeometry)
    if (width < 580 || workArea.height < 540) throw Error('Display is too small to tile ' + pages.length + ' multi-page editors')
    const cdp = await browser.newBrowserCDPSession()
    try {
        const windows = []
        for (const [i, page] of pages.entries()) {
            const target = await page.context().newCDPSession(page)
            const { targetInfo } = await target.send('Target.getTargetInfo')
            await target.detach()
            const { windowId } = await cdp.send('Browser.getWindowForTarget', { targetId: targetInfo.targetId })
            if (windows.includes(windowId)) throw Error('Chromium reused a native window')
            windows.push(windowId)
            await cdp.send('Browser.setWindowBounds', {
                windowId, bounds: { left: workArea.left + i * (width + 8), top: workArea.top,
                    width, height: workArea.height - 8 },
            })
        }
        const bounds = await Promise.all(windows.map(windowId =>
            cdp.send('Browser.getWindowBounds', { windowId }).then(value => value.bounds)))
        if (bounds.some((box, i) => box.left == null || box.top !== bounds[0]!.top ||
            (box.width ?? 0) < 580 || (box.height ?? 0) < 532 ||
            (i > 0 && bounds[i - 1]!.left! + bounds[i - 1]!.width! > box.left))) {
            throw Error('Chromium did not tile ' + pages.length + ' non-overlapping windows')
        }
        return pages.length === 2 ? { left: bounds[0], right: bounds[1] } : bounds
    } finally { await cdp.detach() }
}

function cadence(intervals: number[]) {
    const budget = quantile(intervals, 0.5)
    const hz = 1000 / budget
    const p95 = quantile(intervals, 0.95)
    if (requireHz && (hz < requireHz || p95 > 1500 / requireHz)) {
        throw Error('Requested at least ' + requireHz + ' Hz; idle median was '
            + hz.toFixed(1) + ' Hz and p95 was ' + p95.toFixed(1) + ' ms')
    }
    return { budget, hz, p95 }
}

async function fitPage(page: Page) {
    await page.getByTestId('main-menu.button').click()
    await page.getByRole('menuitem', { name: 'Fit page width', exact: true }).click()
    await Bun.sleep(160)
}

async function openDense(page: Page, ids: string[], key: string, target: number) {
    page.setDefaultTimeout(90000)
    const card=page.getByRole('link',{name,exact:true}).and(page.locator('.wf-library-card-link'))
    const unlock=button(page,'Use a recovery code')
    if(process.env.WEFT_BENCH_SHARED_PROFILE==='1'){
        await page.goto('/library')
        const pass=page.getByTestId('selfhost-password')
        await pass.or(card).or(unlock).first().waitFor({timeout:15000})
        if(await pass.isVisible()){
            await pass.fill('browser-fixture')
            await page.getByTestId('selfhost-login').click()
            await page.waitForURL('**/library')
        }
    }else await login(page)
    await unlock.or(card).first().waitFor({timeout:15000})
    if(await unlock.isVisible()){
        await unlock.click()
        await page.getByLabel('Recovery code',{exact:true}).fill(key)
        await button(page,'Open library').click()
    }
    await card.click({timeout:15000})
    await ready(page, ids[0]!, 1)
    if (target) {
        await button(page, 'Page 1').click()
        await page.getByRole('navigation', { name: 'Pages', exact: true })
            .getByRole('link', { name: 'Page ' + (target + 1), exact: true }).click()
        await ready(page, ids[target]!, target + 1)
    }
    return bitmap(page, target + 1)
}

async function stopTrace(trace:any,path:string){
 const done=new Promise<any>(r=>trace.once('Tracing.tracingComplete',r))
 await trace.send('Tracing.end')
 const {stream,dataLossOccurred}=await done
 if(dataLossOccurred||!stream)throw Error('Browser compositor trace lost events')
 const chunks=[]
 while(true){const {data,eof,base64Encoded}=await trace.send('IO.read',{handle:stream});chunks.push(Buffer.from(data,base64Encoded?'base64':'utf8'));if(eof)break}
 await trace.send('IO.close',{handle:stream});await Bun.write(path,Buffer.concat(chunks))
}
async function watchWindow({i,startEpochMs,total,kind}:{i:number,startEpochMs:number,total:number,kind:string}){
 const drv=window.__weftNotebookCamera!,ink=document.querySelector<HTMLElement>('[data-retained-page-ink][data-camera]')
 if(kind==='weft'&&!ink)throw Error('No native retained surface')
 const fmt=(c:{x:number,y:number,z:number})=>[c.x,c.y,c.z].join(',')
 const view=drv.viewport(),startPose=drv.get(),timeBase=performance.timeOrigin-startEpochMs
 const bridgeMark=performance.mark('weft.hostclock.'+i)
 const clockBridge={mark:bridgeMark.name,stamp:bridgeMark.startTime,epoch:performance.timeOrigin+bridgeMark.startTime,scheduled:startEpochMs}
 const exactPoseMarks:any[]=[]

 const input:{at:number,age:number,trusted:boolean,dx:number,dy:number,ctrl:boolean}[]=[]
 const wheel=(e:WheelEvent)=>{
  const at=performance.now()+performance.timeOrigin-startEpochMs
  if(at<0||at>total+250)return;
  input.push({at,age:performance.now()-e.timeStamp,trusted:e.isTrusted,dx:e.deltaX,dy:e.deltaY,ctrl:e.ctrlKey})
 }
 addEventListener('wheel',wheel,{capture:true,passive:true});
 const frame:{t:number,c:string,p:string|undefined,same:boolean}[]=[]
 let lastCam=fmt(drv.get()),lastInk=ink?.dataset.camera,live=false,hidden=false,changed=0,poseCommits=0,samePoseMisses=0,lastMark=lastInk
 const ob=ink?new MutationObserver(()=>{
  const v=ink.dataset.camera;if(live&&v&&v!==lastMark){
   lastMark=v;poseCommits++;
   performance.mark('weft.ink.'+i)
   const mark=performance.mark('weft.pose.'+i+'.'+poseCommits)
   const front=ink.querySelector<HTMLElement>('[data-weft-paper-pro-ink][data-camera]')
   exactPoseMarks.push({ordinal:poseCommits,mark:mark.name,epoch:performance.timeOrigin+mark.startTime,
      complete:front?.dataset.camera===v,pose:v,editor:fmt(drv.get()),usesGpu:front?.hasAttribute('data-resident-gpu-ink')??false})
  }
 }):null
 if(ob&&ink)ob.observe(ink,{attributes:true,attributeFilter:['data-camera']})
 await new Promise<void>(resolve=>requestAnimationFrame(function observe(ts){
  const t=performance.timeOrigin+ts-startEpochMs
  if(t<0){requestAnimationFrame(observe);return}
  if(!live){live=true;performance.mark('weft.motion.'+i+'.start')}
  if(t>=total){live=false;performance.mark('weft.motion.'+i+'.end');resolve();return}
  hidden||=document.visibilityState!=='visible'
  const c=drv.get(),cam=fmt(c),p=ink?.dataset.camera
  let same=true
  if(p){
    const q=JSON.parse(p),scale=c.z*view.dpr;
    same=Math.abs(q.x-Math.round(c.x*scale))<=1&&Math.abs(q.y-Math.round(c.y*scale))<=1&&Math.abs(q.scale-scale*144/226)<0.00001
    if(!same)samePoseMisses++
  }
  if(cam!==lastCam){changed++;if(!ink)performance.mark('weft.ink.'+i)}
  lastCam=cam;lastInk=p
  frame.push({t,c:cam,p,same});
  requestAnimationFrame(observe)
 }))
 ob?.disconnect()
 // Settle/drain evidence only after the measured motion boundary.
 await new Promise<void>(finish=>{
  const end=performance.now()+350;function check(){if(performance.now()>=end)finish();else requestAnimationFrame(check)}
  requestAnimationFrame(check)
 })
 removeEventListener('wheel',wheel,true)
 const commits=((window as any).__weftAtomicCommits??[]).filter(p=>p.inputAt+performance.timeOrigin>=startEpochMs&&p.inputAt+performance.timeOrigin<startEpochMs+total)
 const proposals=((window as any).__weftAcceptedNativeZoom??[]).filter(p=>p.at+timeBase>=0&&p.at+timeBase<total+350)
 const dueLatency=commits.flatMap(c=>{
   const trace=proposals.findLast((p:any)=>p.at<=c.inputAt+.03);if(!trace)return[]
   const match=input.findLast(e=>e.at<=trace.at+timeBase+.2);if(!match)return[]
   return [c.commitAt+timeBase-match.at+match.age]
 })
 const target=proposals.at(-1)?.target;const cameraFinal=drv.get();
 const eligibleFinal=target&&input.every(e=>e.ctrl)
 let reconstructedZ=startPose.z
 for(const e of input)if(e.ctrl)reconstructedZ*=1-Math.max(-10,Math.min(10,e.dy))/100
 const reconstructed={x:startPose.x+(view.width/2)*(1/reconstructedZ-1/startPose.z),
  y:startPose.y+(view.height/2)*(1/reconstructedZ-1/startPose.z),z:reconstructedZ}
 const settleCheck=eligibleFinal?{cameraFinal,target,reconstructed,deltas:input.length,nonzero:input.filter(e=>e.dy).length,
  deltaTargetError:Math.max(...(['x','y','z'] as const).map(k=>Math.abs(target[k]-reconstructed[k]))),
  finalTargetError:Math.max(...(['x','y','z'] as const).map(k=>Math.abs(target[k]-cameraFinal[k])))}:null

 return {clockBridge,exactPoseMarks,transport:(window as any).__weftWorkerTransport??null,workerOwnerHops:(window as any).__weftGpuWorkerHop??null,initialResident:(window as any).__weftInitialResidentStats??null,allocationRows:(window as any).__weftAllocationRows??null,fifo:(window as any).__weftResidentFifoStats??null,input:input.filter(e=>e.at<total),tailInput:input.filter(e=>e.at>=total),dueLatency,settleCheck,rafMetrics:(window as any).__weftResidentRafMetrics??null,frame,hidden,changed,poseCommits,samePoseMisses,viewport:view,commits,proposals,atlas:(window as any).__atlas??null,resident:(window as any).__residentGPU??null,residentStatus:(window as any).__weftResidentStatus??null,exactCull:(window as any).__weftExactCullStats??null}
}
const relay = await startTestRelay({ WEFT_PASSWORD: 'browser-fixture' }, {
    staticDir: process.env.WEFT_BENCH_BUILD_DIR ?? 'apps/web/build',
})
try {
    const stock = matchStock ? await buildStockNotebookControl() : undefined
    const browser = await chromium.launch({ channel, headless: !headed })
    const context = async (nativeWindow = false) => {
        const ctx = await browser.newContext({
            baseURL: relay.origin, serviceWorkers: 'block',
            ...(nativeWindow ? { viewport: null } : { viewport:offscreenTransport?{width:896,height:1030}:{width:1280,height:800}, deviceScaleFactor: scale }),
        })
        await ctx.addInitScript((n)=>{(window as any).__weftAtomicEnabled=true;(window as any).__weftForcedRowLanes=n},Number(process.env.WEFT_TEST_LANES)||undefined);await ctx.addInitScript(() => {
            document.addEventListener('click', event => {
                if ((event.target as Element | null)?.closest('.wf-page-row, .wf-library-card-link')) {
                    Object.assign(window, { weftBenchClickedAt: performance.now() })
                }
            }, true)
        })
        await ctx.route('**/*', async route =>{
           if(new URL(route.request().url()).origin!==relay.origin)return route.abort()
           if(process.env.WEFT_BENCH_ISOLATE==='1' && (route.request().isNavigationRequest()||route.request().resourceType()==='script'||route.request().url().includes('/workers/'))){
              const response=await route.fetch({headers:{...route.request().headers(),'accept-encoding':'identity'}})
               const headers={...response.headers(),'cross-origin-opener-policy':'same-origin','cross-origin-embedder-policy':'require-corp'}
               delete headers['content-encoding']; delete headers['content-length']
               return route.fulfill({response,headers,body:await response.body()})
           }
           return route.continue()})
        if(process.env.WEFT_BROWSER_DIAG==='1')ctx.on('page',p=>{
            p.on('console',line=>{if(line.type()==='error'||line.type()==='warning')console.error('browser',line.text().slice(0,400))});
            p.on('pageerror',error=>console.error('pageerror',String(error).slice(0,400)));
            p.on('crash',()=>console.error('renderer crash'));
        })
        if(process.env.WEFT_NATIVE_ZOOM==='1')await ctx.addInitScript(()=>{(window as any).__weftNativeZoomEnabled=true})
        if(process.env.WEFT_ONLY_WORKERS==='1')await ctx.addInitScript(()=>{(window as any).__weftOnlyWorkers=true})
        if(process.env.WEFT_NATIVE_OVERLAP==='1')await ctx.addInitScript(()=>{(window as any).__weftOverlapPose=true})
        if(process.env.WEFT_RESIDENT_APP==='1')await ctx.addInitScript(()=>{Object.assign(window,{__weftResidentGPUEnabled:true,__weftAtomicEnabled:false});document.addEventListener('DOMContentLoaded',()=>{(window as any).__weftAtomicEnabled=false},{once:true})})
        if(process.env.WEFT_RESIDENT_PUBLISH_PROBE==='1')await ctx.addInitScript(()=>{(window as any).__weftResidentPublishProbe=true})
        if(process.env.WEFT_RESIDENT_SDK_DETAIL==='1')await ctx.addInitScript(()=>{(window as any).__weftResidentDetailProbe=true})
        if(process.env.WEFT_RESIDENT_CULL_EXACT==='1')await ctx.addInitScript(proof=>{Object.assign(window,{__weftExactCull:true,__weftExactCullOracle:proof})},process.env.WEFT_EXACT_CULL_PROOF==='1')
        if(process.env.WEFT_RESIDENT_LANES)await ctx.addInitScript(n=>{(window as any).__weftResidentLanes=n},Number(process.env.WEFT_RESIDENT_LANES))
        if(process.env.WEFT_RESIDENT_TWO==='1')await ctx.addInitScript(()=>{(window as any).__weftResidentTwo=true})
        if(process.env.WEFT_RESIDENT_RAF==='1')await ctx.addInitScript(()=>{(window as any).__weftResidentRaf=true})
        if(process.env.WEFT_RESIDENT_RECEIPT_PROBE==='1')await ctx.addInitScript(()=>{(window as any).__weftResidentReceiptProbe=true})
        if(process.env.WEFT_DAWN_TRACE==='1')await ctx.addInitScript(()=>{(window as any).__weftDawnTrace=true})
        if(process.env.WEFT_RESIDENT_STAGE_TIMING)await ctx.addInitScript(mode=>{(window as any).__weftResidentStageTiming=mode},process.env.WEFT_RESIDENT_STAGE_TIMING)
        if(process.env.WEFT_RESIDENT_GPU_TIMING==='1')await ctx.addInitScript(()=>{(window as any).__weftResidentGpuTiming=true})
        if(process.env.WEFT_RESIDENT_OPACITY==='1')await ctx.addInitScript(()=>{(window as any).__weftResidentOpacity=true})
        if(process.env.WEFT_RESIDENT_PACKET==='1')await ctx.addInitScript(()=>{(window as any).__weftResidentPacket=true})
        if(process.env.WEFT_RESIDENT_BITMAP==='1')await ctx.addInitScript(()=>{(window as any).__weftResidentBitmap=true})
        if(process.env.WEFT_PROGRESSIVE_RAF==='1')await ctx.addInitScript(()=>{(window as any).__weftCpuProgressiveRaf=true})
        if(process.env.WEFT_RESIDENT_TRANSPORT_PATCH==='1')await ctx.addInitScript(()=>{(window as any).__weftTraceTransport=true})
        if(process.env.WEFT_TRANSPORT_NO_PREFETCH==='1')await ctx.addInitScript(()=>{(window as any).__weftNoPrefetch=true})
        if(process.env.WEFT_RESIDENT_ORDERED_FIFO==='1')await ctx.addInitScript(()=>{(window as any).__weftResidentOrderedFifo=true})
        if(process.env.WEFT_TRANSPORT_WEIGHTED==='1')await ctx.addInitScript(()=>{(window as any).__weftWeightedLanes=true})
        if(process.env.WEFT_RESIDENT_CONVEYOR==='1')await ctx.addInitScript(()=>{(window as any).__weftResidentConveyor=true})
        if(process.env.WEFT_RESIDENT_GPU_SERIAL==='1')await ctx.addInitScript(()=>{(window as any).__weftResidentGpuSerial=true})
        if(process.env.WEFT_RESIDENT_FUSED==='1')await ctx.addInitScript(()=>{(window as any).__weftFusedProducer=true})
        if(process.env.WEFT_RESIDENT_DOMINANCE==='1')await ctx.addInitScript(()=>{(window as any).__weftDominanceMath=true})
        if(process.env.WEFT_RESIDENT_GPU_OWNER==='1')await ctx.addInitScript(()=>{(window as any).__weftGpuOwnerWorker=true})
        if(process.env.WEFT_RESIDENT_EAGER==='1')await ctx.addInitScript(()=>{(window as any).__weftEagerNativeWheel=true})
        if(process.env.WEFT_RESIDENT_SHARED_DEVICE==='1')await ctx.addInitScript(()=>{(window as any).__weftSharedDevice=true})
        if(process.env.WEFT_RESIDENT_INITIAL_VISIBLE==='1')await ctx.addInitScript(()=>{(window as any).__weftInitialResidentVisible=true})
        if(process.env.WEFT_RESIDENT_ALLOCATION_PROBE==='1')await ctx.addInitScript(()=>{(window as any).__weftAllocationProbe=true})
        if(process.env.WEFT_RESIDENT_MATERIAL==='1')await ctx.addInitScript(()=>{(window as any).__weftMaterialInterval=true})
        if(process.env.WEFT_RESIDENT_DIRECT_PACKET==='1')await ctx.addInitScript(()=>{(window as any).__weftDirectJoinedPacket=true})
        if(process.env.WEFT_RESIDENT_PROJECTION==='1')await ctx.addInitScript(()=>{(window as any).__weftExactResidentProjection=true})
        if(process.env.WEFT_RESIDENT_INITIAL_PROOF==='1')await ctx.addInitScript(()=>{(window as any).__weftInitialResidentProof=true})
        if(process.env.WEFT_NATIVE_BGRA==='1')await ctx.addInitScript(()=>{(window as any).__weftNativeBgra=true})
        if(/^(fast|guarded)$/.test(process.env.WEFT_RESIDENT_DIRECT??''))await ctx.addInitScript(mode=>{
            (window as any).__weftResidentDirect=mode
        },process.env.WEFT_RESIDENT_DIRECT)
        return ctx
    }
    try {
        const seeder = await context()
        let key: string
        let profile: { sync: { relay: string }; directory: { library: string; key: string; from: string } }
        try {
            const page = await seeder.newPage()
            key = await createLibrary(page)
            await page.getByRole('link', { name: 'Settings' }).click()
            await button(page, 'Add tablet').click()
            const download = page.waitForEvent('download')
            await button(page, 'Save tablet profile').click()
            profile = await Bun.file(await (await download).path()).json()
        } finally { await seeder.close() }
        if (profile!.sync.relay !== relay.origin) throw Error('Fixture relay mismatch')
        const { directory } = profile!
        const fixtureKey = JSON.stringify({
            version: 2, relay: relay.origin, library: directory.library, key: directory.key, revision: directory.from,
        })
        const { pages, encodedBytes } = await seedBenchmarkNotebook(relay.origin, fixtureKey, name, sizes, points, style, pens)
        const cdp = await browser.newBrowserCDPSession()
        let gpu: { device: string; webgl: string | undefined } | undefined
        try {
            const { gpu: info } = await cdp.send('SystemInfo.getInfo')
            gpu = { device: info.devices[0]?.deviceString ?? 'unknown', webgl: info.featureStatus?.webgl as string | undefined }
        } finally { await cdp.detach() }
        if (requireHz && (!gpu || /swiftshader|software/i.test(gpu.device + ' ' + gpu.webgl))) {
            throw Error('Target-refresh benchmark requires a hardware WebGL renderer')
        }
        const meta = {
            browser: browser.version(), gpu, style, pens, headed, channel, scenario:offscreenTransport?'offscreen-pair-transport-only':split?'split':'single',
            windowCount, viewport: split ? undefined : [1280, 800], dpr: split ? undefined : scale,
            pages: pageCount, densePages: densePages.map(i => i + 1), ordinaryStrokes: light, denseStrokes: dense,
            pointsPerStroke: points, backgroundStrokes: sizes.reduce((a, b) => a + b, 0), encodedInkBytes: encodedBytes,
            clock: 'browser rAF callbacks, not display-presented frames',
            switchEndpoint: 'browser click event to destination URL, page control, no loading overlay, visible retained WebGL surface',
        }
        console.log(JSON.stringify(meta))
        if (stock) {
            const comparisonMeta = {
                ...meta, stockSdk: stock.sdkVersion, stockBundleSha256: stock.bundleSha256,
                clock: 'browser rAF, input and native updates; compositor trace separately measures display',
                scope: 'matched motion only; each stock window loads the active page as native tldraw draw shapes',
                input: 'trusted Chrome DevTools physical wheel events scheduled from shared host clock, not setCamera frames',
                fixturePages: Array.from({length:windowCount},()=>1),
                pathDurationMs,
            }
            const runs = []
            for (let trial = 0; trial < trials; trial++) {
                const variants = process.env.WEFT_BENCH_STOCK_ONLY==='1' ? ['stock'] as const : process.env.WEFT_BENCH_WEFT_ONLY==='1' ? ['weft'] as const : (trial % 2 ? ['stock', 'weft'] as const : ['weft', 'stock'] as const)
                const matchedWindows = new Map<CameraPhase, CameraViewport[]>()
                for (const variant of variants) {
                    const contexts = []
                    try {
                        const windows:Page[]=[]
                        if(process.env.WEFT_SHARED_TOPOLOGY==='1'){
                            if(windowCount!==2||headed)throw Error('Shared-device diagnostic is initially headless only')
                            const ctx=await context(false);contexts.push(ctx)
                            const first=await ctx.newPage();windows.push(first)
                            await first.goto(relay.origin+'/shared-owner.html')
                            const waiting=ctx.waitForEvent('page')
                            await first.evaluate(url=>{if(!open(url,'weft-private-owned-child','popup'))throw Error('Popup blocked')},relay.origin+'/shared-owner.html')
                            const second=await waiting;windows.push(second)
                            await second.waitForLoadState('domcontentloaded')
                            if(!(await second.evaluate(()=>opener?.location.origin===location.origin)))throw Error('Missing same-origin owner')
                        }else if(split&&process.env.WEFT_BENCH_SHARED_PROFILE==='1'){
                            const ctx=await context(true);contexts.push(ctx)
                            const cdp=await browser.newBrowserCDPSession()
                            try{
                                const {browserContextIds}=await cdp.send('Target.getBrowserContexts')
                                if(browserContextIds.length!==1)throw Error('Not a single temporary shared profile')
                                for(let i=0;i<windowCount;i++){
                                    const ready=ctx.waitForEvent('page')
                                    await cdp.send('Target.createTarget',{url:'about:blank',browserContextId:browserContextIds[0],newWindow:true})
                                    windows.push(await ready)
                                }
                            }finally{await cdp.detach()}
                        }else{
                            for(let i=0;i<windowCount;i++)contexts.push(await context(split))
                            for(const ctx of contexts)windows.push(await ctx.newPage())
                        }
                        const bounds = split ? await tileWindows(browser, windows) : undefined
                        const proof=[]
                        for(const [i,page] of windows.entries()){
                            await page.bringToFront()
                            const target = 0
                            if(variant==='weft')proof.push(await openDense(page,pages,key!,target))
                            else proof.push(await stock.open(page,relay.origin,{page:target,count:sizes[target]!,points,style,pens}))
                        }
                        if (!split) await windows[0]!.bringToFront()
                        await Promise.all(windows.map(page => page.waitForFunction(() => !!window.__weftNotebookCamera,
                            undefined, { timeout: 3500 }).catch(error => {
                                throw new Error(variant + ' camera unavailable: build Weft with --mode benchmark and use loopback', { cause: error })
                            })))
                        const idle = (await Promise.all(windows.map(idleCadence))).map(cadence)
                        const gestures = []
                        for (const phase of ['pan', 'zoom'] as const) {
                            const viewports = await Promise.all(windows.map(page =>
                                page.evaluate(() => window.__weftNotebookCamera!.viewport())))
                            const reference = matchedWindows.get(phase)
                            if (reference && viewports.some((v, i) => {
                                const r = reference[i]!
                                return r.width !== v.width || r.height !== v.height || r.dpr !== v.dpr
                            })) throw Error('Cannot compare mismatched editor viewport sizes or DPR')
                            if (!reference) matchedWindows.set(phase, viewports)
                            const trace=await browser.newBrowserCDPSession()
                            const traceOptions={transferMode:'ReturnAsStream',streamCompression:'gzip',traceConfig:{
                              recordMode:'recordContinuously',traceBufferSizeInKb:65536,includedCategories:['benchmark','graphics.pipeline','blink.user_timing','disabled-by-default-display.framedisplayed']}} as const
                            await trace.send('Tracing.start',traceOptions as any);
                            for(const [index,p] of windows.entries()){
                              await p.evaluate(async(i)=>{
                                const driver=window.__weftNotebookCamera!;
                                const initial=driver.get();
                                performance.mark('weft.calibration.'+i+'.start');
                                for(let frame=0;frame<20;frame++){
                                    await new Promise(requestAnimationFrame);
                                    driver.set({...initial,x:initial.x+((frame%2)?50:1)});
                                }
                                await new Promise(requestAnimationFrame);
                                performance.mark('weft.calibration.'+i+'.end');
                                driver.set(initial);
                              },index)
                              await Bun.sleep(140)
                            }
                            const stem=output+'.'+variant+'.'+phase
                            await stopTrace(trace,stem+'.calibration.trace.json.gz')
                            const witnesses=[]
                            for(const [i,page] of windows.entries()){
                              const viewport=viewports[i]!,z=Math.min(1.75,viewport.width/880)
                              witnesses.push(await page.evaluate(({i,z,viewport,variant})=>{
                                const drv=window.__weftNotebookCamera!;
                                drv.set({x:viewport.width/2/z,y:viewport.height/2/z-385,z})
                                const target=(variant==='weft'?document.querySelector('.tl-container'):document.querySelector('.tl-container')) as HTMLElement
                                if(!target)throw Error('No actual tldraw target');
                                const r=target.getBoundingClientRect()
                                const ck=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2)
                                if(!ck||!target.contains(ck))throw Error('Editor center is obscured by '+ck?.className)
                                return {i, x:r.left+r.width/2,y:r.top+r.height/2,w:r.width,h:r.height,dpr:devicePixelRatio}
                              },{i,z,viewport,variant}))
                            }
                            const inputs=await Promise.all(windows.map(p=>p.context().newCDPSession(p)))
                            await Bun.sleep(320)
                            await trace.send('Tracing.start',traceOptions as any)
                            const startEpochMs=Date.now()+750
                            const observers=windows.map((p,i)=>p.evaluate(watchWindow,{i,startEpochMs,total:pathDurationMs,kind:variant}))
                            // Host time is independent of Chromium callback and event timings.
                            // Precisely identical deltas and slot counts for all windows and variants.
                            const count=Math.round(pathDurationMs/(1000/120));
                            const sent:Array<{slot:number,late:number,shouldAt:number,enqueueAt:number}>=[]
                            const failures:string[]=[]; const drains:Promise<unknown>[]=[]
                            const when=Date.now()-performance.now()+performance.now()
                            for(let i=0;i<count;i++){
                              const shouldAt=startEpochMs+(1000/120)*i
                              await Bun.sleep(Math.max(0,shouldAt-Date.now()))
                              const enqueueAt=Date.now()
                              sent.push({slot:i,late:enqueueAt-shouldAt,shouldAt,enqueueAt})
                              const angle=(i/count)*4*Math.PI
                              const delta=(phase==='zoom'?(process.env.WEFT_WHEEL_DENSE_TRACE==='1'?-.62:5.5):11.5);
                              for(const [j,input] of inputs.entries()){
                                const xy=witnesses[j]!
                                drains.push(input.send('Input.dispatchMouseEvent',{type:'mouseWheel',x:xy.x,y:xy.y,
                                  deltaX:phase==='pan'?delta*Math.cos(angle):0,
                                  deltaY:phase==='zoom'?delta*Math.sin(angle):delta*Math.sin(angle),
                                  modifiers:phase==='zoom'?2:0,
                                  timestamp:shouldAt/1000}).catch(e=>{failures.push(String(e))}))
                              }
                            }
                            const results=await Promise.all(observers)
                            await Promise.all(drains)
                            await Promise.all(inputs.map(x=>x.detach()))
                            await stopTrace(trace,stem+'.trace.json.gz');await trace.detach()
                            for(const r of results){
                              if(r.input.length<35||r.input.some(e=>!e.trusted)||r.changed<20||r.hidden)
                                throw Error('Unqualified native input/witness: '+JSON.stringify({input:r.input.length,changed:r.changed,hidden:r.hidden,failures:failures.slice(0,4)}))
                            }
                            const lastBad=results.reduce((a,b)=>a+b.samePoseMisses,0)
                            gestures.push({phase,results,sent,failures,witnesses,lastBad})
                        }
                        runs.push({ trial: trial + 1, variant, bounds, idle, proof, gestures })
                        if (output) await Bun.write(output, JSON.stringify({ ...comparisonMeta, runs }, null, 2) + '\n')
                        console.log(JSON.stringify({ ...comparisonMeta, trial: trial + 1, variant, idle,
                            gestures: gestures.map(({ phase, results }) => ({
                                phase, results: results.map(({ samples, ...row }) => row),
                            })),
                        }))
                    } finally { await Promise.all(contexts.map(ctx => ctx.close())) }
                }
            }
        } else if (split) {
            const runs = []
            for (let trial = 0; trial < trials; trial++) {
                const contexts = []
                try {
                    for (let i = 0; i < windowCount; i++) contexts.push(await context(true))
                    const windows = []
                    for (const ctx of contexts) windows.push(await ctx.newPage())
                    const bounds = await tileWindows(browser, windows)
                    const proof=[];for(const [i,page] of windows.entries()){await page.bringToFront(); proof.push(await openDense(page,pages,key!,densePages[i]!))}
                    const idle = (await Promise.all(windows.map(idleCadence))).map(cadence)
                    const viewports = await Promise.all(windows.map(page => page.evaluate(() => ({
                        width: innerWidth, height: innerHeight, dpr: devicePixelRatio, visibility: document.visibilityState,
                    }))))
                    if (viewports.some(viewport => viewport.visibility !== 'visible')) throw Error('All editors must remain visible')
                    if (capture && trial === trials - 1) {
                        for (const [i, page] of windows.entries()) {
                            await page.screenshot({ path: capture.replace(/\.png$/i, '') + (windowCount === 2 ? (i ? '-right.png' : '-left.png') : '-window-' + (i + 1) + '.png') })
                        }
                        await Bun.sleep(350)
                    }
                    const gestures = []
                    for (const phase of ['pan', 'zoom'] as const) {
                        await windows[0].bringToFront()
                        await fitPage(windows[0])
                        const focused = await motion(windows[0], phase, idle[0]!.budget)
                        await Promise.all(windows.map(fitPage))
                        const simultaneous = await Promise.all(windows.map((page, i) => motion(page, phase, idle[i]!.budget)))
                        const overlap = Math.min(...simultaneous.map(result => result.lastFrameAt))
                            - Math.max(...simultaneous.map(result => result.firstFrameAt))
                        const shortest = Math.min(...simultaneous.map(result => result.lastFrameAt - result.firstFrameAt))
                        if (overlap < shortest * 0.75) throw Error('The editor gestures did not meaningfully overlap')
                        gestures.push({ phase, focused, simultaneous, overlapMs: overlap })
                    }
                    runs.push({ trial: trial + 1, bounds, viewports, idle, proof, gestures })
                    if (output) await Bun.write(output, JSON.stringify({ ...meta, runs }, null, 2) + '\n')
                    console.log(JSON.stringify({ trial: trial + 1, viewports, idle,
                        gestures: gestures.map(({ phase, focused, simultaneous, overlapMs }) => ({
                            phase, oneEditor: focused.p95Ms, allEditors: simultaneous.map(result => result.p95Ms),
                            cameraChanges: simultaneous.map(result => result.cameraChanges), overlapMs,
                        })),
                    }))
                } finally { await Promise.all(contexts.map(ctx => ctx.close())) }
            }
        } else {
            const runs = []
            for (let trial = 0; trial < trials; trial++) {
                const ctx = await context()
                try {
                    const page = await ctx.newPage()
                    page.setDefaultTimeout(90000)
                    await login(page)
                    await unlock(page, key!)
                    await page.bringToFront()
                    const { budget, hz, p95 } = cadence(await idleCadence(page))
                    const path = [
                        { i: 0, kind: 'cold-open' }, { i: 1, kind: 'first-visit' },
                        { i: pageCount - 2, kind: 'first-visit' }, { i: pageCount - 1, kind: 'first-visit' },
                        { i: 0, kind: 'revisit' }, { i: 1, kind: 'revisit' }, { i: pageCount - 1, kind: 'revisit' },
                    ]
                    const openings = []
                    let current = 0
                    for (const { i, kind } of path) {
                        const link = kind === 'cold-open'
                            ? page.getByRole('link', { name, exact: true }).and(page.locator('.wf-library-card-link'))
                            : page.getByRole('navigation', { name: 'Pages', exact: true })
                                .getByRole('link', { name: 'Page ' + (i + 1), exact: true })
                        if (kind !== 'cold-open') await button(page, 'Page ' + (current + 1)).click()
                        await link.waitFor({ state: 'visible' })
                        await page.evaluate(() => Object.assign(window, { weftBenchClickedAt: undefined }).weftBenchClickedAt)
                        await link.click()
                        const ms = await ready(page, pages[i]!, i + 1)
                        const verification = await bitmap(page, i + 1)
                        openings.push({ page: i + 1, kind, ms, ...verification })
                        current = i
                    }
                    if (capture && trial === trials - 1) {
                        await page.screenshot({ path: capture })
                        // Let the optional capture finish without entering the motion clock.
                        await Bun.sleep(350)
                    }
                    const gestures = [await motion(page, 'pan', budget), await motion(page, 'zoom', budget)]
                    runs.push({ trial: trial + 1, idleHz: hz, idleP95Ms: p95, frameBudgetMs: budget, openings, gestures })
                    console.log(JSON.stringify({
                        trial: trial + 1, idleHz: hz, idleP95Ms: p95, openings,
                        gestures: gestures.map(({ intervalsMs, ...row }) => ({ ...row, sampleCount: intervalsMs.length })),
                    }))
                    if (output) await Bun.write(output, JSON.stringify({ ...meta, runs }, null, 2) + '\n')
                } finally { await ctx.close() }
            }
        }
    } finally { await browser.close() }
} finally { await relay.stopAndWait() }

import { paperProRasterScale } from '@weft/rm-ink'
import type { CameraPose } from '../../../bench/notebook-camera'
import type { Band } from './command-bands'
import { Pen } from '@weft/rm-format'
import type { NativeStroke } from '@weft/rm-ink/paper-pro'
import { useLayoutEffect, useRef } from 'react'
import { react, useEditor } from 'tldraw'
import type { StudioController } from './controller'
import { inkPlacement, viewportCamera } from './ink-camera-placement'
import { paperProOpeningReservation, paperProPaint } from './ink-ownership'
import { meshSurface } from './scene-mesh'
import { gpuGrain } from './ordered-ops'
import { viewerInkColor } from '@weft/rm-ink/paper-pro'
import { startResident } from './resident-renderer/driver'
import { orderedReceipts } from './resident-renderer/order-slots'


const retainedPens = new Set([
    Pen.PENCIL_2,
    Pen.MARKER_2,
    Pen.BALLPOINT_2,
    Pen.FINELINER_2,
    Pen.FINELINER_1,
    Pen.CALLIGRAPHY,
    Pen.MECHANICAL_PENCIL_2,
    Pen.PAINTBRUSH_2,
    Pen.HIGHLIGHTER_2,
    Pen.SHADER,
])

export function RetainedSceneInk({
    controller,
    confirmedBlank,
    onFallback,
}: {
    controller: StudioController
    confirmedBlank: boolean
    onFallback: () => void
}) {
    const editor = useEditor()
    const host = useRef<HTMLDivElement>(null)
    const blank = useRef(confirmedBlank)
    useLayoutEffect(() => {
        blank.current = confirmedBlank
        controller.onPaperProInkImported?.()
    }, [confirmedBlank, controller])
    useLayoutEffect(() => {
        const parent = host.current!
        const owner = paperProPaint(editor)
        const openingReservation = paperProOpeningReservation(editor)
        const container = editor.getContainer()
        const surface = document.createElement('canvas')
        surface.setAttribute('data-weft-paper-pro-ink', '')
        Object.assign(surface.style, {
            position: 'absolute',
            left: '0',
            top: '0',
            transformOrigin: '0 0',
            pointerEvents: 'none',
            imageRendering: 'pixelated',
            maxWidth: 'none',
            display: 'none',
        })
        parent.append(surface)
        const place = inkPlacement(parent.parentElement!, editor)
        const benchmark=import.meta.env.MODE==='benchmark'&&location.hostname==='127.0.0.1'
        // Default on when WebGPU is available. The driver still qualifies the
        // actual Apple Metal adapter and refuses unsupported native geometry.
        // Only the disposable benchmark build can switch between A/B arms.
        const residentRequested=benchmark?(window as any).__weftResidentGPUEnabled===true:!!(navigator as Navigator & {gpu?: unknown}).gpu
        const resident=residentRequested?startResident(()=>{
            if(!active)return
            ownerGpu=undefined
            if(!benchmark)flushPendingZoom()
            if(activeGpu){resetGpuLayers();previous='';draw()}
        }):undefined
        if(benchmark&&resident&&(window as any).__weftResidentFaultProof){
            ;(window as any).__weftInjectResidentFault=(kind:'unsupported'|'loss')=>resident.injectForProof(kind)
        }
        const createLayer=(name:string)=>{
            const c=document.createElement('canvas')
            Object.assign(c.style,{position:'absolute',left:'0',top:'0',transformOrigin:'0 0',pointerEvents:'none',imageRendering:'pixelated',maxWidth:'none',display:'none'})
            c.dataset[name]=''
            parent.append(c)
            return c
        }
        const publishProbe=benchmark&&residentRequested&&(window as any).__weftResidentPublishProbe===true
        const maxPendingGpu=residentRequested&&(!benchmark||(window as any).__weftResidentTwo===true)?2:1
        const alignRaf=benchmark&&residentRequested&&(window as any).__weftResidentRaf===true
        const rafMetrics={ready:0,shown:0,replaced:0,stale:0,wait:[] as number[]}
        if(alignRaf)(window as any).__weftResidentRafMetrics=rafMetrics
        let latch:{slot:number;stamp:number;cb:()=>void}|undefined,raf=0
        const projectedSurfaces=resident?Array.from({length:maxPendingGpu+(alignRaf?2:1)},()=>createLayer('residentGpuInk')):[]
        const occupied=new Set<number>()
        const fifo=maxPendingGpu===2&&!alignRaf&&(!benchmark||(window as any).__weftResidentOrderedFifo===true)?orderedReceipts():undefined
        const cpuConveyor=!!fifo&&(!benchmark||(window as any).__weftResidentConveyor===true)
        let coreLease=0;
        const fifoStats={admitted:0,prepared:0,sealed:0,afterDispose:0,overlap:0,invalidated:0,multiSameTask:0,cpuReleased:0}
        if(benchmark&&fifo)(window as any).__weftResidentFifoStats=fifoStats
        let sequence=0,lastPublishedSequence=0
        let visibleIndex=-1
        const useOpacity=benchmark&&(window as any).__weftResidentOpacity===true
        function exposed(c:HTMLCanvasElement,visible:boolean){
            c.style.visibility=useOpacity||visible?'visible':'hidden'
            c.style.opacity=useOpacity&&!visible?'0':'1'
        }
        for(const c of projectedSurfaces){
            c.setAttribute('data-weft-paper-pro-ink','')
            c.style.display='block';c.style.willChange='opacity';exposed(c,false)
        }
        const stableFront=benchmark&&resident&&(window as any).__weftResidentBitmap===true?createLayer('residentGpuInk'):undefined
        if(stableFront){stableFront.setAttribute('data-weft-paper-pro-ink','');exposed(stableFront,false)}
        const suffixSurface=resident?createLayer('residentSuffixInk'):undefined
        let suffixMesh:ReturnType<typeof meshSurface>|undefined
        let ownerGpu:number|undefined, ownerScene:NativeStroke[]|undefined, hasSuffix=false
        let activeGpu=false
        const resetGpuLayers=()=>{
            activeGpu=false
            visibleIndex=-1
            for(const projected of projectedSurfaces){exposed(projected,false);delete projected.dataset.camera}
            if(stableFront){exposed(stableFront,false);delete stableFront.dataset.camera}
            if(suffixSurface){suffixSurface.style.display='none';delete suffixSurface.dataset.camera}
        }
        let mesh: ReturnType<typeof meshSurface> | undefined
        let strokes: NativeStroke[] = []
        let loaded: NativeStroke[] | undefined
        let active = true
        let fallingBack = false
        let queued = false
        let reserved = false
        let published = false
        let paints = 0
        let previous = ''
        let warmStarted=false, warmTimer:number|undefined
        function queueOpenWarm(view:ReturnType<typeof viewportCamera>,key:string,tries=0){
            if(warmStarted||tries>=4||!active||fallingBack||(!benchmark||!hostWindow.__weftWarmAtOpen))return
            warmTimer=window.setTimeout(()=>{
                if(!active||fallingBack||!mesh||JSON.stringify(viewportCamera(editor))!==key)return
                if(mesh.warm(view))warmStarted=true
                else queueOpenWarm(view,key,tries+1)
            },75)
        }

        function reserve(value: boolean) {
            if (reserved === value) return
            reserved = value
            openingReservation.set(value)
        }

        function hide() {
            reserve(false)
            previous = ''
            resetGpuLayers()
            surface.style.display = 'none'
            delete surface.dataset.camera
            delete parent.dataset.camera
            if (!published) return
            published = false
            owner.set(false)
            container.removeAttribute('data-weft-ink-ready')
        }

        function fallback() {
            if (!active || fallingBack) return
            if(!benchmark)flushPendingZoom()
            if (fallingBack) return
            fallingBack = true
            hide()
            onFallback()
        }

        function prepare() {
            mesh ??= meshSurface(surface)
            if (loaded !== strokes) {
                mesh.load(strokes)
                loaded = strokes
                queueResident()
            }
            return mesh
        }

        function queueResident(){
            if(!resident||!mesh||ownerScene===strokes||!active)return
            ownerGpu=undefined
            const source=ownerScene=strokes,g=mesh.nativeResidentGeometry()
            const status={source:source.length,ordered:g?.count??null,reason:'pending'}
            if(benchmark)(window as any).__weftResidentStatus=status
            if(!g||g.count>10000||g.count>source.length){status.reason='Geometry admission';return}
            // Ordered opaque replacement permits a separate terminal layer, never
            // a skipped middle object. Native GL paints this layer at every exact pose.
            const suffix=source.slice(g.count)
            if(suffix.length>16||suffix.some(({line,argb})=>{
                const rgb=viewerInkColor(line.tool,line.color,argb)
                return line.tool!==Pen.MARKER_2||!gpuGrain({line,argb})||rgb[3]!==255||rgb.slice(0,3).every(n=>n===255)
            })){status.reason='Terminal layer admission';return}
            try{
              hasSuffix=suffix.length>0
              if(hasSuffix&&suffixSurface){
                suffixMesh??=meshSurface(suffixSurface)
                suffixMesh.load(suffix)
                if(!suffixMesh.nativeResidentIsGrainOnly()){status.reason='Terminal layer still contains ordered ink';return}
              }
              void resident.load(g).then(id=>{if(active&&source===strokes){ownerGpu=id;status.reason='ready'}},e=>{status.reason=String(e)})
            }catch{return}
        }
        function fitsViewport({ width, height }: ReturnType<typeof viewportCamera>) {
            return width > 0 && height > 0 && width * height <= 16_777_216
        }

        function prepareForOpening() {
            const root = container.closest('[data-testid="editor-root"]')
            if (!container.closest('[inert]') || !root?.querySelector('.wf-editor-opening') ||
                !fitsViewport(viewportCamera(editor))) {
                reserve(false)
                return
            }
            try {
                prepare()
                const gl = surface.getContext('webgl2')
                if (!gl || gl.isContextLost() || gl.getError() !== gl.NO_ERROR) {
                    throw Error('Unable to prepare ink geometry')
                }
                reserve(true)
            } catch {
                fallback()
            }
        }

        let pendingAtomic:{key:string;bands?:Band[]}|undefined, wait=false
        let queuedPose:{target:CameraPose;commit:(p:CameraPose)=>void;at:number}|undefined
        const hostWindow=window as any
        const commits: Array<{inputAt:number,workAt:number,commandsAt:number,commitAt:number,target:CameraPose,band:boolean}>=[]
        function turn(dispatchOnly=false){
            if((residentRequested?occupied.size>=maxPendingGpu:wait)||(cpuConveyor&&coreLease!==0)||!queuedPose||!active||fallingBack)return
            const {target,commit,at}=queuedPose;queuedPose=undefined;const workAt=performance.now()
            const src=strokes,current=viewportCamera(editor),lease=motionLease
            const scale=paperProRasterScale(target.z*devicePixelRatio)
            const view={...current,scale,rasterScale:scale,facePhases:undefined,
                x:Math.round(target.x*target.z*devicePixelRatio),y:Math.round(target.y*target.z*devicePixelRatio)}
            if(residentRequested){
                const epoch=ownerGpu,nextIndex=projectedSurfaces.findIndex((_,i)=>i!==visibleIndex&&!occupied.has(i)&&i!==latch?.slot),projectedSurface=projectedSurfaces[nextIndex],stamp=++sequence
                if(resident&&epoch!==undefined&&projectedSurface&&suffixSurface&&view.width===surface.width&&view.height===surface.height&&!view.landscape){
                    wait=true
                    occupied.add(nextIndex)
                    if(fifo){fifo.admit(stamp);fifoStats.admitted++;if(occupied.size>1)fifoStats.overlap++}
                    if(cpuConveyor)coreLease=stamp;
                    const enqueued=cpuConveyor?()=>{
                        if(coreLease!==stamp)return;
                        coreLease=0;fifoStats.cpuReleased++;
                        turn();
                    }:undefined
                    void resident.prepare(view,epoch,projectedSurface,nextIndex,enqueued).then(async frame=>{
                        if(cpuConveyor&&coreLease===stamp)coreLease=0
                        if(!fifo)occupied.delete(nextIndex)
                        wait=occupied.size>0
                        if(!active||fallingBack){
                            if(fifo){fifoStats.afterDispose++;fifo.clear();occupied.clear()}
                            return
                        }
                        const commandsAt=performance.now()
                        if(fifo)fifoStats.prepared++
                        const publish=()=>{
                        if(!active||fallingBack||(!benchmark&&lease!==motionLease)||stamp<=lastPublishedSequence){rafMetrics.stale++;turn();return}
                        if(cpuConveyor){
                            const viewport=viewportCamera(editor)
                            if(src!==strokes||ownerGpu!==epoch||viewport.width!==view.width||viewport.height!==view.height||viewport.landscape!==view.landscape){
                                fifoStats.invalidated++;turn();return
                            }
                        }
                        lastPublishedSequence=stamp
                        const publishEnter=publishProbe?performance.now():0
                        let suffixStart=0,suffixEnd=0,markerPaintEnd=0,showStart=0,showEnd=0
                        let accepted=false
                        if(frame&&src===strokes&&ownerGpu===epoch&&view.width===surface.width&&view.height===surface.height){
                            try{
                                if(hasSuffix){
                                    if(publishProbe)suffixStart=performance.now()
                                    if(suffixSurface.width!==view.width)suffixSurface.width=view.width
                                    if(suffixSurface.height!==view.height)suffixSurface.height=view.height
                                    suffixMesh!.paint(view)
                                    if(publishProbe)markerPaintEnd=performance.now()
                                    const gl=suffixSurface.getContext('webgl2')
                                    if(!gl||gl.isContextLost()||gl.getError()!==gl.NO_ERROR)throw Error('exact terminal layer failed')
                                    if(publishProbe)suffixEnd=performance.now()
                                }
                                if(publishProbe)showStart=performance.now()
                                accepted=frame.show(stableFront)
                                if(publishProbe)showEnd=performance.now()
                            }catch{}
                        }
                        wait=occupied.size>0
                        if(!active||fallingBack)return
                        accepted&&=src===strokes&&ownerGpu===epoch
                        const sdkStart=publishProbe?performance.now():0
                        if(publishProbe){
                            ;(window as any).__weftResidentSdkPhases=undefined
                            ;(window as any).__weftResidentCaptureSdk=true
                            if((window as any).__weftResidentDetailProbe)(window as any).__weftResidentSdkDetails={}

                        }
                        commit(target)
                        const sdkEnd=publishProbe?performance.now():0
                        const sdkPhases=publishProbe?(window as any).__weftResidentSdkPhases:undefined
                        const sdkDetails=publishProbe?(window as any).__weftResidentSdkDetails:undefined
                        if(publishProbe){
                            ;(window as any).__weftResidentCaptureSdk=false
                            ;(window as any).__weftResidentSdkDetails=undefined
                        }
                        let placementEnd=0
                        if(accepted){
                            const camera=JSON.stringify(view)
                            for(const c of projectedSurfaces)if(c!==projectedSurface){exposed(c,false);delete c.dataset.camera}
                            const front=stableFront??projectedSurface
                            place(front,view,view,true)
                            exposed(front,true);visibleIndex=stableFront?-1:nextIndex
                            if(hasSuffix){place(suffixSurface,view,view,true);suffixSurface.dataset.camera=camera}
                            else suffixSurface.style.display='none'
                            front.dataset.camera=parent.dataset.camera=camera
                            surface.style.display='none';delete surface.dataset.camera
                            activeGpu=true;previous=camera;parent.dataset.paints=String(++paints)
                            if(publishProbe)placementEnd=performance.now()
                            if(alignRaf){rafMetrics.shown++;rafMetrics.wait.push(performance.now()-commandsAt)}
                        }else{resetGpuLayers();previous='';draw()}
                        if(benchmark)commits.push({inputAt:at,workAt,commandsAt,commitAt:performance.now(),target,band:false,gpu:accepted,directMode:accepted?frame?.directMode:null,arithmetic:accepted?frame?.arithmetic:null,
                            ...(publishProbe&&accepted?{publish:{publishEnter,suffixStart,suffixEnd,markerPaintEnd,showStart,showEnd,sdkStart,sdkEnd,placementEnd,sdkPhases,sdkDetails}}:{})} as any)
                        if(commits.length>1200)commits.shift()
                        turn()
                        }
                        if(fifo){
                            const drained=fifo.complete(stamp,()=>{
                              occupied.delete(nextIndex)
                              wait=occupied.size>0
                              fifoStats.sealed++
                              publish()
                            })
                            if(drained>1)fifoStats.multiSameTask+=drained-1
                        }else if(alignRaf&&frame&&stamp>lastPublishedSequence){
                           if(latch&&latch.stamp>stamp){rafMetrics.stale++;turn();return}
                           if(latch)rafMetrics.replaced++
                           rafMetrics.ready++
                           latch={slot:nextIndex,stamp,cb:publish}
                           if(!raf)raf=requestAnimationFrame(()=>{
                               raf=0;const chosen=latch;latch=undefined;chosen?.cb()
                           })
                           turn()
                        }else publish()
                    })
                }else{
                    if(fifo&&occupied.size){queuedPose={target,commit,at};return}
                    lastPublishedSequence=stamp;commit(target);draw();queueResident();turn()
                }
                return
            }
            function finish(bands?:Band[]){
                const commandsAt=performance.now()
                wait=false
                if(!active||fallingBack)return
                if(loaded===src&&strokes===src&&view.width===surface.width&&view.height===surface.height){
                    const next=queuedPose?.target
                    const later=next&&paperProRasterScale(next.z*devicePixelRatio)!==view.scale
                    // A completely staged frame no longer reads workers' scratch buffers. Dispatch
                    // only the next exact pose's CPU work; its GPU uploads are task continuations and
                    // can't run until the previous synchronous GL draw has already been submitted.
                    if(benchmark&&bands&&hostWindow.__weftOverlapPose&&later&&mesh?.canOverlap(view,bands.length))turn(true)
                    pendingAtomic={key:JSON.stringify(view),bands}
                }
                commit(target)
                draw()
                if(benchmark)commits.push({inputAt:at,workAt,commandsAt,commitAt:performance.now(),target,band:!!bands})
                if(commits.length>1200)commits.shift()
                turn()
            }
            try{
                const pending=prepare().prepare(view)
                if(pending){wait=true;void pending.then(finish,()=>finish());return}
                if(dispatchOnly){queuedPose={target,commit,at};return}
                finish()
            }catch{if(dispatchOnly)queuedPose={target,commit,at};else {commit(target);draw()}}
        }
        function applyAtomic(target:CameraPose,commit:(p:CameraPose)=>void){
            queuedPose={target,commit,at:performance.now()}
            if(benchmark&&wait&&maxPendingGpu===1&&resident&&ownerGpu!==undefined){
                const current=viewportCamera(editor),scale=paperProRasterScale(target.z*devicePixelRatio)
                resident.prefetch({...current,scale,
                    x:Math.round(target.x*target.z*devicePixelRatio),y:Math.round(target.y*target.z*devicePixelRatio)},ownerGpu)
            }
            turn()
        }
        const benchEditor=editor as unknown as { __weftNativeZoom?: {
            target():CameraPose|undefined
            submit(p:CameraPose,commit:(p:CameraPose)=>void):boolean
            eager():boolean
            preferExactCull():boolean
            flushPending():void
            beforeExternalCamera():void
        }}
        let logicalZoom:CameraPose|undefined
        let pendingZoom: { target: CameraPose; commit: (p: CameraPose) => void }|undefined
        let motionLease=0, ownCameraCommit=false
        function commitZoom(target:CameraPose,commit:(p:CameraPose)=>void) {
            ownCameraCommit=true
            try { commit(target) } finally { ownCameraCommit=false }
        }
        function cancelPendingZoom() {
            motionLease++
            queuedPose=undefined
            pendingAtomic=undefined
            logicalZoom=undefined
            pendingZoom=undefined
            // Do not release occupied canvas leases here: old GPU work can
            // still write them. Their own receipts will retire the slots.
        }
        function flushPendingZoom() {
            if(!pendingZoom||ownCameraCommit)return
            const {target,commit}=pendingZoom
            cancelPendingZoom()
            commitZoom(target,commit)
            draw()
        }
        const acceptedNativeZoom:{at:number,target:CameraPose,eager:boolean}[]=[]
        function eligibleZoom() {
            if(!active||fallingBack||strokes.length<160||!controller.initialCameraReady.get())return false
            if(benchmark)return true
            // Do not defer any product camera event until the same scene has
            // a qualified, ready exact GPU path. Other brushes and devices
            // continue taking the existing synchronous renderer.
            if(!resident||ownerGpu===undefined||loaded!==strokes||ownerScene!==strokes)return false
            const view=viewportCamera(editor)
            return !view.landscape&&view.width===surface.width&&view.height===surface.height&&fitsViewport(view)&&
                view.width>=64&&view.height>=64&&view.width*view.height<=4_200_000
        }
        const nativeZoom={
            eager:()=>eligibleZoom()&&(!benchmark||(window as any).__weftEagerNativeWheel===true),
            preferExactCull:()=>!benchmark&&eligibleZoom(),
            target:()=>active&&!fallingBack?logicalZoom:undefined,
            submit(p:CameraPose,commit:(p:CameraPose)=>void){
                if(!eligibleZoom()){if(!benchmark)flushPendingZoom();return false}
                if(!benchmark){
                    const scale=paperProRasterScale(p.z*devicePixelRatio)
                    if(!Number.isFinite(scale)||scale<=0||scale>2.1||
                        Math.max(Math.abs(p.x*p.z*devicePixelRatio),Math.abs(p.y*p.z*devicePixelRatio))>65536){
                        flushPendingZoom();return false
                    }
                }
                logicalZoom=p
                if(!benchmark)pendingZoom={target:p,commit}
                if(benchmark){
                    acceptedNativeZoom.push({at:performance.now(),target:p,eager:(editor as any).__weftEagerWheel===true})
                    if(acceptedNativeZoom.length>1400)acceptedNativeZoom.shift()
                }
                applyAtomic(p,target=>{
                    commitZoom(target,commit)
                    if(logicalZoom===p)logicalZoom=undefined
                    if(pendingZoom?.target===p)pendingZoom=undefined
                })
                return true
            },
            flushPending:()=>{if(!benchmark)flushPendingZoom()},
            beforeExternalCamera:()=>{if(!benchmark&&!ownCameraCommit&&pendingZoom)cancelPendingZoom()},
        }
        if(!benchmark&&residentRequested)benchEditor.__weftNativeZoom=nativeZoom
        if(benchmark){
            if(hostWindow.__weftNativeZoomEnabled){
                benchEditor.__weftNativeZoom=nativeZoom
                hostWindow.__weftAcceptedNativeZoom=acceptedNativeZoom
            }
            if(hostWindow.__weftAtomicEnabled)hostWindow.__weftApplyAtomicPose=applyAtomic
            hostWindow.__weftAtomicCommits=commits
        }
        function draw() {
            if (!active || fallingBack || !strokes.length || !controller.initialCameraReady.get()) return
            const view = viewportCamera(editor)
            if (!fitsViewport(view)) {hide();return}
            const camera=JSON.stringify(view)
            if(loaded===strokes&&previous===camera)return
            if(activeGpu)resetGpuLayers()
            const resized=surface.width!==view.width||surface.height!==view.height
            try{
                const currentMesh=prepare()
                if(resized){surface.width=view.width;surface.height=view.height}
                const bands=pendingAtomic?.key===camera?pendingAtomic?.bands:undefined
                pendingAtomic=undefined
                currentMesh.paint(view,bands)
                place(surface,view,view,!resized)
            }catch{fallback();return}
            if(!previous)queueOpenWarm(view,camera)
            previous=camera
            published=true
            surface.dataset.camera=parent.dataset.camera=camera
            parent.dataset.paints=String(++paints)
            container.setAttribute('data-weft-ink-ready','')
            owner.set(strokes.length>=160?'batch':'canvas')
            reserve(false)
        }

        function schedule() {
            if (queued) return
            queued = true
            queueMicrotask(() => {
                queued = false
                draw()
            })
        }

        function reload() {
            if (!active || fallingBack) return
            const scene = blank.current || controller.hasBlankInkPage() ? controller.paperProInkScene() : undefined
            const next = scene?.strokes ?? []
            if (scene?.foreground || next.some(({ line }) => !retainedPens.has(line.tool))) {
                fallback()
                return
            }
            if (strokes.length === next.length && next.every((s, i) => s.line === strokes[i]!.line && s.argb === strokes[i]!.argb)) return
            strokes = next
            ownerGpu=undefined;ownerScene=undefined;resetGpuLayers()
            if(!benchmark)flushPendingZoom()
            if (!strokes.length) {
                hide()
                mesh?.clear()
                loaded = undefined
            } else if (controller.initialCameraReady.get()) schedule()
            else prepareForOpening()
        }

        controller.onPaperProInkImported = reload
        surface.addEventListener('webglcontextlost', fallback)
        const stopDoc = editor.store.listen(({ changes }) => {
            if (Object.keys(changes.added).length || Object.keys(changes.removed).length ||
                Object.values(changes.updated).some(([before, after]) =>
                    before.typeName === 'shape' && after.typeName === 'shape' &&
                    (before.meta.rmPointData || after.meta.rmPointData || before.type === 'device-text' ||
                     before.index !== after.index || before.opacity !== after.opacity || before.parentId !== after.parentId))) reload()
        }, { scope: 'document' })
        const stopCamera = react('Current ink camera', () => {
            editor.getCamera()
            editor.getViewportScreenBounds()
            if (!controller.initialCameraReady.get() || !strokes.length) return
            // The opening signal follows SDK camera restoration. Publish the
            // prepared scene in the same task before releasing its reservation.
            if (reserved) draw()
            else schedule()
        })
        const resize=()=>{if(!benchmark)flushPendingZoom();schedule()}
        window.addEventListener('resize', resize)
        reload()
        return () => {
            active = false
            if(benchEditor.__weftNativeZoom===nativeZoom)delete benchEditor.__weftNativeZoom
            if(warmTimer!==undefined)clearTimeout(warmTimer)
            if(hostWindow.__weftApplyAtomicPose===applyAtomic)delete hostWindow.__weftApplyAtomicPose
            stopCamera()
            stopDoc()
            if (controller.onPaperProInkImported === reload) controller.onPaperProInkImported = undefined
            window.removeEventListener('resize', resize)
            surface.removeEventListener('webglcontextlost', fallback)
            hide()
            surface.remove()
            mesh?.dispose()
            fifo?.clear()
            resident?.dispose();suffixMesh?.dispose();projectedSurfaces.forEach(c=>c.remove());stableFront?.remove();suffixSurface?.remove()
            if(raf)cancelAnimationFrame(raf);latch=undefined
            if(benchmark&&resident&&(window as any).__weftResidentFaultProof)delete (window as any).__weftInjectResidentFault
        }
    }, [controller, editor, onFallback])
    return <div ref={host} data-retained-page-ink="" style={{ display: 'contents' }} />
}

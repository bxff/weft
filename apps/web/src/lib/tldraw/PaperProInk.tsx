import { useLayoutEffect, useRef } from 'react'
import { react, useEditor, type Editor, type TLShapeId } from 'tldraw'
import { coversVisibleInk, inkOverview, visibleArea } from './ink-overview'
import { paperProViewRaster } from './page-camera'
import type { NativeStroke, NativeRasterRegion } from '@weft/rm-ink/paper-pro'
import type { StudioController } from './controller'
import type { InkRequest, NotesCamera, PackedStroke } from './paper-pro.worker'
import { paperProPaint } from './ink-ownership'
import { inkPreview, type InkSample } from './ink-preview'
import { canProjectSimpleEditor } from './device-text-ascii-edit'
import { notesRasterSetup, prepareNotesTextPaint, sameNotesPaint, type NotesTextPaint } from './native-notes-text'
import type { DeviceTextShape } from './DeviceTextShapeUtil'

function viewportCamera(editor: Editor): NotesCamera {
    const { w, h } = editor.getViewportScreenBounds()
    const { x, y, z } = editor.getCamera()
    const pixelRatio = window.devicePixelRatio
    const width = Math.round(w * pixelRatio)
    const height = Math.round(h * pixelRatio)
    const { scale, facePhases, landscape } = paperProViewRaster(editor, pixelRatio, width, height)
    return {
        width, height, scale, rasterScale: scale, facePhases, landscape,
        x: Math.round(x * z * pixelRatio), y: Math.round(y * z * pixelRatio),
    }
}

// tldraw sets a scale/translation on its HTML layer, around a CSS transform
// origin. Measure the untransformed offset when publishing a viewport. During
// input, the current inline transform is sufficient and avoids a layout flush.
function inkPlacement(layer: HTMLElement, editor: Editor) {
    let offset: { x: number; y: number; ox: number; oy: number } | undefined
    return (canvas: HTMLCanvasElement, source?: NotesCamera, current?: NotesCamera, moving = false) => {
        const matrix = new DOMMatrix(layer.style.transform)
        if (!moving || !offset) {
            const bounds = layer.getBoundingClientRect()
            const viewport = editor.getViewportScreenBounds()
            const origin = getComputedStyle(layer).transformOrigin.split(' ')
            const ox = parseFloat(origin[0]!), oy = parseFloat(origin[1]!)
            offset = { ox, oy, x:bounds.left - viewport.x - matrix.e - (1 - matrix.a) * ox,
                y:bounds.top - viewport.y - matrix.f - (1 - matrix.d) * oy }
        }
        matrix.e += offset.x + (1 - matrix.a) * offset.ox
        matrix.f += offset.y + (1 - matrix.d) * offset.oy
        canvas.style.width = canvas.width + 'px'
        canvas.style.height = canvas.height + 'px'
        const transform = matrix.inverse().scale(1 / window.devicePixelRatio)
        if (current && source) {
            const ratio = current.scale / source.scale
            transform.translateSelf(current.x - ratio * source.x, current.y - ratio * source.y)
            transform.scaleSelf(ratio)
        }
        canvas.style.transform = transform.toString()
        canvas.style.display = 'block'
    }
}

export function PaperProInk({ controller }: { controller: StudioController }) {
    const editor = useEditor()
    const ref = useRef<HTMLCanvasElement>(null)
    const overviewRef = useRef<HTMLCanvasElement>(null)
    const previewRef = useRef<HTMLCanvasElement>(null)
    useLayoutEffect(() => {
        const canvas = ref.current!
        const place = inkPlacement(canvas.parentElement!, editor)
        const overview = overviewRef.current!
        const preview = previewRef.current!
        const raster = notesRasterSetup()
        const ctx = canvas.getContext('2d')
        if (!ctx || typeof Worker === 'undefined') return
        const container = editor.getContainer()
        const ownsPaint = paperProPaint(editor)
        let worker: Worker | undefined
        let version = 0
        let busy = false
        let eligible = false
        let failed = false
        let revision = 0
        const coverage = inkOverview(overview)
        let timer: ReturnType<typeof setTimeout> | undefined
        let requestedRevision = 0
        let requested: NotesCamera | undefined
        let submittedAt = 0
        let storeEditAt = 0
        let scene: NativeStroke[] = []
        let foreground: number | undefined
        let notes: NotesTextPaint | undefined
        let preparedShape: DeviceTextShape | undefined
        let preparedNotes: NotesTextPaint | undefined
        let ids = new Map<NativeStroke['line'], number>()
        let nextId = 0
        let published: NotesCamera | undefined
        let publishedEmpty = false
        let publishedNotes: number | undefined
        let gpu: ReturnType<typeof inkPreview> | null
        let hasGrain = false
        let sampled: NotesCamera | undefined
        let inkBounds: NativeRasterRegion | undefined
        let frame = 0
        let lastSample = -Infinity
        let warmup = 0
        const largeView = (view: NotesCamera) => view.width * view.height > 6_000_000
        const cancelWarmup = () => {
            if (warmup && typeof window.cancelIdleCallback === 'function') window.cancelIdleCallback(warmup)
            else window.clearTimeout(warmup)
            warmup = 0
        }
        const showCoverage = (current: NotesCamera) => {
            const visible = coverage.needed(current, publishedEmpty ? undefined : published)
            const sampling = preview.style.display === 'block'
            overview.style.display = visible && !sampling ? 'block' : 'none'
            canvas.style.display = published && !publishedEmpty && !sampling && !(visible && foreground !== undefined)
                ? 'block' : 'none'
        }
        const sampleLayers = (current: NotesCamera): InkSample[] => {
            const layers: InkSample[] = []
            if (coverage.needed(current, publishedEmpty ? undefined : published)) {
                const layer = coverage.layer
                if (layer) layers.push(layer)
            }
            if (published && !publishedEmpty && (!layers.length || foreground === undefined) &&
                visibleArea(published, current) > 0) {
                layers.push({ view: published, image: canvas, hasGrain, bounds: inkBounds })
            }
            return layers
        }
        const hide = () => {
            cancelWarmup()
            cancelAnimationFrame(frame)
            frame = 0
            sampled = undefined
            coverage.clear()
            ownsPaint.set(false)
            container.removeAttribute('data-weft-ink-ready')
            canvas.style.display = 'none'
            preview.style.display = 'none'
            delete canvas.dataset.camera
            delete canvas.dataset.notesPaintMs
            delete canvas.dataset.notesVersion
            container.removeAttribute('data-weft-exact-notes')
            published = undefined
            publishedNotes = undefined
        }
        // A large scene may still be preparing its overview when the user
        // travels to another part of the page. Let that viewport paint first.
        const needsCoverage = (view: NotesCamera) => {
            if (coverage.ready || notes) return false
            return visibleArea(published, view) < view.width * view.height - 0.5
        }
        const paint = () => {
            if (busy || !eligible || failed) return
            requested = viewportCamera(editor)
            if (published && editor.inputs.getIsPinching() && !needsCoverage(requested)) return
            requestedRevision = revision
            if (!requested.width || !requested.height || requested.width * requested.height > 16777216) {
                hide()
                return
            }
            busy = true
            submittedAt = performance.now()
            worker!.postMessage({
                id: version, camera: requested, skipEmpty: true,
                retain: notes ? {baseId:publishedNotes} : undefined,
            } satisfies InkRequest)
        }
        const schedule = (delay: number) => {
            version++
            clearTimeout(timer)
            timer = setTimeout(() => {
                timer = undefined
                if (published && editor.inputs.getIsPinching() && !needsCoverage(viewportCamera(editor))) present()
                else paint()
            }, delay)
        }
        const sameCamera = (a: NotesCamera | undefined, b: NotesCamera) =>
            a?.width === b.width && a.height === b.height && a.x === b.x && a.y === b.y && a.scale === b.scale && a.facePhases === b.facePhases && a.landscape === b.landscape
        const onFrame = ({ data }: MessageEvent) => {
            const receivedAt = performance.now()
            if (data.overview !== undefined) {
                const bitmap: ImageBitmap = data.bitmap
                if (data.overview !== revision || failed || !eligible) {
                    bitmap.close()
                    return
                }
                const view: NotesCamera = data.camera
                coverage.set(bitmap, view, data.hasGrain === true)
                if (ownsPaint.get()) {
                    coverage.place(canvas, publishedEmpty ? undefined : published, foreground !== undefined)
                    const current = viewportCamera(editor)
                    if (sampled && preview.style.display === 'block' && coverage.needed(current, publishedEmpty ? undefined : published)) {
                        sampled = undefined
                        present()
                    } else showCoverage(current)
                }
                return
            }
            busy = false
            // While coverage is cold, a camera may move faster than any
            // raster can finish. Publish a same-scene result in its original
            // page position and request the latest missing region next.
            const moved = data.id !== version
            const current = moved && requestedRevision === revision && eligible && !data.error &&
                !notes && !coverage.ready ? viewportCamera(editor) : undefined
            const retainedArea = current && !publishedEmpty ? visibleArea(published, current) : 0
            if (moved && (!current || data.empty || visibleArea(requested, current) <= retainedArea)) {
                if (timer === undefined) paint()
                return
            }
            if (!requested || !eligible || failed) return
            if (data.error) {
                eligible = false
                hide()
                return
            }
            const { width, height } = requested
            const stationary = published && published.width === width && published.height === height &&
                published.scale === requested.scale && published.x === requested.x && published.y === requested.y
            const surfaceWidth = data.empty ? 1 : width
            const surfaceHeight = data.empty ? 1 : height
            if (canvas.width !== surfaceWidth) canvas.width = surfaceWidth
            if (canvas.height !== surfaceHeight) canvas.height = surfaceHeight
            if (data.baseId !== undefined) {
                if (data.baseId !== publishedNotes || !stationary) {
                    publishedNotes = undefined
                    version++
                    paint()
                    return
                }
                const region = data.region
                if (region) {
                    ctx.putImageData(
                        new ImageData(data.pixels, region.right - region.left, region.bottom - region.top),
                        region.left, region.top,
                    )
                }
            } else if (!data.empty) ctx.putImageData(new ImageData(data.pixels, width, height), 0, 0)
            cancelAnimationFrame(frame)
            frame = 0
            sampled = undefined
            inkBounds = data.inkBounds
            hasGrain = data.hasGrain === true
            published = requested
            publishedEmpty = data.empty === true
            publishedNotes = data.notes ? data.id : undefined
            preview.style.display = 'none'
            if (publishedEmpty) canvas.style.display = 'none'
            else if (stationary && data.notes) canvas.style.display = 'block'
            else place(canvas, requested, current)
            coverage.place(canvas, publishedEmpty ? undefined : published, foreground !== undefined)
            if (coverage.ready) showCoverage(current ?? requested)
            ownsPaint.set(true)
            container.setAttribute('data-weft-ink-ready', '')
            canvas.dataset.camera = JSON.stringify(requested)
            container.toggleAttribute('data-weft-exact-notes', data.notes === true)
            if (data.notes) {
                canvas.dataset.notesPaintMs = String(data.paintMs)
                canvas.dataset.notesVersion = String(data.id)
                canvas.dataset.notesProfile = JSON.stringify({
                    submittedAt, receivedAt, storeEditAt, publishedAt: performance.now(), workerAt: data.workerAt,
                    timing: data.timing,
                    pixels: data.baseId === undefined ? width * height :
                        data.region ? (data.region.right - data.region.left) * (data.region.bottom - data.region.top) : 0,
                })
            } else {
                delete canvas.dataset.notesPaintMs
                delete canvas.dataset.notesVersion
            }
            cancelWarmup()
            if (!moved && hasGrain && !notes && largeView(published)) {
                // Upload a large backing once in idle time. Otherwise the first
                // wheel frame has to compile the shader and upload the entire page.
                const view = published
                const prepare = () => {
                    warmup = 0
                    if (published !== view || timer !== undefined || editor.inputs.getIsPinching() || !sameCamera(view, viewportCamera(editor))) return
                    if (gpu === undefined) gpu = inkPreview(preview) ?? null
                    if (gpu?.draw([{ image: canvas, view, hasGrain, bounds: inkBounds }], view)) {
                        // Show the identical settled pixels now so the compositor
                        // has the large surface ready before the next wheel step.
                        sampled = view
                        preview.style.width = canvas.style.width
                        preview.style.height = canvas.style.height
                        preview.style.transform = canvas.style.transform
                        preview.style.display = 'block'
                        showCoverage(view)
                    }
                }
                warmup = typeof window.requestIdleCallback === 'function'
                    ? window.requestIdleCallback(prepare) : window.setTimeout(prepare, 120)
            }
            if (moved && timer === undefined) paint()
        }
        const onError = () => {
            failed = true
            hide()
            worker?.terminate()
        }
        const startWorker = () => {
            const w = new Worker(new URL('./paper-pro.worker.ts', import.meta.url), { type: 'module' })
            w.onmessage = onFrame
            w.onerror = onError
            return w
        }
        if (raster) worker = startWorker()
        if (worker && raster) {
            worker.postMessage({primeNotesRaster:raster} satisfies InkRequest)
        }
        const reload = () => {
            if (failed) return
            const text = raster && editor.getShape('shape:device-text' as TLShapeId)
            if (raster && text?.type === 'device-text' && text !== preparedShape) {
                storeEditAt = performance.now()
                preparedShape = text
                const next = prepareNotesTextPaint(text, raster)
                if (!sameNotesPaint(preparedNotes, next)) {
                    preparedNotes = next
                }
            }
            const textPaint = text?.type === 'device-text' && text === preparedShape &&
                (text.id !== editor.getEditingShapeId() || canProjectSimpleEditor(text.props.richText))
                ? preparedNotes : undefined
            const exactLayer = textPaint && controller.paperProInkScene(true)
            const nextNotes = exactLayer ? textPaint : undefined
            const layer = exactLayer || controller.paperProInkScene()
            const next = layer?.strokes ?? []
            const index = layer?.textZIndex ?? layer?.foreground?.zIndex
            canvas.style.zIndex = overview.style.zIndex = preview.style.zIndex = index?.toString() ?? ''
            const rgb = layer?.foreground?.rgb
            if (nextNotes === notes && rgb === foreground && scene.length === next.length &&
                scene.every((s, i) => s.line === next[i]!.line && s.argb === next[i]!.argb)) return
            // Keep the currently published text and ink together until the replacement arrives.
            if (!(published && notes && nextNotes)) hide()
            scene = next
            foreground = rgb
            notes = nextNotes
            eligible = !!scene.length || !!notes
            const retained = new Map<NativeStroke['line'], number>()
            const insert: { id: number; stroke: PackedStroke }[] = []
            const order = scene.map(({ line, argb }) => {
                const id = ids.get(line) ?? ++nextId
                retained.set(line, id)
                if (!ids.has(line)) {
                    const { points, ...header } = line
                    const packed = new Float64Array(points.length * 6)
                    let offset = 0
                    for (const p of points) {
                        packed[offset++] = p.x
                        packed[offset++] = p.y
                        packed[offset++] = p.speed
                        packed[offset++] = p.direction
                        packed[offset++] = p.width
                        packed[offset++] = p.pressure
                    }
                    insert.push({ id, stroke: { line: header, points: packed } })
                }
                return { id, argb }
            })
            ids = retained
            if (!worker && eligible) worker = startWorker()
            worker?.postMessage({ revision: ++revision, order, insert, foreground, notes } satisfies InkRequest, insert.map(s => s.stroke.points.buffer as ArrayBuffer))
            if (notes && ((raster && !published) || editor.getCameraState() === 'idle' && published)) {
                // A text edit at a stationary camera has no camera debounce.
                // Submit it in the same store callback as the updated scene.
                version++
                clearTimeout(timer)
                timer = undefined
                paint()
            } else schedule(0)
        }
        const present = (moving = false) => {
            if (!published) return
            const next = viewportCamera(editor)
            if (sameCamera(sampled, next) && preview.style.display === 'block') return
            const layers = sampleLayers(next)
            if (!layers.length || layers.every(layer => layer.view.scale === next.scale)) {
                preview.style.display = 'none'
                showCoverage(next)
                return
            }
            if (moving && !layers.some(layer => {
                if (!layer.hasGrain) return false
                if (!layer.bounds) return true
                const { left, right, top, bottom } = layer.bounds
                const extent = { ...layer.view, x:layer.view.x - left, y:layer.view.y - top, width:right - left, height:bottom - top }
                return visibleArea(extent, next) > 0
            })) return
            if (gpu === undefined) gpu = inkPreview(preview) ?? null
            if (gpu?.draw(layers, next)) {
                sampled = next
                lastSample = performance.now()
                canvas.style.display = overview.style.display = 'none'
                place(preview, undefined, undefined, moving)
            } else {
                sampled = undefined
                preview.style.display = 'none'
                showCoverage(next)
            }
        }
        // Import creates all records in one transaction. Claim the initial
        // eligible batch before React prepares thousands of duplicate SVGs.
        const onImport = () => {
            if (scene.length || failed) return
            reload()
            if (eligible) {
                ownsPaint.set(true)
                clearTimeout(timer)
                timer = undefined
                paint()
            }
        }
        controller.onPaperProInkImported = onImport
        // Store history listeners are delivered on the next tldraw frame.
        // Submit exact text work from the committed record change so the
        // worker has time to paint before that same frame reaches the screen.
        const stopText = raster &&
            editor.store.sideEffects.registerAfterChangeHandler('shape', (before, after) => {
                if (after.type === 'device-text' && before.type === 'device-text' &&
                    (before.props !== after.props || before.meta.layoutGen !== after.meta.layoutGen ||
                        before.x !== after.x || before.y !== after.y || before.rotation !== after.rotation)) reload()
            })
        const stopEdit = raster && editor.store.sideEffects.registerAfterChangeHandler('instance_page_state', (before, after) => {
            if (before.editingShapeId !== after.editingShapeId) reload()
        })
        const stopDoc = editor.store.listen(({ changes }) => {
            // Unbound draw records above the ink update on every input sample.
            // Their path edits keep the underlying native surface valid.
            if (Object.keys(changes.added).length || Object.keys(changes.removed).length ||
                Object.values(changes.updated).some(([old, next]) => old.typeName === 'shape' &&
                    next.typeName === 'shape' && (old.meta.rmBrush || next.meta.rmBrush ||
                        (next.type === 'device-text' && (old.props !== next.props || old.meta.layoutGen !== next.meta.layoutGen ||
                            old.x !== next.x || old.y !== next.y || old.rotation !== next.rotation)) ||
                        old.index !== next.index || old.parentId !== next.parentId || old.opacity !== next.opacity))) reload()
        }, { scope: 'document' })
        let lastScale: number | undefined
        let wasPinching = false
        function sampleZoom(now: number) {
            frame = 0
            // Keep the page transform at display cadence. Larger backings
            // sample grain less frequently to leave time for composition.
            const interval = published && largeView(published) ? 48 : 32
            if (now - lastSample < interval) {
                frame = requestAnimationFrame(sampleZoom)
                return
            }
            present(true)
        }
        const stopCamera = react('Paper Pro viewport', () => {
            editor.getCamera()
            editor.getViewportScreenBounds()
            const pinching = editor.inputs.getIsPinching()
            if (!eligible) return
            const current = viewportCamera(editor)
            const zooming = lastScale !== undefined && lastScale !== current.scale
            lastScale = current.scale
            // The SDK moves the published layers at the display cadence. Only
            // zoom changes the sampling grid. Keep a still-visible sample in
            // place between draws, and restore the full source if a pan exposes it.
            let refreshExposedZoom = false
            if (sampled && preview.style.display === 'block' && !sameCamera(sampled, current)) {
                const layers = sampleLayers(current)
                const exposed = layers.some(layer => !coversVisibleInk(layer.view, layer.bounds, sampled!, current))
                refreshExposedZoom = exposed && sampled !== published
                if (!layers.length || (sampled.scale !== current.scale && layers.every(layer => layer.view.scale === current.scale)) || exposed) {
                    preview.style.display = 'none'
                }
            }
            if (published) showCoverage(current)
            if ((zooming || refreshExposedZoom) && !frame && (hasGrain || coverage.layer?.hasGrain)) {
                // Let the first camera transform reach the compositor before
                // sampling a high-density viewport in a new zoom gesture.
                const now = performance.now()
                if (zooming && published && largeView(published) && now - lastSample > 150) lastSample = now - 16
                frame = requestAnimationFrame(sampleZoom)
            }
            // First ink and finger-up are ready to raster immediately. Only
            // wheel and pan bursts need a quiet period before a fresh raster.
            const pinchingChanged = wasPinching !== pinching
            wasPinching = pinching
            if (raster && notes && !pinchingChanged && busy && sameCamera(requested, current)) return
            const uncovered = !coverage.ready && !notes && needsCoverage(current)
            schedule(!published || uncovered || (pinchingChanged && !pinching) ? 0 : 65)
        })
        const onContextLost = (event: Event) => {
            event.preventDefault()
            gpu = null
            sampled = undefined
            preview.style.display = 'none'
            if (published) showCoverage(viewportCamera(editor))
        }
        const onContextRestored = () => {
            gpu = undefined
            if (published && editor.inputs.getIsPinching()) present()
        }
        preview.addEventListener('webglcontextlost', onContextLost)
        preview.addEventListener('webglcontextrestored', onContextRestored)
        const resize = () => schedule(0)
        window.addEventListener('resize', resize)
        reload()
        return () => {
            if (controller.onPaperProInkImported === onImport) controller.onPaperProInkImported = undefined
            stopDoc()
            stopText?.()
            stopEdit?.()
            stopCamera()
            clearTimeout(timer)
            window.removeEventListener('resize', resize)
            worker?.terminate()
            preview.removeEventListener('webglcontextlost', onContextLost)
            preview.removeEventListener('webglcontextrestored', onContextRestored)
            gpu?.dispose()
            hide()
        }
    }, [controller, editor])
    const style = { display: 'none', position: 'absolute', top: 0, left: 0, transformOrigin: '0 0',
        pointerEvents: 'none', willChange: 'transform', imageRendering: 'pixelated', maxWidth: 'none' } as const
    return <>
        <canvas ref={overviewRef} data-weft-paper-pro-overview="" style={style} />
        <canvas ref={ref} data-weft-paper-pro-ink="" style={style} />
        <canvas ref={previewRef} data-weft-paper-pro-preview="" style={style} />
    </>
}

import { useLayoutEffect, useRef } from 'react'
import { react, useEditor, type Editor, type TLShapeId } from 'tldraw'
import { RM_SCALE } from '@weft/rm-ink'
import { paperProViewRaster } from './page-camera'
import type { NativeStroke } from '@weft/rm-ink/paper-pro'
import type { StudioController } from './controller'
import type { InkRequest, NotesCamera, PackedStroke } from './paper-pro.worker'
import { paperProPaint } from './ink-ownership'
import { inkPreview } from './ink-preview'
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

// Keep the surface below shapes and above the sheet. The SDK's HTML layer
// includes a zoom-dependent offset and transform origin for vector paint.
function place(canvas: HTMLCanvasElement, editor: Editor, source?: NotesCamera, current?: NotesCamera) {
    const layer = canvas.parentElement!
    const matrix = new DOMMatrix(getComputedStyle(layer).transform)
    const rect = layer.getBoundingClientRect()
    const viewport = editor.getViewportScreenBounds()
    matrix.e = rect.left - viewport.x
    matrix.f = rect.top - viewport.y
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

function visibleArea(from: NotesCamera | undefined, to: NotesCamera) {
    if (!from) return 0
    const ratio = to.scale / from.scale
    const left = to.x - from.x * ratio, top = to.y - from.y * ratio
    const width = Math.min(to.width, left + from.width * ratio) - Math.max(0, left)
    const height = Math.min(to.height, top + from.height * ratio) - Math.max(0, top)
    return Math.max(0, width) * Math.max(0, height)
}

// The SDK moves both surfaces with its page layer. Cut the exact viewport out
// of the overview so translucent edges and highlighter overlaps paint only once.
function placeOverview(canvas: HTMLCanvasElement, view: NotesCamera, detail: HTMLCanvasElement, exact?: NotesCamera) {
    canvas.style.transform = `scale(${RM_SCALE / view.scale}) translate(${-view.x}px,${-view.y}px)`
    canvas.style.clipPath = ''
    if (exact) {
        const ratio = view.scale / exact.scale
        const left = view.x - exact.x * ratio, top = view.y - exact.y * ratio
        const right = left + exact.width * ratio, bottom = top + exact.height * ratio
        const w = view.width, h = view.height
        canvas.style.transform = `${detail.style.transform} scale(${1 / ratio}) translate(${-left}px,${-top}px)`
        canvas.style.clipPath = `path(evenodd, "M0 0 H${w} V${h} H0 Z M${left} ${top} H${right} V${bottom} H${left} Z")`
    }
    canvas.style.display = 'block'
}

export function PaperProInk({ controller }: { controller: StudioController }) {
    const editor = useEditor()
    const ref = useRef<HTMLCanvasElement>(null)
    const overviewRef = useRef<HTMLCanvasElement>(null)
    const previewRef = useRef<HTMLCanvasElement>(null)
    useLayoutEffect(() => {
        const canvas = ref.current!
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
        let overviewView: NotesCamera | undefined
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
        let gpu: ReturnType<typeof inkPreview>
        let uploaded: NotesCamera | undefined
        const hide = () => {
            overview.style.display = 'none'
            overviewView = undefined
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
            if (overviewView || notes) return false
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
                id: version, camera: requested,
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
                overview.width = view.width
                overview.height = view.height
                const surface = overview.getContext('bitmaprenderer')
                if (surface) surface.transferFromImageBitmap(bitmap)
                else {
                    overview.getContext('2d')?.drawImage(bitmap, 0, 0)
                    bitmap.close()
                }
                overviewView = view
                if (ownsPaint.get()) placeOverview(overview, view, canvas, publishedEmpty ? undefined : published)
                return
            }
            busy = false
            // While coverage is cold, a camera may move faster than any
            // raster can finish. Publish a same-scene result in its original
            // page position and request the latest missing region next.
            const moved = data.id !== version
            const current = moved && requestedRevision === revision && eligible && !data.error &&
                !notes && !overviewView ? viewportCamera(editor) : undefined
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
            published = requested
            publishedEmpty = data.empty === true
            publishedNotes = data.notes ? data.id : undefined
            preview.style.display = 'none'
            if (publishedEmpty) canvas.style.display = 'none'
            else if (stationary && data.notes) canvas.style.display = 'block'
            else place(canvas, editor, requested, current)
            if (overviewView) placeOverview(overview, overviewView, canvas, publishedEmpty ? undefined : published)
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
        const present = () => {
            if (!published || publishedEmpty) return
            const next = viewportCamera(editor)
            if (next.scale === published.scale) {
                preview.style.display = 'none'
                canvas.style.display = 'block'
                return
            }
            gpu ??= inkPreview(preview)
            if (gpu && uploaded !== published) {
                gpu.upload(canvas)
                uploaded = published
            }
            if (gpu?.draw(published, next)) {
                canvas.style.display = 'none'
                place(preview, editor)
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
        let wasPinching = false
        const stopCamera = react('Paper Pro viewport', () => {
            editor.getCamera()
            editor.getViewportScreenBounds()
            const pinching = editor.inputs.getIsPinching()
            if (!eligible) return
            // A moving camera only transforms already-painted page content. GPU
            // resampling and viewport raster work run once the pose is stable.
            if (preview.style.display === 'block') {
                preview.style.display = 'none'
                canvas.style.display = 'block'
            }
            // First ink and finger-up are ready to raster immediately. Only
            // wheel and pan bursts need a quiet period before a fresh raster.
            const pinchingChanged = wasPinching !== pinching
            wasPinching = pinching
            if (raster && notes && !pinchingChanged && busy && sameCamera(requested, viewportCamera(editor))) return
            const uncovered = !overviewView && !notes && needsCoverage(viewportCamera(editor))
            schedule(!published || uncovered || (pinchingChanged && !pinching) ? 0 : 65)
        })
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

import { useLayoutEffect, useRef } from 'react'
import { react, useEditor, type Editor, type TLShapeId } from 'tldraw'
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
function place(canvas: HTMLCanvasElement, editor: Editor) {
    const layer = canvas.parentElement!
    const matrix = new DOMMatrix(getComputedStyle(layer).transform)
    const rect = layer.getBoundingClientRect()
    const viewport = editor.getViewportScreenBounds()
    matrix.e = rect.left - viewport.x
    matrix.f = rect.top - viewport.y
    canvas.style.width = canvas.width + 'px'
    canvas.style.height = canvas.height + 'px'
    canvas.style.transform = matrix.inverse().scale(1 / window.devicePixelRatio).toString()
    canvas.style.display = 'block'
}

export function PaperProInk({ controller, foregroundOnly }: { controller: StudioController; foregroundOnly: boolean }) {
    const editor = useEditor()
    const ref = useRef<HTMLCanvasElement>(null)
    const previewRef = useRef<HTMLCanvasElement>(null)
    useLayoutEffect(() => {
        const canvas = ref.current!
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
        let animation = 0
        let timer: ReturnType<typeof setTimeout> | undefined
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
        let publishedNotes: number | undefined
        let gpu: ReturnType<typeof inkPreview>
        let uploaded: NotesCamera | undefined
        const hide = () => {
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
        const paint = () => {
            if (busy || !eligible || failed || editor.inputs.getIsPinching()) return
            requested = viewportCamera(editor)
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
                paint()
            }, delay)
        }
        const sameCamera = (a: NotesCamera | undefined, b: NotesCamera) =>
            a?.width === b.width && a.height === b.height && a.x === b.x && a.y === b.y && a.scale === b.scale && a.facePhases === b.facePhases && a.landscape === b.landscape
        const onFrame = ({ data }: MessageEvent) => {
            const receivedAt = performance.now()
            busy = false
            if (data.id !== version) {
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
            if (canvas.width !== width) canvas.width = width
            if (canvas.height !== height) canvas.height = height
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
            } else ctx.putImageData(new ImageData(data.pixels, width, height), 0, 0)
            published = requested
            publishedNotes = data.notes ? data.id : undefined
            preview.style.display = 'none'
            if (stationary && data.notes) canvas.style.display = 'block'
            else place(canvas, editor)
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
            const next = foregroundOnly && !layer?.foreground && !nextNotes ? [] : layer?.strokes ?? []
            const index = layer?.textZIndex ?? layer?.foreground?.zIndex
            canvas.style.zIndex = preview.style.zIndex = index?.toString() ?? ''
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
            worker?.postMessage({ order, insert, foreground, notes } satisfies InkRequest, insert.map(s => s.stroke.points.buffer as ArrayBuffer))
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
            if (!published) return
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
            cancelAnimationFrame(animation)
            animation = requestAnimationFrame(present)
            // First ink and finger-up are ready to raster immediately. Only
            // wheel and pan bursts need a quiet period before a fresh raster.
            const pinchingChanged = wasPinching !== pinching
            wasPinching = pinching
            if (raster && notes && !pinchingChanged && busy && sameCamera(requested, viewportCamera(editor))) return
            schedule(!published || (pinchingChanged && !pinching) ? 0 : 65)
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
            cancelAnimationFrame(animation)
            window.removeEventListener('resize', resize)
            worker?.terminate()
            gpu?.dispose()
            hide()
        }
    }, [controller, editor, foregroundOnly])
    const style = { display: 'none', position: 'absolute', top: 0, left: 0, transformOrigin: '0 0',
        pointerEvents: 'none', imageRendering: 'pixelated', maxWidth: 'none' } as const
    return <>
        <canvas ref={ref} data-weft-paper-pro-ink="" style={style} />
        <canvas ref={previewRef} data-weft-paper-pro-preview="" style={style} />
    </>
}

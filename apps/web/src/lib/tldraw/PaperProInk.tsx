import { useLayoutEffect, useRef } from 'react'
import { react, useEditor, type Editor } from 'tldraw'
import { paperProRasterScale } from '@weft/rm-ink'
import type { NativeCamera, NativeStroke } from '@weft/rm-ink/paper-pro'
import type { StudioController } from './controller'
import type { InkRequest, PackedStroke } from './paper-pro.worker'
import { paperProPaint } from './ink-ownership'
import { inkPreview } from './ink-preview'

function viewportCamera(editor: Editor): NativeCamera {
    const { w, h } = editor.getViewportScreenBounds()
    const { x, y, z } = editor.getCamera()
    const pixelRatio = window.devicePixelRatio
    const scale = paperProRasterScale(z * pixelRatio)
    return {
        width: Math.round(w * pixelRatio), height: Math.round(h * pixelRatio), scale, rasterScale: scale,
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
        let requested: NativeCamera | undefined
        let scene: NativeStroke[] = []
        let foreground: number | undefined
        let ids = new Map<NativeStroke['line'], number>()
        let nextId = 0
        let published: NativeCamera | undefined
        let gpu: ReturnType<typeof inkPreview>
        let uploaded: NativeCamera | undefined
        const hide = () => {
            ownsPaint.set(false)
            container.removeAttribute('data-weft-ink-ready')
            canvas.style.display = 'none'
            preview.style.display = 'none'
            delete canvas.dataset.camera
            published = undefined
        }
        const paint = () => {
            if (busy || !eligible || failed || editor.inputs.getIsPinching()) return
            requested = viewportCamera(editor)
            if (!requested.width || !requested.height || requested.width * requested.height > 16777216) {
                hide()
                return
            }
            busy = true
            worker!.postMessage({ id: version, camera: requested } satisfies InkRequest)
        }
        const schedule = (delay: number) => {
            version++
            clearTimeout(timer)
            timer = setTimeout(() => {
                timer = undefined
                paint()
            }, delay)
        }
        const onFrame = ({ data }: MessageEvent) => {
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
            canvas.width = width
            canvas.height = height
            ctx.putImageData(new ImageData(data.pixels, width, height), 0, 0)
            published = requested
            preview.style.display = 'none'
            place(canvas, editor)
            ownsPaint.set(true)
            container.setAttribute('data-weft-ink-ready', '')
            canvas.dataset.camera = JSON.stringify(requested)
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
        if (!foregroundOnly) worker = startWorker()
        const reload = () => {
            if (failed) return
            const layer = controller.paperProInkScene()
            const next = foregroundOnly && !layer?.foreground ? [] : layer?.strokes ?? []
            const z = layer?.foreground?.zIndex.toString() ?? ''
            canvas.style.zIndex = preview.style.zIndex = z
            const rgb = layer?.foreground?.rgb
            if (rgb === foreground && scene.length === next.length && scene.every((s, i) => s.line === next[i]!.line && s.argb === next[i]!.argb)) return
            hide()
            scene = next
            foreground = rgb
            eligible = !!scene.length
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
            worker?.postMessage({ order, insert, foreground } satisfies InkRequest, insert.map(s => s.stroke.points.buffer as ArrayBuffer))
            schedule(0)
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
        const stopDoc = editor.store.listen(({ changes }) => {
            // Unbound draw records above the ink update on every input sample.
            // Their path edits keep the underlying native surface valid.
            if (Object.keys(changes.added).length || Object.keys(changes.removed).length ||
                Object.values(changes.updated).some(([old, next]) => old.typeName === 'shape' &&
                    next.typeName === 'shape' && (old.meta.rmBrush || next.meta.rmBrush ||
                        (next.type === 'device-text' && old.props !== next.props) ||
                        old.index !== next.index || old.parentId !== next.parentId || old.opacity !== next.opacity))) reload()
        }, { scope: 'document' })
        let mounted = true
        let editingText = false
        const stopEditing = react('Paper Pro text backdrop', () => {
            const editing = editor.getEditingShape()?.type === 'device-text'
            if (editing === editingText) return
            editingText = editing
            // Run outside this reaction so reload's shape reads do not subscribe
            // the camera or the next pen sample to a full scene traversal.
            queueMicrotask(() => { if (mounted) reload() })
        })
        let wasPinching = false
        const stopCamera = react('Paper Pro viewport', () => {
            editor.getCamera()
            editor.getViewportScreenBounds()
            const pinching = editor.inputs.getIsPinching()
            cancelAnimationFrame(animation)
            animation = requestAnimationFrame(present)
            // First ink and finger-up are ready to raster immediately. Only
            // wheel and pan bursts need a quiet period before a fresh raster.
            schedule(!published || (wasPinching && !pinching) ? 0 : 65)
            wasPinching = pinching
        })
        const resize = () => schedule(0)
        window.addEventListener('resize', resize)
        reload()
        return () => {
            if (controller.onPaperProInkImported === onImport) controller.onPaperProInkImported = undefined
            stopDoc()
            stopCamera()
            mounted = false
            stopEditing()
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

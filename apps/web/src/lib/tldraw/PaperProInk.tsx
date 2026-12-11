import { inkMargin } from './ink-viewport'
import { useLayoutEffect, useRef } from 'react'
import { react, useEditor, type Editor, type TLShapeId } from 'tldraw'
import { paperProViewRaster } from './page-camera'
import type { NativeStroke, NativeRasterRegion } from '@weft/rm-ink/paper-pro'
import type { StudioController } from './controller'
import type { InkRequest, NotesCamera, PackedStroke } from './paper-pro.worker'
import { paperProPaint } from './ink-ownership'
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
        canvas.style.width = (source?.width ?? canvas.width) + 'px'
        canvas.style.height = (source?.height ?? canvas.height) + 'px'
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

export function PaperProInk({ controller, confirmedBlank }: { controller: StudioController; confirmedBlank: boolean }) {
    const editor = useEditor()
    const hostRef = useRef<HTMLDivElement>(null)
    const blankPageChrome = useRef(confirmedBlank)
    useLayoutEffect(() => {
        blankPageChrome.current = confirmedBlank
        // A template pick can update the visible sheet before the doclist.
        if (confirmedBlank) controller.onPaperProInkImported?.()
    }, [controller, confirmedBlank])
    useLayoutEffect(() => {
        const host = hostRef.current!
        const canvas = document.createElement('canvas')
        canvas.setAttribute('data-weft-paper-pro-ink', '')
        Object.assign(canvas.style, {
            display:'none', position:'absolute', top:'0', left:'0', transformOrigin:'0 0',
            pointerEvents:'none', willChange:'transform', imageRendering:'pixelated', maxWidth:'none',
        })
        const place = inkPlacement(host.parentElement!, editor)
        const raster = notesRasterSetup()
        // Keep the bitmap and its page-space transform on one persistent SDK
        // layer. Workers finish the device-pixel paint before handing it over.
        const ctx = canvas.getContext('2d')
        if (!ctx || typeof Worker === 'undefined') return
        host.appendChild(canvas)
        const container = editor.getContainer()
        const ownsPaint = paperProPaint(editor)
        let worker: Worker | undefined
        let version = 0
        let busy = false
        let eligible = false
        let failed = false
        let surfaceLost = false
        let revision = 0
        let requestedRevision = 0
        let progressiveEdit = false
        let requested: NotesCamera | undefined
        let submittedAt = 0
        let storeEditAt = 0
        let scene: NativeStroke[] = []
        let foreground: number | undefined
        let notes: NotesTextPaint | undefined
        let preparedShape: DeviceTextShape | undefined
        let preparedNotes: NotesTextPaint | undefined
        let ids = new Map<NativeStroke['line'], number>()
        // Small pages keep individual SDK DOM bounds. Dense pages can skip
        // thousands of empty wrappers while the same canvas owns their paint.
        const claimPaint = () => ownsPaint.set(scene.length >= 160 ? 'batch' : 'canvas')
        let nextId = 0
        let published: NotesCamera | undefined
        let publishedNotes: number | undefined
        let backing: NotesCamera | undefined
        let emptyView: NotesCamera | undefined
        let publishedRevision = -1
        let coverage: NativeRasterRegion | undefined
        let sceneBounds: NativeRasterRegion | undefined
        let scheduled = 0
        const sameView = (a: NotesCamera | undefined, b: NotesCamera) =>
            a?.width === b.width && a.height === b.height && a.x === b.x && a.y === b.y &&
            a.scale === b.scale && a.facePhases === b.facePhases && a.landscape === b.landscape
        const covered = (v: NotesCamera, leadX = 0, leadY = 0) => {
            if (revision !== publishedRevision || published?.scale !== v.scale) return false
            if (!coverage || !sceneBounds) return sameView(published, v)
            const left = Math.max(-v.x + Math.min(0, leadX), Math.floor(sceneBounds.left * v.scale))
            const top = Math.max(-v.y + Math.min(0, leadY), Math.floor(sceneBounds.top * v.scale))
            const right = Math.min(v.width - v.x + Math.max(0, leadX), Math.ceil(sceneBounds.right * v.scale))
            const bottom = Math.min(v.height - v.y + Math.max(0, leadY), Math.ceil(sceneBounds.bottom * v.scale))
            return left >= right || top >= bottom || (left >= coverage.left && top >= coverage.top &&
                right <= coverage.right && bottom <= coverage.bottom)
        }
        const hide = () => {
            progressiveEdit = false
            ownsPaint.set(false)
            container.removeAttribute('data-weft-ink-ready')
            container.removeAttribute('data-weft-exact-notes')
            canvas.style.display = 'none'
            delete canvas.dataset.camera
            delete canvas.dataset.notesPaintMs
            delete canvas.dataset.notesVersion
            published = undefined
            emptyView = undefined
            backing = undefined
            publishedNotes = undefined
            coverage = undefined
        }
        let lastCamera: NotesCamera | undefined
        let cameraChangedAt = 0
        let leadX = 0, leadY = 0
        const paint = (sample?: NotesCamera) => {
            if (busy || !eligible || failed || surfaceLost || !controller.initialCameraReady.get()) return
            const current = sample ?? viewportCamera(editor)
            if (leadX || leadY) {
                const pad = inkMargin(current.width, current.height)
                const area = (current.width + 2 * (pad + Math.abs(leadX))) *
                    (current.height + 2 * (pad + Math.abs(leadY)))
                if (area > 16_777_216 || performance.now() - cameraChangedAt > 50) leadX = leadY = 0
            }
            if (publishedRevision === revision && sameView(emptyView, current)) {
                canvas.dataset.camera = JSON.stringify(current)
                return
            }
            if (covered(current, leadX, leadY)) {
                const encoded = JSON.stringify(current)
                if (canvas.dataset.camera !== encoded) canvas.dataset.camera = encoded
                return
            }
            if (!current.width || !current.height || current.width * current.height > 16777216) {
                hide()
                return
            }
            requested = current
            requestedRevision = revision
            progressiveEdit = !!published && !notes && ownsPaint.get() === 'batch'
            busy = true
            submittedAt = performance.now()
            worker!.postMessage({
                id: ++version, camera: current, skipEmpty: true, liveInk: !notes, leadX, leadY,
                retain: notes ? {baseId:publishedNotes} : undefined,
            } satisfies InkRequest)
        }
        // Keep one render in flight. The tldraw layer carries the published
        // surface while the worker generates detail for the latest camera.
        const schedule = () => {
            if (!scheduled) scheduled = requestAnimationFrame(() => {
                scheduled = 0
                if (!eligible) return
                const current = viewportCamera(editor)
                if (backing) place(canvas, backing, current, true)
                paint(current)
            })
        }
        const onFrame = ({ data }: MessageEvent) => {
            const receivedAt = performance.now()
            busy = false
            // A dense stroke drag can revise the scene on every input frame.
            // Present finished intermediate positions and immediately catch up.
            // hide() revokes this permission on any ownership or layer change.
            const edited = requestedRevision !== revision
            if (!requested || !eligible || failed || surfaceLost || (edited && !(progressiveEdit && data.bitmap))) {
                data.bitmap?.close()
                paint()
                return
            }
            const current = viewportCamera(editor)
            const moved = !sameView(requested, current)
            if (data.error) {
                if (moved) paint()
                else {
                    eligible = false
                    hide()
                }
                return
            }
            const source: NotesCamera = data.camera ?? requested
            const overlap = (v: NotesCamera, inset = 0) => {
                const ratio = current.scale / v.scale
                const left = current.x - v.x * ratio, top = current.y - v.y * ratio
                return Math.max(0, Math.min(current.width, left + v.width * ratio) - Math.max(0, left) - inset) *
                    Math.max(0, Math.min(current.height, top + v.height * ratio) - Math.max(0, top) - inset)
            }
            // White space inside an evaluated region counts as coverage.
            // Comparing only the tightly cropped ink bitmaps would reject
            // fresh zoom detail on sparse pages throughout a gesture.
            const evaluated = (v: NotesCamera, r?: NativeRasterRegion) => r ? {
                ...v, x:-r.left, y:-r.top, width:r.right-r.left, height:r.bottom-r.top,
            } : v
            const superseded = () => {
                if (!moved) return false
                const losesCoverage = backing && publishedRevision === revision &&
                    overlap(evaluated(source, data.coverage)) < overlap(evaluated(backing, coverage), 1)
                const evaluatedArea = overlap(evaluated(source, data.coverage))
                const losesVisibleInk = backing && overlap(backing) && !overlap(source) &&
                    evaluatedArea < current.width * current.height
                return covered(current, leadX, leadY) || data.empty || !evaluatedArea || losesVisibleInk || losesCoverage
            }
            if (superseded()) {
                data.bitmap?.close()
                paint()
                return
            }
            // Keep the last sharp surface in page space on a trip through
            // empty canvas. A return pan can reveal the same pixels immediately.
            if (data.empty && backing && publishedRevision === revision && overlap(backing) === 0) {
                emptyView = current
                canvas.dataset.camera = JSON.stringify(current)
                return
            }
            emptyView = undefined
            const { width, height } = source
            if (data.baseId !== undefined && (data.baseId !== publishedNotes || !sameView(published, requested))) {
                publishedNotes = undefined
                publishedRevision = -1
                paint()
                return
            }
            const surfaceWidth = data.empty ? 1 : width, surfaceHeight = data.empty ? 1 : height
            if (canvas.width !== surfaceWidth) canvas.width = surfaceWidth
            if (canvas.height !== surfaceHeight) canvas.height = surfaceHeight
            if (data.bitmap) {
                try {
                    ctx.globalCompositeOperation = 'copy'
                    ctx.drawImage(data.bitmap, 0, 0)
                } catch {
                    onError()
                    return
                } finally {
                    data.bitmap.close()
                }
            } else if (data.baseId !== undefined) {
                const region = data.region
                if (region) ctx.putImageData(
                    new ImageData(data.pixels, region.right - region.left, region.bottom - region.top), region.left, region.top,
                )
            } else if (!data.empty) ctx.putImageData(new ImageData(data.pixels, width, height), 0, 0)
            if (data.empty) canvas.style.display = 'none'
            else if (!data.notes || moved || !sameView(published, requested)) place(canvas, source, current, moved)
            backing = data.empty ? undefined : source
            coverage = data.coverage
            sceneBounds = data.sceneBounds
            published = requested
            publishedRevision = requestedRevision
            publishedNotes = data.notes ? data.id : undefined
            claimPaint()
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
            if (moved || edited) paint()
        }
        const onError = () => {
            failed = true
            hide()
            worker?.terminate()
        }
        const startWorker = () => {
            let w: Worker | undefined
            try {
                w = new Worker(new URL('./paper-pro.worker.ts', import.meta.url), { type: 'module' })
                w.onmessage = onFrame
                w.onerror = onError
                if (raster) w.postMessage({primeNotesRaster:raster} satisfies InkRequest)
                return w
            } catch {
                w?.terminate()
                onError()
                return undefined
            }
        }
        const reload = () => {
            // Mount the import listener before the controller restores its local
            // replica. Only a confirmed blank sheet can use this paint layer.
            if (failed || (!blankPageChrome.current && !controller.hasBlankInkPage())) return
            if (!worker && raster) {
                worker = startWorker()
                if (!worker) return
            }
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
            canvas.style.zIndex = index?.toString() ?? ''
            const rgb = layer?.foreground?.rgb
            if (nextNotes === notes && rgb === foreground && scene.length === next.length &&
                scene.every((s, i) => s.line === next[i]!.line && s.argb === next[i]!.argb)) return
            const keepBatch = !notes && !nextNotes && rgb === foreground && ownsPaint.get() === 'batch' && next.length >= 160
            if (!published || (!(notes && nextNotes) && !keepBatch)) hide()
            lastCamera = undefined
            leadX = leadY = 0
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
            paint()
        }
        // Import creates all records in one transaction. Claim the initial
        // eligible batch before React prepares thousands of duplicate SVGs.
        const onImport = () => {
            if (scene.length || failed) return
            reload()
            if (eligible && !failed && !surfaceLost) {
                claimPaint()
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
        let cameraQueued = false
        const stopCamera = react('Paper Pro viewport', () => {
            if (!controller.initialCameraReady.get()) return
            editor.getCamera()
            editor.getViewportScreenBounds()
            if (!eligible) return
            if (notes) return schedule()
            if (cameraQueued) return
            cameraQueued = true
            // Read the SDK layer after its synchronous camera reactions finish,
            // before the browser presents the frame. A one-frame delay here can
            // move the retained ink by a fractional device pixel during a pan.
            queueMicrotask(() => {
                if (!cameraQueued) return
                cameraQueued = false
                if (!eligible || failed || surfaceLost || notes) return
                const current = viewportCamera(editor)
                leadX = leadY = 0
                if (lastCamera?.scale === current.scale) {
                    leadX = Math.max(-current.width, Math.min(current.width, (lastCamera.x - current.x) * 2))
                    leadY = Math.max(-current.height, Math.min(current.height, (lastCamera.y - current.y) * 2))
                }
                lastCamera = current
                cameraChangedAt = performance.now()
                if (backing) place(canvas, backing, current, true)
                paint(current)
            })
        })
        const lost = () => {
            surfaceLost = true
            hide()
        }
        const restored = () => {
            surfaceLost = false
            paint()
        }
        canvas.addEventListener('contextlost', lost)
        canvas.addEventListener('contextrestored', restored)
        const resize = schedule
        window.addEventListener('resize', resize)
        onImport()
        return () => {
            if (controller.onPaperProInkImported === onImport) controller.onPaperProInkImported = undefined
            stopDoc()
            stopText?.()
            stopEdit?.()
            stopCamera()
            cameraQueued = false
            cancelAnimationFrame(scheduled)
            window.removeEventListener('resize', resize)
            canvas.removeEventListener('contextlost', lost)
            canvas.removeEventListener('contextrestored', restored)
            eligible = false
            worker?.terminate()
            hide()
            host.replaceChildren()
        }
    }, [controller, editor])
    return <div ref={hostRef} style={{display:'contents'}} />
}

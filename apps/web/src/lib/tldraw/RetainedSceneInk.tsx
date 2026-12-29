import { Pen } from '@weft/rm-format'
import { rasterizePaperProInk, type NativeStroke } from '@weft/rm-ink/paper-pro'
import { useLayoutEffect, useRef } from 'react'
import { react, useEditor } from 'tldraw'
import type { StudioController } from './controller'
import { presentOnSheet } from './ink-bitmap'
import { inkPlacement, viewportCamera } from './ink-camera-placement'
import { paperProOpeningReservation, paperProPaint } from './ink-ownership'
import { meshSurface } from './scene-mesh'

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
        let surface = document.createElement('canvas')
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
        let openedBlank = false
        let raster: CanvasRenderingContext2D | undefined

        function reserve(value: boolean) {
            if (reserved === value) return
            reserved = value
            openingReservation.set(value)
        }

        function hide() {
            reserve(false)
            previous = ''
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
            fallingBack = true
            hide()
            onFallback()
        }

        function prepare() {
            if (raster) {
                // A canvas cannot change its context type. Replace the
                // small surface and publish the full scene in this task.
                const next = surface.cloneNode(false) as HTMLCanvasElement
                surface.removeEventListener('webglcontextlost', fallback)
                surface.removeEventListener('contextlost', fallback)
                surface.replaceWith(next)
                surface = next
                surface.addEventListener('webglcontextlost', fallback)
                raster = undefined
                loaded = undefined
            }
            mesh ??= meshSurface(surface)
            if (loaded !== strokes) {
                mesh.load(strokes)
                loaded = strokes
            }
            return mesh
        }

        function fitsViewport({ width, height }: ReturnType<typeof viewportCamera>) {
            return width > 0 && height > 0 && width * height <= 16_777_216
        }

        // Starting a WebGL pipeline for one incoming pen mark can block
        // display for several hundred ms on a software compositor. Use
        // the same Paper Pro raster as the worker for this bounded case.
        function shortBurst(view: ReturnType<typeof viewportCamera>) {
            if (mesh || !openedBlank || reserved || strokes.length > 8 ||
                view.width * view.height > 4_194_304 || view.scale > 3) return false
            let left = 256
            let length = 4096
            for (const { line } of strokes) {
                left -= line.points.length
                if (left < 0 || Math.abs(line.thicknessScale) > 8) return false
                let last = line.points[0]
                for (const p of line.points) {
                    // Limit both the join area at reversals and the
                    // distance swept in device pixels, even when zoomed.
                    if (Math.abs(p.width) > 256 || !(Math.abs(p.width) * view.scale / 4 <= 10) ||
                        Math.abs(p.x) > 4096 || Math.abs(p.y) > 4096) return false
                    length -= (Math.abs(p.x - last!.x) + Math.abs(p.y - last!.y)) * view.scale
                    if (!(length >= 0)) return false
                    last = p
                }
            }
            return true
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

        function draw() {
            if (!active || fallingBack || !strokes.length || !controller.initialCameraReady.get()) return
            const view = viewportCamera(editor)
            if (!fitsViewport(view)) {
                hide()
                return
            }
            const camera = JSON.stringify(view)
            if (loaded === strokes && previous === camera) return
            const resized = surface.width !== view.width || surface.height !== view.height
            try {
                if (resized) {
                    surface.width = view.width
                    surface.height = view.height
                }
                if (!raster && shortBurst(view)) {
                    raster = surface.getContext('2d')!
                    if (raster.isContextLost?.()) throw Error('Lost the ink surface')
                    const image = raster.createImageData(view.width, view.height)
                    image.data.fill(255)
                    rasterizePaperProInk(strokes, view, image.data)
                    presentOnSheet(image.data)
                    raster.putImageData(image, 0, 0)
                    loaded = strokes
                } else prepare().paint(view)
                place(surface, view, view, !resized)
            } catch {
                fallback()
                return
            }
            previous = camera
            published = true
            surface.dataset.camera = parent.dataset.camera = camera
            parent.dataset.paints = String(++paints)
            container.setAttribute('data-weft-ink-ready', '')
            owner.set(strokes.length >= 160 ? 'batch' : 'canvas')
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
            if (!strokes.length) {
                hide()
                mesh?.clear()
                loaded = undefined
            } else if (controller.initialCameraReady.get()) schedule()
            else prepareForOpening()
        }

        controller.onPaperProInkImported = reload
        surface.addEventListener('webglcontextlost', fallback)
        surface.addEventListener('contextlost', fallback)
        const stopDoc = editor.store.listen(({ changes }) => {
            if (Object.keys(changes.added).length || Object.keys(changes.removed).length ||
                Object.values(changes.updated).some(([before, after]) =>
                    before.typeName === 'shape' && after.typeName === 'shape' &&
                    (before.meta.rmPointData || after.meta.rmPointData || before.type === 'device-text' ||
                     before.index !== after.index || before.opacity !== after.opacity || before.parentId !== after.parentId))) reload()
        }, { scope: 'document' })
        reload()
        const stopCamera = react('Current ink camera', () => {
            editor.getCamera()
            editor.getViewportScreenBounds()
            if (!controller.initialCameraReady.get()) return
            if (!strokes.length) {
                openedBlank = true
                return
            }
            // The opening signal follows SDK camera restoration. Publish the
            // prepared scene in the same task before releasing its reservation.
            if (reserved) draw()
            else schedule()
        })
        window.addEventListener('resize', schedule)
        return () => {
            active = false
            stopCamera()
            stopDoc()
            if (controller.onPaperProInkImported === reload) controller.onPaperProInkImported = undefined
            window.removeEventListener('resize', schedule)
            surface.removeEventListener('webglcontextlost', fallback)
            surface.removeEventListener('contextlost', fallback)
            hide()
            surface.remove()
            mesh?.dispose()
        }
    }, [controller, editor, onFallback])
    return <div ref={host} data-retained-page-ink="" style={{ display: 'contents' }} />
}

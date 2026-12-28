import { Pen } from '@weft/rm-format'
import type { NativeStroke } from '@weft/rm-ink/paper-pro'
import { useLayoutEffect, useRef } from 'react'
import { react, useEditor } from 'tldraw'
import type { StudioController } from './controller'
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

        function prepare(view: ReturnType<typeof viewportCamera>) {
            mesh ??= meshSurface(surface)
            if (loaded !== strokes) {
                mesh.load(strokes, view.scale, view.landscape)
                loaded = strokes
            }
            return mesh
        }

        function fitsViewport({ width, height }: ReturnType<typeof viewportCamera>) {
            return width > 0 && height > 0 && width * height <= 16_777_216
        }

        function prepareForOpening() {
            const root = container.closest('[data-testid="editor-root"]')
            const view = container.closest('[inert]') && root?.querySelector('.wf-editor-opening') &&
                viewportCamera(editor)
            if (!view || !fitsViewport(view)) {
                reserve(false)
                return
            }
            try {
                prepare(view)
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
                const currentMesh = prepare(view)
                if (resized) {
                    surface.width = view.width
                    surface.height = view.height
                }
                currentMesh.paint(view)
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
            if (scene?.foreground || next.some(({ line }) => line.grainOrigin || !retainedPens.has(line.tool))) {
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
        window.addEventListener('resize', schedule)
        reload()
        return () => {
            active = false
            stopCamera()
            stopDoc()
            if (controller.onPaperProInkImported === reload) controller.onPaperProInkImported = undefined
            window.removeEventListener('resize', schedule)
            surface.removeEventListener('webglcontextlost', fallback)
            hide()
            surface.remove()
            mesh?.dispose()
        }
    }, [controller, editor, onFallback])
    return <div ref={host} data-retained-page-ink="" style={{ display: 'contents' }} />
}

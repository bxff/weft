import type { Editor } from 'tldraw'
import { PAPER_PRO_SCREEN_WIDTH } from '@weft/rm-ink/sheet'
import type { NotesCamera } from './paper-pro.worker'
import { paperProViewRaster } from './page-camera'

export function viewportCamera(editor: Editor): NotesCamera {
    const { w, h } = editor.getViewportScreenBounds()
    const { x, y, z } = editor.getCamera()
    const pixelRatio = window.devicePixelRatio
    const width = Math.round(w * pixelRatio)
    const height = Math.round(h * pixelRatio)
    const { scale, facePhases, landscape } = paperProViewRaster(editor, pixelRatio, width, height)
    return {
        width,
        // Xochitl rotates the logical paper before presenting it. On the
        // landscape panel the two 810-row tiles start at row zero. The
        // remaining framebuffer rows are outside the drawing surface.
        // Budget the same surface for retained ink, worker bands and text.
        height: landscape ? PAPER_PRO_SCREEN_WIDTH : height,
        scale,
        rasterScale: scale,
        facePhases,
        landscape,
        x: Math.round(x * z * pixelRatio),
        y: Math.round(y * z * pixelRatio),
    }
}

// tldraw sets a scale/translation on its HTML layer, around a CSS transform
// origin. Measure the untransformed offset when publishing a viewport. During
// input, the current inline transform is sufficient and avoids a layout flush.
export function inkPlacement(layer: HTMLElement, editor: Editor) {
    let offset: { x: number; y: number; ox: number; oy: number } | undefined
    return (canvas: HTMLCanvasElement, source?: NotesCamera, current?: NotesCamera, moving = false) => {
        const matrix = new DOMMatrix(layer.style.transform)
        if (!moving || !offset) {
            const bounds = layer.getBoundingClientRect()
            const viewport = editor.getViewportScreenBounds()
            const origin = getComputedStyle(layer).transformOrigin.split(' ')
            const ox = parseFloat(origin[0]!),
                oy = parseFloat(origin[1]!)
            offset = {
                ox,
                oy,
                x: bounds.left - viewport.x - matrix.e - (1 - matrix.a) * ox,
                y: bounds.top - viewport.y - matrix.f - (1 - matrix.d) * oy,
            }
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

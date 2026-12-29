import type { Rectangle } from '@weft/rm-format'
import { beginPaperProLayer, progressivePaperProInk, type InkState, type NativeCamera, type NativeStroke } from '@weft/rm-ink/paper-pro'

export type InkPaper = { bitmap: ImageBitmap; width: number; height: number }
export type InkHighlight = Pick<NativeStroke, 'layer' | 'layerBounds'> & {
    before: number
    fill: string
    rectangles: Rectangle[]
}

// Keep the decoded source immutable. Draw a fresh viewport at the same
// centred page origin as the ink, even when the page extends below the PDF.
export function paintSheet(ctx: OffscreenCanvasRenderingContext2D, camera: NativeCamera,
    image: ImageBitmap | HTMLImageElement, width: number, height: number) {
    ctx.fillStyle = '#fff'
    ctx.fillRect(0, 0, camera.width, camera.height)
    ctx.setTransform(camera.scale, 0, 0, camera.scale, camera.x, camera.y)
    ctx.drawImage(image, -width / 2, 0, width, height)
}

export function paperViewport(paper: InkPaper, camera: NativeCamera, text?: ImageBitmap) {
    const { width, height, scale, x, y } = camera
    const surface = new OffscreenCanvas(width, height)
    const ctx = surface.getContext('2d', { willReadFrequently: true })!
    if (!ctx) throw Error('Missing PDF surface')
    if (text) {
        try { ctx.drawImage(text, 0, 0) } finally { text.close() }
        ctx.setTransform(scale, 0, 0, scale, x, y)
    } else paintSheet(ctx, camera, paper.bitmap, paper.width, paper.height)
    const frame = ctx.getImageData(0, 0, width, height)

    function compose(strokes: readonly NativeStroke[], highlights: readonly InkHighlight[]) {
        const state: InkState = {}
        let first = 0
        function flush(end: number) {
            if (end <= first) return
            const passes = progressivePaperProInk(strokes.slice(first, end), camera, frame.data, state)
            while (!passes.next().done) {}
            first = end
        }
        ctx.globalCompositeOperation = 'darken'
        for (let i = 0; i < highlights.length;) {
            const { before, layer, layerBounds } = highlights[i]!
            flush(before)
            if (layer !== undefined && state.saved?.layer !== layer)
                beginPaperProLayer(layer, frame.data, state, camera, layerBounds)
            const start = i++
            while (i < highlights.length && highlights[i]!.before === before && highlights[i]!.layer === layer) i++
            // Consecutive locked highlights share a single canvas pass.
            const paint = () => {
                ctx.putImageData(frame, 0, 0)
                for (let j = start; j < i; j++) {
                    const mark = highlights[j]!
                    ctx.fillStyle = mark.fill
                    for (const rect of mark.rectangles) ctx.fillRect(rect.x, rect.y, rect.w, rect.h)
                }
                return ctx.getImageData(0, 0, width, height).data
            }
            const pixels = paint()
            // Keep the hidden stored alpha in sync with the visible colour,
            // including an opaque white highlight which changes only alpha.
            if (state.alpha) {
                for (let k = 0; k < state.alpha.length; k++) frame.data[4 * k + 3] = state.alpha[k]!
                const matte = paint()
                for (let k = 0; k < state.alpha.length; k++) state.alpha[k] = matte[4 * k + 3]!
            }
            frame.data.set(pixels)
        }
        flush(strokes.length)
        // Leave the editor's gutter exposed. White pixels within the page
        // stay opaque, including a white mark covering a dark PDF element.
        const left = Math.floor(x - paper.width * scale / 2), right = Math.ceil(x + paper.width * scale / 2)
        const top = Math.floor(y), bottom = Math.ceil(y + paper.height * scale)
        const words = new Uint32Array(frame.data.buffer)
        for (let row = 0; row < height; row++) {
            for (let col = 0; col < width; col++) {
                if (row >= top && row < bottom && col >= left && col < right) continue
                const at = row * width + col
                if (words[at] === 0xffffffff) words[at] = 0
            }
        }
        return frame.data
    }
    return { frame, compose }
}

import { rasterizePaperProInk, type NativeCamera, type NativeStroke } from '@weft/rm-ink/paper-pro'
import { paintCompiledInk } from './compiled-ink'

export function presentOnSheet(pixels: Uint8ClampedArray, foreground?: number) {
    // White is the neutral backing on an eligible blank sheet.
    const rgba = new Uint32Array(pixels.buffer, pixels.byteOffset, pixels.byteLength / 4)
    if (foreground === undefined) {
        for (let i = 0; i < rgba.length; i++) if (rgba[i] === 0xffffffff) rgba[i] = 0
    } else {
        // Black on white stores inverse coverage in each channel. Keep that
        // coverage as alpha so the SDK can paint the text underneath it.
        const r = foreground >>> 16,
            g = (foreground >>> 8) & 255,
            b = foreground & 255
        for (let i = 0; i < pixels.length; i += 4) {
            const alpha = 255 - pixels[i]!
            pixels[i] = r
            pixels[i + 1] = g
            pixels[i + 2] = b
            pixels[i + 3] = alpha
        }
    }
}

// One backing per worker. transferToImageBitmap gives the next job a clean backing.
export function inkBitmapWriter() {
    let canvas: OffscreenCanvas | undefined
    return async (strokes: readonly NativeStroke[], camera: NativeCamera, foreground?: number) => {
        const { width, height } = camera
        const pixels = paintCompiledInk(strokes, camera, { foreground })
        let image: ImageData
        if (pixels) image = new ImageData(pixels, width, height)
        else {
            image = new ImageData(width, height)
            image.data.fill(255)
            rasterizePaperProInk(strokes, camera, image.data)
            presentOnSheet(image.data, foreground)
        }
        canvas ??= new OffscreenCanvas(width, height)
        if (canvas.width !== width) canvas.width = width
        if (canvas.height !== height) canvas.height = height
        const ctx = canvas.getContext('2d')
        if (!ctx || ctx.isContextLost?.()) {
            canvas = undefined
            return createImageBitmap(image, { premultiplyAlpha: 'premultiply' })
        }
        ctx.putImageData(image, 0, 0)
        return canvas.transferToImageBitmap()
    }
}

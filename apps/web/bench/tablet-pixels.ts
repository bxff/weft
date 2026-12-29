import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { crdtIdKey, RmDocument } from '@weft/rm-format'
import { rasterizePaperProInk, readViewerInkArgb } from '@weft/rm-ink/paper-pro'

export type Crop = { width: number; height: number; x: number; y: number; scale: number }
export const camera = { width: 2154, height: 1632, x: 1080, y: 12, scale: 1 }
export const digest = (data: Uint8Array) => createHash('sha256').update(data).digest('hex')
export function fixture(dir: string) {
    function checked(name: string, hash: string) {
        const data = readFileSync(resolve(dir, name))
        assert.equal(digest(data), hash, name)
        return data
    }

    function rgb(name: string, hash: string, { width, height }: { width: number; height: number }) {
        const input = checked(name, hash)
        assert.deepEqual([input.readUInt32BE(16), input.readUInt32BE(20)], [width, height], name)
        const pixels = execFileSync('magick', ['png:-', '-depth', '8', 'rgb:-'], { input, maxBuffer: 16 << 20 })
        assert.equal(pixels.length, 3 * width * height)
        return pixels
    }
    return { checked, rgb }
}

export function readInk(bytes: Uint8Array) {
    const doc = RmDocument.parse(bytes, { strictFraming: true })
    const colors = new Map(doc.blocks.flatMap(block => block.type === 'sceneLineItem'
        ? [[crdtIdKey(block.itemId), readViewerInkArgb(block.extraValueData)] as const] : []))
    return [...doc.tree().walk()].flatMap(([id, line]) => {
        if (line.kind !== 'line') return []
        const argb = colors.get(crdtIdKey(id))
        assert(argb !== undefined)
        return [{ line, argb }]
    })
}

// Full device resolution, including the blank margins around the marks.
// Exclude the stock toolbar, scroll bar and page counter from all frames.
export function checkModel(strokes: ReturnType<typeof readInk>, screen: Buffer) {
    const model = rasterizePaperProInk(strokes, camera)
    let changed = 0, peak = 0, absolute = 0, shifted = 0, maskDelta = 0, over8 = 0
    for (let y = 36; y < 1488; y++) for (let x = 192; x < 1962; x++) {
        const i = x + y * camera.width
        let error = 0
        for (let c = 0; c < 3; c++) {
            const d = Math.abs(screen[3 * i + c]! - model[4 * i + c]!)
            absolute += d
            error = Math.max(error, d)
        }
        if (error) changed++
        if (error > 8) over8++
        if ((screen[3 * i]! < 171) !== (model[4 * i]! < 171)) maskDelta++
        if (Math.abs(screen[3 * i]! - model[4 * (i + 1)]!) > 8) shifted++
        peak = Math.max(peak, error)
    }
    return { strokes: strokes.length, changed, peak, absolute, maskDelta, over8, shifted }
}

// Nearest pixel at each saved browser pixel center, with no translation
// search, filtering, screen-model data or PDF raster in this comparison.
export function sampleScreen(screen: Buffer, crop: Crop) {
    const { width, height, x, y, scale } = crop
    const pixels = Buffer.alloc(width * height * 3)
    for (let v = 0; v < height; v++) for (let u = 0; u < width; u++) {
        const i = Math.floor(camera.x + (u + 0.5 - x) / scale)
        const j = Math.floor(camera.y + (v + 0.5 - y) / scale)
        assert(i >= 192 && i < 1962 && j >= 36 && j < 1488)
        for (let c = 0; c < 3; c++) pixels[3 * (u + v * width) + c] = screen[3 * (i + j * camera.width) + c]!
    }
    return pixels
}

export function compareRegions(sdk: Buffer, actual: Buffer, { width, height }: Crop,
    { channel = 0, minimum = false, threshold = 171, dx = 24, dy = 18 } = {}) {
    const dark = (p: Buffer, x: number, y: number) => {
        if (x < 0 || x >= width || y < 0 || y >= height) return false
        const index = 3 * (x + y * width)
        const value = minimum ? Math.min(p[index]!, p[index + 1]!, p[index + 2]!) : p[index + channel]!
        return value < threshold
    }
    const near = (p: Buffer, x: number, y: number) => {
        for (let i = -2; i <= 2; i++) for (let j = -2; j <= 2; j++) if (dark(p, x + i, y + j)) return true
        return false
    }
    function region(left: number, top: number, right: number, bottom: number) {
        let both = 0, expected = 0, observed = 0, miss = 0, extra = 0, shifted = 0, total = 0
        for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) {
            const a = dark(sdk, x, y), b = dark(actual, x, y)
            if (a) expected++
            if (b) observed++
            if (a && b) both++
            if (a && !b && !near(actual, x, y)) miss++
            if (b && !a && !near(sdk, x, y)) extra++
            if (a && !near(actual, x + dx, y + dy)) shifted++
            const i = 3 * (x + y * width)
            for (let k = i; k < i + 3; k++) total += Math.abs(sdk[k]! - actual[k]!)
        }
        const either = expected + observed - both
        assert(either > 0)
        return { expected, observed, iou: both / either, miss, extra, shifted, mae: total / ((right - left) * (bottom - top) * 3) }
    }
    return { dark, region }
}

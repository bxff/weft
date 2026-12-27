// Compare two independent predictions against the same preserved stock
// pixels. Never tune the camera or regenerate the references in this test.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { crdtIdKey, RmDocument } from '@weft/rm-format'
import { rasterizePaperProInk, readViewerInkArgb } from '@weft/rm-ink/paper-pro'
import { inArchive } from '../src/lib/book-archive'
import manifest from '../../../fixtures/tldraw-paint/manifest.json'
import hashes from '../../../fixtures/tldraw-paint/screen/sha256.json'

type Crop = NonNullable<typeof manifest[number]['pages'][number]['crop']>
const dir = resolve(import.meta.dir, '../../../fixtures/tldraw-paint')
const camera = { width: 2154, height: 1632, x: 1080, y: 12, scale: 1 }
const digest = (data: Uint8Array) => createHash('sha256').update(data).digest('hex')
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

// Full device resolution, including the blank margins around the marks.
// Exclude the stock toolbar, scroll bar and page counter from all frames.
function checkModel(bytes: Uint8Array, screen: Buffer) {
    const doc = RmDocument.parse(bytes, { strictFraming: true })
    const colors = new Map(doc.blocks.flatMap(block => block.type === 'sceneLineItem'
        ? [[crdtIdKey(block.itemId), readViewerInkArgb(block.extraValueData)] as const] : []))
    const strokes = [...doc.tree().walk()].flatMap(([id, line]) => {
        if (line.kind !== 'line') return []
        const argb = colors.get(crdtIdKey(id))
        assert(argb !== undefined)
        return [{ line, argb }]
    })
    const model = rasterizePaperProInk(strokes, camera)
    let changed = 0, peak = 0, absolute = 0, shifted = 0, maskDelta = 0
    for (let y = 36; y < 1488; y++) for (let x = 192; x < 1962; x++) {
        const i = x + y * camera.width
        let error = 0
        for (let c = 0; c < 3; c++) {
            const d = Math.abs(screen[3 * i + c]! - model[4 * i + c]!)
            absolute += d
            error = Math.max(error, d)
        }
        if (error) changed++
        if ((screen[3 * i]! < 171) !== (model[4 * i]! < 171)) maskDelta++
        if (Math.abs(screen[3 * i]! - model[4 * (i + 1)]!) > 8) shifted++
        peak = Math.max(peak, error)
    }
    return { strokes: strokes.length, changed, peak, absolute, maskDelta, shifted }
}

// Nearest pixel at each saved browser pixel center, with no translation
// search, filtering, screen-model data or PDF raster in this comparison.
function sampleScreen(screen: Buffer, crop: Crop) {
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

// Match the palette checker for the stock PDF, including the outlined edge
// and the central 30 × 30 patch of all 78 swatches.
function palette(sdk: Buffer, actual: Buffer, screen: Buffer, { width, x, y }: Crop) {
    let fill = 0, interior = 0, outline = 0, mean = 0, absolute = 0, peak = 0
    const changed = new Set<number>()
    for (let row = 0; row < 6; row++) for (let col = 0; col < 13; col++) {
        const left = Math.floor(x + (-302 + 47 * col) * 1.25)
        const top = Math.floor(y + (83 + 53 * row) * 1.25)
        // Look up the same continuous page coordinates independently in each
        // image. A second round through the SDK pixel grid can land on the
        // neighboring native pixel. The patch comparison below includes both.
        if (row < 5) for (const offset of [0, 20]) {
            const pageX = -302 + 47 * col + offset
            const pageY = 103 + 53 * row
            const u = Math.floor(camera.x + pageX * 226 / 144)
            const v = Math.floor(camera.y + pageY * 226 / 144)
            const observed = screen.readUIntBE(3 * (u + v * camera.width), 3)
            const expected = sdk.readUIntBE(3 * (left + 1.25 * offset + (top + 25) * width), 3)
            assert.equal(observed, expected, `color at ${pageX}, ${pageY}`)
        }
        for (let c = 0; c < 3; c++) {
            const diff = (u: number, v: number) => {
                const k = ((top + v) * width + left + u) * 3 + c
                return sdk[k]! - actual[k]!
            }
            let sum = 0
            for (let u = 10; u < 40; u++) for (let v = 10; v < 40; v++) {
                const d = diff(u, v)
                if (row < 5) interior = Math.max(interior, Math.abs(d))
                else {
                    if (d) changed.add((top + v) * width + left + u)
                    sum += d
                    absolute += Math.abs(d)
                    peak = Math.max(peak, Math.abs(d))
                }
            }
            if (row < 5) {
                outline = Math.max(outline, Math.abs(diff(0, 25)))
                if (row === 3) fill = Math.max(fill, Math.abs(diff(25, 25)))
            } else mean = Math.max(mean, Math.abs(sum / 900))
        }
    }
    return { fill, interior, outline, mean, changed: changed.size, peak, mae: absolute / (13 * 900 * 3) }
}

function compare(sdk: Buffer, screen: Buffer, crop: Crop) {
    const { width, height, name } = crop
    const actual = sampleScreen(screen, crop)
    const dark = (p: Buffer, x: number, y: number) =>
        x >= 0 && x < width && y >= 0 && y < height && p[3 * (x + y * width)]! < 171
    const near = (p: Buffer, x: number, y: number) => {
        for (let i = -2; i <= 2; i++) for (let j = -2; j <= 2; j++) if (dark(p, x + i, y + j)) return true
        return false
    }
    function region(left: number, top: number, right: number, bottom: number) {
        let both = 0, either = 0, miss = 0, extra = 0, shifted = 0, total = 0
        for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) {
            const a = dark(sdk, x, y), b = dark(actual, x, y)
            if (a || b) either++
            if (a && b) both++
            if (a && !b && !near(actual, x, y)) miss++
            if (b && !a && !near(sdk, x, y)) extra++
            if (a && !near(actual, x + 24, y + 18)) shifted++
            const i = 3 * (x + y * width)
            for (let k = i; k < i + 3; k++) total += Math.abs(sdk[k]! - actual[k]!)
        }
        assert(either > 0)
        return { iou: both / either, miss, extra, shifted, mae: total / ((right - left) * (bottom - top) * 3) }
    }

    const grid = region(0, 0, width, height)
    const brushes = name.startsWith('brushes')
    const highlights = brushes ? region(0, 448, width, height) : undefined
    const swatches = name === 'palette.png' ? palette(sdk, actual, screen, crop) : undefined
    const cols = brushes ? 4 : name === 'arrows.png' || name === 'paths.png' ? 3 : 5
    let minimum = 1, tapPixels = Infinity, widthError = 0
    const rows = swatches ? 0 : brushes ? 5 : 4
    for (let row = 0; row < rows; row++) for (let col = 0; col < cols; col++) {
        // The tap + sweep pairs have a 156 by 95 unit pitch at zoom 1.25.
        const x = (i: number) => Math.floor(i * (brushes ? 195 : width / cols))
        const y = (i: number) => Math.floor(i * (brushes ? 118.75 : height / 4))
        const cell = region(x(col), y(row), col === cols - 1 ? width : x(col + 1),
            brushes && row === 4 ? height : y(row + 1))
        minimum = Math.min(minimum, cell.iou)
        if (brushes) {
            const cx = x(col) + 50, cy = y(row) + 60
            // A fixed tap strip and maximum vertical coverage across the
            // middle of each sweep. A dashed sweep can be blank at center.
            const span = (p: Buffer, u: number) => {
                let n = 0
                for (let v = cy - 48; v <= cy + 48; v++) if (dark(p, u, v)) n++
                return n
            }
            const peak = (p: Buffer) => {
                let maximum = 0
                for (let u = cx + 70; u < cx + 125; u++) maximum = Math.max(maximum, span(p, u))
                return maximum
            }
            let tap = 0
            for (let u = cx - 12; u <= cx + 12; u++) tap += span(actual, u)
            tapPixels = Math.min(tapPixels, tap)
            widthError = Math.max(widthError, Math.abs(peak(sdk) - peak(actual)))
        }
    }
    return { grid, highlights, swatches, minimum: swatches ? undefined : minimum,
        tapPixels: brushes ? tapPixels : undefined, widthError: brushes ? widthError : undefined }
}

const frames = new Map(Object.entries(hashes))
for (const { book, pages, archiveSha256, devicePageSha256 } of manifest) {
    assert.deepEqual([...devicePageSha256].sort(), pages.map(p => p.sha256).sort())
    const input = checked(book, archiveSha256)
    await inArchive(new Blob([Uint8Array.from(input)]), new AbortController().signal, async archive => {
        const content = [...archive.names].find(path => path.endsWith('.content'))!
        const index = JSON.parse(new TextDecoder().decode(await archive.read(content, 65536))).cPages.pages
        assert.equal(index.length, pages.length)
        for (const [i, { crop, sha256 }] of pages.entries()) {
            if (!crop) continue
            const bytes = await archive.read(content.slice(0, -8) + '/' + index[i].id + '.rm', 2 << 20)
            assert.equal(digest(bytes), sha256)
            const { name } = crop
            const screen = rgb('screen/' + name, frames.get(name)!, camera)
            assert(frames.delete(name))
            const sdk = rgb(name, crop.sha256, crop)
            const model = checkModel(bytes, screen)
            const result = compare(sdk, screen, crop)
            console.log(JSON.stringify({ name, model, ...result }))
            // A one-native-pixel model shift must violate the peak budget.
            assert(model.peak <= 8 && model.changed < 1000 && model.absolute < 2000 && model.maskDelta <= 2, name)
            assert(model.shifted > 3000, name)
            const { grid, highlights, swatches, minimum } = result
            assert(grid.iou > 0.93 && grid.mae < 3 && grid.shifted > 10000, name)
            assert.equal(grid.miss + grid.extra, 0, name)
            if (swatches) {
                assert(swatches.fill === 0 && swatches.interior <= 1 && swatches.outline === 0, name)
                assert(swatches.mean < 2 && swatches.mae < 11 && swatches.peak < 160, name)
            } else if (highlights) {
                assert(highlights.iou > 0.98 && highlights.shifted > 10000, name)
                assert(minimum! > 0.60 && result.tapPixels! > 10 && result.widthError! <= 2, name)
            } else {
                assert(minimum! > (name === 'arrows.png' || name === 'paths.png' ? 0.90 : 0.96), name)
            }
            if (name === 'brushesFixed.png') {
                const first = manifest[0]!.pages.find(p => p.crop?.name === 'brushes.png')!.crop!
                const original = rgb(first.name, first.sha256, first)
                // Preserve the control used for both PDFs. The SDK generated
                // fresh tap radii in the second run.
                const control = compare(original, screen, first).highlights!
                assert(control.iou > 0.94 && control.miss < 500 && control.extra === 0)
                console.log(JSON.stringify({ name: 'revised vs first', highlights: control }))
            }
        }
    })
}
assert.equal(frames.size, 0)

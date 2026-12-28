// Compare two independent predictions against the same preserved stock
// pixels. Never tune the camera or regenerate the references in this test.
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { camera, checkModel, compareRegions, digest, fixture, readInk, sampleScreen } from './tablet-pixels'
import { inArchive } from '../src/lib/book-archive'
import manifest from '../../../fixtures/tldraw-paint/manifest.json'
import hashes from '../../../fixtures/tldraw-paint/screen/sha256.json'
import changed from '../../../fixtures/tldraw-paint/changed/manifest.json'

type Crop = NonNullable<typeof manifest[number]['pages'][number]['crop']>
const dir = resolve(import.meta.dir, '../../../fixtures/tldraw-paint')
const { checked, rgb } = fixture(dir)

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
    const { dark, region } = compareRegions(sdk, actual, crop)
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
            const model = checkModel(readInk(bytes), screen)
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

// Run the grid experiment against exactly the same browser crop as the
// original palette, with the same native camera and unmodified checker.
// USB import assigns new page IDs. Match the actual readback in page order.
const flat = fixture(resolve(dir, 'changed'))
const capture = (name: keyof typeof changed.sha256) => flat.rgb(name, changed.sha256[name], camera)
const input = flat.checked('probe.rmdoc', changed.sha256['probe.rmdoc'])
const next = [capture('palette.screen.png'), capture('tools.screen.png'), capture('recolored.screen.png')] as const
await inArchive(new Blob([Uint8Array.from(input)]), new AbortController().signal, async archive => {
    const content = [...archive.names].find(path => path.endsWith('.content'))!
    const pages = JSON.parse(new TextDecoder().decode(await archive.read(content, 65536))).cPages.pages
    assert.equal(pages.length, next.length)
    assert.deepEqual(changed.device, changed.pages.map(p => p.sha256))
    for (const [i, screen] of next.entries()) {
        const bytes = await archive.read(content.slice(0, -8) + '/' + pages[i].id + '.rm', 2 << 20)
        assert.equal(digest(bytes), changed.device[i])
        const model = checkModel(readInk(bytes), screen)
        console.log(JSON.stringify({ name: changed.pages[i]!.name, model }))
        assert(model.peak <= 88 && model.absolute <= 1000 && model.over8 <= 1 && model.changed <= 500)
        assert.equal(model.maskDelta, 0)
        assert(model.shifted > 10000)
    }
})

const crop = manifest[0]!.pages.find(p => p.crop?.name === 'palette.png')!.crop!
const { grid, swatches } = compare(rgb(crop.name, crop.sha256, crop), next[0], crop)
console.log(JSON.stringify({ name: 'grid', grid, swatches }))
assert(grid.iou > 0.93 && grid.mae < 3 && grid.shifted > 10000)
assert.equal(grid.miss + grid.extra, 0)
assert(swatches)
assert.equal(swatches.fill, 0)
assert.equal(swatches.interior, 0)
assert.equal(swatches.outline, 0)
assert(swatches.mean < 2 && swatches.mae < 11 && swatches.peak < 160)

const tools = flat.rgb('tools.sdk.png', changed.sha256['tools.sdk.png'], changed.tools)
const sampled = sampleScreen(next[1], changed.tools)
const pixels = (data: Buffer, x: number, y: number) => data.readUIntBE(3 * (x + y * changed.tools.width), 3)
const { x, y } = changed.tools
const peaks = [0, 0, 0, 0, 0, 0]
const glyphs = [Infinity, Infinity]
for (let col = 0; col < 13; col++) {
    const px = -282 + 47 * col
    const u = Math.floor(x + 1.25 * px)
    for (const [row, py] of [99, 149, 191, 233, 419, 469].entries()) {
        const expected = pixels(tools, u, Math.floor(y + 1.25 * py))
        const actual = next[1].readUIntBE(3 * (Math.floor(camera.x + px * 226 / 144) +
            Math.floor(camera.y + py * 226 / 144) * camera.width), 3)
        for (const s of [0, 8, 16]) peaks[row] = Math.max(peaks[row]!, Math.abs(((expected >> s) & 255) - ((actual >> s) & 255)))
    }
    const ink = pixels(tools, u, Math.floor(y + 1.25 * 149))
    for (const [row, py] of [280, 347].entries()) {
        const v = Math.floor(y + 1.25 * py)
        let exact = 0
        for (let j = v - 24; j < v + 24; j++) for (let i = u - 23; i < u + 23; i++) {
            if (pixels(tools, i, j) === ink && pixels(sampled, i, j) === ink) exact++
        }
        assert(exact < 800, 'Empty white-on-white cell')
        glyphs[row] = Math.min(glyphs[row]!, exact)
    }
}
console.log(JSON.stringify({ name: 'tools', peaks, glyphs }))
assert.deepEqual(peaks, [0, 0, 0, 0, 1, 78])
assert(glyphs[0]! >= 180 && glyphs[1]! >= 50)

// Recolor the red solid-fill swatch to light violet after a browser reload.
// Then draw one stroke on the tablet, close, and reopen. Compare the visible
// page away from controls. The edited file carries a private device UUID.
for (const offset of [0, 20]) {
    const color = (frame: Buffer, col: number) => {
        const u = Math.floor(camera.x + (-302 + col * 47 + offset) * 226 / 144)
        const v = Math.floor(camera.y + (103 + 2 * 53) * 226 / 144)
        return frame.readUIntBE(3 * (u + v * camera.width), 3)
    }
    assert.notEqual(color(next[0], 9), color(next[0], 7))
    assert.equal(color(next[2], 9), color(next[0], 7))
}
const beforeClose = capture('pen-screen.png'), afterClose = capture('pen-reopened.png')
let recolored = 0, penPixels = 0
for (let v = 36; v < 1488; v++) for (let u = 192; u < 1962; u++) {
    const at = 3 * (u + v * camera.width)
    const pixel = (frame: Buffer) => frame.readUIntBE(at, 3)
    if (pixel(next[0]) !== pixel(next[2])) {
        assert(u >= 1265 && u <= 1337 && v >= 304 && v <= 376)
        recolored++
    }
    if (pixel(next[2]) !== pixel(beforeClose)) {
        assert(u >= 650 && u < 1490 && v >= 840 && v < 1160)
        penPixels++
    }
    assert.equal(pixel(beforeClose), pixel(afterClose))
}
console.log(JSON.stringify({ name: 'edit', recolored, penPixels }))
assert.equal(recolored, 4749)
assert.equal(penPixels, 4323)

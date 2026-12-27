// Check the immutable, synthetic stock exports. No device, network, write
// commands, native rasterizer or matching registration search are used here.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { crdtIdKey, Pen, PenColor, RmDocument } from '@weft/rm-format'
import { readViewerInkArgb } from '@weft/rm-ink/paper-pro'
import { inArchive } from '../src/lib/book-archive'
import manifest from '../../../fixtures/tldraw-paint/manifest.json'

const dir = resolve(import.meta.dir, '../../../fixtures/tldraw-paint')
const units = 227 / 72 // tablet export matrix, native units per PDF point
const file = (name: string) => resolve(dir, name)
function checked(name: string, digest: string) {
    const data = readFileSync(file(name))
    assert.equal(createHash('sha256').update(data).digest('hex'), digest, name)
    return data
}

function tool(bin: string, args: string[], input?: Buffer) {
    return execFileSync(bin, args, { input, maxBuffer: 32 << 20 })
}

// This only parses the captured PDFium output, after the hashes above
// match. Resolve states in each page's resources and follow the page tree
// instead of assuming stream order or the mere presence of a blend mode.
function paintStreams(pdf: string) {
    const qdf = tool('qpdf', ['--qdf', '--stream-data=uncompress', '--object-streams=disable', file(pdf), '-']).toString('latin1')
    const objects = new Map([...qdf.matchAll(/^(\d+) 0 obj\n(.*?)\nendobj$/gms)].map(m => [m[1]!, m[2]!]))
    function ref(body: string, name: string) {
        const id = new RegExp('/' + name + ' (\\d+) 0 R').exec(body)?.[1]
        assert(id && objects.has(id), name)
        return objects.get(id)!
    }
    const refs = (body: string) => [...body.matchAll(/(\d+) 0 R/g)].map(m => objects.get(m[1]!)!)
    return refs(ref(objects.get('1')!, 'Pages')).map(page => {
        assert.match(page, /\/MediaBox\s*\[\s*0\s+0\s+445\s+594\s*\]/)
        const resources = ref(page, 'Resources')
        assert.match(ref(resources, 'FXE1'), /\/BM \/Normal\s+\/CA 1\s/)
        const streams = refs(ref(page, 'Contents')).map(body => body.split('stream\n')[1]!.split('\nendstream')[0]!)
        assert.equal(streams.length, 2)
        // Retain the unknown GSa in the otherwise blank template. Poppler
        // warns on it. The ink stream selects a defined normal state.
        assert.match(streams[0]!, /^\/GSa gs \/CSp cs \/CSp CS\n0\.317180616 0 0 -0\.317180616 0 594 cm/)
        const lines = streams[1]!.split('\n')
        assert.deepEqual(lines.slice(0, 3), ['q', '3.1527779 0 0 -3.1527779 0 1872.75 cm', '0 0 0 RG 0 0 0 rg 1 w 0 J 0 j'])
        assert.equal(lines.pop(), 'Q')
        assert(lines[3]!.startsWith('/FXE1 gs '))
        lines[3] = lines[3]!.slice(9)
        if (lines.some(line => line.includes('/FXE2 gs'))) {
            assert.match(ref(resources, 'FXE2'), /\/BM \/Darken\s+\/CA \.88235295\s/)
        }
        return lines.slice(3)
    })
}

function comparePixels(pdf: string, page: number, crop: NonNullable<typeof manifest[number]['pages'][number]['crop']>) {
    const { width, height, x, y, scale, name } = crop
    const image = (png: Buffer) => tool('magick', ['png:-', '-depth', '8', 'rgb:-'], png)
    const sdk = image(checked(name, crop.sha256))
    // The 1404-unit export page has x=0 on its centerline. Match the
    // camera captured with the SDK image, rounded to the nearest pixel.
    const stock = image(tool('pdftoppm', [
        '-f', String(page), '-singlefile', '-r', String(scale * units * 72),
        '-x', String(Math.round(702 * scale - x)), '-y', String(Math.round(-y)),
        '-W', String(width), '-H', String(height), '-png', file(pdf),
    ]))
    assert.equal(sdk.length, width * height * 3)
    assert.equal(stock.length, sdk.length)
    const dark = (rgb: Buffer, i: number, j: number) =>
        i >= 0 && i < width && j >= 0 && j < height && rgb[3 * (i + j * width)]! < 171
    const near = (rgb: Buffer, i: number, j: number) => {
        for (let u = -2; u <= 2; u++) for (let v = -2; v <= 2; v++) if (dark(rgb, i + u, j + v)) return true
        return false
    }
    const count = (y0: number) => {
        let union = 0, both = 0, miss = 0, extra = 0, shifted = 0
        let total = 0, changed = 0, peak = 0
        for (let j = y0; j < height; j++) for (let i = 0; i < width; i++) {
            const a = dark(sdk, i, j), b = dark(stock, i, j)
            const at = 3 * (i + j * width)
            let error = 0
            for (let c = at; c < at + 3; c++) {
                const d = Math.abs(sdk[c]! - stock[c]!)
                total += d
                error = Math.max(error, d)
            }
            if (error > 0) changed++
            peak = Math.max(peak, error)
            if (a || b) union++
            if (a && b) both++
            if (a && !near(stock, i, j)) miss++
            if (b && !near(sdk, i, j)) extra++
            if (a && !near(stock, i + 24, j + 18)) shifted++
        }
        assert(union > 1000 && shifted > miss)
        return { iou: both / union, miss, extra, shifted, changed, peak, mae: total / ((height - y0) * width * 3) }
    }
    const grid = count(0)
    const highlights = name.startsWith('brushes') ? count(448) : undefined
    if (highlights) {
        // Preserve the first device result as a failing control.
        if (pdf === 'original.pdf') {
            assert(highlights.iou < 0.05 && highlights.miss > 24000 && grid.iou < 0.3)
        } else {
            assert(highlights.iou > 0.8 && highlights.miss < 500 && highlights.extra < 1500)
            assert(grid.iou > 0.8 && grid.miss < 500 && grid.extra < 1500)
        }
    } else {
        assert(grid.iou > 0.8 && grid.miss < 50 && grid.extra < 50)
    }
    if (name === 'palette.png') {
        let interior = 0, outline = 0, pattern = 0, absolute = 0, worst = 0
        const changed = new Set<number>()
        for (let col = 0; col < 13; col++) for (let row = 0; row < 6; row++) {
            const left = Math.floor(x + (-302 + 47 * col) * 1.25)
            const top = Math.floor(y + (83 + 53 * row) * 1.25)
            for (let channel = 0; channel < 3; channel++) {
                const delta = (i: number, j: number) => {
                    const at = ((top + j) * width + left + i) * 3 + channel
                    return sdk[at]! - stock[at]!
                }
                let sum = 0
                for (let u = 10; u < 40; u++) for (let v = 10; v < 40; v++) {
                    if (row < 5) interior = Math.max(interior, Math.abs(delta(u, v)))
                    else {
                        const diff = delta(u, v)
                        sum += diff
                        absolute += Math.abs(diff)
                        worst = Math.max(worst, Math.abs(diff))
                        if (diff) changed.add((top + v) * width + left + u)
                    }
                }
                if (row < 5) outline = Math.max(outline, Math.abs(delta(0, 25)))
                else pattern = Math.max(pattern, Math.abs(sum / 900))
            }
        }
        assert(interior <= 2 && outline <= 2 && pattern < 8)
        console.log({ interior, outline, pattern, changed: changed.size, worst, mae: absolute / (13 * 900 * 3) })
    }
    console.log(pdf, name, { grid, highlights })
}

for (const { book, pdf, pages, archiveSha256, pdfSha256, devicePageSha256 } of manifest) {
    // The stock importer assigned fresh page IDs. Compare the complete
    // multiset from the device-side SHA-256 readback before PDF export.
    assert.deepEqual([...devicePageSha256].sort(), pages.map(p => p.sha256).sort())
    const data = checked(book, archiveSha256)
    checked(pdf, pdfSha256)
    const streams = paintStreams(pdf)
    assert.equal(streams.length, pages.length)
    let strokes = 0, samples = 0, maximumError = 0, highlights = 0
    await inArchive(new Blob([Uint8Array.from(data)]), new AbortController().signal, async archive => {
        const content = [...archive.names].find(path => path.endsWith('.content'))!
        const docId = content.slice(0, -8)
        const index = JSON.parse(new TextDecoder().decode(await archive.read(content, 65536))).cPages.pages
        assert.equal(index.length, pages.length)
        for (const [i, expected] of pages.entries()) {
            const bytes = await archive.read(docId + '/' + index[i].id + '.rm', 2 << 20)
            assert.equal(createHash('sha256').update(bytes).digest('hex'), expected.sha256)
            const doc = RmDocument.parse(bytes, { strictFraming: true })
            const colors = new Map(doc.blocks.flatMap(b => b.type === 'sceneLineItem'
                ? [[crdtIdKey(b.itemId), b.extraValueData] as const] : []))
            const output = streams[i]!
            let painted = 0
            for (const [id, line] of doc.tree().walk()) {
                if (line.kind !== 'line') continue
                const path = output[painted++]!
                const [, r, g, b, width, state, commands] = /^q 0 0 0 rg ([\d.]+) ([\d.]+) ([\d.]+) RG ([\d.]+) w (1 J 1 j|2 j \/FXE2 gs) 0 0 m (.+) S Q$/.exec(path)!
                assert.equal(line.color, PenColor.HIGHLIGHT)
                assert.equal(line.tool, state === '1 J 1 j' ? Pen.FINELINER_2 : Pen.HIGHLIGHTER_2)
                const extra = colors.get(crdtIdKey(id))!
                assert.equal(extra.length, 6)
                const argb = readViewerInkArgb(extra)
                assert(argb !== undefined)
                assert.equal(argb >>> 24, line.tool === Pen.HIGHLIGHTER_2 ? 225 : 255)
                assert.deepEqual([r, g, b].map(v => Math.round(Number(v) * 255)), [16, 8, 0].map(s => (argb >>> s) & 255))
                const points = [...commands!.matchAll(/([-\d.]+) ([-\d.]+) ([ml])\b/g)]
                assert.equal(points.map(p => p[0]).join(' '), commands)
                assert.equal(points.length, line.points.length)
                for (const [k, p] of line.points.entries()) {
                    const [, x, y, verb] = points[k]!
                    assert.equal(verb, k === 0 ? 'm' : 'l')
                    maximumError = Math.max(maximumError,
                        Math.abs(Number(x) * units - 702 - p.x), Math.abs((594 - Number(y)) * units - p.y))
                }
                const wire = Math.round(Number(width) * units * 4)
                assert.equal(wire, line.points[0]!.width)
                if (line.tool === Pen.HIGHLIGHTER_2) {
                    highlights++
                    if (pdf === 'original.pdf') assert.equal(wire, 1)
                    else assert.equal(wire, Math.max(...line.points.map(p => p.width)))
                }
                samples += points.length
            }
            assert(painted > 0 && painted === output.length)
            strokes += painted
            if (expected.crop) comparePixels(pdf, i + 1, expected.crop)
            // The two edits were drawn separately. Also hold the original
            // SDK pixels and camera constant across the two physical runs.
            if (expected.crop?.name === 'brushesFixed.png') {
                const first = manifest[0]!.pages.find(p => p.crop?.name === 'brushes.png')!.crop!
                comparePixels(pdf, i + 1, first)
            }
        }
    })
    assert.equal(highlights, 8)
    assert(maximumError < 0.0002)
    console.log(pdf, { strokes, samples, maximumError, highlights })
}

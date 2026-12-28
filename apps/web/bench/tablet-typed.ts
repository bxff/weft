// Replay the same 12 physical Paper Pro pages without registration search,
// regeneration, network or device access. Compare evidence before applying
// any model. The four root text controls have no browser SDK screenshot.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { linearizeRootText, RmDocument } from '@weft/rm-format'
import { rasterizePaperProInk } from '@weft/rm-ink/paper-pro'
import { paragraphsToRichText } from '../src/lib/tldraw/device-text-richtext'
import { buildSvgLines } from '../src/lib/tldraw/device-text-svg'
import { nativeFontProfile } from '../src/lib/tldraw/native-font-profile'
import { inArchive } from '../src/lib/book-archive'
import { camera, checkModel, compareRegions, digest, fixture, readInk, sampleScreen, type Crop } from './tablet-pixels'
import { expectedFamily } from './tablet-column-pdf'
import manifest from '../../../fixtures/tldraw-typed/manifest.json'

const dir = resolve(import.meta.dir, '../../../fixtures/tldraw-typed')
const { checked, rgb } = fixture(dir)
checked('manifest.json', '862d9699426c75ff5d6f00e68aff54557fcf46b4431640e1acf55fc849f56a0d')
const pdf = resolve(dir, 'stock.pdf')
const boxRise = 33.59375 - 26 / 3
const rootCrop = { width: 1040, height: 1290, x: 702 - 180, y: -180, scale: 1 }
function tool(command: string, args: string[]) {
    return execFileSync(command, args, { maxBuffer: 32 << 20, stdio: ['ignore', 'pipe', 'pipe'] })
}

// The PDF origin is 702 native units left of the notebook centerline.
// Sample at the target resolution, rounding only the required crop origin.
function samplePDF(page: number, { width, height, x, y, scale }: Crop) {
    const ppm = tool('pdftoppm', ['-f', String(page), '-singlefile', '-r', String(227 * scale),
        '-x', String(Math.round(702 * scale - x)), '-y', String(Math.round(-y)),
        '-W', String(width), '-H', String(height), pdf])
    const header = Buffer.from('P6\n' + width + ' ' + height + '\n255\n')
    assert(ppm.subarray(0, header.length).equals(header))
    assert.equal(ppm.length - header.length, 3 * width * height)
    return ppm.subarray(header.length)
}

// Keep the sampling rules and cell boundaries of e2e/shape-typography.spec.ts.
function compare(sdk: Buffer, actual: Buffer, crop: Crop, rows = 1, columns = 1) {
    const { width, height } = crop
    const { region } = compareRegions(sdk, actual, crop, { channel: 1, threshold: 170, dx: 16, dy: 12 })
    const grid = region(0, 0, width, height)
    const cells = Array.from({ length: rows * columns }, (_, i) => {
        const row = Math.floor(i / columns), col = i % columns
        return region(Math.ceil(col * width / columns), Math.ceil(row * height / rows),
            Math.ceil((col + 1) * width / columns), Math.ceil((row + 1) * height / rows))
    })
    const minimum = Math.min(...cells.map(cell => cell.iou))
    const miss = Math.max(...cells.map(cell => cell.miss / cell.expected))
    const extra = Math.max(...cells.map(cell => cell.extra / cell.observed))
    const negative = Math.min(...cells.map(cell => cell.shifted - cell.miss))
    return { grid, minimum, miss, extra, negative, cells }
}

// These selectors are specific to the pinned stock PDF. The Qt text stream
// emits body runs first, then list markers. Checkbox paths have page-relative
// coordinates, while baselines and strike rules are relative to (234,234).
function stockColumns() {
    const qdf = tool('qpdf', ['--qdf', '--stream-data=uncompress', '--object-streams=disable', pdf, '-']).toString('latin1')
    const streams = [...qdf.matchAll(/0\.317180616 0 0 -0\.317180616 0 594 cm(.*?)endstream/gs)]
    assert.equal(streams.length, 12)
    const plain = tool('pdftotext', ['-layout', '-f', '1', '-l', '4', pdf, '-']).toString().split('\f')
    const paths = [...qdf.matchAll(/3\.1527779 0 0 -3\.1527779 0 1872\.75 cm(.*?)endstream/gs)]
        .map(m => [...m[1]!.matchAll(/ S Q$/gm)].length)
    assert.equal(paths.length, 8)
    assert(streams.slice(4).every(m => !m[1]!.includes(' Tf ')))
    const roots = streams.slice(0, 4).map((match, page) => {
        const stream = match[1]!
        assert(stream.includes('1 0 0 1 234 234 cm'))
        const runs = [...stream.matchAll(/\/F\d+ (\d+) Tf 1 0 0 -1 0 0 Tm\n([\d.]+) -([\d.]+) Td <([\da-f]+)> Tj(.*?)ET/gs)]
            .map(m => {
                const pens = [0]
                for (const td of m[5]!.matchAll(/([\d.-]+) 0 Td/g)) pens.push(pens.at(-1)! + Number(td[1]))
                return { em: Number(m[1]), x: Number(m[2]), y: Number(m[3]), glyph: m[4], pens }
            })
        const lines = plain[page]!.trim().split(/\n+/).map(s => s.trim())
        const markers = runs.slice(lines.length)
        const boxes = [...stream.matchAll(/^(244\.666666|292\.666666) ([\d.]+) m$/gm)]
        const rules = [...stream.matchAll(/^(52|100) ([\d.]+) m\n\d+ [\d.]+ l$/gm)]
        let paragraph = -1
        const rows = lines.map((line, j) => {
            const run = runs[j]!
            const start = line.indexOf('Weft ')
            if (start >= 0) {
                paragraph++
                assert.equal(run.glyph, '0001')
                assert(line.includes('Weft ' + (page + 1) + '-' + String(paragraph + 1).padStart(2, '0') + ' '))
            } else assert(page === 3 && j === 8 && line === '1')
            const marker = start > 0 ? line.slice(0, start).trim() : ''
            const glyph = markers.find(m => Math.abs(m.y - run.y - 0.40625) < 0.001)
            assert.equal(Boolean(marker), Boolean(glyph))
            const box = boxes.find(m => Math.abs(Number(m[2]) - 234 - run.y + boxRise) < 0.001)
            assert.equal(Boolean(box), !marker && run.x > 4)
            const strike = rules.some(m => Number(m[1]) === run.x && Math.abs(Number(m[2]) - run.y + 9.864583) < 0.001)
            if (strike) assert(box)
            return { ...run, paragraph, text: line.slice(Math.max(0, start)), strike,
                marker: box ? strike ? '☑' : '☐' : marker, markerX: box ? Number(box[1]) - 234 : glyph?.x }
        })
        return rows
    })
    return { roots, paths }
}

function checkColumn(bytes: Uint8Array, screen: Buffer, stock: ReturnType<typeof stockColumns>['roots'][number]) {
    const text = RmDocument.parse(bytes, { strictFraming: true }).rootTextBlock!.text
    assert.deepEqual([text.posX, text.posY, text.width], [-468, 234, 936])
    const paragraphs = linearizeRootText(text)
    const svg = buildSvgLines(paragraphsToRichText(paragraphs), text.width)
    const wrap: number[] = [], style: number[] = []
    assert.equal(paragraphs.length, stock.at(-1)!.paragraph + 1)
    let baseline = 0, markerOffset = 0
    const advances: Record<number, { count: number; peak: number; total: number }> = {}
    const clean = (s: string) => s.replace(/\s+/g, '')
    for (const [i, p] of paragraphs.entries()) {
        const expected = stock.filter(line => line.paragraph === i)
        const observed = svg.filter(line => line.source.paragraph === i)
        const ref = expected[0]!, line = observed[0]!
        const words = p.spans.map(s => s.text).join('')
        const props = 'style' + p.style + (p.indentLevel === undefined ? '' : 'indent' + p.indentLevel) +
            (p.sizeCode === undefined ? '' : 'size' + p.sizeCode)
        assert(clean(words).endsWith(props))
        assert.equal(clean(expected.map(r => r.text).join('')), clean(words))
        const current = observed.map(r => clean(r.runs.map(t => t.text).join('')))
        assert.equal(current.join(''), clean(words))
        if (JSON.stringify(current) !== JSON.stringify(expected.map(r => clean(r.text)))) wrap.push(i + 1)
        else expected.forEach((row, k) => {
            // Each stock line restarts its pen. The separator at a soft
            // wrap is retained by the editor but has no printed PDF pen.
            const actual = observed[k]!
            const value = actual.runs.map(r => r.text).join('')
            const xs = actual.runs.flatMap(r => r.xs)
            assert.equal(xs.length, value.length)
            assert.equal(value.trimEnd().replace(/\s+/g, ' '), row.text)
            const pens = xs.slice(0, value.trimEnd().length)
            assert.deepEqual([pens.length, pens[0], actual.emInk], [row.pens.length, row.x, row.em])
            baseline = Math.max(baseline, Math.abs(row.y - actual.y))
            const a = advances[row.em] ??= { count: 0, peak: 0, total: 0 }
            pens.forEach((x, j) => {
                const d = Math.abs(x - pens[0]! - row.pens[j]!)
                a.count++
                a.peak = Math.max(a.peak, d)
                a.total += d
            })
        })
        const marker = line.checkbox ? line.checkbox.checked ? '☑' : '☐' : line.marker?.text ?? ''
        const markerX = line.checkbox?.x ?? line.marker?.x
        assert.equal(line.family, expectedFamily(ref.em, nativeFontProfile))
        assert(observed.every(l => l.family === line.family && l.weight === (ref.em === 36 ? 500 : 400)))
        if (ref.marker !== marker || ref.x !== line.runs[0]?.xs[0] || ref.em !== line.emInk ||
            ref.strike !== Boolean(line.strike)) style.push(i + 1)
        if (ref.marker === marker && ref.markerX !== undefined) {
            assert(markerX !== undefined)
            markerOffset = Math.max(markerOffset, Math.abs(ref.markerX - markerX))
        }
        baseline = Math.max(baseline, Math.abs(ref.y - line.y))
        if (ref.marker === '☑' || ref.marker === '☐') {
            // Independently classify the 18 by 18 interior on the screen.
            const x = Math.round(camera.x + text.posX + ref.markerX!) + 4
            const y = Math.round(camera.y + text.posY + ref.y - boxRise) + 4
            let dark = 0
            for (let v = y; v < y + 18; v++) for (let u = x; u < x + 18; u++) {
                if (screen[3 * (u + camera.width * v) + 1]! < 170) dark++
            }
            assert(ref.strike ? dark > 240 : dark < 10)
        }
    }
    return { paragraphs: paragraphs.length, stock: stock.length, svg: svg.length,
        profile: Boolean(nativeFontProfile), wrap, style, baseline, markerOffset, advances,
        markers: stock.map(row => row.marker || '_').join(' ') }
}

// Measure *empty columns*, not just mask overlap. Native round ends can
// intrude on the blank label even if the full shaft has excellent overlap.
function gaps(rgb: Buffer) {
    return Array.from({ length: 4 }, (_, row) => {
        let empty = 0
        for (let x = 50; x < 490; x++) {
            let y = 120 * row
            while (y < 120 * (row + 1) && rgb[3 * (x + 540 * y) + 1]! >= 170) y++
            if (y === 120 * (row + 1)) empty++
        }
        return empty
    })
}

const strict = process.argv[2] === '--strict'
assert.deepEqual(process.argv.slice(2), strict ? ['--strict'] : [], 'Usage: bun apps/web/bench/tablet-typed.ts [--strict]')
checked('stock.pdf', manifest.pdfSha256)
const { roots, paths } = stockColumns()
// Report this separately from immutable replay so an old checkout can
// diagnose exactly which application rows still disagree with the stock UI.
const styleDifferences: { name: string; rows: number[] }[] = []
let totalCells = 0, totalPens = 0
const input = checked('probe.rmdoc', manifest.archiveSha256)
await inArchive(new Blob([Uint8Array.from(input)]), new AbortController().signal, async archive => {
    const content = [...archive.names].find(path => path.endsWith('.content'))!
    const pages = JSON.parse(new TextDecoder().decode(await archive.read(content, 65536))).cPages.pages
    assert.equal(pages.length, 12)
    assert.equal(archive.names.size, pages.length + 2)
    assert.equal(manifest.pages.length, pages.length)
    for (const [i, { name, sha256, deviceSha256, screenSha256, crop }] of manifest.pages.entries()) {
        const bytes = await archive.read(content.slice(0, -8) + '/' + pages[i].id + '.rm', 2 << 20)
        assert.equal(digest(bytes), sha256)
        assert.equal(sha256, deviceSha256)
        const screen = rgb(name + '.screen.png', screenSha256, camera)
        const frame = sampleScreen(screen, crop ?? rootCrop)
        const stock = samplePDF(i + 1, crop ?? rootCrop)
        assert.equal(Boolean(crop), i >= 4)
        if (!crop) {
            const layout = checkColumn(bytes, screen, roots[i]!)
            const pixels = compare(stock, frame, rootCrop).grid
            console.log(JSON.stringify({ name, layout, pixels }))
            if (layout.style.length) styleDifferences.push({ name, rows: layout.style })
            if (nativeFontProfile && !strict) {
                assert(layout.wrap.every(row => name === 'depth' && row === 12 || name === 'override' && row === 8))
                assert(layout.baseline < (layout.wrap.length ? 76.02 : 0.02) && layout.markerOffset <= 7)
            } else {
                assert.deepEqual(layout.wrap, [])
                assert(layout.baseline < 0.02 && layout.markerOffset < 0.001)
                for (const stats of Object.values(layout.advances)) {
                    assert(stats.peak < 0.001)
                    totalPens += stats.count
                }
            }
            assert(pixels.iou > 0.75 && pixels.mae < 2 && pixels.shifted > 15000)
            assert.equal(pixels.miss + pixels.extra, 0)
            continue
        }
        const { width, height, x, y, scale, rows, columns } = crop
        const recorded = JSON.stringify({ width, height, x, y, scale })
        assert.equal(digest(Buffer.from(recorded)), crop.cameraSha256)
        const sdk = rgb(name + '.sdk.png', crop.sha256, crop)
        assert(rows > 0 && columns > 0)
        const display = compare(sdk, frame, crop, rows, columns)
        totalCells += display.cells.length
        const exported = compare(sdk, stock, crop, rows, columns)
        const ink = readInk(bytes)
        assert.equal(ink.length, paths[i - 4])
        const model = checkModel(ink, screen)
        // Separate the cost of sampling a different pixel grid. This predicts
        // native ink directly on the SDK grid without using any screen pixels.
        const rgba = rasterizePaperProInk(ink, crop)
        const simulated = Buffer.alloc(width * height * 3)
        for (let j = 0; j < simulated.length; j++) simulated[j] = rgba[j + Math.floor(j / 3)]!
        const direct = compare(sdk, simulated, crop, rows, columns)
        const sampling = compare(simulated, frame, crop).grid
        const gapsByRow = name === 'blanks' || name === 'cleared' ? [sdk, frame, stock].map(gaps) : undefined
        // Each masked arrow has two shaft pieces followed by a head.
        // Wire width is in quarter native units. Test the predicted cap
        // intrusion against both independently rendered stock outputs.
        const ends = name === 'blanks' ? [0, 3, 6].map((j, row) => {
            const a = ink[j]!.line.points.at(-1)!, b = ink[j + 1]!.line.points[0]!
            const centerGap = (b.x - a.x) * scale
            const intrusion = (a.width + b.width) * scale / 8
            assert(Math.abs(gapsByRow![0]![row]! - centerGap) < 1)
            for (const output of gapsByRow!.slice(1)) assert(Math.abs(output[row]! - centerGap + intrusion) < 1)
            return { centerGap, intrusion }
        }) : undefined
        console.log(JSON.stringify({ name, display, exported, model, direct, sampling, gapsByRow, ends }))
        for (const result of [display, exported, direct]) {
            assert(result.cells.every(c => c.expected > 25 && c.observed > 25), name)
            assert(result.miss < 0.05 && result.extra < 0.05 && result.negative > 0, name)
            assert(result.minimum > 0.5 && result.grid.mae < 4, name)
        }
        assert(sampling.iou > 0.75 && sampling.miss + sampling.extra < 10, name)
        assert(model.changed < 400 && model.absolute < 1500 && model.peak <= 96, name)
        assert(model.maskDelta <= 2 && model.over8 <= 1 && model.shifted > 500, name)
        if (gapsByRow) {
            assert.deepEqual([width, height], [540, 480])
            const closed = [0, 0, 0, 0]
            const observed = name === 'blanks' ? [112, 4, 4, 0] : closed
            assert.deepEqual(gapsByRow, [name === 'blanks' ? [118, 10, 10, 0] : closed, observed, observed])
        }
    }
})
assert.equal(totalCells, 78)
if (!nativeFontProfile || strict) assert.equal(totalPens, 1461)
assert.deepEqual(styleDifferences, [], 'Marker, size, strike or origin disagrees with the stock typed page')
// The editor module starts a maintenance timer. This CLI has finished its awaited reads.
process.exit(0)

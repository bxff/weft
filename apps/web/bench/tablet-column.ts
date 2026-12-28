// Offline replay for the 26-page stock import. Pages 1–8 have framebuffer
// captures. Page 25 adds two-digit counters. No calibration sheets are fitted.
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { linearizeRootText, RmDocument, type TextParagraph } from '@weft/rm-format'
import { inArchive } from '../src/lib/book-archive'
import { paragraphsToRichText } from '../src/lib/tldraw/device-text-richtext'
import { buildSvgLines, checkboxBounds, DeviceTextSvgContent } from '../src/lib/tldraw/device-text-svg'
import { MARKER_BASELINE_DROP_INK } from '../src/lib/tldraw/text-metrics'
import { nativeFontProfile } from '../src/lib/tldraw/native-font-profile'
import { camera, compareRegions, digest, fixture } from './tablet-pixels'
import { expectedFamily, pdfPageCrop, pdfReader, type StockRow } from './tablet-column-pdf'
import manifest from '../../../fixtures/tldraw-column/manifest.json'

const dir = resolve(import.meta.dir, '../../../fixtures/tldraw-column')
const { checked, rgb } = fixture(dir)
checked('manifest.json', '6921933834a7c183a07a5e0873155bdfa88464dae7e595c0106cad036791c1a4')
const pdf = resolve(dir, 'stock.pdf')
const close = (a: number, b: number) => Math.abs(a - b) < 0.001

// Same scale and foreground definition as tablet-typed. At orientation 90
// the stock UI origin moved (-6,-12). Fix this from the chrome, never ink.
// Include the nineteenth row at page y=1519 while excluding the page number.
const frame = { ...camera, x: 1074, y: 0 }
const crop = { x: 180, y: 180, width: 1040, height: 1370, scale: 1 }
function screenCheck(page: number, screen: Buffer, rows: StockRow[]) {
    const { x, y, width, height } = crop
    const expected = pdfPageCrop(pdf, page, x, y, width, height)
    const sample = (origin: typeof camera) => {
        const area = Buffer.alloc(width * height * 3)
        for (let v = 0; v < height; v++) {
            const start = 3 * (origin.x - 702 + x + (origin.y + y + v) * origin.width)
            screen.copy(area, v * width * 3, start, start + width * 3)
        }
        return area
    }
    const controls = { channel: 1, threshold: 170, dx: 16, dy: 12 }
    const actual = sample(frame)
    const { region, dark } = compareRegions(expected, actual, crop, controls)
    const grid = region(0, 0, width, height)
    const wrong = compareRegions(expected, sample(camera), crop, controls).region(0, 0, width, height)
    let boxes = 0, strikes = 0, markers = 0, minMarker = 1, minBody = 1, maxRuleGap = 0
    for (const row of rows) {
        const body = row.runs[0]!
        const u = 234 - x + body.xs[0]!, v = Math.round(234 - y + body.y)
        const text = region(u, v - body.em, width, v + 15)
        assert(text.expected > 50 && text.observed > 50)
        minBody = Math.min(minBody, text.iou)
        if (row.marker || row.box) {
            const marker = region(Math.max(0, u - 56), v - 30, u - 1, v + 8)
            assert(marker.expected > 3 && marker.observed > 3)
            minMarker = Math.min(minMarker, marker.iou)
            markers++
        }
        if (row.box) {
            boxes++
            const left = Math.round(234 - x + row.box.x) + 4, top = Math.round(234 - y + row.box.top) + 4
            for (const pixels of [expected, actual]) {
                let count = 0
                for (let j = top; j < top + 18; j++) for (let i = left; i < left + 18; i++) if (dark(pixels, i, j)) count++
                assert(row.box.checked ? count > 240 : count < 10, 'checkbox interior')
            }
        }
        if (row.strike) {
            strikes++
            const axis = Math.floor(234 - y + row.strike.y)
            for (const pixels of [expected, actual]) {
                let gap = 0
                for (let i = u; i < 234 - x + row.strike.right; i++) {
                    if (!dark(pixels, i, axis - 1) && !dark(pixels, i, axis) && !dark(pixels, i, axis + 1)) gap++
                }
                maxRuleGap = Math.max(maxRuleGap, gap)
            }
        }
    }
    const result = { ...grid, wrongCamera: wrong.iou, minBody, markers, minMarker, boxes, strikes, maxRuleGap }
    assert(grid.iou > 0.75 && grid.mae < 2 && grid.shifted > grid.expected / 2)
    assert.equal(grid.miss + grid.extra, 0)
    assert(wrong.iou < 0.2 && minMarker > 0.45 && minBody > 0.6)
    assert.equal(maxRuleGap, 0)
    return { result, actual }
}

// Stock observations are independent of the application under test. Codes
// here describe this finite sample, not every valid value of property 3.
const property3: Record<string, number[]> = {
    marks: [0, 1, 2, 3, 16, 17, 18, 19, 20, 272, 273, 274, 275, 276, 0, 32, 33, 34, 35],
    levels: [32, 32, 33, 33, 34, 34, 35, 35, 36, 36, 37, 37, 36, 34, 33, 32, 32, 33, 34],
    spacing: Array.from({ length: 16 }, (_, i) => i),
}
const styles: Record<string, number[]> = {
    edit: [6, 8, 9], edit2: [6, 8, 7], paste: [7, 6, 1], mixed: [4, 8, 11, 5, 8, 10, 11, 10, 7, 11, 7, 1],
    hold: [2, 1, 1, 1, 1, 1, 1, 1, 10, 11, 11, 10, 9], digits: [...Array<number>(12).fill(10), 11, 11, 11, 11],
}
const symbols: Record<string, string> = {
    marks: '• ◦ - • ☐ ☐ ☐ ☐ ☐ ☑ ☑ ☑ ☑ ☑ • 1. a. i. 1.',
    levels: '1. 2. a. b. i. ii. 1. 2. a. b. i. ii. c. iii. c. 3. 4. a. i.',
    spacing: '• ◦ - • • • • • • • • • • • • •',
    edit: '☐ ☐ ☑', edit2: '☐ ☐ ☑', paste: '☑ ☐ _',
    mixed: '• ☐ a. ◦ ☐ 1. a. 2. ☑ a. • •',
    hold: '_ _ _ _ _ _ _ _ 1. a. b. 2. ☑', digits: '1. 2. 3. 4. 5. 6. 7. 8. 9. 10. 11. 12. a. b. c. d.',
}
const origins: Record<string, number> = {
    '1.': 15, '2.': 10, '3.': 10, '4.': 10, '5.': 10, '6.': 11, '7.': 14, '8.': 10,
    '9.': 10, '10.': -4, '11.': 2, '12.': -4, 'a.': 59, 'b.': 59, 'c.': 59, 'd.': 58,
    'i.': 118, 'ii.': 110, 'iii.': 102,
}
const strikeEnds: Record<string, number[]> = {
    marks: [398, 440, 492, 541, 589], edit: [199], edit2: [151], paste: [136], mixed: [141], hold: [475],
}
const body = (p: TextParagraph) => p.spans.map(s => s.text).join('')
const symbol = (row: StockRow) => row.box ? row.box.checked ? '☑' : '☐' : row.marker?.text ?? '_'

function checkStock(name: string, ps: TextParagraph[], rows: StockRow[]) {
    assert.equal(ps.length, rows.length)
    assert.equal(rows.map(symbol).join(' '), symbols[name], name)
    assert.deepEqual(rows.flatMap(r => r.strike ? [r.strike.right] : []), strikeEnds[name] ?? [])
    for (const [i, row] of rows.entries()) {
        const p = ps[i]!, token = symbol(row), first = row.runs[0]!
        const raw = property3[name]?.[i] ?? (name === 'mixed' && i >= 10 ? [0, 3][i - 10] : undefined)
        const style = styles[name]?.[i] ?? 1
        const size = name === 'hold' ? [undefined, 3, 2][i] : name === 'paste' && i === 2 ? 3 : undefined
        assert.deepEqual([p.style, p.indentLevel, p.sizeCode], [style, raw, size])
        const depth = raw === undefined ? Number([5, 8, 9, 11].includes(style)) : raw & 15
        assert.equal(first.xs[0], token === '_' ? 4 : 52 + 48 * depth)
        if (row.box) assert(close(row.box.x, 32 / 3 + 48 * depth))
        if (row.marker) {
            const number = origins[token]
            assert.equal(row.marker.xs[0], number === undefined ? 24 + 48 * depth : number + 144 * Math.floor(depth / 3))
        }
        if (property3[name]) assert.equal(body(p), 'Weft ' + (name === 'spacing' ? String(i) : name + ' ' + (i + 1) + ' code ' + raw))
        const em = style === 2 ? 64 : size === 3 ? 46 : size === 2 ? 36 : 32
        assert.equal(row.runs.length, p.spans.length)
        for (const [k, run] of row.runs.entries()) {
            const span = p.spans[k]!
            const face = em > 36 ? 'SerifSmall-Regular' : em === 36 ? 'Sans-Medium' :
                'Sans-' + (span.bold ? 'Bold' : 'Regular') + (span.italic ? 'Italic' : '')
            assert.deepEqual([run.em, run.face], [em, face])
            if (name === 'hold' && i === 1) {
                assert.equal(run.text, 'A river over \uFFFDat stone at dawn')
                assert.equal(span.text, 'A river over flat stone at dawn')
            } else assert.equal(run.text, span.text)
        }
    }
}

// The two browser downloads changed only the checked sibling's list depth.
// Compare the entire crop before and after, with no search for a displacement.
function outdent(before: Buffer, after: Buffer) {
    let changed = 0, residual = 0
    for (let y = 0; y < crop.height; y++) for (let x = 0; x < crop.width; x++) {
        const at = 3 * (x + y * crop.width)
        const previous = before.readUIntBE(at, 3), current = after.readUIntBE(at, 3)
        const sibling = y >= 190 && y < 250
        if (previous !== current) {
            assert(sibling && x >= 54 && x < 270)
            changed++
        }
        const shifted = !sibling ? previous : x + 48 >= crop.width ? 0xffffff : before.readUIntBE(at + 3 * 48, 3)
        if (current !== shifted) residual++
    }
    assert.equal(changed, 3003)
    assert.equal(residual, 0)
    return { changed, residual }
}

// Also check that the mounted shape's SVG component emits the measured
// coordinates and styles. SSR tests markup, not a browser's font raster.
function svgLines(ps: TextParagraph[], widthInk: number) {
    const richText = paragraphsToRichText(ps)
    const lines = buildSvgLines(richText, widthInk)
    const markup = renderToStaticMarkup(createElement(DeviceTextSvgContent, { richText, widthInk, layoutGen: 0 }))
    assert.doesNotMatch(markup, /\btransform\s*[=:]/)
    const elements = [...markup.matchAll(/<(text|svg|rect|line) ([^>]+)>([^<]*)/g)]
    let i = 0
    function element(tag: string, value = '') {
        const [, name, attributes, content] = elements[i++]!
        assert.equal(name, tag)
        assert.equal(content, value)
        return Object.fromEntries([...attributes!.matchAll(/([\w:-]+)="([^"]*)"/g)].map(m => [m[1]!, m[2]!]))
    }
    for (const line of lines) {
        if (line.marker) {
            const m = element('text', line.marker.text)
            assert.equal(m.x, line.marker.xs?.join(' ') ?? String(line.marker.x))
            assert.equal(Number(m.y), line.y + MARKER_BASELINE_DROP_INK)
            assert.equal(Number(m['font-size']), 32)
            assert.equal(m['font-family']?.replaceAll('&#x27;', "'"), expectedFamily(32, nativeFontProfile))
        }
        if (line.checkbox) {
            const box = element(line.checkbox.checked ? 'rect' : 'svg')
            const { top, size } = checkboxBounds(line)
            assert.deepEqual([box.x, box.y, box.width, box.height].map(Number), [line.checkbox.x, top, size, size])
        }
        for (const run of line.runs) {
            const t = element('text', run.text)
            assert.equal(t.x, run.xs.join(' '))
            assert.equal(Number(t.y), line.y)
            assert.equal(Number(t['font-size']), line.emInk)
            assert.equal(t['font-family']?.replaceAll('&#x27;', "'"), line.family)
            assert.equal(Number(t['font-weight']), run.bold ? 700 : line.weight)
            assert.equal(t['font-style'], run.italic ? 'italic' : undefined)
        }
        if (line.strike) {
            const rule = element('line')
            assert.deepEqual([rule.x1, rule.x2].map(Number), [line.strike.x0, line.strike.x1])
            assert.equal(rule.y1, rule.y2)
            assert(close(Number(rule.y1), line.y - 9.864583))
            assert.equal(Number(rule['stroke-width']), 1.59375)
        }
    }
    assert.equal(i, elements.length)
    return lines
}

function compareSvg(ps: TextParagraph[], rows: StockRow[], width: number) {
    const svg = svgLines(ps, width)
    const styles: number[] = [], wrap: number[] = [], baseline: number[] = [], boxes: number[] = []
    const markers: number[][] = [], strikes: number[][] = []
    let maxBodyX = 0, maxMarkerX = 0, maxY = 0, maxStrikeEnd = 0, maxBoxX = 0, maxBoxRise = 0
    let maxPen = 0, maxPenRow = 0, pens = 0, outside = 0, skippedRows = 0
    let implicitMarkers = 0, maxMarkerAdvance = 0
    for (const [i, row] of rows.entries()) {
        const source = ps[i]!, stock = row.runs[0]!, n = i + 1
        const lines = svg.filter(l => l.source.paragraph === i)
        const line = lines[0]
        assert(line && line.runs[0], 'missing SVG text at row ' + n)
        const start = line.runs[0].xs[0]!
        const xError = Math.abs(stock.xs[0]! - start), dy = Math.abs(stock.y - line.y)
        maxY = Math.max(maxY, dy)
        maxBodyX = Math.max(maxBodyX, xError)
        if (lines.length !== 1) wrap.push(n)
        if (dy >= 0.001) baseline.push(n)
        const token = line.checkbox ? line.checkbox.checked ? '☑' : '☐' : line.marker?.text ?? '_'
        const runs = lines.flatMap(r => r.runs)
        const emphasis = (r: { bold: boolean; italic: boolean; text: string }) =>
            String(Number(r.bold) + 2 * Number(r.italic)).repeat(r.text.length)
        assert.equal(stock.face.startsWith('Serif'), stock.em >= 46)
        const family = expectedFamily(stock.em, nativeFontProfile)
        if (runs.map(r => r.text).join('') !== body(source) ||
            runs.map(emphasis).join('') !== source.spans.map(emphasis).join('') ||
            lines.some(l => l.family !== family || l.emInk !== stock.em || l.weight !== (stock.em === 36 ? 500 : 400)) ||
            token !== symbol(row) || Boolean(line.strike) !== Boolean(row.strike) ||
            (line.strike && line.strike.x0 !== row.strike?.left) || (line.marker && line.checkbox) ||
            lines.slice(1).some(l => l.marker || l.checkbox) || xError !== 0) styles.push(n)
        if (row.marker) {
            const actual = line.marker?.xs?.[0] ?? line.marker?.x
            if (actual !== undefined && actual !== row.marker.xs[0]) {
                markers.push([n, row.marker.xs[0]!, actual])
                maxMarkerX = Math.max(maxMarkerX, Math.abs(actual - row.marker.xs[0]!))
            }
            // A single SVG x for a multi-glyph counter leaves subsequent
            // marker advances to the browser. No raster evidence for those.
            if (row.marker.xs.length > 1 && line.marker) {
                const xs = line.marker.xs
                if (!xs) implicitMarkers++
                else {
                    assert.equal(xs.length, row.marker.xs.length)
                    for (const [j, x] of xs.entries()) maxMarkerAdvance = Math.max(maxMarkerAdvance,
                        Math.abs((x - xs[0]!) - (row.marker.xs[j]! - row.marker.xs[0]!)))
                }
            }
            if (!close(line.y + MARKER_BASELINE_DROP_INK, row.marker.y) && !baseline.includes(n)) baseline.push(n)
        }
        if (row.box) {
            const bounds = checkboxBounds(line)
            // A previous row may wrap differently. Check the geometry relative
            // to its baseline independently of the absolute page comparison.
            assert(line.checkbox && close(row.box.x, line.checkbox.x) && close(row.box.size, bounds.size))
            assert(close(stock.y - row.box.top, line.y - bounds.top))
            maxBoxX = Math.max(maxBoxX, Math.abs(row.box.x - line.checkbox.x))
            maxBoxRise = Math.max(maxBoxRise, Math.abs((stock.y - row.box.top) - (line.y - bounds.top)))
            if (!close(row.box.top, bounds.top)) boxes.push(n)
        }
        if (row.strike && line.strike) {
            const difference = Math.abs(row.strike.right - line.strike.x1)
            maxStrikeEnd = Math.max(maxStrikeEnd, difference)
            // Qt emits integer endpoints. Expose subunit deltas in the maximum.
            if (difference >= 1) strikes.push([n, row.strike.right, line.strike.x1])
        }
        // Only compare like-for-like pens. A wrapped paragraph or an unmapped
        // ligature cannot yield a one-to-one sequence. Count both exclusions.
        if (lines.length !== 1 || row.runs.some(r => r.text.includes('\uFFFD'))) {
            skippedRows++
            continue
        }
        const xs = runs.flatMap(r => r.xs), expected = row.runs.flatMap(r => r.xs)
        assert.equal(xs.length, expected.length)
        for (const [j, pen] of xs.entries()) {
            const delta = Math.abs(pen - start - (expected[j]! - stock.xs[0]!))
            if (delta >= 1) outside++
            if (delta > maxPen) {
                maxPen = delta
                maxPenRow = n
            }
            pens++
        }
    }
    return { lines: svg.length, styles, wrap, baseline, boxes, markers, strikes, maxBodyX, maxMarkerX,
        maxY, maxBoxX, maxBoxRise, maxStrikeEnd, maxPen, maxPenRow, pens, outside, skippedRows,
        implicitMarkers, maxMarkerAdvance }
}

const strict = process.argv[2] === '--strict'
assert.deepEqual(process.argv.slice(2), strict ? ['--strict'] : [], 'Usage: bun apps/web/bench/tablet-column.ts [--strict]')
const groups = ['styles', 'markers', 'layout', 'advances'] as const
const differences: Record<typeof groups[number], string[]> = { styles: [], markers: [], layout: [], advances: [] }
checked('stock.pdf', manifest.pdfSha256)
const read = pdfReader(pdf)
const book = checked('probe.rmdoc', manifest.archiveSha256)
const browserDownloads: Record<string, string> = {
    edit: 'col13c-95-1.rm', edit2: 'col13c-95-2.rm', paste: 'col13c-249-1.rm', mixed: 'col13c-154-2.rm',
}
await inArchive(new Blob([Uint8Array.from(book)]), new AbortController().signal, async zip => {
    const content = [...zip.names].find(n => n.endsWith('.content'))!
    const pages = JSON.parse(new TextDecoder().decode(await zip.read(content, 65536))).cPages.pages
    assert.equal(pages.length, 26)
    assert.equal(manifest.pages.length, pages.length)
    assert.equal(zip.names.size, pages.length + 2)
    let previous: Buffer | undefined
    for (const [i, page] of manifest.pages.entries()) {
        const number = i + 1, { name, sha256, deviceSha256, screenSha256, browserDownload } = page
        const bytes = await zip.read(content.slice(0, -8) + '/' + pages[i].id + '.rm', 2 << 20)
        assert.equal(digest(bytes), sha256)
        assert.equal(deviceSha256, sha256)
        assert.equal(Boolean(screenSha256), number <= 8)
        assert.equal(browserDownload, browserDownloads[name] ?? null)
        if (number > 8 && number !== 25) continue
        assert.equal(name, number === 25 ? 'digits' : ['marks', 'levels', 'spacing', 'edit', 'edit2', 'paste', 'mixed', 'hold'][i])
        const text = RmDocument.parse(bytes, { strictFraming: true }).rootTextBlock!.text
        assert.deepEqual([text.posX, text.posY, text.width], [-468, 234, 936])
        const ps = linearizeRootText(text)
        const rows = read(number)
        checkStock(name, ps, rows)
        let stock, edit
        if (screenSha256) {
            const { result, actual } = screenCheck(number, rgb(name + '.screen.png', screenSha256, frame), rows)
            stock = result
            if (name === 'edit') previous = actual
            if (name === 'edit2') edit = outdent(previous!, actual)
        }
        const svg = compareSvg(ps, rows, text.width)
        console.log(JSON.stringify({ number, name, browserDownload, stock, edit, rows: rows.length,
            symbols: rows.map(symbol).join(' '), bodyX: rows.map(r => r.runs[0]!.xs[0]),
            markerX: rows.map(r => r.marker?.xs[0] ?? r.box?.x), strikeEnds: rows.flatMap(r => r.strike ? [r.strike.right] : []), svg }))
        if (svg.styles.length) differences.styles.push(name)
        if (svg.markers.length) differences.markers.push(name)
        if (svg.wrap.length || svg.baseline.length || svg.boxes.length || svg.strikes.length) differences.layout.push(name)
        if (svg.outside || svg.implicitMarkers || svg.maxMarkerAdvance >= 1) differences.advances.push(name)
    }
})
const requested = groups.filter(g => g === 'styles' || strict)
const failed = requested.filter(g => differences[g].length)
console.log(JSON.stringify({ profile: Boolean(nativeFontProfile), differences, requested, failed }))
// The editor imports an idle timer. Finish only after all archival checks.
process.exit(failed.length ? 1 : 0)

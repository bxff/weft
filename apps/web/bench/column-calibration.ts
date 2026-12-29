// Verify (or regenerate with --write) default ASCII metrics from two pinned
// Paper Pro synthetic exports. Input rows exclude all reading samples.
// Only text positioning operators and visible marker extents are measured.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { linearizeRootText, RmDocument, type TextParagraph } from '@weft/rm-format'
import { inArchive } from '../src/lib/book-archive'

const mode = process.argv[2]
assert.deepEqual(process.argv.slice(2), mode === '--write' || mode === '--strict' ? [mode] : [],
    'Usage: bun apps/web/bench/column-calibration.ts [--write | --strict]')
type Rows = Record<number, [number, number, string][]>

function verify(data: Uint8Array, hash: string) {
    assert.equal(createHash('sha256').update(data).digest('hex'), hash)
}

async function book(name: string, signature: string) {
    const dir = resolve(import.meta.dir, '../../../fixtures/tldraw-' + name)
    const header = readFileSync(resolve(dir, 'manifest.json'))
    verify(header, signature)
    const { pages, archiveSha256, pdfSha256 } = JSON.parse(header.toString())
    const pdf = resolve(dir, 'stock.pdf')
    verify(readFileSync(pdf), pdfSha256)
    const archive = readFileSync(resolve(dir, 'probe.rmdoc'))
    verify(archive, archiveSha256)
    const native: TextParagraph[][] = []
    await inArchive(new Blob([Uint8Array.from(archive)]), new AbortController().signal, async zip => {
        const content = [...zip.names].find(n => n.endsWith('.content'))!
        const source = JSON.parse(new TextDecoder().decode(await zip.read(content, 65536))).cPages.pages
        assert.equal(source.length, pages.length)
        assert.equal(zip.names.size, pages.length + 2)
        for (const [i, entry] of pages.entries()) {
            const data = await zip.read(content.slice(0, -8) + '/' + source[i].id + '.rm', 2 << 20)
            verify(data, entry.sha256)
            assert.equal(entry.sha256, entry.deviceSha256)
            const text = RmDocument.parse(data, { strictFraming: true }).rootTextBlock!.text
            native.push(linearizeRootText(text))
        }
    })
    function samples(use: number[]) {
        const rows: Rows = {}
        for (const index of use) rows[index] = native[index - 1]!.map(p => {
            const em = p.sizeCode === 3 ? 46 : p.sizeCode === 2 ? 36 : p.style === 1 ? 32 : p.style === 2 ? 64 : 36
            assert.deepEqual([p.style, p.sizeCode], p.sizeCode === 2 ? [1, 2]
                : [em === 64 ? 2 : em === 36 ? 3 : 1, em === 46 ? 3 : undefined])
            assert(p.indentLevel === undefined && p.spans.length === 1)
            const { text, italic, bold } = p.spans[0]!
            return [em, Number(bold) + 2 * Number(italic), text]
        })
        return rows
    }
    return { pdf, samples, native }
}

const grid = await book('column', '6921933834a7c183a07a5e0873155bdfa88464dae7e595c0106cad036791c1a4')
const pairs = await book('pairs', 'a9ea408803ec1b3a3e5a56b797fbe15c2ebc0c28a19aee97488e504fc4ad5071')

// The known captures have one text content stream per control page. A line
// may switch faces. Remove a repeated synthetic-bold pass with no ActualText
// and account for the italic shear before quantizing the physical pen.
function pageReader(path: string) {
    const qpdf = (...args: string[]) => execFileSync('qpdf', [...args, path]).toString('latin1')
    const ids = [...qpdf('--show-pages').matchAll(/^page (\d+): .*?\n  content:\n    (\d+) 0 R/gm)]
    return (page: number, reading = false) => {
        const id = ids[page - 1]!
        assert.equal(Number(id[1]), page)
        const stream = qpdf('--show-object=' + id[2], '--filtered-stream-data')
        assert(stream.includes('0.317180616 0 0 -0.317180616 0 594 cm'))
        assert(stream.includes(reading ? '1 0 0 1 234 234 cm' : '1 0 0 1 62 32 cm'))
        const lines = new Map<number, { em: number; y: number; x: number[] }>()
        const blocks = [...stream.matchAll(/BT\n\/F\d+ (\d+) Tf 1 0 ([.\d-]+) -1 0 0 Tm\n(.*?)ET/gs)]
        assert.equal(blocks.length, [...stream.matchAll(/^BT$/gm)].length)
        for (const [, em, shear, body] of blocks) {
            const [primary, duplicate] = body!.split(/1 0 [\d.-]+ -1 0 0 Tm\n/)
            if (duplicate) assert(duplicate.includes('/ActualText <>'))
            const pens = [...primary!.matchAll(/([-\d.]+) ([-\d.]+) Td <[a-fA-F\d]+> Tj/g)]
            assert.equal(pens.length, [...primary!.matchAll(/ Tj/g)].length)
            let x = 0, y = 0
            for (const [, dx, dy] of pens) {
                x += Number(dx) + Number(shear) * Number(dy)
                y -= Number(dy)
                const line = lines.get(y) ?? { em: Number(em), y, x: [] }
                const tick = Math.round(x * 64)
                assert(Math.abs(tick / 64 - x) < 0.001 && tick > (line.x.at(-1) ?? -1))
                assert.equal(line.em, Number(em))
                line.x.push(tick)
                lines.set(y, line)
            }
        }
        return [...lines.values()]
    }
}

type Table = { advances: number[]; pairs: Record<string, number> }
const measured: Record<number, Table[]> = {}
const bounds: Record<string, { left: number; right: number }> = {}

// Resolve isolated glyph edges on the 1/64-unit grid without transferring
// outlines. Only the outer integer extent used by numbered lists is saved.
function measureBounds(ch: string, x: number, next: number, y: number) {
    const left = 62 * 64 + x - 64, top = Math.round((32 + y - 28) * 64)
    const w = next - x + 128, h = 40 * 64
    const data = execFileSync('pdftoppm', ['-gray', '-f', '9', '-singlefile', '-r', String(227 * 64),
        '-x', String(left), '-y', String(top), '-W', String(w), '-H', String(h), grid.pdf],
        { maxBuffer: 10 << 20, stdio: ['ignore', 'pipe', 'pipe'] })
    const header = Buffer.from('P5\n' + w + ' ' + h + '\n255\n')
    assert(data.subarray(0, header.length).equals(header))
    const pixels = data.subarray(header.length)
    assert.equal(pixels.length, w * h)
    let from = Infinity, to = -Infinity
    for (let u = 0; u < w; u++) for (let v = 0; v < h; v++) {
        if (pixels[u + w * v]! >= 128) continue
        from = Math.min(from, u)
        to = Math.max(to, u + 1)
        break
    }
    assert(from < to)
    bounds[ch] = { left: Math.floor(from / 64 - 1), right: Math.ceil(to / 64 - 1) }
}

function calibrate(path: string, pages: Rows, grid: boolean) {
    const read = pageReader(path)
    for (const [page, rows] of Object.entries(pages)) {
        const lines = read(Number(page))
        assert.equal(lines.length, rows.length)
        for (const [index, [em, mark, text]] of rows.entries()) {
            const { em: observed, x, y } = lines[index]!
            assert.equal(em, observed)
            assert.equal(x[0], 4 * 64)
            const faces = measured[em] ??= []
            const face = faces[mark] ??= { advances: [], pairs: {} }
            if (grid && Number(page) <= 24 && index < 9) {
                assert.equal(x.length, text.length)
                for (let i = 1; i + 1 < text.length; i += 2) {
                    const ch = text[i]!
                    assert.equal(text[i - 1]! + text[i + 1]!, '||')
                    assert.equal(ch.charCodeAt(0), 32 + face.advances.length)
                    const width = x[i + 1]! - x[i]!
                    assert(width > 0 && width < 2 * em * 64)
                    face.advances.push(width)
                    if (page === '9' && /[0-9a-z.]/.test(ch)) measureBounds(ch, x[i]!, x[i + 1]!, y)
                }
                continue
            }
            assert.equal(face.advances.length, 95)
            // Skip the known ligature tail of the original sample. The
            // supplementary serif grids also have fb/fh/fj/fk clusters.
            const cut = grid ? text.search(/f[fil]/) : -1
            const units = (cut < 0 ? text : text.slice(0, cut)).match(em >= 46 ? /f[bhjk]|./g : /./g)!
            if (cut < 0) assert.equal(units.length, x.length)
            for (let i = 0; i + 1 < units.length; i++) {
                const pair = units[i]! + units[i + 1]!
                if (pair.length !== 2 || pair.includes('|')) continue
                const kern = x[i + 1]! - x[i]! - face.advances[pair.charCodeAt(0) - 32]!
                if (pair in face.pairs) assert.equal(face.pairs[pair], kern)
                face.pairs[pair] = kern
            }
        }
    }
}
calibrate(grid.pdf, grid.samples([...Array.from({ length: 16 }, (_, i) => i + 9), 26]), true)
calibrate(pairs.pdf, pairs.samples(Array.from({ length: 23 }, (_, i) => i + 1)), false)
assert.equal(Object.keys(bounds).length, 37)

// The marked body samples cover fewer pairs than the two upright sans
// grids. Only infer spacing if both upright measurements move the pen in
// the same direction. Use the nearer weight (regular for italic, medium
// for bold) and rescale medium's design units to the body em. Check how
// well that predicts shared pairs without replacing them. A measured zero
// is evidence too. It must take precedence before zeros are pruned.
const regular = measured[32]![0]!.pairs, medium = measured[36]![0]!.pairs
for (const mark of [1, 2, 3]) {
    const target = measured[32]![mark]!.pairs
    let shared = 0, added = 0, before = 0, after = 0, worse = 0, largest = 0
    for (const [pair, upright] of Object.entries(regular)) {
        const weight = medium[pair]
        if (weight === undefined || upright * weight <= 0) continue
        const units = Math.round(weight * 1000 / (36 * 64))
        const estimate = mark & 1 ? Math.round(units * 32 * 64 / 1000) : upright
        const observed = target[pair]
        if (observed === undefined) {
            target[pair] = estimate
            added++
            continue
        }
        const error = Math.abs(estimate - observed)
        before += Math.abs(observed)
        after += error
        if (error > Math.abs(observed)) worse++
        largest = Math.max(largest, error)
        shared++
    }
    assert.deepEqual([shared, added], [253, 592])
    assert(after < before && largest < 64)
    console.log('Body pair estimates in 1/64 units', { mark, shared, added, before, after, worse, largest })
}

// Both regular serif sizes share the same design. Cross-check every
// repeated pair before extending the larger size with any unmeasured pair.
const small = measured[46]![0]!.pairs, large = measured[64]![0]!.pairs
let overlap = 0, inferred = 0
for (const [pair, value] of Object.entries(small)) {
    const adjusted = Math.round(Math.round(value * 1000 / (46 * 64)) * 64 * 64 / 1000)
    if (pair in large) {
        assert.equal(large[pair], adjusted)
        overlap++
    } else if (adjusted) {
        large[pair] = adjusted
        inferred++
    }
}
assert.deepEqual([overlap, inferred], [1533, 834])
for (const faces of Object.values(measured)) {
    assert.equal(faces.length, 4)
    for (const face of faces) {
        assert.equal(face.advances.length, 95)
        face.pairs = Object.fromEntries(Object.entries(face.pairs).filter(([, n]) => n).sort(([a], [b]) => a < b ? -1 : 1))
    }
}
// Keep one line each for the advances and pair table of each face.
function serializeMetrics() {
    const groups = Object.entries(measured).map(([size, faces]) => {
        const rows = faces.map(({ advances, pairs }) => {
            // JSON.stringify would hoist integer-like pairs such as "47".
            const entries = Object.keys(pairs).sort().map(k => JSON.stringify(k) + ':' + pairs[k])
            return '    {"advances":' + JSON.stringify(advances) + ',\n     "pairs":{' + entries.join(',') + '}}'
        })
        return '  "' + size + '": [\n' + rows.join(',\n') + '\n  ]'
    })
    return '{\n' + groups.join(',\n') + '\n}\n'
}
for (const [name, data] of [['stock-text-metrics', measured], ['stock-marker-bounds', bounds]] as const) {
    const path = resolve(import.meta.dir, '../src/lib/tldraw/' + name + '.generated.json')
    if (mode === '--write') writeFileSync(path, data === measured ? serializeMetrics() : JSON.stringify(data) + '\n')
    else assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), data)
}
console.log('Verified 16 ASCII grids, 37 marker extents and %d shared regular serif pairs', overlap)
console.log('Inferred %d nonzero regular serif pair adjustments at size 64 from size 46', inferred)

// Independent reading set from the last page.
if (mode !== '--write') {
    const { buildSvgLines } = await import('../src/lib/tldraw/device-text-svg')
    const { paragraphsToRichText } = await import('../src/lib/tldraw/device-text-richtext')
    const page = 24
    const rows = pairs.native[page - 1]!
    const lines = buildSvgLines(paragraphsToRichText(rows), 936)
    const reference = pageReader(pairs.pdf)(page, true)
    assert.equal(rows.length, 12)
    assert.equal(lines.length, reference.length)
    let index = 0, excluded = 0
    const errors: number[] = []
    for (const [i, row] of rows.entries()) {
        const text = row.spans.map(s => s.text).join('')
        let start = 0
        while (start < text.length) {
            const expected = reference[index]!, actual = lines[index++]!
            assert.deepEqual([actual.source.paragraph, actual.source.from, actual.emInk], [i, start, expected.em])
            assert(Math.abs(actual.y - expected.y) < 0.02)
            // In this stock PDF fi and fl share one glyph. Compare the
            // first pen and skip the unobservable interior of each pair.
            const units = text.slice(start).match(/f[il]|./g)!.slice(0, expected.x.length)
            const words = units.join('')
            assert.equal(actual.runs.map(r => r.text).join('').trimEnd(), words)
            const xs = actual.runs.flatMap(r => r.xs)
            let k = 0
            for (const [j, glyph] of units.entries()) {
                errors.push(Math.abs(xs[k]! - expected.x[j]! / 64))
                k += glyph.length
                excluded += glyph.length - 1
            }
            start += words.length
            if (start < text.length) assert.equal(text[start++], ' ')
        }
    }
    assert.equal(index, reference.length)
    const mean = errors.reduce((a, b) => a + b, 0) / errors.length
    const max = Math.max(...errors)
    const outside = errors.filter(error => error >= 1).length
    console.log({ paragraphs: rows.length, lines: index, positions: errors.length, excluded, outside, mean, max })
    assert.deepEqual([errors.length, excluded], [545, 4])
    assert(mean < 0.18 && max < 2)
    process.exit(mode === '--strict' && outside > 0 ? 1 : 0)
}

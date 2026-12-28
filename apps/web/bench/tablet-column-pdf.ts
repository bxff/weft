// Decoder for the hash-pinned stock Qt/PDFium text streams in tldraw-column.
// Resolve each page's own font, ToUnicode table and drawing primitives.
// No Weft layout or list logic enters this side of the comparison.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'

/** Exact CSS family expected for the faces in these synthetic pages. */
export function expectedFamily(em: number, profile?: { geometryOnly?: true } | null) {
    assert([32, 36, 46, 64].includes(em))
    const role = em >= 46 ? 'Serif' : 'Sans'
    const fallback = "'RM Noto " + role + "', " + (role === 'Serif' ? 'serif' : 'sans-serif')
    return profile && !profile.geometryOnly ? "'RM Profile " + role + "', " + fallback : fallback
}

function tool(bin: string, args: string[]) {
    return execFileSync(bin, args, { maxBuffer: 16 << 20, stdio: ['ignore', 'pipe', 'pipe'] })
}

export function pdfPageCrop(pdf: string, page: number, x: number, y: number, width: number, height: number) {
    const ppm = tool('pdftoppm', ['-f', String(page), '-singlefile', '-r', '227',
        '-x', String(x), '-y', String(y), '-W', String(width), '-H', String(height), pdf])
    const header = Buffer.from('P6\n' + width + ' ' + height + '\n255\n')
    assert(ppm.subarray(0, header.length).equals(header))
    assert.equal(ppm.length - header.length, 3 * width * height)
    return ppm.subarray(header.length)
}

function unicodeMap(body: string) {
    const codes = new Map<number, string>()
    const ranges = /\d+ beginbfrange\n(.*?)\nendbfrange/s.exec(body)![1]!
    for (const line of ranges.split('\n')) {
        const [start, end, ...values] = [...line.matchAll(/<([\da-fA-F]{4})>/g)].map(m => parseInt(m[1]!, 16))
        const array = line.includes('[')
        assert.equal(values.length, array ? end! - start! + 1 : 1)
        for (let i = start!; i <= end!; i++) {
            const c = array ? values[i - start!]! : values[0]! + i - start!
            assert(!codes.has(i))
            // Qt maps its space glyph to U+0009 in these embedded subsets.
            codes.set(i, c === 9 ? ' ' : String.fromCodePoint(c))
        }
    }
    return codes
}

export type StockRun = { text: string; xs: number[]; y: number; em: number; face: string }
export type StockRow = {
    runs: StockRun[]
    marker?: StockRun
    box?: { x: number; top: number; size: number; checked: boolean }
    strike?: { left: number; right: number; y: number }
}

export function pdfReader(pdf: string) {
    const qdf = tool('qpdf', ['--qdf', '--stream-data=uncompress', '--object-streams=disable', pdf, '-']).toString('latin1')
    const objects = new Map([...qdf.matchAll(/^(\d+) 0 obj\n(.*?)\nendobj$/gms)].map(m => [m[1]!, m[2]!]))
    const ref = (body: string, key: string) => {
        const id = new RegExp('/' + key + ' (\\d+) 0 R').exec(body)?.[1]
        assert(id && objects.has(id), key)
        return objects.get(id)!
    }
    const tree = ref(objects.get('1')!, 'Pages')
    const pages = [...tree.matchAll(/(\d+) 0 R/g)].map(m => objects.get(m[1]!)!)
    assert.equal(pages.length, 26)
    return (number: number): StockRow[] => {
        const page = pages[number - 1]!
        assert.match(page, /\/MediaBox\s*\[\s*0\s+0\s+445\s+594\s*\]/)
        const resources = ref(page, 'Resources')
        const fonts = new Map([...resources.matchAll(/\/(F\d+) (\d+) 0 R/g)].map(m => {
            const font = objects.get(m[2]!)!
            const face = /\/BaseFont \/reMarkable(\w+-\w+)/.exec(font)![1]!
            return [m[1]!, { face, codes: unicodeMap(ref(font, 'ToUnicode')) }]
        }))
        const stream = ref(page, 'Contents').split('stream\n')[1]!.split('\nendstream')[0]!
        assert(stream.includes('0.317180616 0 0 -0.317180616 0 594 cm'))
        assert(stream.includes('1 0 0 1 234 234 cm'))
        const runs = [...stream.matchAll(/^BT\n\/(F\d+) (\d+) Tf 1 0 0 -1 0 0 Tm\n(.*?)\nET$/gms)].map(m => {
            const { face, codes } = fonts.get(m[1]!)!
            const em = Number(m[2])
            let text = '', x = 0, y = 0
            const xs: number[] = []
            for (const line of m[3]!.split('\n')) {
                const [, dx, dy, cid] = /^([-\d.]+) ([-\d.]+) Td <([\da-fA-F]{4})> Tj$/.exec(line)!
                x += Number(dx)
                if (xs.length) assert.equal(Number(dy), 0)
                else y = -Number(dy)
                xs.push(x)
                const glyph = codes.get(parseInt(cid!, 16))
                // One fl-shaped glyph lacks a Unicode entry. Keep the hole
                // explicit. No other unmapped CID or missing text is allowed.
                if (glyph === undefined) assert.deepEqual([number, face, em, cid], [8, 'SerifSmall-Regular', 46, '0014'])
                text += glyph ?? '\uFFFD'
            }
            return { text, xs, y, em, face }
        })
        assert.equal(runs.length, stream.match(/^BT$/gm)?.length)
        assert.equal(runs.reduce((n, r) => n + r.xs.length, 0), stream.match(/ Tj$/gm)?.length)
        const rows: StockRow[] = []
        // The stock exporter writes body runs first and markers on their own
        // baseline 0.40625 units lower. Several styled runs can share one row.
        const at = (y: number) => {
            const found = rows.filter(row => Math.abs(row.runs[0]!.y - y) < 0.001)
            assert.equal(found.length, 1, 'unpaired stock shape at ' + y)
            return found[0]!
        }
        for (const run of runs) {
            const last = rows.at(-1)
            if (last && last.runs[0]!.y === run.y) last.runs.push(run)
            else if (/^(?:[•◦-]|(?:[a-z]+|\d+)\.)$/.test(run.text)) {
                const row = at(run.y - 0.40625)
                assert(!row.marker)
                assert.deepEqual([run.face, run.em], ['Sans-Regular', 32])
                row.marker = run
            } else rows.push({ runs: [run] })
        }
        const boxes = [...stream.matchAll(/^([\d.]+) ([\d.]+) m\n([\d.]+) [\d.]+ l\n[\d.]+ ([\d.]+) l\n[\d.]+ [\d.]+ l\n[\d.]+ [\d.]+ l\nh\n(.*?)\nh\n(f\*?)$/gms)]
        assert.equal(boxes.length, stream.match(/^f\*?$/gm)?.length ?? 0)
        for (const m of boxes) {
            const x = Number(m[1]) - 234, top = Number(m[2]) - 234
            const size = Number(m[3]) - Number(m[1]), height = Number(m[4]) - Number(m[2])
            assert(Math.abs(size - 80 / 3) < 0.001 && Math.abs(height - size) < 0.001)
            const row = at(top + 33.59375 - 26 / 3)
            assert(!row.box && !row.marker)
            const checked = m[6] === 'f*'
            // Tick cutout and open box have different vector interiors.
            assert.equal(m[5]!.split('\n').length, checked ? 8 : 6)
            row.box = { x, top, size, checked }
        }
        const rules = [...stream.matchAll(/^1\.59375000 w 0 J 2 j \[\]0  d\n([\d.]+) ([\d.]+) m\n([\d.]+) ([\d.]+) l\nS$/gm)]
        assert.equal(rules.length, stream.match(/^S$/gm)?.length ?? 0)
        for (const m of rules) {
            const left = Number(m[1]), right = Number(m[3]), y = Number(m[2])
            assert.equal(y, Number(m[4]))
            const row = at(y + 9.864583)
            assert(!row.strike && row.box?.checked && left === row.runs[0]!.xs[0] && right > left)
            row.strike = { left, right, y }
        }
        for (const row of rows) assert.equal(Boolean(row.strike), Boolean(row.box?.checked))
        return rows
    }
}

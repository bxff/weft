import { expect, test } from 'bun:test'
import { crdtId } from '@weft/rm-format'
import { buildSvgLines } from './device-text-svg'
import { paragraphsToRichText } from './device-text-richtext'
import { OPEN_FONT_ADVANCES, OPEN_FONT_CELLS, OPEN_FONT_LEFTS, OPEN_FONT_UNITS } from './noto-font-advances'
import { glyphAdvanceInk, layoutText, metricsFor, penPositions, svgTextParts } from './text-metrics'

test('bundled open fonts retain their own widths independently of measured stock layout', () => {
    const faces = ['sansRegular', 'sansBold', 'sansItalic'].map(name => OPEN_FONT_ADVANCES[name]!)
    const widths = faces.map(face => (face.A! + face.i!) * 32)
    expect(widths).toEqual([28.703125, 31.84375, 26.234375])
    expect(8 + widths[0]! + faces[0]![' ']! * 32 + widths[1]!).toBe(76.859375)
    expect(widths.reduce((sum, w) => sum + w * 256, 0)).toBe(22_216)
    expect(faces[0]!['1']).toBe(faces[0]!['0'])
})

test('ASCII controls cover every size and mark without a canvas and keep proportional digits', () => {
    const missing = () => { throw Error('unexpected measurement') }
    const ascii = Array.from({ length: 95 }, (_, i) => String.fromCharCode(i + 32)).join('')
    for (const size of [undefined, 2, 3, 1]) for (const bold of [false, true]) for (const italic of [false, true]) {
        const m = metricsFor(1, size)
        const span = { bold, italic }
        const { xs, end } = penPositions(ascii, m, span, missing)
        const pens = [...xs, end]
        expect(xs.length).toBe(ascii.length)
        expect(pens.every((x, i) => Number.isInteger(x * 64) && (!i || x > pens[i - 1]!))).toBeTrue()
        expect(glyphAdvanceInk('1', m, span)).toBeLessThan(glyphAdvanceInk('0', m, span))
    }
    const m = metricsFor(1)
    expect(glyphAdvanceInk('1', m)).toBe(13.4375)
    expect(glyphAdvanceInk('0', m)).toBe(19.453125)
    expect(glyphAdvanceInk('é', m, undefined, missing)).toBe(OPEN_FONT_ADVANCES.sansRegular!['é']! * 32)
})

test('a kerned pair loses its adjustment on a line break and at a change of marks', () => {
    const m = metricsFor(1)
    const regular = { text: 'AV', bold: false, italic: false }
    const { xs, end } = penPositions(regular.text, m)
    expect(xs).toEqual([0, 20.765625 - 2.234375])
    const body = { style: 1, spans: [regular] }
    expect(layoutText([body], 8 + end).paras[0]!.lineStarts).toEqual([0])
    const wrapped = layoutText([body], 8 + end - 1 / 64).paras[0]!
    expect(wrapped.lineStarts).toEqual([0, 1])
    expect(wrapped.lineWidthsInk).toEqual([20.765625, glyphAdvanceInk('V', m)])
    const split = { style: 1, spans: [{ ...regular, text: 'A' }, { ...regular, text: 'V', bold: true }] }
    expect(layoutText([split], 120).paras[0]!.lineWidthsInk).toEqual([20.765625 + glyphAdvanceInk('V', m, { bold: true })])
})

test('unseen body pairs use the nearer weight and never override a measured spacing or zero', () => {
    const m = metricsFor(1)
    const adjustment = (text: string, bold: boolean, italic: boolean) => {
        const mark = { bold, italic }
        return (penPositions(text, m, mark).xs[1]! - glyphAdvanceInk(text[0]!, m, mark)) * 64
    }
    // Inferred from the two upright grids. Cover tightening and widening.
    expect(adjustment('AY', true, false)).toBe(-152)
    expect(adjustment('AY', false, true)).toBe(-135)
    expect(adjustment('FT', true, true)).toBe(10)
    // Measured entries, including zeros, beat the estimate.
    expect(adjustment('To', true, false)).toBe(-139)
    expect(adjustment('eg', true, false)).toBe(0)
    expect(adjustment('at', false, true)).toBe(0)
    expect(adjustment('e.', true, true)).toBe(0)
    expect(adjustment('ev', false, false)).toBe(0)
    expect(adjustment('ev', true, false)).toBe(-10)
    expect(adjustment('Ea', true, true)).toBe(0)
})

test('a marked line fits using inferred spacing, then drops that spacing when the pair wraps', () => {
    const span = { text: 'AY', bold: true, italic: false }
    const m = metricsFor(1)
    const { end } = penPositions(span.text, m, span)
    const widths = [...span.text].map(ch => glyphAdvanceInk(ch, m, span))
    expect(end).toBe(widths[0]! + widths[1]! - 152 / 64)
    const body = { style: 1, spans: [span] }
    expect(layoutText([body], 8 + end).paras[0]!.lineStarts).toEqual([0])
    const wrapped = layoutText([body], 8 + end - 1 / 64).paras[0]!
    expect(wrapped.lineStarts).toEqual([0, 1])
    expect(wrapped.lineWidthsInk).toEqual(widths)
})

test('the stock marker formula matches digit, letter and nested numeral controls', () => {
    const depths = [...Array<number>(12).fill(0), 1, 1, 1, 1, 2, 2, 2, 3]
    const source = paragraphsToRichText(depths.map((depth, i) => ({
        style: 10, indentLevel: 0x20 + depth, startId: crdtId(1, i + 1),
        spans: [{ text: 'item', bold: false, italic: false }],
    })))
    const markers = buildSvgLines(source, 936).map(line => line.marker!)
    expect(markers.map(marker => marker.x)).toEqual([
        15, 10, 10, 10, 10, 11, 14, 10, 10, -4, 2, -4, 59, 59, 59, 58, 118, 110, 102, 159,
    ])
    expect(markers[0]!.xs).toEqual([15, 28.4375])
    expect(markers[18]!.text).toBe('iii.')
})

test('open glyph fitting preserves pens and protects kerning and right overhangs without splitting clusters', () => {
    const text = 'A fl AV 012'
    const { xs, end } = penPositions(text, metricsFor(1))
    const parts = svgTextParts([{ text, xs }], 32)
    expect(parts.map(p => p.text).join('')).toBe(text)
    let i = 0
    for (const part of parts) {
        expect(part.scale > 0 && part.scale <= 1).toBeTrue()
        for (const x of part.x.split(' ').map(Number)) {
            const ch = text[i]!
            expect(x * part.scale).toBeCloseTo(xs[i]!, 9)
            const edge = OPEN_FONT_CELLS.sansRegular![ch.charCodeAt(0) - 33]
            const natural = edge ? Math.max(edge[1], edge[2]) / OPEN_FONT_UNITS : 0
            if (ch !== ' ') expect(part.scale * natural * 32).toBeLessThanOrEqual((xs[i + 1] ?? end) - xs[i]! + 1e-8)
            i++
        }
    }
    expect(i).toBe(text.length)
    for (const cluster of ['e\u0301', '🤝']) {
        const run = { text: cluster, xs: [40] }
        expect(svgTextParts([run], 32)).toEqual([{ run, text: cluster, x: '40', scale: 1 }])
    }
})

test('negative bearings remain clear across marks without moving either logical pen', () => {
    const gap = glyphAdvanceInk('[', metricsFor(1))
    const left = { text: '[', xs: [0] }
    const right = { text: 'J', xs: [gap], italic: true }
    const [a, b] = svgTextParts([left, right], 32)
    expect(Number(a!.x) * a!.scale).toBe(0)
    expect(Number(b!.x) * b!.scale).toBeCloseTo(gap, 8)
    const r = OPEN_FONT_CELLS.sansRegular!['['.charCodeAt(0) - 33]![1]
    const l = OPEN_FONT_CELLS.sansItalic!['J'.charCodeAt(0) - 33]![0]
    expect(gap + (l * b!.scale - r * a!.scale) * 32 / OPEN_FONT_UNITS).toBeGreaterThanOrEqual(0.5 - 1e-8)
})

test('negative bearings beside a narrower pen handle composed and decomposed accents without splitting them', () => {
    for (const [a, cluster] of [['|', 'Ĵ'], ['|', 'J\u0302'], ['|', 'J\u0301'], ['g', 'ĵ'], ['g', 'j\u030C'], ["'", '⁄']] as const) {
        const italic = cluster !== '⁄'
        const text = cluster.normalize('NFC')
        const gap = glyphAdvanceInk(a, metricsFor(1))
        const runs = [{ text: a, xs: [0] }, { text: cluster, xs: [gap], italic: true, bold: !italic }]
        const parts = svgTextParts(runs, 32)
        expect(parts.map(p => p.text)).toEqual([a, cluster])
        const [first, second] = parts
        expect(Number(second!.x) * second!.scale).toBeCloseTo(gap, 8)
        const l = cluster === 'J\u0301' ? OPEN_FONT_CELLS.sansItalic!['J'.charCodeAt(0) - 33]![0]
            : OPEN_FONT_LEFTS[italic ? 'sansItalic' : 'sansBoldItalic']![text]![0]
        const r = OPEN_FONT_CELLS.sansRegular![a.charCodeAt(0) - 33]![1]
        expect(gap + (l * second!.scale - r * first!.scale) * 32 / OPEN_FONT_UNITS).toBeGreaterThanOrEqual(0.5 - 1e-8)
        expect(parts.every(p => p.scale > 0.2 && p.scale <= 1)).toBeTrue()
    }
})

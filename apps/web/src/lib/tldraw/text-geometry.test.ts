import { expect, test } from 'bun:test'
import { addInkGroup } from '../../../../../fixtures/text-group'
import {
    RmDocument,
    createRootText,
    crdtId,
    crdtIdKey,
    insertText,
    lww,
    rootTextCharPositions,
} from '@weft/rm-format'
import { paragraphsToRichText } from './device-text-richtext'
import { buildSvgLines } from './device-text-svg'
import { computeAnchorOffsets } from './text-anchor-layout'
import { INK_PER_PX, caretXs, layoutText, metricsFor, penPositions, type LayoutParagraph } from './text-metrics'

const span = (text: string, bold = false, italic = false) => ({
    text,
    bold,
    italic,
})
const para = (text: string, style = 1): LayoutParagraph => ({
    style,
    spans: [span(text)],
})

test('empty lines of spaces, trailing spaces and the last tab have different caret stops', () => {
    // Sampled pen positions from the Paper Pro, before the 23-unit right edge.
    const spaces = [4, 11.546875, 19.09375, 26.640625]
    expect(caretXs([{ ...span('    '), xs: spaces }], 34.1875, 31)).toEqual([...spaces, 34.1875])
    expect(caretXs([{ ...span('    '), xs: spaces }], 34.1875, 31, true)).toEqual([...spaces, 27])
    const first = { ...span('A'), xs: [4] }
    const tail = { ...span('  ', true), xs: [24.125, 31.671875] }
    expect(caretXs([first, tail], 39.21875, 31)).toEqual([4, 24.125, 27, 27])
    const tab = { ...span('A\t'), xs: [4, 24.765625] }
    expect(caretXs([tab], 52, 31)).toEqual([4, 24.765625, 27])
    expect(caretXs([tab], 52, 9)).toEqual([4, 24.765625, 24.765625])
    expect(caretXs([{ ...span('\t\t'), xs: [4, 52] }], 100, 88)).toEqual([4, 52, 84])
})
const svg = (ps: LayoutParagraph[], width: number) =>
    buildSvgLines(paragraphsToRichText(ps.map((p) => ({ ...p, startId: crdtId(0, 0) }))), width)

// Synthetic fixtures pinned to the bundled open font profile. Keep a narrower
// tolerance than 1/64 ink so accumulating even a tiny error fails near EOL.
function expectInk(actual: number, expected: number) {
    expect(Math.abs(actual - expected)).toBeLessThan(1 / 128)
}

test('leading tabs, repeated stops and discretionary hyphens keep source offsets', () => {
    const starts = (s: string, width: number) => svg([para(s)], width).map(l => l.source.from)
    expect(starts('\tB\tC', 76)).toEqual([0, 1, 3])
    expect(starts('A\t\tB', 52)).toEqual([0, 2, 3])
    expect(starts('A\t\tB', 76)).toEqual([0, 3])
    const rows = svg([para('A\u00adB-XY')], 76)
    expect(rows.map(l => l.source.from)).toEqual([0, 4])
    expect(rows[0]!.runs[0]!.xs[1]).toBe(rows[0]!.runs[0]!.xs[2])
    const broken = svg([para('A\u00adB-XY')], 52)[0]!
    expect(broken.runs[0]!.text).toBe('A-')
    expect(broken.source.penEnd).toBe(broken.endX)
    expect(starts('A\u200bB', 31)).toEqual([0, 2])
})

test('numbering continues through sublists, resets after prose and goes beyond z', () => {
    const labels = (styles: number[]) => svg(styles.map(s => para('A', s)), 936).map(l => l.marker?.text)
    expect(labels([10, 11, 11, 10, 11, 1, 10, 11])).toEqual(['1.', 'a.', 'b.', '2.', 'a.', undefined, '1.', 'a.'])
    expect(labels(Array(28).fill(11)).slice(-3)).toEqual(['z.', 'aa.', 'ab.'])
})

test('absolute glyph origins and end of line stay stable across a long mixed-style run', () => {
    const p = {
        style: 1,
        spans: [
            span('Ai'.repeat(256)),
            span('Ai'.repeat(256), true),
            span('Ai'.repeat(256), false, true),
        ],
    }
    const width = 30_000
    const [line] = svg([p], width)
    const [layout] = layoutText([p], width).paras
    expect(layout!.lineStarts).toEqual([0])
    expectInk(layout!.lineWidthsInk[0]!, 22_216)
    expectInk(line!.runs[0]!.xs[511]!, 7_343.75)
    expectInk(line!.runs[1]!.xs[0]!, 7_352)
    expectInk(line!.runs[1]!.xs[511]!, 15_494.234375)
    expectInk(line!.runs[2]!.xs[0]!, 15_504)
    expectInk(line!.runs[2]!.xs[511]!, 22_211.75)
    expectInk(line!.endX, 22_220)
})

test('exact mixed-style wraps respect heading sizes, list indents, and absolute vertical geometry', () => {
    const body = {
        style: 1,
        spans: [span('Ai '), span('Ai ', true), span('Ai', false, true)],
    }
    const ps = [
        para('AA', 2),
        body,
        para('i i i i', 4),
        para('i i i i', 5),
        para('i', 7),
        { ...para('A'), sizeCode: 2 },
        { ...para('A'), sizeCode: 3 },
    ]
    const layout = layoutText(ps, 120)
    const lines = svg(ps, 120)

    expect(layout.paras.map((p) => p.lineStarts)).toEqual([
        [0],
        [0],
        [0],
        [0, 2, 4, 6],
        [0],
        [0],
        [0],
    ])
    expect(lines.map((l) => l.runs.map((r) => r.text).join(''))).toEqual([
        'AA',
        'Ai Ai Ai',
        'i i i i',
        'i ',
        'i ',
        'i ',
        'i',
        'i',
        'A',
        'A',
    ])
    const baselines = [
        63.1875, 133.59375, 203.140625, 272.6875, 318.234375, 363.78125, 409.328125, 478.875,
        568.125, 676.375,
    ]
    lines.forEach((line, i) => expectInk(line.y, baselines[i]!))
    expect(lines[2]!.marker).toEqual({ text: '•', x: 24 })
    expect(lines[3]!.marker).toEqual({ text: '◦', x: 72 })
    expect(lines.slice(4, 7).map((l) => l.marker)).toEqual([undefined, undefined, undefined])
    expect(lines[7]!.checkbox?.checked).toBe(true)
    expect(lines[7]!.strike).toEqual({ x0: 52, x1: 60.25 })
    expectInk(layout.bottomInk, 684.828125)
})

test('a row wider than the column switches only this paragraph to word wrapping', () => {
    // Paper Pro 3.29.1.0, 9-unit column. One free unit cannot fit even A.
    const ps = [para('ABCD EFGH IJKL'), para('ABCD')]
    const { paras } = layoutText(ps, 9)
    expect(paras.map(p => p.lineStarts)).toEqual([[0, 1, 5, 10], [0, 1]])
    const edge = penPositions('A', metricsFor(1)).end + 8
    expect(layoutText([para('AAA')], edge).paras[0]!.lineStarts).toEqual([0, 1, 2])
    expect(layoutText([para('AAA')], edge - 1 / 64).paras[0]!.lineStarts).toEqual([0, 1])
    expect(layoutText([para('A\u00a0BC DE')], 9).paras[0]!.lineStarts).toEqual([0, 1, 5])
    expect(layoutText([para('日AB CD')], 9).paras[0]!.lineStarts).toEqual([0, 1, 4])
    expect(layoutText([para('A -D E')], 9).paras[0]!.lineStarts).toEqual([0, 2, 5])
})

test('tabs use 48-unit stops from the start of the line, even across a change of face', () => {
    const mixed = { style: 1, spans: [span('A'), span('\tB', true), span('\tC')] }
    const [row] = svg([mixed], 400)
    expect(row!.runs[1]!.xs[1]).toBe(52)
    expect(row!.runs[2]!.xs[1]).toBe(100)
    expect(row!.endX).toBe(100 + penPositions('C', metricsFor(1)).end)
    expect(layoutText([mixed], 49).paras[0]!.lineStarts).toEqual([0, 2, 4])
    expect(layoutText([mixed], 108).paras[0]!.lineStarts).toEqual([0, 4])
    expect(svg([{ ...mixed, style: 4 }], 400)[0]!.runs[1]!.xs[1]).toBe(100)
})

test('styled wrap changes at the measured edge and avoids splitting Unicode fallback', () => {
    const p = { style: 1, spans: [span('Ai '), span('Ai', true)] }
    // 8 margins + 28.703125 regular Ai + 8.3125 space + 31.84375 bold Ai
    const edge = 76.859375
    expect(layoutText([p], edge).paras[0]!.lineStarts).toEqual([0])
    expect(layoutText([p], edge - 1 / 64).paras[0]!.lineStarts).toEqual([0, 3])

    const seen: string[] = []
    const unicode = {
        style: 1,
        spans: [span('😀', true), span('e\u0301😀', false, true)],
    }
    const [result] = layoutText([unicode], 30, (ch, font) => {
        seen.push(ch)
        return (font.startsWith('700 ') ? 32 : 24) / INK_PER_PX
    }).paras
    expect(seen).toEqual(['😀', 'e\u0301', '😀'])
    expect(result!.lineStarts).toEqual([0, 2, 4])
    expectInk(result!.lineWidthsInk[0]!, 32)
    expectInk(result!.lineWidthsInk[1]!, 24)
    expectInk(result!.lineWidthsInk[2]!, 24)
})

test.each([
    ['A i A', 28, [0, 2, 4]],
    ['😀i A', 31.5, [0, 2, 4]],
] as const)(
    'a serialized anchor after wrapping %s keeps the absolute baseline',
    (text, width, starts) => {
        const author = 'aaaa0000-0000-4000-a000-000000000001'
        const doc = RmDocument.empty(author)
        createRootText(doc, { posX: -419, posY: 271.25, width })
        insertText(doc, null, text, { authorUuid: author })
        const lastChar = rootTextCharPositions(doc.rootTextBlock!.text).at(-1)!
        const group = addInkGroup(doc, author)
        const ts = crdtId(1, 1000)
        group.anchorId = lww(ts, lastChar.id)
        group.anchorType = lww(ts, 2)
        group.anchorOriginX = lww(ts, -419)
        group.anchorThreshold = lww(ts, 0)
        const restored = RmDocument.parse(doc.serialize())
        const offset = computeAnchorOffsets(restored).get(crdtIdKey(group.nodeId))
        expect(layoutText([para(text)], width).paras[0]!.lineStarts).toEqual([...starts])
        expect(offset).toEqual({ dx: -419, dy: 395.9375 })
        expect(rootTextCharPositions(restored.rootTextBlock!.text).at(-1)?.offset).toBe(4)
    },
)

test('a leading tab stays available until the following word fits', () => {
    expect(layoutText([para('\tAA')], 80).paras[0]!.lineStarts).toEqual([0, 1])
    expect(caretXs([{ ...span('\t'), xs: [4] }], 52, 9, true)).toEqual([4, 52])
})

test('discretionary breaks keep the original UTF-16 positions and paint one final dash', () => {
    const starts = (s: string, width: number) => layoutText([para(s)], width).paras[0]!.lineStarts
    expect(starts('A\u00ad!', 38.625)).toEqual([0])
    expect(starts('\u00adAA\u00adAA', 51)).toEqual([0, 3])
    expect(starts('AA\u00adii', 9)).toEqual([0, 1, 4])
    expect(starts('AA\u00adAi', 9)).toEqual([0, 1, 3])
    const rows = svg([para('\u00ad\u00ad')], 9)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.runs[0]!.text).toBe('\u00ad-')
    expect(rows[0]!.endX).toBe(rows[0]!.source.penEnd)
})

test('a discretionary dash before discarded spaces paints without advancing their carets', () => {
    const body = metricsFor(1)
    const before = penPositions('w', body).end + 4
    const width = penPositions('w\u00ad ', body).end + 8
    const word = para('w\u00ad ')
    const tight = svg([word], width - 1 / 64)[0]!
    const fit = svg([word], width)[0]!
    expect(tight.runs[0]!.text).toBe('w- ')
    expect(fit.runs[0]!.text).toBe('w\u00ad ')
    expect(tight.runs[0]!.xs).toEqual([4, before, before])
    expect(tight.source.penEnd).toBe(fit.source.penEnd)
    expect(tight.endX).toBe(before + penPositions('-', body).end)
    expect(fit.endX).toBe(before)
    const split = { style: 1, spans: [span('w\u00ad'), span('  ', true), span('Z')] }
    const [head, tail] = svg([split], 50)
    expect(head!.runs.map(r => r.text)).toEqual(['w-', '  '])
    expect(head!.runs[1]!.xs[0]).toBe(before)
    expect(tail!.source.from).toBe(4)
})

test('tab stops round the quotient before resolving the following glyph and wrap', () => {
    const body = metricsFor(1)
    const next = (x: number) => x + penPositions('\tZ', body, undefined, undefined, x).xs[1]!
    for (const stop of [48, 96, 144]) {
        const edge = stop - 0.375
        expect(next(edge - 1 / 64)).toBe(stop)
        expect(next(edge)).toBe(stop + 48)
        expect(next(edge + 1 / 64)).toBe(stop + 48)
        expect(next(stop)).toBe(stop + 48)
    }
    const starts = (width: number) =>
        layoutText([para('♢\tZ')], 100, () => width / INK_PER_PX).paras[0]!.lineStarts
    expect(starts(47.609375)).toEqual([0])
    expect(starts(47.625)).toEqual([0, 2])
})

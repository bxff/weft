import { expect, test } from 'bun:test'
import {
    RmDocument,
    createRootText,
    crdtId,
    insertText,
    insertFormatCode,
    linearizeRootText,
    lww,
    rootTextCharPositions,
} from '@weft/rm-format'
import { paragraphsToRichText } from './device-text-richtext'
import { buildSvgLines } from './device-text-svg'
import { computeAnchorOffsets } from './text-anchor-layout'
import { canvasMeasure, INK_PER_PX, layoutText, penPositions, metricsFor, type LayoutParagraph } from './text-metrics'

const span = (text: string, bold = false, italic = false) => ({
    text,
    bold,
    italic,
})
const para = (text: string, style = 1): LayoutParagraph => ({
    style,
    spans: [span(text)],
})
const svg = (ps: LayoutParagraph[], width: number) =>
    buildSvgLines(paragraphsToRichText(ps.map((p) => ({ ...p, startId: crdtId(0, 0) }))), width)

// Synthetic fixtures pinned to the bundled open font profile. Keep a narrower
// tolerance than 1/64 ink so accumulating even a tiny error fails near EOL.
function expectInk(actual: number, expected: number) {
    expect(Math.abs(actual - expected)).toBeLessThan(1 / 128)
}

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
        63.203125, 133.59375, 203.140625, 272.6875, 318.234375, 363.78125, 409.328125, 478.875,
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
        const first = insertText(doc, null, text, { authorUuid: author })
        const group = doc.blocks.find((b) => b.type === 'treeNode' && b.nodeId.part2 === 11)
        if (group?.type !== 'treeNode') throw new Error('missing layer')
        const ts = crdtId(1, 1000)
        group.anchorId = lww(ts, crdtId(first.part1, first.part2 + text.length - 1))
        group.anchorType = lww(ts, 2)
        group.anchorOriginX = lww(ts, -419)
        group.anchorThreshold = lww(ts, 0)
        const restored = RmDocument.parse(doc.serialize())
        const offset = computeAnchorOffsets(restored).get('0:11')
        expect(layoutText([para(text)], width).paras[0]!.lineStarts).toEqual([...starts])
        expect(offset).toEqual({ dx: -419, dy: 395.9375 })
        expect(rootTextCharPositions(restored.rootTextBlock!.text).at(-1)?.offset).toBe(4)
    },
)

test('native wrap can use emoji boundaries before falling back to a word split', () => {
    const measureEmoji = () => 18 / INK_PER_PX
    const cases = [
        { text: 'i 👍🏽👍🏽👍🏽 i', starts: [0, 6, 15] },
        { text: 'i 👩‍💻👩‍💻👩‍💻 i', starts: [0, 7, 18] },
        { text: 'i 🇮🇳🇮🇳🇮🇳 i', starts: [0, 6, 15] },
        { text: 'i 1️⃣1️⃣1️⃣ i', starts: [0, 2, 8] },
        { text: 'i X👍🏽 i', starts: [0, 3] },
        { text: 'i 👍🏽X i', starts: [0, 6] },
        { text: 'i X♥︎ i', starts: [0, 2, 6] },
        { text: 'i X✈︎ i', starts: [0, 3] },
        { text: 'i XX i', starts: [0, 2, 5] },
    ]
    for (const { text, starts } of cases) {
        expect(layoutText([para(text)], 50, measureEmoji).paras[0]!.lineStarts).toEqual(starts)
    }
})

test('indented native bullets use a solid marker again beyond the second nested depth', () => {
    const paragraphs = [1, 2, 3, 4].map(indentLevel => ({ ...para('item'), indentLevel }))
    const lines = svg(paragraphs, 936)
    expect(lines.map(line => line.runs[0]?.xs[0])).toEqual([100, 148, 196, 244])
    expect(lines.map(line => line.marker)).toEqual([
        { text: '◦', x: 72 },
        { text: '-', x: 120 },
        { text: '•', x: 168 },
        { text: '•', x: 216 },
    ])
})

test('stock mark order controls paint and widths while raw marks survive serialization', () => {
    const author = { authorUuid: 'aaaa0000-0000-4000-a000-000000000001' }
    const source = 'D LEFT INNER RIGHT Q'
    const cases = [
        { events: [[2, 1], [7, 3], [12, 4], [18, 2]], inner: 'italic' },
        { events: [[2, 3], [7, 1], [12, 2], [18, 4]], inner: 'bold' },
        { events: [[7, 1], [7, 3], [12, 4], [12, 2]], inner: 'italic' },
        { events: [[7, 3], [7, 1], [12, 2], [12, 4]], inner: 'bold' },
        { events: [[2, 1], [7, 3], [12, 2], [18, 4]], inner: 'plain' },
    ] as const
    for (const { events, inner } of cases) {
        const doc = RmDocument.empty(author.authorUuid)
        createRootText(doc)
        const first = insertText(doc, null, source, author)
        const previousAtOffset = new Map<number, ReturnType<typeof crdtId>>()
        for (const [offset, code] of events) {
            const left = previousAtOffset.get(offset) ?? crdtId(first.part1, first.part2 + offset - 1)
            previousAtOffset.set(offset, insertFormatCode(doc, left, code, author))
        }
        const bytes = doc.serialize()
        const restored = RmDocument.parse(bytes)
        const text = restored.tree().rootText!
        const raw = linearizeRootText(text)
        expect(raw[0]!.spans.some(s => s.text === 'INNER' && s.bold && s.italic)).toBe(true)

        const paint = linearizeRootText(text, { stockPaint: true })
        const expected = inner === 'plain'
            ? para(source)
            : {
                style: 1,
                spans: [span('D LEFT '), span('INNER', inner === 'bold', inner === 'italic'), span(' RIGHT Q')],
            }
        expect(svg(paint, 936)[0]!.runs).toEqual(svg([expected], 936)[0]!.runs)
        expect(layoutText(paint, 218)).toEqual(layoutText([expected], 218))
        expect(restored.serialize()).toEqual(bytes)
        expect(linearizeRootText(text)).toEqual(raw)
    }
})

test('zero-width spaces wrap at their UTF-16 boundary without painting or advancing', () => {
    const sample = para('aaaaaa\u200bbbbbbb\u200bcccccc\u200bdddddd')
    const layout = layoutText([sample], 175).paras[0]!
    expect(layout.lineStarts).toEqual([0, 7, 14, 21])
    expect(svg([sample], 175).map(l => l.runs.map(r => r.text).join('')))
        .toEqual(['aaaaaa', 'bbbbbb', 'cccccc', 'dddddd'])
    expect(layout.lineWidthsInk).toEqual(layoutText([para('aaaaaa bbbbbb cccccc dddddd')], 175).paras[0]!.lineWidthsInk)
})

test('a discretionary hyphen paints only at a selected wrap or at paragraph end', () => {
    const sample = para('aaaaaa\u00adbbbbbb\u00ad')
    const layout = layoutText([sample], 175).paras[0]!
    expect(layout.lineStarts).toEqual([0, 7])
    expect(layout.lineHyphens).toEqual([true, true])
    const lines = svg([sample], 175)
    expect(lines.map(l => l.runs.map(r => r.text).join(''))).toEqual(['aaaaaa-', 'bbbbbb-'])
    lines.forEach((line, i) => expectInk(line.endX - line.startX, layout.lineWidthsInk[i]!))
    expect(svg([para('hello\u00adworld')], 936)[0]!.runs[0]!.text).toBe('helloworld')
    expect(svg([para('hello\u00ad world')], 936)[0]!.runs[0]!.text).toBe('hello world')
})

test('a soft hyphen can fit after wrapping before its word', () => {
    const sample = para('short aaaaaa\u00adbbbbbb')
    expect(svg([sample], 157).map(l => l.runs.map(r => r.text.trimEnd()).join('')))
        .toEqual(['short', 'aaaaaa-', 'bbbbbb'])
})

test('a soft hyphen that is wider than the remaining line moves with the following text', () => {
    const sample = para('aaaaaa\u00adbbbbbb')
    const width = layoutText([para('aaaaaa')], 936).paras[0]!.lineWidthsInk[0]! + 8.1
    expect(layoutText([sample], width).paras[0]!.lineStarts[1]).toBe(6)
    expect(svg([sample], width)[0]!.runs[0]!.text).toBe('aaaaaa')
})

test('Japanese text uses its legal internal wrap before falling back to an earlier space', () => {
    const measureCjk = () => 24 / INK_PER_PX
    const asciiWidth = layoutText([para('aaa X')], 936).paras[0]!.lineWidthsInk[0]!
    const capX = layoutText([para('X')], 936).paras[0]!.lineWidthsInk[0]!
    const width = 8.1 + asciiWidth - capX + 2 * 24
    const layout = layoutText([para('aaa 日本語Q')], width, measureCjk).paras[0]!
    expect(layout.lineStarts).toEqual([0, 6])
})

test('native RTL measures styled runs and aligns each visual edge to the column right', () => {
    const seen: string[] = []
    const measure = (text: string, _font: string, dir?: 'ltr' | 'rtl') => {
        expect(dir).toBe('rtl')
        seen.push(text)
        return text.length * 12 / INK_PER_PX
    }
    const width = 88
    const layout = layoutText([para('سلام سلام')], width, measure).paras[0]!
    expect(layout.direction).toBe('rtl')
    expect(layout.lineStarts).toEqual([0, 5])
    expect(layout.lineLeftInk).toEqual([36, 36])
    expect(layout.lineWidthsInk).toEqual([48, 48])
    expect(seen).toContain('سلام')
})

test('open Hebrew and Arabic font extents control wrapped lines and following paragraphs', () => {
    const measure = (text: string) => text.length * 12 / INK_PER_PX
    const paragraphs = [para('سلام שלום XYZ'), para('end')]
    const { paras } = layoutText(paragraphs, 84, measure)
    expect(paras[0]!.lineBoxes).toEqual([
        { top: 0, baseline: 47.953125, bottom: 75.546875 },
        { top: 75.546875, baseline: 113.71875, bottom: 127.09375 },
        { top: 127.09375, baseline: 160.6875, bottom: 172.640625 },
    ])
    expect(paras[1]!.lineBoxes[0]!.baseline).toBe(230.234375)
})

test('invisible bidi controls keep the unshaped line height', () => {
    const ordinary = layoutText([para('Plain')], 936).paras[0]!.lineBoxes
    expect(layoutText([para('\u061cPlain')], 936).paras[0]!.lineBoxes).toEqual(ordinary)
})

test('IPA fallback raises the complete Latin script item across a wrap', () => {
    const { paras } = layoutText([para('aaaQ bbbQ ɬccQ')], 126)
    expect(paras[0]!.lineBoxes.map(l => l.baseline)).toEqual([38.203125, 89.75, 141.296875])
    const primary = layoutText([para('aaaQ bbbQ ʒccQ')], 126).paras[0]!
    expect(primary.lineBoxes.map(l => l.baseline)).toEqual([33.59375, 79.140625, 124.6875])
})

test('a style boundary limits the IPA fallback to its script item and keeps the list marker baseline', () => {
    const paragraph = { style: 4, spans: [span('aaaQ '), span('ɬbbQ', true), span(' cccQ')] }
    const layout = layoutText([paragraph], 180).paras[0]!
    expect(layout.lineBoxes.map(l => l.baseline)).toEqual([33.59375, 83.75, 130.6875])
    const [line] = svg([para('ɬaaQ', 4)], 180)
    expect(line!.y).toBe(38.203125)
    expect(line!.markerBaseline).toBe(33.59375)
})

test('the bundled open font applies the same kerning to wrapping and SVG origins', () => {
    const m = metricsFor(1)
    const left = penPositions('T', m).end
    const right = penPositions('o', m).end
    const pair = penPositions('To', m)
    expectInk(pair.xs[1]!, left - 1.09375)
    expectInk(pair.end, left + right - 1.09375)
    const lines = svg([para('To W')], 8 + pair.end)
    expect(lines.map(line => line.runs.map(run => run.text).join('').trimEnd())).toEqual(['To', 'W'])
    expectInk(lines[0]!.endX - lines[0]!.startX, pair.end)
})

test('bundled standard ligatures have one paint origin and retain all source positions', () => {
    const m = metricsFor(1)
    const placed = penPositions('ffi', m)
    expect(placed.units).toEqual(['ffi'])
    expect(placed.xs).toEqual([0])
    expectInk(placed.end, 1937 * 32 / 2048)
    const sample = para('ffi fin')
    const width = 8 + placed.end + 0.1
    expect(layoutText([sample], width).paras[0]!.lineStarts[1]).toBe(4)
    const lines = svg([sample], width)
    expect(lines[0]!.runs[0]).toMatchObject({ text: 'ffi', xs: [4] })
    const splitStyle = { style: 1, spans: [span('f'), span('i', true)] }
    expect(svg([splitStyle], 300)[0]!.runs.map(r => r.text)).toEqual(['f', 'i'])
    expect(penPositions('fi\u0301', m).units).toEqual(['f', 'i\u0301'])
})


test('an emergency wrap can split a ligature and remeasure both lines', () => {
    const m = metricsFor(1)
    const sample = para('ffi fi')
    const width = 8.1 + penPositions('ff', m).end
    const layout = layoutText([sample], width).paras[0]!
    expect(layout.lineStarts).toEqual([0, 2, 4])
    expect(layout.lineWidthsInk).toEqual(['ff', 'i', 'fi'].map(text => penPositions(text, m).end))
    const lines = svg([sample], width)
    expect(lines.map(line => line.runs.map(run => run.text.trimEnd()).join(''))).toEqual(['ff', 'i', 'fi'])
    const fits = svg([para('fi')], 8.1 + penPositions('f', m).end)
    expect(fits.map(line => line.runs.map(run => run.text).join(''))).toEqual(['f', 'i'])
})

test('without a canvas the default measurer preserves RTL wrapping and line origins', () => {
    const paragraphs = [para('שלום '.repeat(20) + 'שלום'), para('Plain')]
    const expected = layoutText(paragraphs, 100)
    expect(expected.paras[0]!.lineStarts.length).toBeGreaterThan(1)
    expect(layoutText(paragraphs, 100, canvasMeasure())).toEqual(expected)
})

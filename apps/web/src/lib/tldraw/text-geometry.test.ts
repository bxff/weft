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
import { createTerminalReserve } from './device-wrap-reserve'
import { canvasMeasure, contextualFontLoads, devicePaintRanges, INK_PER_PX, japaneseEditorSpacing, layoutText, markedTrailingSpaceStart, penPositions, metricsFor, scriptFontSpans, wrappedBidiContext, type LayoutParagraph } from './text-metrics'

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

// Synthetic controls use independently shaped native reference advances. Keep a narrower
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
    expectInk(layout!.lineWidthsInk[0]!, 22_572)
    expectInk(line!.runs[0]!.xs[511]!, 7_348.046875)
    expectInk(line!.runs[1]!.xs[0]!, 7_356)
    expectInk(line!.runs[1]!.xs[511]!, 15_215.40625)
    expectInk(line!.runs[2]!.xs[0]!, 15_224)
    expectInk(line!.runs[2]!.xs[511]!, 22_568.046875)
    expectInk(line!.endX, 22_576)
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
    expect(lines[7]!.strike).toEqual({ x0: 52, x1: 59.953125 })
    expectInk(layout.bottomInk, 684.828125)
})

test('styled wrap changes at the measured edge and avoids splitting Unicode fallback', () => {
    const p = { style: 1, spans: [span('Ai '), span('Ai', true)] }
    // 8 margins + 36.265625 regular Ai and space + 30.734375 bold Ai
    const edge = 75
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
    expect(seen).toEqual(['😀', '😀'])
    expect(result!.lineStarts).toEqual([0, 2, 4])
    expectInk(result!.lineWidthsInk[0]!, 32)
    expectInk(result!.lineWidthsInk[1]!, penPositions('é', metricsFor(1), { italic: true }).end)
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

test('verified emoji presentation uses one grapheme with stock paint positions', () => {
    const measure = Object.assign(() => 18 / INK_PER_PX, { emojiFontReady: () => true })
    const m = metricsFor(1)
    const keycap = '1️⃣'
    const rainbow = '🏳️‍🌈'
    const text = 'A' + keycap + '♥︎' + rainbow + 'B'
    const runs = [...devicePaintRanges(text, m, undefined, measure)]
    const digit = penPositions('1', m, undefined, measure).end
    expect(runs.map(run => [run.index, run.segment, run.parts.map(part => part.widthInk)])).toEqual([
        [1, keycap, [digit, 40.625]],
        [1 + keycap.length, '♥︎', [32]],
        [1 + keycap.length + '♥︎'.length, rainbow, [40.625, 40.625]],
    ])
    const positions = penPositions(text, m, undefined, measure)
    expect(positions.units).toEqual(['A', keycap, '♥︎', rainbow, 'B'])
    expect(positions.xs[4]! - positions.xs[1]!).toBe(digit + 153.875)
    expect([...devicePaintRanges('™', m, undefined, measure)]).toEqual([])
})

test('qualified keycaps route every native base through its own style and the emoji mark through the open face', () => {
    const measure = Object.assign(() => 18 / INK_PER_PX, { emojiFontReady: () => true })
    const cases = [
        { metrics: metricsFor(1), bold: false, mark: 40.625 },
        { metrics: metricsFor(1), bold: true, mark: 40.625 },
        { metrics: metricsFor(1, 3), bold: false, mark: 58.390625 },
    ]
    for (const { metrics, bold, mark } of cases) {
        for (const base of '0123456789#*') {
            const text = base + '️⃣'
            const digit = penPositions(base, metrics, span(base, bold), measure).end
            const positions = penPositions(text, metrics, span(text, bold), measure)
            expect(positions.units).toEqual([text])
            expect(positions.end).toBe(digit + mark)
        }
    }
})

test('missing native glyphs reserve the current primary advance or an em-sized shaping box', () => {
    const m = metricsFor(1)
    const control = 'Q🫩🫆🪉🫜Q'
    expect(penPositions(control, m).xs).toEqual([0, 23.671875, 42.3125, 60.953125, 79.59375, 98.234375])
    expect(penPositions('Q🫩Q', m, span('Q🫩Q', true)).xs[2]!
        - penPositions('Q🫩Q', m, span('Q🫩Q', true)).xs[1]!).toBe(17.71875)
    expect(penPositions('QབོདQ', m).xs.at(-1)).toBe(79.59375)
    expect(penPositions('Qதமிழ்Q', m).xs.at(-1)).toBe(183.671875)
    const boxed = layoutText([para('Qதமிழ்Q'), para('QবাংলাQ')], 936).paras
    expect(boxed.map(p => p.lineBoxes[0]!.baseline)).toEqual([36, 113.546875])
})

test('mixed missing marks preserve authored text, native pens, and their base font', () => {
    const m = metricsFor(1)
    const source = 'Q A\u0301\u20df\u20df Z'
    const runs = [...scriptFontSpans([span(source)], m)]
    expect(runs.map(run => run.text).join('')).toBe(source)
    expect(runs.filter(run => run.missingMark).map(run => [run.text, run.missingMark!.widthInk]))
        .toEqual([['\u20df', 18.640625], ['\u20df', 18.640625]])
    const [line] = svg([para(source)], 936)
    const last = line!.runs.at(-1)!
    expectInk(last.xs.at(-1)!, 100.171875)
    const indic = [...scriptFontSpans([span('क ⃟ Q')], m)]
    expect(indic[0]!.text).toBe('क ⃟ ')
    expect(indic[0]!.family).toBe("'Weft Fallback 32'")
    for (const invisible of ['\ufe0e', '\ufe0f', '\u034f', '\u200d']) {
        const source = 'A' + invisible
        const spans = [...scriptFontSpans([span(source)], m)]
        expect(spans.map(run => run.text).join('')).toBe(source)
        expect(spans.some(run => run.missingMark)).toBe(false)
    }
    expect(penPositions('Q Á', m).end).toBe(penPositions('Q A\u0301', m).end)
    const tagged = 'क ⃟ Q'
    expect(markedTrailingSpaceStart(tagged, 0, 4)).toBe(1)
    expect(markedTrailingSpaceStart(tagged, 0, tagged.length)).toBeUndefined()
    expect(createTerminalReserve([span('A⃟', true, true)], m)(0, 2)).toBe(1)
    expect(createTerminalReserve([span('A⃟', false, true)], metricsFor(1, 1))(0, 2)).toBe(4)
})

test('emergency wrap keeps missing combining marks with their base across faces', () => {
    const prefix = 'M'.repeat(20)
    for (const mark of ['\u0816', '\u20df']) {
        const paragraph = para(prefix + 'A' + mark + 'Q')
        const layout = layoutText([paragraph], 600).paras[0]!
        expect(layout.lineStarts).toEqual([0, prefix.length])
        expect(svg([paragraph], 600).map(line => line.runs.map(run => run.text).join('')))
            .toEqual([prefix, 'A' + mark + 'Q'])
        expect(layoutText([paragraph], 680).paras[0]!.lineStarts).toEqual([0])
    }
})

test('word joiner keeps native space breaks and contributes its selected font height', () => {
    const plain = layoutText([para('A B V')], 62).paras[0]!
    for (const [text, start] of [['A B \u2060V', 4], ['A B\u2060 V', 5]] as const) {
        const layout = layoutText([para(text)], 62).paras[0]!
        expect(layout.lineStarts).toEqual([0, start])
        expect(layout.lineWidthsInk).toEqual(plain.lineWidthsInk)
        expect(layout.lineBoxes).toEqual([
            { top: 0, baseline: 38.203125, bottom: 51.546875 },
            { top: 51.546875, baseline: 89.75, bottom: 103.09375 },
        ])
    }
    const mixed = layoutText([para('A あ \u2060V')], 72).paras[0]!
    expect(mixed.lineStarts).toEqual([0, 4])
    expect(mixed.lineBoxes.map(line => line.baseline)).toEqual([41.109375, 95.65625])
})

test('cold shaping loads the same regional face selected in full paragraph context', () => {
    const paragraph = para('שלום 한：漢')
    const korean = "400 32px 'Weft Korean Symbols 32'"
    const calls: Array<{ font: string; text: string }> = []
    const measure = Object.assign((text: string, font: string) => {
        calls.push({ font, text })
        return 16
    }, { nativeSize: true, supportsShaping: () => true, emojiFontReady: () => true })
    layoutText([paragraph], 126, measure)
    const loaded = contextualFontLoads([paragraph])
    expect(calls).toContainEqual({ font: korean, text: '：' })
    expect(loaded.filter(item => item.text.includes('：'))).toEqual([{ font: korean, text: '：' }])
})

test('script boxes suppress native zero-width marks and do not inherit descent on pure box lines', () => {
    const m = metricsFor(1)
    expect(penPositions('QසිංහලQ', m).xs.at(-1)).toBe(151.671875)
    expect(penPositions('QދިވެހިQ', m).xs.at(-1)).toBe(119.671875)
    const next = layoutText([para('தமிழ்'), para('Q')], 936).paras[1]!
    expect(next.lineBoxes[0]!.baseline).toBe(102.140625)
})

test('stock variation selectors keep a primary glyph or choose the measured presentation face', () => {
    const measure = Object.assign(() => 18 / INK_PER_PX, { emojiFontReady: () => true })
    const m = metricsFor(1)
    const terminalX = (char: string) => penPositions('Q' + char + 'Q', m, undefined, measure).xs.at(-1)
    expect(terminalX('©️')).toBe(terminalX('©'))
    expect(terminalX('™️')).toBe(terminalX('™'))
    expect(terminalX('◽')).toBe(64.296875)
    expect(terminalX('◾️')).toBe(64.296875)
    expect(terminalX('◽︎')).toBe(42.859375)
    expect(terminalX('⚽︎')).toBe(55.671875)
    expect(terminalX('♟︎')).toBe(64.296875)
})

test('unqualified keycaps keep the preceding primary kerning pair', () => {
    const measure = Object.assign(() => 18 / INK_PER_PX, { emojiFontReady: () => true })
    const m = metricsFor(1)
    const unqualified = penPositions('A*⃣Q', m, undefined, measure)
    const qualified = penPositions('A*️⃣Q', m, undefined, measure)
    expect(unqualified.units).toEqual(['A', '*⃣', 'Q'])
    expect(qualified.xs).toEqual([0, 20.765625, 75.171875])
    expect(unqualified.xs).toEqual([0, 19.234375, 73.640625])
    expect([...devicePaintRanges('A*⃣Q', m, undefined, measure)][0]!.kernBeforeInk).toBe(-1.53125)
})

test('verified ZWJ routes distinguish single painted emoji from split flags and symbols', () => {
    const measure = Object.assign(() => 18 / INK_PER_PX, { emojiFontReady: () => true })
    const m = metricsFor(1)
    const text = '🏴‍☠️🇺🇳🏳️‍⚧️👁️‍🗨️👩🏽‍⚕️'
    const runs = [...devicePaintRanges(text, m, undefined, measure)]
    expect(runs.map(run => run.parts.map(part => part.text))).toEqual([
        ['🏴‍☠️'], ['🇺🇳'], ['🏳️', '⚧️'], ['👁️', '🗨️'], ['👩🏽‍⚕️'],
    ])
    expect(runs.map(run => run.parts.reduce((width, part) => width + part.widthInk, 0))).toEqual([
        40.625, 40.625, 81.25, 81.25, 40.625,
    ])
})

test('emoji raises the baseline without adding height to every body line', () => {
    const measure = Object.assign(() => 18 / INK_PER_PX, { emojiFontReady: () => true })
    const paragraphs = layoutText([para('A😀Q'), para('A👩‍💻Q'), para('A❤️Q'), para('A1️⃣Q')], 936, measure)
    expect(paragraphs.paras.map(p => p.lineBoxes[0]!.baseline)).toEqual([
        33.6875, 103.234375, 172.78125, 242.328125,
    ])
    const wrapped = layoutText([para('😀 😀 😀')], 65, measure).paras[0]!
    expect(wrapped.lineBoxes.map(line => line.baseline)).toEqual([33.6875, 79.234375, 124.78125])
    expect(wrapped.lineBoxes.map(line => line.bottom - line.top)).toEqual([45.546875, 45.546875, 45.546875])
})

test('wrapped SVG retains paragraph context for emoji neutrals and Arabic number sequences', () => {
    const emoji = 'אבג A👍🏽B דהו'
    expect(wrappedBidiContext(emoji, 'rtl')('אבג A'.length, emoji.length)).toEqual(['\u200e', ''])
    const number = 'A שלום سلام 123 שלום سلام Z'
    expect(wrappedBidiContext(number, 'ltr')(number.indexOf('123'), number.length)).toEqual(['\u061c', ''])
    const same = 'אבג 👍🏽 דהו'
    expect(wrappedBidiContext(same, 'rtl')('אבג '.length, same.length)).toBeUndefined()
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

test('primary cmap and native fallback advances select the face at every measured script boundary', () => {
    const body = metricsFor(1)
    for (const [ch, width] of [['ƛ', 17.34375], ['α', 19.921875], ['Я', 20.40625]] as const) {
        expect(penPositions(ch, body).end).toBe(width)
        expect(layoutText([para(ch)], 936).paras[0]!.lineBoxes[0]!.baseline).toBe(38.203125)
    }
    expect(penPositions('ɫ', body, { italic: true }).end).toBe(12.09375)
    expect(penPositions('ɫ', body, { bold: true }).end).toBe(13.90625)
    expect(penPositions('ƛ', metricsFor(1, 1)).end).toBe(34.6875)
    expect(layoutText([para('πΩ')], 936).paras[0]!.lineBoxes[0]!.baseline).toBe(33.59375)
    expect(layoutText([para('aa\u200bbb')], 936).paras[0]!.lineBoxes[0]!.baseline).toBe(38.203125)
})

test('fallback weights follow native style requests including XL light and medium extra bold', () => {
    const xl = metricsFor(1, 1)
    const medium = metricsFor(1, 2)
    expect(penPositions('ƛ', xl, { italic: true }).end).toBe(32.703125)
    expect(penPositions('ƛ', medium, { italic: true }).end).toBe(20.296875)
    expect(penPositions('ƛ', medium, { bold: true, italic: true }).end).toBe(22.953125)
})

test('repeated fallback letters use the variable outline advance at each native size', () => {
    const bold = { bold: true }
    // Noto Sans gives the modifier letter low circumflex accent a 482-unit phantom-point
    // advance at weight 700, and 501 units at weight 800.
    expect(penPositions('ꞈꞈꞈ', metricsFor(1), bold).end).toBe(46.265625)
    expect(penPositions('ꞈꞈꞈ', metricsFor(1, 1), bold).end).toBe(92.53125)
    expect(penPositions('ꞈꞈꞈ', metricsFor(1, 2), bold).end).toBe(54.09375)
})

test('Vedic combining marks retain the advance assigned by the open font’s GDEF class', () => {
    const m = metricsFor(1)
    const plain = penPositions('Q  Z', m).end
    expect(penPositions('Q \u1ce3 Z', m).end).toBe(plain)
    expect(penPositions('Q \u1ce0 Z', m).end).toBe(plain + 14.140625)
    expect(layoutText([para('Q \u1ce3 Z')], 936).paras[0]!.lineBoxes[0]).toEqual({
        top: 0, baseline: 33.59375, bottom: 50.546875,
    })
})

test('Devanagari keeps following common punctuation, digits and spaces in its shaping face', () => {
    const source = 'A दे, 23 + क्ष । १२ Q'
    const runs = Array.from(scriptFontSpans([span(source)], metricsFor(1)))
    expect(runs.map(run => [run.text, run.family])).toEqual([
        ['A ', undefined], ['दे, 23 + क्ष । १२ ', "'Weft Fallback 32'"], ['Q', undefined],
    ])
    const xl = Array.from(scriptFontSpans([span(source)], metricsFor(1, 1)))
    expect(xl[1]!.family).toBe("'Weft Indic 64'")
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
    expectInk(pair.xs[1]!, left - 1.890625)
    expectInk(pair.end, left + right - 1.890625)
    const lines = svg([para('To W')], 8 + pair.end)
    expect(lines.map(line => line.runs.map(run => run.text).join('').trimEnd())).toEqual(['To', 'W'])
    expectInk(lines[0]!.endX - lines[0]!.startX, pair.end)
})

test('bundled standard ligatures have one paint origin and retain all source positions', () => {
    const m = metricsFor(1)
    const placed = penPositions('ffi', m)
    expect(placed.units).toEqual(['f', 'fi'])
    expect(placed.xs).toEqual([0, 10.96875])
    expectInk(placed.end, 29.90625)
    const sample = para('ffi fin')
    const width = 8 + placed.end + 0.1
    expect(layoutText([sample], width).paras[0]!.lineStarts[1]).toBe(4)
    const lines = svg([sample], width)
    expect(lines[0]!.runs.map(r => [r.text, r.xs])).toEqual([['f', [4]], ['fi', [14.96875]], [' ', [33.90625]]])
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

test('Japanese fallback retains full and half widths and raises only the affected line', () => {
    const m = metricsFor(1)
    expectInk(penPositions('｢日本｣', m).end, 3 * m.emInk)
    const baselines = (middle: string) =>
        layoutText([para('aaaQ'), para(middle), para('cccQ')], 936)
            .paras.map(p => p.lineBoxes[0]!.baseline)
    const regular = baselines('bbbQ')
    expect(baselines('日bbQ').map((baseline, i) => baseline - regular[i]!))
        .toEqual([0, 7.515625, 9])
})

test('live fallback spacing covers whole Japanese graphemes at their native UTF-16 offsets', () => {
    const spans = [span('A日😀ｶか'), span('\u3099京', true)]
    expect(japaneseEditorSpacing(spans, metricsFor(1, 1))).toEqual([
        { from: 1, to: 2, spacingInk: -1 / 64 },
        { from: 4, to: 5, spacingInk: -1 / 64 },
        { from: 7, to: 8, spacingInk: -1 / 64 },
    ])
    expect(japaneseEditorSpacing(spans, metricsFor(1))).toEqual([])
})

test('the full-em Japanese advance follows the FreeType design grid at every native size', () => {
    for (const [size, advance] of [[0, 32], [1, 63.984375], [2, 36], [3, 46]] as const) {
        const m = metricsFor(1, size)
        expect(penPositions('京京京京京', m).end).toBe(5 * advance)
        const paragraphs = [{ ...para('京京京京京京'), sizeCode: size }]
        const exactWidth = 8 + 5 * advance
        expect(layoutText(paragraphs, exactWidth).paras[0]!.lineStarts).toEqual([0, 5])
        expect(layoutText(paragraphs, exactWidth - 1 / 64).paras[0]!.lineStarts).toEqual([0, 4])
    }
})

test('the shaped terminal controls line fit without shifting the pen or adding interior spacing', () => {
    const heading = (text: string, frame: number) =>
        layoutText([{ style: 2, spans: [span(text, true, true)] }], frame).paras[0]!
    // The open rendering has independent outlines. The native ff terminal
    // reserves ten ink units beyond its pen. The ffi terminal reserves zero.
    const full = heading('A ff', 113.40625)
    expect(full.lineStarts).toEqual([0])
    expect(full.lineWidthsInk).toEqual([95.40625])
    const narrow = heading('A ff', 113.40625 - 1 / 64)
    expect(narrow.lineStarts).toEqual([0, 2])
    expect(narrow.hasBearingBreak).toBe(true)
    expect(heading('A ffi', 121.578125).lineStarts).toEqual([0])
    expect(heading('A ffi', 121.578125 - 1 / 64).lineStarts).toEqual([0, 2])
    expect(heading('A fA', 125.796875).lineStarts).toEqual([0])
})

test('wrapped Roman numerals and text share their shaping item’s font extents', () => {
    const p = { style: 1, spans: [span('Q '.repeat(8) + 'Ⅼ Q', true)] }
    const narrow = layoutText([p], 275.109375).paras[0]!
    const exact = layoutText([p], 275.125).paras[0]!
    expect(narrow.lineStarts).toEqual([0, 16])
    expect(exact.lineStarts).toEqual([0, 18])
    for (const layout of [narrow, exact]) {
        expect(layout.lineBoxes.map(line => line.baseline)).toEqual([36.21875, 85.765625])
    }
})

test('complete inline fractions use native contextual digit advances through arbitrary lengths', () => {
    const m = metricsFor(1)
    expectInk(penPositions('1⁄2', m).end, 29.03125)
    expectInk(penPositions('12⁄35', m).end, 53.71875)
    expectInk(penPositions('1⁄2⁄3', m).end, 48.59375)
    expectInk(penPositions('1/2', m).end, 44.53125)
    expectInk(penPositions('1⁄', m).end, 20.6875)
    expectInk(penPositions('⁄2', m).end, 25.609375)
    expectInk(penPositions('1́⁄2', m).end, 39.046875)
    expectInk(penPositions('1⁄2́', m).end, 29.03125)

    const digits = '0123456789'.repeat(8)
    for (const size of [0, 1, 2, 3]) {
        const style = metricsFor(1, size)
        for (const bold of [false, true]) for (const italic of [false, true]) {
            const text = digits + '⁄' + digits
            const marks = { bold, italic }
            expect(penPositions(text, style, marks).units).toEqual([text])
            expect(penPositions(text, style, marks).end).toBeLessThan(penPositions(digits + '/' + digits, style, marks).end)
        }
    }
    const mixed = { style: 1, spans: [span('1⁄'), span('2', true)] }
    const [line] = svg([mixed], 936)
    expectInk(line!.endX - line!.startX, penPositions('1⁄', m).end + penPositions('2', m, {bold: true}).end)
})

test('an emergency wrap preserves original fraction roles on lines without a slash', () => {
    const text = 'Before ' + '1'.repeat(66) + '⁄' + '2'.repeat(59) + ' after'
    const heading = { ...para(text), sizeCode: 1 }
    const layout = layoutText([heading], 936).paras[0]!
    expect(layout.lineStarts).toEqual([0, 7, 65, 109])
    const lines = svg([heading], 936)
    expect(lines[1]!.runs.every(run => run.fractionFeature === 'numr')).toBe(true)
    expect(lines[2]!.runs.some(run => run.text === '⁄')).toBe(true)
    expect(lines[3]!.runs[0]!.fractionFeature).toBe('dnom')
    expectInk(lines[1]!.endX - lines[1]!.startX, 916.21875)
    expectInk(lines[2]!.endX - lines[2]!.startX, 925.34375)
})

test('only unqualified keycap bases take the surrounding fraction role', () => {
    const m = metricsFor(1)
    const measure = Object.assign(() => 18 / INK_PER_PX, { emojiFontReady: () => true })
    const unqualified = penPositions('a1⁄2⃣a', m, undefined, measure)
    const qualified = penPositions('a1⁄2️⃣a', m, undefined, measure)
    const bare = penPositions('a1⁄2a', m, undefined, measure)
    expect(unqualified.units).toEqual(['a', '1', '⁄', '2⃣', 'a'])
    expect(unqualified.features.slice(1,4)).toEqual(['numr', undefined, 'dnom'])
    expectInk(unqualified.end, bare.end + 40.625)
    expect(qualified.features.every(feature => feature === undefined)).toBe(true)
    expectInk(qualified.end, 114.609375)
    const [keycap] = [...devicePaintRanges('a1⁄2⃣a', m, undefined, measure)]
    expect(keycap?.feature).toBe('dnom')
    expectInk(keycap!.parts[0]!.widthInk, 12.375)
    expectInk(penPositions('c1⁄2‍c', m).end, penPositions('c1⁄2c', m).end)
    expectInk(penPositions('d1⁄2\u2060d', m).end, penPositions('d1⁄2d', m).end)
})

test('Arabic numeric format signs and Thai baht keep their source font extents', () => {
    const measure = Object.assign(() => 0, { supportsShaping: () => true })
    for (const { text, signs, face, ascent } of [
        { text: 'Qس١Q', signs: ['؅', '۝', '࣢'], face: 'Arabic', ascent: 1.374 },
        { text: 'QกQ', signs: ['฿'], face: 'ThaiLooped', ascent: 1.25 },
    ] as const) {
        for (const size of [0, 1, 2, 3]) {
            const metrics = metricsFor(1, size)
            const box = (source: string) => layoutText([{ ...para(source), sizeCode: size }], 1500, measure).paras[0]!
            for (const sign of signs) {
                const actual = box('Q' + sign + 'Q')
                expect(actual.lineBoxes[0]).toEqual(box(text).lineBoxes[0])
                expect(actual.lineBoxes[0]!.baseline).toBe(4 + Math.floor(ascent * metrics.emInk * 64) / 64)
                if (face === 'Arabic') expect(actual.direction).toBe('ltr')
                else expect([...scriptFontSpans([span(sign)], metrics)][0]!.scriptFace).toBe(face)
            }
        }
    }
})

test('wrapped lines use every selected fallback in their own formatted script item', () => {
    const spans = (text: string, italic = false) => ({ text, bold: false, italic })
    const heights = (runs: ReturnType<typeof spans>[]) => layoutText([{ style: 1, spans: runs }], 48)
        .paras[0]!.lineBoxes.map(line => line.baseline - line.top)
    // Primary ascent and the localized Japanese symbol's ascent at body size,
    // with the same four-unit document inset on each native line.
    const primary = 33.59375
    const japanese = 41.109375
    expect(heights([spans('Q⋯Q')])).toEqual([japanese, japanese, japanese])
    expect(heights([spans('Q', true), spans('⋯'), spans('Q', true)])).toEqual([primary, japanese, primary])
    expect(heights([spans('Q⋯金Q')])).toEqual([japanese, japanese, japanese, primary])
})

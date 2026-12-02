import { describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
    crdtId,
    createRootText,
    encodeStyleExtra,
    insertText,
    linearizeRootText,
    RmDocument,
    setParagraphStyle,
} from '@weft/rm-format'
import { paragraphsToRichText } from './device-text-richtext'
import { buildSvgLines, DeviceTextSvgContent } from './device-text-svg'
import { glyphAdvanceInk, layoutText, metricsFor, nativeTextWeight, scriptFontSpans } from './text-metrics'
import { OPEN_FONT_ADVANCES } from './noto-font-advances'

describe('native imported indentation before editing', () => {
    const authorUuid = 'aaaaaaaa-0000-4000-a000-000000000001'
    const expected = [
        { depth: 1, glyphX: 100, markerX: 72, marker: '◦' },
        { depth: 2, glyphX: 148, markerX: 120, marker: '-' },
        { depth: 3, glyphX: 196, markerX: 168, marker: '•' },
        { depth: 4, glyphX: 244, markerX: 216, marker: '•' },
    ]

    for (const precedingBullet of [false, true]) {
        for (const { depth, glyphX, markerX, marker } of expected) {
            test(`depth ${depth} ${precedingBullet ? 'following a bullet' : 'without a parent bullet'}`, () => {
                const original = RmDocument.empty(authorUuid)
                createRootText(original, { width: 936 })
                const first = insertText(original, null, 'Reference\nTarget', { authorUuid })
                setParagraphStyle(original, crdtId(0, 0), precedingBullet ? 4 : 1, { authorUuid })
                setParagraphStyle(original, crdtId(first.part1, first.part2 + 'Reference'.length), 1, {
                    authorUuid,
                    extra: encodeStyleExtra({ indent: depth }),
                })
                const root = RmDocument.parse(original.serialize()).tree().rootText!
                const paragraphs = linearizeRootText(root)
                expect(paragraphs[1]).toMatchObject({ style: 1, indentLevel: depth })

                const lines = buildSvgLines(paragraphsToRichText(paragraphs), root.width)
                expect(lines).toHaveLength(2)
                const target = lines[1]!
                // Exact native column-local coordinates; the page origin is applied once by the renderer.
                const pageX = root.posX + target.runs[0]!.xs[0]!
                expect(pageX).toBe(root.posX + glyphX)
                expect(target.marker?.x).toBe(markerX)
                expect(target.marker?.text).toBe(marker)
            })
        }
    }
})

test('mixed-direction list text starts at the text indent, clear of its marker', () => {
    const authorUuid = 'aaaaaaaa-0000-4000-a000-000000000001'
    for (const style of [4, 6]) {
        const doc = RmDocument.empty(authorUuid)
        createRootText(doc, { width: 936 })
        insertText(doc, null, 'Left שלום', { authorUuid })
        setParagraphStyle(doc, crdtId(0, 0), style, { authorUuid })
        const root = doc.tree().rootText!
        const [line] = buildSvgLines(paragraphsToRichText(linearizeRootText(root)), root.width)
        expect(line?.direction).toBe('ltr')
        expect(line?.textOriginX).toBe(52)
        expect(line!.startX).toBeLessThan(line!.textOriginX)
    }
})

test('all native heading and body mark combinations use their own measured primary face', () => {
    const fixtures = [
        { size: 0, faces: ['sansRegular32', 'sansBold32', 'sansItalic32', 'sansBoldItalic32'] },
        { size: 1, faces: ['serifSmall64', 'serifSmallBold64', 'serifSmallItalic64', 'serifSmallBoldItalic64'] },
        { size: 2, faces: ['sansMedium36', 'sansExtraBold36', 'sansItalic36', 'sansExtraBoldItalic36'] },
        { size: 3, faces: ['serifSmall46', 'serifSmallBold46', 'serifSmallItalic46', 'serifSmallBoldItalic46'] },
    ]
    const marks = [{}, { bold: true }, { italic: true }, { bold: true, italic: true }]
    for (const { size, faces } of fixtures) {
        const metrics = metricsFor(1, size)
        const weights = size === 2 ? [500, 800, 400, 800] : [400, 700, 400, 700]
        for (const [i, span] of marks.entries()) {
            expect(nativeTextWeight(metrics.emInk, span)).toBe(weights[i]!)
            const profile = OPEN_FONT_ADVANCES[faces[i]!]!
            for (const ch of 'AVATAR To Wa XQé') {
                expect(glyphAdvanceInk(ch, metrics, span)).toBe(profile[ch]! * metrics.emInk)
            }
        }
    }
})

test('ordered markers reset on interruptions and continue in base 26 past z', () => {
    const list = [...Array(28).fill(11), 1, 10, 11, 11, 10, 11, 4, 11, 10]
    const paragraphs = list.map((style, clock) => ({
        style, startId: crdtId(1, clock + 1), spans: [{ text: 'Q', bold: false, italic: false }],
    }))
    const markers = buildSvgLines(paragraphsToRichText(paragraphs), 936).map(line => line.marker)
    expect(markers.slice(25, 28).map(m => m?.text)).toEqual(['z.', 'aa.', 'ab.'])
    expect(markers.slice(28).map(m => m?.text)).toEqual([undefined, '1.', 'a.', 'b.', '2.', 'a.', '•', 'a.', '1.'])
    // i and j have identical advances and different ink bounds.
    expect([markers[8]?.x, markers[9]?.x, markers[26]?.x]).toEqual([70, 68, 42])
})

test('the native fallback chain preserves primary punctuation and Japanese coverage', () => {
    const metrics = metricsFor(1)
    const source = 'Q한글 12, Qไทย 12, Qລາວ 12, Q丆训京か한 Q∑∃⊙Q'
    const runs = [...scriptFontSpans([{ text: source, bold: false, italic: false }], metrics)]
    expect(runs.map(r => r.text).join('')).toBe(source)
    expect(runs.filter(r => r.scriptFace).map(r => [r.text, r.scriptFace])).toEqual([
        ['한글', 'Korean'], ['ไทย', 'ThaiLooped'], ['ລາວ', 'LaoLooped'],
        ['丆训', 'Chinese'], ['한', 'Korean'], ['∃⊙', 'Mono'],
    ])
    const compatibility = [...scriptFontSpans([{ text: '讀麟', bold: false, italic: false }], metrics)]
    expect(compatibility.map(r => r.scriptFace)).toEqual(['Korean'])
    expect(glyphAdvanceInk('한', metrics)).toBe(29.4375)
    expect(glyphAdvanceInk('∃', metrics)).toBe(19.1875)
    expect(glyphAdvanceInk('丆', metricsFor(1, 1))).toBe(63.984375)
})

test('native symbol fallback follows italic style and the paragraph script across formatting', () => {
    const body = metricsFor(1)
    const span = (text: string, italic = false) => ({ text, italic, bold: false })
    expect([...scriptFontSpans([span('←Ⅰ')], body)].map(s => s.scriptFace)).toEqual(['Mono', undefined])
    expect([...scriptFontSpans([span('←Ⅰ', true)], body)].map(s => s.scriptFace)).toEqual(['Garamond'])
    for (const [text, local] of [['⋯', false], ['⋯金', false], ['Q⋯金', true], ['金⋯Q', false], ['⋯Я', true]] as const) {
        const runs = [...scriptFontSpans(Array.from(text, c => span(c)), body)]
        const target = runs.find(s => s.text.includes('⋯'))!
        expect(!!target.japaneseLocalized).toBe(local)
        expect(glyphAdvanceInk('⋯', body, target)).toBe(local ? 2168 / 64 : 32)
    }
    const paragraph = { style: 1, spans: [span('Q⋯Q')] }
    expect(layoutText([paragraph], 89.21875).paras[0]!.lineStarts).toEqual([0])
    expect(layoutText([paragraph], 89.203125).paras[0]!.lineStarts).toEqual([0, 2])
})

test('CJK symbols inherit the regional font and its exact size and weight', () => {
    const body = metricsFor(1)
    const style = { bold: false, italic: false }
    const regions = (text: string) => [...scriptFontSpans([{ text, ...style }], body)]
        .filter(run => run.cjkSymbolFace).map(run => [run.text, run.cjkSymbolFace])
    expect(regions('Q⌘①')).toEqual([['⌘①', 'Japanese']])
    expect(regions('한！Q')).toEqual([['！', 'Korean']])
    expect(regions('あ←金←')).toEqual([['←', 'Japanese']])
    const overlapping = [...scriptFontSpans([{ text: '한←↖︎Q', bold: false, italic: true }], body)]
    expect(overlapping.find(run => run.text.includes('←'))?.cjkSymbolFace).toBe('Korean')
    expect(regions('ㄅ！Q')).toEqual([['ㄅ！', 'Chinese']])
    expect(regions('Q！ㄅ')).toEqual([['！', 'Japanese'], ['ㄅ', 'Chinese']])
    expect(glyphAdvanceInk('✓', body, style)).toBe(1398 / 64)
    expect(glyphAdvanceInk('✓', body, { bold: true })).toBe(1480 / 64)
    expect(glyphAdvanceInk('A⃝', body, style)).toBe(glyphAdvanceInk('A', body, style))
})

test('Unicode hyphens and fractional spaces use their native generic face between primary letters', () => {
    const body = metricsFor(1)
    for (const italic of [false, true]) {
        const spans = [{ text: 'Q‐Q‑Q Q Q', bold: false, italic }]
        const runs = [...scriptFontSpans(spans, body)]
        expect(runs.filter(r => r.family).map(r => [r.text, r.family])).toEqual([
            ['‐', "'Weft Fallback 32'"], ['‑', "'Weft Fallback 32'"],
            [' ', "'Weft Fallback 32'"], [' ', "'Weft Fallback 32'"],
        ])
    }
})

test('Thai and Lao variable glyphs use the native linear outline advances at each weight', () => {
    const heading = metricsFor(1, 2)
    expect(glyphAdvanceInk('ล', heading, { bold: true })).toBe(1414 / 64)
    expect(glyphAdvanceInk('ນ', heading)).toBe(1624 / 64)
    expect(glyphAdvanceInk('ນ', heading, { italic: true })).toBe(1624 / 64)
    expect(glyphAdvanceInk('ล', metricsFor(1), { bold: true })).toBe(1239 / 64)
})

test('SVG missing-glyph components quote the size and weight in their CSS family name', () => {
    const richText = paragraphsToRichText([{
        style: 1, startId: crdtId(1, 1), spans: [{ text: 'A\u{1fae9}Q', bold: false, italic: false }],
    }])
    const markup = renderToStaticMarkup(createElement(DeviceTextSvgContent, { richText, widthInk: 936, layoutGen: 1 }))
    expect(markup).toContain('font-family="&quot;Weft Missing 32 400&quot;"')
})


test('a checkbox stays at its first line top when fallback raises the text baseline', () => {
    const richText = paragraphsToRichText([{
        style: 6, startId: crdtId(1, 1), spans: [{ text: '京京京京京京京京', bold: false, italic: false }],
    }])
    const lines = buildSvgLines(richText, 215.984375)
    expect(lines).toHaveLength(2)
    expect(lines[0]!.y).toBe(41.109375)
    const markup = renderToStaticMarkup(createElement(DeviceTextSvgContent, { richText, widthInk: 215.984375, layoutGen: 0 }))
    const box = markup.match(/<svg x="([^"]+)" y="([^"]+)" width="([^"]+)" height="([^"]+)"/)
    expect(box?.slice(1).map(Number)).toEqual([10.666667, 26 / 3, 80 / 3, 80 / 3])
})

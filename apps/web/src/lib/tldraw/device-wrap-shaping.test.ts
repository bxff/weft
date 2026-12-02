import { beforeAll, expect, test } from 'bun:test'
import { createTerminalReserve } from './device-wrap-reserve'
import { fallbackGlyphReserve } from './native-glyph-bearings'
import { layoutText, metricsFor, penPositions } from './text-metrics'
import { loadWrapShaping, wrapItemGlyphs } from './device-wrap-shaping'

beforeAll(async () => {
    const collection = new URL('../../../static/fonts/weft-shaping/WeftShaping.ttc', import.meta.url)
    await loadWrapShaping(await Bun.file(collection).arrayBuffer())
})

test('maps marks to the first logical glyph after RTL shaping', () => {
    // Independent hb-shape output for Noto Sans Arabic 2.012, with the
    // visual-order result reversed before taking each cluster's first glyph.
    const text = 'ABC مُحَمَّد XYZ'
    expect(Array.from(wrapItemGlyphs(text, 4, 12, 'Arabic', 700, 'Arab', true)!))
        .toEqual([79, 79, 26, 26, 78, 78, 78, 29])
})

test('uses the first shaped Indic glyph even when it is reordered', () => {
    const text = '🦊 क्ति।'
    expect(Array.from(wrapItemGlyphs(text, 3, text.length, 'Fallback', 700, 'Deva', false)!))
        .toEqual([4033, 4033, 4033, 4033, 3900])
})

test('an emoji modifier after a text letter uses the terminal font item for wrapping', () => {
    const metrics = metricsFor(0)
    for (const [index, modifier] of Array.from('🏻🏼🏽🏾🏿').entries()) {
        const source = 'NNN Q' + modifier
        const reserve = createTerminalReserve([{ text: source, bold: false, italic: true }], metrics)
        // Exact public Noto Emoji 2.001 cmap IDs for the five separate
        // modifier glyphs. The Emoji face has no glyph for the preceding Q.
        expect(reserve(0, source.length)).toBe(fallbackGlyphReserve('Emoji', 32, false, true, 492 + index))
    }
})

test('line fit separates a modifier from an ordinary letter while keeping a joined emoji whole', () => {
    const measure = Object.assign(() => 0, { nativeSize: true, emojiFontReady: () => true })
    const metrics = metricsFor(1)
    for (const [prefix, word, split] of [['HH ', 'A🏻', 4], ['HH ', '👍🏽', 3]] as const) {
        const line = prefix + word
        const span = { text: line + ' Z', bold: false, italic: true }
        const available = 8 + penPositions(line, metrics, span, measure).end +
            createTerminalReserve([span], metrics)(0, line.length)
        const wraps = (width: number) => layoutText([{ style: 1, spans: [span] }], width, measure).paras[0]!.lineStarts
        expect(wraps(available)).toEqual([0, line.length + 1])
        expect(wraps(available - 1 / 64)).toEqual([0, split])
    }
})

test('a separate modifier shares extents within its formatted script item', () => {
    const measure = Object.assign(() => 0, { nativeSize: true, emojiFontReady: () => true })
    const spans = (text: string) => [{ text }]
    const boxes = (runs: { text: string; italic?: boolean }[]) => {
        const styled = runs.map(span => ({ bold: false, italic: false, ...span }))
        return layoutText([{ style: 1, spans: styled }], 112, measure).paras[0]!.lineBoxes
            .map(line => line.baseline - line.top)
    }
    const primary = boxes(spans('NNN'))[0]
    const emoji = boxes(spans('👍🏽'))[0]
    expect(emoji).toBeGreaterThan(primary!)
    expect(boxes(spans('NNN QQQ Q🏽 AAA ZZZ'))).toEqual([emoji, emoji, emoji, emoji, emoji])
    expect(boxes([{ text: 'NNN QQQ ' }, { text: 'Q🏽', italic: true }, { text: ' AAA ZZZ' }]))
        .toEqual([primary, emoji, emoji, primary, primary])
    expect(boxes(spans('NNN QQQ 👍🏽 AAA ZZZ'))).toEqual([primary, primary, emoji, primary, primary])
})

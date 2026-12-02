import { beforeAll, expect, test } from 'bun:test'
import { emojiParts, emojiTextFace, EMOJI_FONT, JAPANESE_SYMBOL_FONT } from './device-text-emoji'
import { devicePaintRanges, glyphAdvanceInk, japaneseEditorSpacing, metricsFor, penPositions } from './text-metrics'
import { loadWrapShaping } from './device-wrap-shaping'

beforeAll(async () => {
    const file = new URL('../../../static/fonts/weft-shaping/WeftShaping.ttc', import.meta.url)
    await loadWrapShaping(await Bun.file(file).arrayBuffer())
})

test('the local cmap supplies emoji and resolves shared symbols in the selected presentation', () => {
    for (const text of ['🦊', '🦊︎', '🦊️', '☝', '☀️']) {
        expect(emojiParts(text)).toEqual([{ text, family: EMOJI_FONT, advanceEm: 2600 / 2048 }])
    }
    expect(emojiParts('☀︎')?.[0]?.family).toBe(JAPANESE_SYMBOL_FONT)
    expect(emojiTextFace('▶︎')).toBe('Mono')
    expect(emojiTextFace('ℹ︎')).toBe('Fallback')
    expect(emojiParts('©️')).toBeUndefined()
    expect(emojiParts('🫩')).toBeUndefined()
})

test('source ligatures and selector boundaries determine each native paint advance', () => {
    const widths = (text: string) => emojiParts(text)?.map(part => part.advanceEm)
    const one = 2600 / 2048
    expect(widths('🧑🏿‍🔬')).toEqual([one])
    expect(widths('🐕‍🦺')).toEqual([one])
    expect(widths('🦊‍🐸')).toEqual([one, one])
    expect(emojiParts('Q🏽️')).toEqual([{ text: 'Q' }, { text: '🏽️', family: EMOJI_FONT, advanceEm: one }])
    expect(widths('🏳‍🌈')).toEqual([one])
    expect(widths('🏳️‍🌈')).toEqual([one, one])
    expect(widths('👩‍❤️‍💋‍👨')).toEqual([one, one, one, one])
})

test('the XL heading uses its selected Japanese or italic symbol face at the native grid', () => {
    const metrics = metricsFor(1, 1)
    const measure = Object.assign(() => 0, { emojiFontReady: () => true, japaneseFontReady: () => true })
    for (const [bold, italic, arrow] of [
        [false, false, 4095], [true, false, 4095], [false, true, 4784], [true, true, 4653],
    ] as const) {
        const marks = { bold, italic }
        for (const text of ['↖', '↖︎']) expect(glyphAdvanceInk(text, metrics, marks, measure) * 64).toBe(arrow)
        for (const text of ['♥︎', '⚽︎']) expect(glyphAdvanceInk(text, metrics, marks, measure) * 64).toBe(4095)
    }
})

test('italic symbol fallback preserves lone indicator text and shaped emoji ligatures', () => {
    for (const base of ['↔', '↘', '▶', '♾']) {
        expect(emojiTextFace(base, true)).toBe('Garamond')
        expect(emojiTextFace(base + '︎', true)).toBe('Garamond')
        expect(emojiParts(base + '️', true)?.[0]?.family).toBe(EMOJI_FONT)
    }
    expect(emojiTextFace('☝︎', true)).toBe('Garamond')
    expect(emojiTextFace('ℹ︎', true)).toBe('Fallback')
    expect(emojiTextFace('🇦️', true)).toBe('Garamond')
    for (const sequence of ['🇺🇳', '👍🏽']) {
        expect(emojiParts(sequence, true)).toEqual([{ text: sequence, family: EMOJI_FONT, advanceEm: 2600 / 2048 }])
    }
})

test('primary text presentation retains both surrounding kerning pairs', () => {
    const metrics = metricsFor(1)
    for (const bold of [false, true]) {
        const span = { bold, italic: true }
        const plain = penPositions('Q*Q', metrics, span)
        expect(penPositions('Q*︎Q', metrics, span).xs).toEqual(plain.xs)
        const [projected] = [...devicePaintRanges('Q*︎Q', metrics, span)]
        expect(projected!.kernBeforeInk).toBe(plain.xs[1]! - glyphAdvanceInk('Q', metrics, span))
        expect(projected!.kernAfterInk).toBe(plain.xs[2]! - plain.xs[1]! - glyphAdvanceInk('*', metrics, span))
        expect(penPositions('Q*️Q', metrics, span).xs).not.toEqual(plain.xs)
    }
})

test('Japanese editor spacing follows the selected face for shared emoji scalars', () => {
    const span = { text: '日🉐🉑🉐︎🉑️日', bold: false, italic: false }
    const xl = metricsFor(1, 1)
    const adjustment = -1 / 64
    expect(japaneseEditorSpacing([span], xl)).toEqual([
        { from: 0, to: 1, spacingInk: adjustment },
        { from: 11, to: 12, spacingInk: adjustment },
    ])
    expect(japaneseEditorSpacing([span], metricsFor(1), false)).toEqual([
        { from: 0, to: 1, spacingInk: 0, widthInk: 32 },
        { from: 11, to: 12, spacingInk: 0, widthInk: 32 },
    ])
})

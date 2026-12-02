import { beforeAll, expect, test } from 'bun:test'
import { emojiParts, emojiTextFace, EMOJI_FONT, JAPANESE_SYMBOL_FONT } from './device-text-emoji'
import { glyphAdvanceInk, metricsFor } from './text-metrics'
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

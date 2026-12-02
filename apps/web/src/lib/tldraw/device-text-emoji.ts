import { garamondGlyph } from './device-script-fallbacks'
import { shapeEmojiPaint, wrapFaceHasGlyph, wrapShapingReady } from './device-wrap-shaping'

/** Presentation for the reMarkable text and open Noto font cascade. */
export const EMOJI_FONT = 'RM Noto Emoji'
export const JAPANESE_SYMBOL_FONT = 'RM Noto Japanese Symbols'

type EmojiFont = typeof EMOJI_FONT | typeof JAPANESE_SYMBOL_FONT
export interface EmojiPart {
    text: string
    family?: EmojiFont
    /** Unscaled hmtx advance divided by unitsPerEm in the open face. */
    advanceEm?: number
    inheritWeight?: boolean
    disableKerning?: boolean
}

function subdivisionFlag(code: string): string {
    return '🏴' + Array.from(code, letter => String.fromCodePoint(0xe0000 + letter.charCodeAt(0))).join('') + '\u{e007f}'
}

const singleGlyphEmoji = new Set([
    '☺', '😀', '🚀', '❤️', '👍🏽', '👩‍💻', '🇮🇳', '👍🏻', '👍🏿', '👨‍👩‍👧‍👦',
    '☺︎', '☺️', '✈︎', '✈️', '🏴', '◽', '◾', '◽️', '◾️', '⚽', '⚽️', '♟', '♟︎', '♟️', '🏳️', '⚧️', '☠️', '🌈', '🏴‍☠️', '🇺🇳',
    subdivisionFlag('gbeng'), subdivisionFlag('gbsct'), subdivisionFlag('gbwls'),
    '🦩', '🪿', '🩷', '🫠', '🫂', '👨🏻‍🚀', '👩🏽‍⚕️',
])
const splitEmoji = new Map([
    ['🏳️‍🌈', ['🏳️', '🌈']],
    ['🏳️‍⚧️', ['🏳️', '⚧️']],
    ['👁️‍🗨️', ['👁️', '🗨️']],
])
const emojiAdvanceEm = 2600 / 2048

function openEmoji(text: string): EmojiPart {
    return { text, family: EMOJI_FONT, advanceEm: emojiAdvanceEm }
}

export function unqualifiedKeycapBase(text: string): string | undefined {
    if (/^[0-9#*]\u20e3$/.test(text)) return text[0]
}

// Every native primary face covers these characters. An explicit emoji
// selector still selects the primary glyph from this set.
const primaryPresentation = new Set(' #*0123456789©®™▪▫')
type Presentation = 'Emoji' | 'Japanese' | 'Fallback' | 'Mono' | 'Garamond'

function scalarPresentation(text: string, italic: boolean): Presentation | undefined {
    const match = /^([\p{Emoji}\p{Private_Use}])([\ufe0e\ufe0f]?)$/u.exec(text)
    if (!match || primaryPresentation.has(match[1]!)) return
    const base = match[1]!
    const cp = base.codePointAt(0)!
    if (!wrapFaceHasGlyph('Emoji', cp)) return
    const selector = match[2]
    const matchingItalic = italic && garamondGlyph(base, true)
    // Qt itemizes a lone regional indicator as text, even with a selector.
    // Pairs enter the emoji shaper below and retain their flag ligatures.
    if (matchingItalic && /\p{Regional_Indicator}/u.test(base)) return 'Garamond'
    if (selector === '\ufe0f' || !selector && /[\p{Emoji_Presentation}\p{Emoji_Modifier_Base}]/u.test(base)) return 'Emoji'
    if (wrapFaceHasGlyph('Fallback', cp)) return 'Fallback'
    if (matchingItalic) return 'Garamond'
    for (const family of ['Mono', 'Japanese'] as const) {
        if (wrapFaceHasGlyph(family, cp)) return family
    }
    return 'Emoji'
}

export function emojiTextFace(text: string, italic = false): 'Fallback' | 'Mono' | 'Garamond' | undefined {
    const face = scalarPresentation(text, italic)
    if (face === 'Fallback' || face === 'Mono' || face === 'Garamond') return face
}

// Unicode grapheme segmentation attaches a modifier even to a letter that
// has no emoji glyph. Qt keeps the letter in its font and paints each
// following modifier separately in Noto Emoji.
function modifierAfterText(text: string) {
    const match = /^(.+?)((?:\p{Emoji_Modifier}[\ufe0e\ufe0f]?)+)$/u.exec(text)
    if (!match) return
    const base = match[1]!
    const first = String.fromCodePoint(base.codePointAt(0)!)
    if (!primaryPresentation.has(first) && wrapFaceHasGlyph('Emoji', first.codePointAt(0)!)) return
    return { base, modifiers: match[2]!.match(/\p{Emoji_Modifier}[\ufe0e\ufe0f]?/gu)! }
}

export function emojiKerningBase(text: string): string | undefined {
    return unqualifiedKeycapBase(text) ?? (wrapShapingReady() ? modifierAfterText(text)?.base : undefined)
}

function sourcedParts(text: string, italic: boolean): EmojiPart[] | undefined {
    const combined = modifierAfterText(text)
    if (combined) return [{ text: combined.base }, ...combined.modifiers.map(openEmoji)]
    const scalar = scalarPresentation(text, italic)
    if (scalar === 'Emoji') return [openEmoji(text)]
    if (scalar === 'Japanese') return [{ text, family: JAPANESE_SYMBOL_FONT, advanceEm: 1, inheritWeight: true }]
    if (scalar || !/[\u200d\p{Emoji_Modifier}\p{Regional_Indicator}\u{e007f}]/u.test(text)) return
    // The selector belongs to a separate native font item. A joiner after
    // it cannot ligate the two sides (e.g. the qualified rainbow flag).
    const parts: EmojiPart[] = []
    for (const item of text.split(/(?<=[\ufe0e\ufe0f])\u200d/u)) {
        const scalars = Array.from(item)
        if (!scalars.every(ch => /[\ufe0e\ufe0f]/u.test(ch) || wrapFaceHasGlyph('Emoji', ch.codePointAt(0)!))) return
        const shaped = shapeEmojiPaint(item)
        if (!shaped?.length) return
        parts.push(...shaped.map((part): EmojiPart => ({ ...part, family: EMOJI_FONT })))
    }
    return parts
}

/** Source offset of the final contiguous paint face inside a grapheme.
 * Adjacent glyphs in one font retain their full shaping context. A primary
 * base and an emoji mark can instead be separate native font items. */
export function terminalEmojiFontOffset(text: string, parts: readonly EmojiPart[]): number {
    const terminal = parts.at(-1)?.family
    if (!terminal) return 0
    let first = parts.length - 1
    while (first > 0 && parts[first - 1]!.family === terminal) first--
    if (!first) return 0

    // An intervening selector can be omitted by the paint run. Find its
    // source extent after the preceding parts to preserve UTF-16 offsets.
    let offset = 0
    for (let i = 0; i <= first; i++) {
        const part = parts[i]!.text
        const at = text.indexOf(part, offset)
        if (at < 0) return 0
        if (i === first) return at
        offset = at + part.length
    }
    return 0
}

export function emojiParts(text: string, italic = false): EmojiPart[] | undefined {
    if (text === '♥︎' || text === '⚽︎') return [{ text, family: JAPANESE_SYMBOL_FONT, advanceEm: 1, inheritWeight: true }]
    // Stock takes the keycap base from the styled text face and the combining
    // mark from emoji. The editor keeps the whole authored grapheme.
    const keycap = /^([0-9#*])(\ufe0f)?\u20e3$/.exec(text)
    if (keycap) {
        // The selector breaks the native kerning pair. The emitted SVG base
        // omits the selector, so preserve that boundary in shaped text.
        return [{ text: keycap[1]!, disableKerning: keycap[2] !== undefined }, openEmoji('\u20e3')]
    }
    if (wrapShapingReady()) return sourcedParts(text, italic)
    const parts = splitEmoji.get(text)
    if (parts) return parts.map(openEmoji)
    if (singleGlyphEmoji.has(text)) return [openEmoji(text)]
}

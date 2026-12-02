import type { TextParagraph } from '@weft/rm-format'
import type { MissingGlyph } from './device-text-missing-glyph'
import bidiFactory from 'bidi-js'
import { emojiParts, EMOJI_FONT, terminalEmojiFontOffset } from './device-text-emoji'
import { OPEN_FONT_ADVANCES, OPEN_FONT_LIGATURES } from './noto-font-advances'
import { bidiSource, hasArabicNumberMark, hasJapaneseAdvance, measuredPaintUnits, scriptFontSpans, spanFontKey, type MeasureFn, type StyleMetrics } from './text-metrics'
import { minimumRightBearingMagnitude, primaryGlyphReserve, fallbackGlyphReserve, garamondGlyphReserve } from './native-glyph-bearings'
import { wrapFaceHasGlyph, wrapItemGlyphs, type WrapFamily } from './device-wrap-shaping'

type TextSpan = TextParagraph['spans'][number]

const bidi = bidiFactory()
const scripts: [RegExp, string][] = [
    [/\p{Script=Arabic}/u, 'Arab'], [/\p{Script=Hebrew}/u, 'Hebr'],
    [/\p{Script=Devanagari}/u, 'Deva'], [/\p{Script=Thai}/u, 'Thai'],
    [/\p{Script=Lao}/u, 'Laoo'], [/\p{Script=Han}/u, 'Hani'],
    [/\p{Script=Hiragana}/u, 'Hira'], [/\p{Script=Katakana}/u, 'Kana'],
    [/\p{Script=Hangul}/u, 'Hang'], [/\p{Script=Greek}/u, 'Grek'],
    [/\p{Script=Cyrillic}/u, 'Cyrl'], [/\p{Script=Latin}/u, 'Latn'],
]

type PaintSpan = TextSpan & { missingMark?: MissingGlyph; family?: string; scriptFace?: WrapFamily | 'Garamond' }
type Item = { start: number; end: number; span: PaintSpan; font: string }
type Cluster = {
    start: number
    end: number
    unit: string
    primary?: string
    family?: WrapFamily
    script: string
    rtl: boolean
    weight: number
    run?: { start: number; end: number; glyphs?: Uint16Array }
}

function sourceFamily(family?: string): WrapFamily | undefined {
    if (!family) return
    const name = /^'Weft (.+) \d+'$/.exec(family)?.[1]
    const symbol = /^(Japanese|Korean|Chinese) Symbols(?: Light)?$/.exec(name ?? '')
    if (symbol) return symbol[1] as WrapFamily
    if (name === 'Japanese Localized') return 'Japanese'
    if (name === 'Indic') return 'Fallback'
    if (name === 'Indic secondary') return 'Devanagari'
    return name as WrapFamily | undefined
}

function defaultFamily(text: string, script: string): WrapFamily | undefined {
    const cp = text.codePointAt(0)!
    if (wrapFaceHasGlyph('Fallback', cp)) return 'Fallback'
    if ((script === 'Arab' || hasArabicNumberMark(text)) && wrapFaceHasGlyph('Arabic', cp)) return 'Arabic'
    if (script === 'Hebr' && wrapFaceHasGlyph('Hebrew', cp)) return 'Hebrew'
    if (script === 'Deva' && wrapFaceHasGlyph('Devanagari', cp)) return 'Devanagari'
    if (hasJapaneseAdvance(String.fromCodePoint(cp)) && wrapFaceHasGlyph('Japanese', cp)) return 'Japanese'
    if (wrapFaceHasGlyph('Emoji', cp)) return 'Emoji'
}

function clusterPlan(item: Item, metrics: StyleMetrics, levels: Uint8Array) {
    const { span, font } = item
    const em = metrics.emInk
    const explicit = sourceFamily(span.family)
    const primary = OPEN_FONT_ADVANCES[font]
    const ligatures = OPEN_FONT_LIGATURES[font]
    const weight = span.bold ? em === 36 ? 800 : 700
        : em === 36 ? 500 : em === 64 && (span.italic || span.family?.startsWith("'Weft Indic")) ? 300 : 400
    const clusters: Cluster[] = []
    let at = item.start
    let script = span.family?.startsWith("'Weft Japanese Localized") ? 'Latn' : explicit === 'Arabic' ? 'Arab' : explicit === 'Hebrew' ? 'Hebr'
        : span.family?.startsWith("'Weft Indic") || explicit === 'Devanagari' ? 'Deva' : 'Zyyy'
    for (const { segment: unit, glyph } of measuredPaintUnits(span.text, metrics, span)) {
        const start = at
        at += unit.length
        const detected = scripts.find(([pattern]) => pattern.test(unit))?.[1]
        if (detected) script = detected
        const parts = emojiParts(unit, span.italic)
        const emoji = parts?.at(-1)
        const normalized = unit.replace(/[\ufe0e\ufe0f]$/u, '').normalize('NFC')
        let primaryUnit: string | undefined
        let family = explicit
        if (!family && emoji?.family) family = emoji.family === EMOJI_FONT ? 'Emoji' : 'Japanese'
        if (!family && primary?.[glyph] !== undefined) primaryUnit = glyph
        if (!family && !primaryUnit && (primary?.[normalized] !== undefined || ligatures?.[unit])) primaryUnit = normalized
        if (!family && !primaryUnit) family = defaultFamily(normalized, script)
        const rtl = !!(levels[start]! % 2)
        const last = clusters.at(-1)
        const cluster: Cluster = { start, end: at, unit, primary: primaryUnit, family, script, rtl, weight }
        if (family) {
            const from = start + (parts ? terminalEmojiFontOffset(unit, parts) : 0)
            if (from === start && last?.run && last.family === family && last.script === script && last.rtl === rtl) {
                last.run.end = at
                cluster.run = last.run
            } else {
                cluster.run = { start: from, end: at }
            }
        }
        clusters.push(cluster)
    }
    return clusters
}

/** Qt reserves space for the negative right bearing of the first glyph in
 * the terminal logical cluster. This affects line fit but never advances a pen. */
export function createTerminalReserve(spans: readonly TextSpan[], metrics: StyleMetrics, _measure?: MeasureFn) {
    const text = spans.map(span => span.text).join('')
    let cursor = 0
    let levels: Uint8Array | undefined
    const items: Item[] = Array.from(scriptFontSpans(spans, metrics), span => {
        const start = cursor
        cursor += span.text.length
        return { start, end: cursor, span, font: spanFontKey(metrics, span) }
    })
    const plans = new Map<Item, Cluster[]>()
    return (start: number, end: number, hyphen = false, remainingInk = 0): number => {
        if (end <= start && !hyphen) return 0
        const item = containing(items, end)
        if (!item || remainingInk >= minimumRightBearingMagnitude(item.font)) return 0
        if (hyphen) return primaryGlyphReserve(item.font, '-')
        if (item.span.missingMark) return primaryGlyphReserve(item.font, '.notdef')
        if (item.span.scriptFace === 'Garamond') {
            return garamondGlyphReserve(item.font, text[end - 1]!)
        }
        let plan = plans.get(item)
        if (!plan) {
            levels ??= hasArabicNumberMark(text) || /[\p{Script=Arabic}\p{Script=Hebrew}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(text)
                ? bidi.getEmbeddingLevels(bidiSource(text)).levels : new Uint8Array(text.length)
            plan = clusterPlan(item, metrics, levels)
            plans.set(item, plan)
        }
        const cluster = containing(plan, end)
        if (!cluster) return 0
        if (cluster.primary) {
            const whole = cluster.start >= start && cluster.end === end
            const unit = whole ? cluster.primary : text.slice(Math.max(cluster.start, start), end).normalize('NFC')
            return primaryGlyphReserve(item.font, unit)
        }
        if (!cluster.family || !cluster.run) return 0
        const { run, family, weight, script, rtl } = cluster
        run.glyphs ??= wrapItemGlyphs(text, run.start, run.end, family, weight, script, rtl)
        if (!run.glyphs) return 0
        const gid = run.glyphs[end - run.start - 1]!
        return fallbackGlyphReserve(family, metrics.emInk, !!item.span.bold, !!item.span.italic, gid, weight)
    }
}

function containing<T extends { end: number }>(ranges: readonly T[], end: number) {
    let low = 0
    let high = ranges.length
    while (low < high) {
        const mid = (low + high) >>> 1
        if (ranges[mid]!.end < end) low = mid + 1
        else high = mid
    }
    return ranges[low]
}

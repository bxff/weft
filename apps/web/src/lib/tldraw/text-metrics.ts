/** Shared layout for typed text, its hit boxes, and anchored ink. */

import { textFontItems } from './device-text-items'
import { createTerminalReserve } from './device-wrap-reserve'
import { INHERITED_GROUPS } from './open-inherited-widths'
import { DEVANAGARI_GROUPS } from './open-devanagari-widths'
import { DEVICE_SCRIPT_EXTENTS, deviceScriptGlyph, garamondGlyph, type DeviceScriptFace } from './device-script-fallbacks'
import { FALLBACK_GROUPS } from './open-fallback-widths'
import bidiFactory from 'bidi-js'
import { Rules as LineBreakRules } from '@cto.af/linebreak'
import type { TextParagraph } from '@weft/rm-format'
import { hasNativeGlyph, missingGlyph, type MissingGlyph, REQUIRES_STOCK_SHAPING, SCRIPT_BOX_FONT } from './device-text-missing-glyph'
import { EMOJI_FONT, JAPANESE_SYMBOL_FONT, emojiParts, emojiTextFace, emojiKerningBase, unqualifiedKeycapBase, type EmojiPart } from './device-text-emoji'
import { RM_SCALE } from '@weft/rm-ink'
import cjkData from './open-cjk-symbol-widths.json'
import localizedJapaneseTicks from './japanese-localized-advances.json'
import { JAPANESE_ADVANCE_GROUPS, OPEN_FONT_ADVANCES, OPEN_FONT_KERNING, OPEN_FONT_LIGATURES, OPEN_SCRIPT_EXTENTS } from './noto-font-advances'

/** body paragraph baseline->baseline step. */
export const PARA_STRIDE_INK = 69.546875
/** body line stride within a wrapped paragraph. */
export const BODY_LINE_STRIDE_INK = 45.546875
/** legacy CSS margin: paraStep - lineStride. */
export const BODY_MARGIN_TOP_INK = PARA_STRIDE_INK - BODY_LINE_STRIDE_INK // 24

/** device text-frame left pad: plain lines start at posX + 4. */
export const DEVICE_TEXT_LEFT_MARGIN_INK = 4
/** right pad, symmetric. */
export const DEVICE_TEXT_RIGHT_MARGIN_INK = 4

function deviceFontFamily(size: number, serif = false): string {
    const primary = serif ? "'RM Noto Serif'" : "'RM Noto Sans'"
    return `'Weft Text ${size}', 'Weft Fallback ${size}', 'Weft Devanagari ${size}', 'Weft Arabic ${size}', 'Weft Hebrew ${size}', 'RM Noto Japanese', 'RM Noto Emoji', ${primary}, ${serif ? 'serif' : 'sans-serif'}`
}
export const BODY_FAMILY = deviceFontFamily(32)
const MEDIUM_FAMILY = deviceFontFamily(36)
const LARGE_FAMILY = deviceFontFamily(46, true)
const SERIF_FAMILY = deviceFontFamily(64, true)
export const SCRIPT_FONT_PRELOADS = [
    { font: "16px 'RM Noto Emoji'", text: '😀' },
    { font: "16px 'RM Noto Japanese Symbols'", text: '♥︎' },
    { font: "16px 'Weft Arabic 32'", text: 'سلام' },
    { font: "16px 'Weft Hebrew 32'", text: 'שלום' },
]
export const TEXT_FONT_PRELOADS = [
    ...[32, 36, 46, 64].flatMap(size => {
        const family = `16px 'Weft Text ${size}'`
        const regular = nativeTextWeight(size, {})
        const bold = nativeTextWeight(size, { bold: true })
        return [`${regular} ${family}`, `${bold} ${family}`, `italic 400 ${family}`, `italic ${bold} ${family}`]
    }),
    "10px 'RM Noto Sans'", "700 10px 'RM Noto Sans'", "italic 10px 'RM Noto Sans'",
    "16px 'RM Noto Serif'", "700 16px 'RM Noto Serif'",
]

/** body em 32 ink: the device's Qt pixelSize. */
export const BODY_EM_INK = 32
export const BODY_PX = BODY_EM_INK * RM_SCALE

/** markers draw this far (ink) below the text baseline. */
export const MARKER_BASELINE_DROP_INK = 0.40625

const DOCUMENT_MARGIN_INK = 4
const toFixedInk = (value: number) => Math.floor(value * 64) / 64

// Both native primary families use ascent/descent of 925/255 per 1000 em.
// Qt truncates each extent to its 26.6 grid before rounding line height.
const PRIMARY_ASCENT_EM = 925 / 1000
const PRIMARY_DESCENT_EM = 255 / 1000

function firstBaseline(emInk: number): number {
    return DOCUMENT_MARGIN_INK + toFixedInk(PRIMARY_ASCENT_EM * emInk)
}

export interface StyleMetrics {
    /** canvas font string (fallback measurement for uncovered glyphs). */
    font: string
    css: {
        fontFamily: string
        fontSizePx: number
        fontWeight?: number
        textDecoration?: string
    }
    /** em in ink units (the device's Qt pixelSize). */
    emInk: number
    /** Table key for advances from the supplied open font. */
    fontKey: string
    /** wrapped-line stride within the paragraph, ink units. */
    lineStrideInk: number
    /** first-line baseline offset from the line-box top. */
    baselineInk: number
    /** text indent (hanging), ink units from posX. 0 = pad applies. */
    indentInk: number
    /** list/checkbox marker and its x position, ink units from posX. */
    marker?: { glyph: string; xInk: number }
    /** legacy CSS margin (paraStep(self,self) - lineStride). */
    marginTopInk: number
    /** struck through (checked items). */
    strike?: boolean
    /** vector checkbox (device draws it as paths, not a glyph). */
    checkbox?: { xInk: number; checked: boolean }
}

const BODY: StyleMetrics = {
    font: `${BODY_PX}px ${BODY_FAMILY}`,
    css: { fontFamily: BODY_FAMILY, fontSizePx: BODY_PX },
    emInk: 32,
    fontKey: 'sansRegular',
    lineStrideInk: BODY_LINE_STRIDE_INK,
    baselineInk: firstBaseline(32),
    indentInk: 0,
    marginTopInk: BODY_MARGIN_TOP_INK,
}
const HEADING: StyleMetrics = {
    ...BODY,
    font: `${64 * RM_SCALE}px ${SERIF_FAMILY}`,
    css: { fontFamily: SERIF_FAMILY, fontSizePx: 64 * RM_SCALE },
    emInk: 64,
    fontKey: 'serifSmall',
    lineStrideInk: 76,
    baselineInk: firstBaseline(64),
    marginTopInk: 164 - 76,
}
const BOLD_PARA: StyleMetrics = {
    ...BODY,
    font: `500 ${36 * RM_SCALE}px ${MEDIUM_FAMILY}`,
    css: { fontFamily: MEDIUM_FAMILY, fontSizePx: 36 * RM_SCALE, fontWeight: 500 },
    emInk: 36,
    fontKey: 'sansMedium',
    lineStrideInk: 43,
    baselineInk: firstBaseline(36),
    marginTopInk: 83 - 43,
}

/** legacy size property (style-entry property 2): 1 XL serif (= HEADING),
 *  2 medium bold sans (= BOLD_PARA), 3 large serif @46. */
const SIZE3: StyleMetrics = {
    ...HEADING,
    font: `${46 * RM_SCALE}px ${LARGE_FAMILY}`,
    css: { fontFamily: LARGE_FAMILY, fontSizePx: 46 * RM_SCALE },
    emInk: 46,
    lineStrideInk: 55,
    baselineInk: firstBaseline(46),
    marginTopInk: 111 - 55,
}

/** Stock's first two nested bullet levels use a hollow bullet and a dash. */
export function nativeBulletGlyph(depth: number): string {
    return depth === 1 ? '◦' : depth === 2 ? '-' : '•'
}

/** A plain paragraph with native style extra 3 is rendered as a bullet at that depth.
 * Depth k places its text at 52 + 48k and its marker at 24 + 48k. */
export function indentMetrics(level: number): StyleMetrics {
    const k = Math.max(1, level)
    return {
        ...BODY,
        indentInk: 52 + 48 * k,
        marker: { glyph: nativeBulletGlyph(k), xInk: 24 + 48 * k },
    }
}

export function metricsFor(style: number, sizeCode?: number, indentLevel?: number): StyleMetrics {
    if (sizeCode === 1) return HEADING
    if (sizeCode === 2) return BOLD_PARA
    if (sizeCode === 3) return SIZE3
    if (indentLevel && indentLevel >= 1 && (style === 0 || style === 1)) {
        return indentMetrics(indentLevel)
    }
    switch (style) {
        case 2:
            return HEADING
        case 3:
            return BOLD_PARA
        case 4:
            return { ...BODY, indentInk: 52, marker: { glyph: '•', xInk: 24 } }
        case 5:
            return { ...BODY, indentInk: 100, marker: { glyph: '◦', xInk: 72 } }
        case 6:
            return { ...BODY, indentInk: 52, checkbox: { xInk: 10.666667, checked: false } }
        case 7:
            return {
                ...BODY,
                indentInk: 52,
                checkbox: { xInk: 10.666667, checked: true },
                strike: true,
            }
        case 8:
            return { ...BODY, indentInk: 100, checkbox: { xInk: 58.666667, checked: false } }
        case 9:
            return {
                ...BODY,
                indentInk: 100,
                checkbox: { xInk: 58.666667, checked: true },
                strike: true,
            }
        case 10:
            return { ...BODY, indentInk: 52, marker: { glyph: '#', xInk: 24 } }
        case 11:
            return { ...BODY, indentInk: 100, marker: { glyph: '#', xInk: 72 } }
        default:
            return BODY
    }
}

type TextDirection = 'ltr' | 'rtl'
export type MeasureFn = {
    (text: string, font: string, direction?: TextDirection): number
    /** Browser canvas can shape directly at the native ink pixel size. */
    nativeSize?: boolean
    supportsShaping?: () => boolean
    japaneseFontReady?: () => boolean
    emojiFontReady?: (family: NonNullable<EmojiPart['family']>) => boolean
}

/** canvas measureText fallback for glyphs outside the device tables. */
export function canvasMeasure(): MeasureFn {
    let context: CanvasRenderingContext2D | null | undefined
    const getContext = () => {
        // Create the canvas only when measuring text outside the tables.
        if (context === undefined) {
            context = typeof document === 'undefined' ? null : document.createElement('canvas').getContext('2d')
            if (context) context.textRendering = 'geometricPrecision'
        }
        return context
    }
    let japaneseReady: boolean | undefined
    const emojiReadiness = new Map<string, boolean>()
    const measure: MeasureFn = (text, font, direction) => {
        const ctx = getContext()
        if (!ctx) return 0.55 * Number(font.match(/([\d.]+)px/)?.[1] ?? BODY_PX)
        ctx.font = font
        ctx.direction = direction ?? 'ltr'
        return ctx.measureText(text).width
    }
    measure.japaneseFontReady = () => japaneseReady ??= !getContext() ||
        (document.fonts?.check("16px 'RM Noto Japanese'", '日') ?? false)
    if (typeof document !== 'undefined' && document.fonts) measure.emojiFontReady = (family) => {
        const cached = emojiReadiness.get(family)
        if (cached !== undefined) return cached
        const sample = family === EMOJI_FONT ? '😀' : '♥︎'
        const ready = Boolean(getContext() && document.fonts?.check("16px '" + family + "'", sample))
        emojiReadiness.set(family, ready)
        return ready
    }
    measure.nativeSize = true
    measure.supportsShaping = () => getContext() !== null
    return measure
}

export const INK_PER_PX = 1 / RM_SCALE

type CjkRegion = 'Japanese' | 'Korean' | 'Chinese'

export interface SpanStyle {
    missingMark?: MissingGlyph
    cjkSymbolFace?: CjkRegion
    japaneseLocalized?: boolean
    bold?: boolean
    italic?: boolean
}

/** Medium headings use medium for plain text, regular for italic, and extra bold for strong. */
export function nativeTextWeight(emInk: number, span?: SpanStyle): number {
    if (span?.bold) return emInk === 36 ? 800 : 700
    return emInk === 36 && !span?.italic ? 500 : 400
}

export function spanFontKey(m: StyleMetrics, span?: SpanStyle): string {
    if (!span?.bold && !span?.italic) return m.fontKey + m.emInk
    const serif = m.fontKey === 'serifSmall'
    const boldKey = serif ? 'serifSmallBold' : m.emInk === 36 ? 'sansExtraBold' : 'sansBold'
    const key = span.bold ? boldKey : serif ? 'serifSmall' : 'sans'
    return key + (span.italic ? 'Italic' : '') + m.emInk
}

function openLigatures(font: string): Record<string, string> | undefined {
    return OPEN_FONT_LIGATURES[font === 'sansMedium' ? 'sansRegular' : font]
}

// The native font engine selects the primary by cmap, then tries upright
// Noto Sans. The open face supplies the metrics for its entire repertoire.
function fallbackWidths(groups: typeof FALLBACK_GROUPS) {
    const result = new Map<string, readonly number[]>()
    for (const [light, regular, medium, bold, extraBold, characters] of groups) {
        const widths = [light, regular, medium, bold, extraBold]
        for (const ch of characters) result.set(ch, widths)
    }
    return result
}
const openFallbackWidths = fallbackWidths(FALLBACK_GROUPS)
const devanagariWidths = fallbackWidths(DEVANAGARI_GROUPS)
const inheritedWidths = fallbackWidths(INHERITED_GROUPS)
const weightIndex = { 300: 0, 400: 1, 500: 2, 700: 3, 800: 4 } as const

function fallbackWeight(m: StyleMetrics, span?: SpanStyle) {
    if (span?.bold) return m.emInk === 36 ? 800 : 700
    if (m.emInk === 36) return 500
    return m.emInk === 64 && span?.italic ? 300 : 400
}

// FreeType scales the design width in 16.16, then truncates to 26.6.
function nativeAdvanceInk(units: number, upm: number, emInk: number): number {
    const scale = Math.floor((emInk * 64 * 65536 + upm / 2) / upm)
    return Math.floor((units * scale + 32) / 65536) / 64
}

function openFallbackInk(ch: string, m: StyleMetrics, span?: SpanStyle, inherited = false) {
    const widths = (inherited ? inheritedWidths.get(ch) : undefined) ?? openFallbackWidths.get(ch) ?? devanagariWidths.get(ch) ?? deviceScriptGlyph(ch, span?.italic)?.widths
    if (!widths) return undefined
    const weight = fallbackWeight(m, span)
    const units = widths[weightIndex[weight]]!
    return nativeAdvanceInk(units, 1000, m.emInk)
}

const japaneseAdvances = new Map<string, { designEm: number; ink: Record<number, number> }>()
for (const [designEm, ink, characters] of JAPANESE_ADVANCE_GROUPS) {
    const advances = { designEm, ink }
    for (const char of characters) japaneseAdvances.set(char, advances)
}

const jpLocalized: Record<number, Record<number, Record<string, number>>> = localizedJapaneseTicks
const localizedScalars = new Set(Object.keys(localizedJapaneseTicks[32][400]))
const defaultCjkSymbols = new Set(cjkData.default)
const cjkEmojiSymbols = new Set(cjkData.emoji)
const cjkWidthKeys = new Map(cjkData.keys.map((key, i) => [key, i]))
const cjkWidths = new Map<string, number[]>()
for (const [widths, chars] of cjkData.groups as [number[], string][]) {
    for (const ch of chars) cjkWidths.set(ch, widths)
}
function cjkSymbolWidth(ch: string, m: StyleMetrics, span?: SpanStyle) {
    const row = cjkWidths.get(ch)
    if (!row) return
    const i = cjkWidthKeys.get(m.emInk + '/' + fallbackWeight(m, span))
    return i === undefined ? undefined : row[i]! / 64
}
const neutralScript = /[\p{Script=Common}\p{Script=Inherited}\p{Script=Unknown}]/u
const localizedScript = /[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}]/u
function cjkRegion(ch: string): CjkRegion {
    if (/\p{Script=Hangul}/u.test(ch)) return 'Korean'
    if (/\p{Script=Bopomofo}/u.test(ch)) return 'Chinese'
    return 'Japanese'
}

const DEVANAGARI_ITEM = /(?!\p{Mark})\p{Script=Devanagari}(?:(?![\p{Extended_Pictographic}\p{Regional_Indicator}])[\p{Script_Extensions=Devanagari}\p{Script=Common}\p{Script=Inherited}])*/gu

// Qt can fall back for a combining mark independently of its base. Without a
// font boundary Chromium can select its missing glyph for the whole cluster.
// The generic Devanagari shaping item already draws its own native .notdef.
function mixedMissingMarkSpans(spans: readonly TextSpan[], m: StyleMetrics): readonly TextSpan[] {
    if (!spans.some(span => /\p{Mark}/u.test(span.text))) return spans
    const result: TextSpan[] = []
    let changed = false
    for (const span of spans) {
        const weight = nativeTextWeight(m.emInk, span)
        const absent = new Map<string, MissingGlyph>()
        for (const ch of span.text) {
            if (!/\p{Mark}/u.test(ch) || absent.has(ch)) continue
            const glyph = missingGlyph(ch, m.emInk, weight, span.italic)
            if (glyph && glyph.family !== SCRIPT_BOX_FONT) absent.set(ch, glyph)
        }
        if (!absent.size) {
            result.push(span)
            continue
        }
        const indicItems = Array.from(span.text.matchAll(DEVANAGARI_ITEM))
        let from = 0
        for (const { segment, index } of wrapUnits(span.text)) {
            if (!Array.from(segment).some(ch => absent.has(ch)) ||
                indicItems.some(item => index >= item.index && index < item.index + item[0].length)) continue
            const scalars = Array.from(segment)
            if (!scalars.some(ch => !/\p{Mark}/u.test(ch) && (hasNativeGlyph(ch.codePointAt(0)!) || garamondGlyph(ch, span.italic)))) continue
            let at = index
            for (const ch of scalars) {
                const to = at + ch.length
                const missing = absent.get(ch)
                if (missing) {
                    if (from < at) result.push({ ...span, text: span.text.slice(from, at) })
                    result.push({ ...span, text: ch, missingMark: missing })
                    from = to
                    changed = true
                }
                at = to
            }
        }
        if (from < span.text.length || !span.text.length) result.push(from ? { ...span, text: span.text.slice(from) } : span)
    }
    return changed ? result : spans
}

// Qt resolves Common characters against the preceding script, or the first
// strong script when they lead the paragraph. Combining marks stay with
// their base. Resolve before wrapping or splitting at native formatting.
function cjkContextSpans(spans: readonly TextSpan[], m: StyleMetrics): readonly TextSpan[] {
    if (!spans.some(span => /[^ -~]/.test(span.text) &&
        Array.from(span.text).some(ch => cjkWidths.has(ch) || localizedScalars.has(ch)))) return spans
    const first = Array.from(spans.map(span => span.text).join('')).find(ch => !neutralScript.test(ch)) ?? ''
    let script = first
    let seenStrong = false
    const result: TextSpan[] = []
    for (const span of spans) {
        const primary = OPEN_FONT_ADVANCES[spanFontKey(m, span)]
        let from = 0
        let offset = 0
        let region: CjkRegion | undefined
        let localized = false
        const flush = () => {
            if (from < offset) result.push({ ...span, text: span.text.slice(from, offset),
                cjkSymbolFace: region, japaneseLocalized: localized })
            from = offset
        }
        const select = (ch: string, segment: string, cluster: boolean) => {
            if (!neutralScript.test(ch) && (!seenStrong || !/\p{Mark}/u.test(ch))) {
                script = ch
                seenStrong = true
            }
            const regional = /[\p{Script=Hangul}\p{Script=Bopomofo}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(script)
            const forcedEmoji = cjkEmojiSymbols.has(ch) && (segment.endsWith('\ufe0f') ||
                !segment.endsWith('\ufe0e') && /[\p{Emoji_Presentation}\p{Emoji_Modifier_Base}]/u.test(ch))
            const eligible = !cluster && !forcedEmoji && primary?.[ch] === undefined
            const defaultFace = !openFallbackWidths.has(ch) && !deviceScriptGlyph(ch, span.italic)
            const nextLocalized = eligible && defaultFace && localizedScalars.has(ch) && localizedScript.test(script)
            const next = eligible && !nextLocalized && cjkWidths.has(ch) &&
                (regional || defaultCjkSymbols.has(ch) && defaultFace) ? cjkRegion(script) : undefined
            if (region !== next || localized !== nextLocalized) {
                flush()
                region = next
                localized = nextLocalized
            }
            offset += segment.length
        }
        for (const { segment } of wrapUnits(span.text)) {
            const base = String.fromCodePoint(segment.codePointAt(0)!)
            if (segment === base || segment === base + '\ufe0e' || segment === base + '\ufe0f') {
                select(base, segment, false)
            } else if (Array.from(segment.normalize('NFC')).length === 1 ||
                /[\u200d\u20e3\p{Emoji_Modifier}\p{Regional_Indicator}]/u.test(segment)) {
                select(base, segment, true)
            } else {
                for (const ch of segment) select(ch, ch, false)
            }
        }
        flush()
    }
    return result
}

export function hasJapaneseAdvance(scalar: string): boolean {
    return japaneseAdvances.has(scalar)
}

const SOFT_HYPHEN = '\u00ad'
const ZERO_WIDTH_SPACE = '\u200b'
const WORD_JOINER = '\u2060'

function isHiddenBreak(text: string): boolean {
    return text === SOFT_HYPHEN || text === ZERO_WIDTH_SPACE
}

function availableEmojiParts(text: string, measure?: MeasureFn, italic = false): EmojiPart[] | undefined {
    if (!measure?.emojiFontReady) return undefined
    // A custom measurer can supply its own emoji geometry. The device
    // renderer owns these advances before the browser paints the face.
    return emojiParts(text, italic)
}

export function positionedEmojiParts(
    text: string,
    metrics: StyleMetrics,
    span?: SpanStyle,
    measure?: MeasureFn,
): (EmojiPart & { widthInk: number })[] | undefined {
    return availableEmojiParts(text, measure, span?.italic)?.map(part => {
        const upm = part.family === JAPANESE_SYMBOL_FONT ? 1000 : 2048
        const widthInk = part.advanceEm === undefined
            ? glyphAdvanceInk(part.text, metrics, span, measure)
            : nativeAdvanceInk(part.advanceEm * upm, upm, metrics.emInk)
        return { ...part, widthInk }
    })
}

export interface DevicePaintPart extends Omit<EmojiPart, 'family'> {
    family?: string
    widthInk: number
    replacement?: 'missing' | 'presentation'
}

function presentationBase(text: string): string | undefined {
    return /^(.)(?:\ufe0e|\ufe0f)$/u.exec(text)?.[1]
}

function textPresentationWidth(text: string, m: StyleMetrics, span: SpanStyle | undefined, face: ReturnType<typeof emojiTextFace>) {
    const base = presentationBase(text) ?? text
    if (face === 'Garamond') {
        const glyph = garamondGlyph(base, true)
        if (glyph) return nativeAdvanceInk(glyph.widths[weightIndex[fallbackWeight(m, span)]]!, 1000, m.emInk)
    }
    return openFallbackInk(text, m, span) ?? openFallbackInk(base, m, span)
}

function primaryPresentation(text: string, metrics: StyleMetrics, span?: SpanStyle) {
    const base = presentationBase(text)
    const primary = base && OPEN_FONT_ADVANCES[spanFontKey(metrics, span)]?.[base]
    if (base && primary !== undefined) return { base, widthInk: Number(primary) * metrics.emInk }
}

function primaryTextSelector(unit: string, metrics: StyleMetrics, span?: SpanStyle): string | undefined {
    const base = presentationBase(unit)
    if (base && (unit.endsWith('\ufe0e') || !/\p{Emoji}/u.test(base))) return primaryPresentation(unit, metrics, span)?.base
}

export function positionedDeviceParts(text: string, metrics: StyleMetrics, span?: SpanStyle, measure?: MeasureFn, feature?: FractionFeature): DevicePaintPart[] | undefined {
    if (span?.missingMark) return
    if (span?.cjkSymbolFace) return
    const emoji = positionedEmojiParts(text, metrics, span, measure)
    if (emoji) {
        const keycap = feature && unqualifiedKeycapBase(text)
        if (keycap && emoji[0] && !emoji[0].family) {
            emoji[0].widthInk = glyphAdvanceInk(keycap + '.' + feature, metrics, span, measure)
        }
        return emoji
    }
    const primary = primaryPresentation(text, metrics, span)
    // A selector on an ordinary primary glyph leaves its shaping run intact.
    // Raw browser text preserves its neighbors’ kerning on both sides.
    if (primary && !/\p{Emoji}/u.test(primary.base)) return
    if (primary) return [{ text: primary.base, widthInk: primary.widthInk, replacement: 'presentation' }]
    const base = presentationBase(text)
    const textFace = emojiTextFace(text, span?.italic)
    if (base && (textFace || deviceScriptGlyph(text)?.face === 'Mono')) {
        const widthInk = textPresentationWidth(text, metrics, span, textFace)
        if (widthInk !== undefined) return [{ text: base, widthInk, replacement: 'presentation' }]
    }
    const missing = missingGlyph(text, metrics.emInk, nativeTextWeight(metrics.emInk, span), span?.italic)
    if (missing) return [missing]
}

export function* devicePaintRanges(
    text: string, metrics: StyleMetrics, span?: SpanStyle, measure?: MeasureFn,
    fragments = fractionLineGlyphs(fractionRuns(text, metrics, span), 0, text.length),
) {
    if (!/[^\x00-\x7f]/.test(text)) return
    let index = 0
    let previous = ''
    const units = linePaintUnits(text, metrics, span, fragments)
    let unit = units.next()
    while (!unit.done) {
        const { segment, glyph, feature } = unit.value
        unit = units.next()
        const parts = positionedDeviceParts(segment, metrics, span, measure, feature)
        if (parts) {
            // A primary text presentation stays in the surrounding shaping
            // item. The browser projects its visible base in a separate box,
            // so carry kerning across both edges of that box.
            const primaryText = primaryTextSelector(segment, metrics, span)
            const kernBeforeInk = primaryText || emojiKerningBase(segment)
                ? pairKernInk(metrics, span, previous, glyph, measure)
                : 0
            const next = unit.done ? undefined : unit.value.glyph
            const kernAfterInk = primaryText && next && !primaryTextSelector(next, metrics, span) && !emojiKerningBase(next)
                ? pairKernInk(metrics, span, glyph, next, measure)
                : 0
            yield { index, segment, parts, kernBeforeInk, kernAfterInk, feature }
        }
        index += segment.length
        if (!isHiddenBreak(segment)) previous = glyph
    }
}

const FRACTION_SLASH = '⁄'
const DECIMAL_DIGIT = /^[0-9]$/
const FRACTION_TRAILING_DIGIT = /^[0-9][\p{Mark}\u200c\u200d]*$/u
const FRACTION_RUN = /^[0-9]+(?:\u2044[0-9]+)+[\p{Mark}\u200c\u200d]*$/u
const QUALIFIED_KEYCAP = /\ufe0f\u20e3$/u

export type FractionFeature = 'numr' | 'dnom'

interface FractionGlyph {
    index: number
    segment: string
    glyph: string
    feature?: FractionFeature
}

function fractionGlyphs(text: string): FractionGlyph[] | undefined {
    if (!text.includes(FRACTION_SLASH) || !FRACTION_RUN.test(text) || QUALIFIED_KEYCAP.test(text)) return
    let feature: FractionFeature = 'numr'
    const glyphs: FractionGlyph[] = []
    for (let index = 0; index < text.length; index++) {
        const digit = text[index]!
        if (digit === FRACTION_SLASH) {
            glyphs.push({ index, segment: digit, glyph: digit })
            feature = 'dnom'
        } else if (DECIMAL_DIGIT.test(digit)) {
            glyphs.push({ index, segment: digit, glyph: digit + '.' + feature, feature })
        } else {
            // A mark may follow the final denominator digit without ending its grapheme.
            glyphs.at(-1)!.segment += text.slice(index)
            break
        }
    }
    return glyphs
}

export interface FractionRun {
    from: number
    to: number
    glyphs: FractionGlyph[]
    force: boolean
}

export function fractionRuns(text: string, m: StyleMetrics, span?: SpanStyle): FractionRun[] {
    if (!text.includes(FRACTION_SLASH)) return []
    const runs: FractionRun[] = []
    let from = 0
    for (const unit of fontPaintUnits(text, m, span)) {
        const to = from + unit.length
        const glyphs = fractionGlyphs(unit)
        if (glyphs) runs.push({ from, to, glyphs, force: !!unqualifiedKeycapBase(glyphs.at(-1)!.segment) })
        from = to
    }
    return runs
}

/** Qt keeps the paragraph's shaped glyphs when it breaks a fraction mid-run.
 * An ordinary unbroken line can use the OpenType feature directly. */
export function fractionLineGlyphs(runs: readonly FractionRun[], start: number, end: number): FractionGlyph[] {
    const pieces: FractionGlyph[] = []
    for (const run of runs) {
        if (run.from >= end) break
        if (run.to <= start || (!run.force && run.from >= start && run.to <= end)) continue
        let lo = 0
        let hi = run.glyphs.length
        const first = start - run.from
        while (lo < hi) {
            const mid = (lo + hi) >>> 1
            if (run.glyphs[mid]!.index < first) lo = mid + 1
            else hi = mid
        }
        for (let i = lo; i < run.glyphs.length; i++) {
            const glyph = run.glyphs[i]!
            const offset = run.from + glyph.index
            if (offset >= end) break
            pieces.push({ ...glyph, index: offset - start })
        }
    }
    return pieces
}

/** The line fitter sees each glyph in its original paragraph context. */
export function* measuredPaintUnits(text: string, m: StyleMetrics, span?: SpanStyle): Iterable<{ segment: string; glyph: string; feature?: FractionFeature }> {
    for (const segment of fontPaintUnits(text, m, span)) {
        const fraction = fractionGlyphs(segment)
        if (fraction) yield* fraction
        else yield { segment, glyph: segment }
    }
}

function primaryPairKern(m: StyleMetrics, face: string, left: string, right: string): number {
    const pairs = OPEN_FONT_KERNING[face === 'sansMedium' ? 'sansRegular' : face]
    const a = pairs?.left[left]
    const b = pairs?.right[right]
    if (!pairs || a === undefined || b === undefined) return 0
    const pair = pairs.adjustments[a]?.[b]
    return pair ? Math.round(pair * m.emInk * 64 / pairs.unitsPerEm) / 64 : 0
}

/** Glyph advance in ink units using the selected font profile. */
export function glyphAdvanceInk(
    ch: string,
    m: StyleMetrics,
    span?: SpanStyle,
    measure?: MeasureFn,
): number {
    if (isHiddenBreak(ch) || ch === WORD_JOINER) return 0
    if (span?.missingMark) return span.missingMark.widthInk
    if (span?.cjkSymbolFace) {
        const width = cjkSymbolWidth(presentationBase(ch) ?? ch, m, span)
        if (width !== undefined) return width
    }
    const emoji = positionedEmojiParts(ch, m, span, measure)
    if (emoji) return emoji.reduce((total, part) => total + part.widthInk, 0)
    const presentation = primaryPresentation(ch, m, span)
    if (presentation) return presentation.widthInk
    const textFace = emojiTextFace(ch, span?.italic)
    if (textFace) {
        const width = textPresentationWidth(ch, m, span, textFace)
        if (width !== undefined) return width
    }
    const font = spanFontKey(m, span)
    const advances = OPEN_FONT_ADVANCES[font]
    const fraction = advances?.['0.numr'] !== undefined ? fractionGlyphs(ch) : undefined
    if (fraction) {
        let advance = 0
        let previous = ''
        for (const part of fraction) {
            advance += paintUnitAdvance(part, m, span, measure) + primaryPairKern(m, font, previous, part.glyph)
            previous = part.glyph
        }
        return advance
    }
    const glyph = openLigatures(font)?.[ch] ?? ch.normalize('NFC')
    const primary = advances?.[glyph]
    if (primary !== undefined) return primary * m.emInk
    const fallback = openFallbackInk(glyph, m, span, true)
    if (fallback !== undefined) return fallback
    const [base, ...marks] = Array.from(glyph)
    if (base && marks.length && /^\p{Mark}+$/u.test(marks.join('')) &&
        marks.every(mark => devanagariWidths.has(mark) || openFallbackInk(mark, m, span) === 0 || cjkSymbolWidth(mark, m, span) === 0)) {
        const baseAdvance = OPEN_FONT_ADVANCES[font]?.[base]
        if (baseAdvance !== undefined) return baseAdvance * m.emInk +
            marks.reduce((extra, mark) => extra + (openFallbackInk(mark, m, span, true) ?? 0), 0)
    }
    if (span?.japaneseLocalized) {
        const ticks = jpLocalized[m.emInk]?.[nativeTextWeight(m.emInk, span)]?.[ch]
        if (ticks !== undefined) return ticks / 64
    }
    const cjk = defaultCjkSymbols.has(ch) ? cjkSymbolWidth(ch, m, span) : undefined
    if (cjk !== undefined) return cjk
    const japanese = japaneseAdvances.get(ch)?.ink[m.emInk]
    if (japanese !== undefined && (!measure || measure.japaneseFontReady)) return japanese
    const missing = missingGlyph(ch, m.emInk, nativeTextWeight(m.emInk, span), span?.italic)
    if (missing) return missing.widthInk
    if (measure) return measure(ch, canvasFont(m, span, undefined, measure.nativeSize)) *
        (measure.nativeSize ? 1 : INK_PER_PX)
    return 0.55 * m.emInk
}

function paintUnitAdvance(
    unit: { segment: string; glyph: string; feature?: FractionFeature },
    m: StyleMetrics, span?: SpanStyle, measure?: MeasureFn,
): number {
    const keycap = unit.feature && unqualifiedKeycapBase(unit.segment)
    if (keycap) {
        const parts = positionedDeviceParts(unit.segment, m, span, measure, unit.feature)
        if (parts) return parts.reduce((sum, part) => sum + part.widthInk, 0)
    }
    return glyphAdvanceInk(unit.glyph, m, span, measure)
}

function canvasFont(m: StyleMetrics, span?: SpanStyle, family = m.css.fontFamily, nativeSize = false): string {
    const style = span?.italic ? 'italic ' : ''
    const weight = nativeTextWeight(m.emInk, span)
    return `${style}${weight} ${nativeSize ? m.emInk : m.css.fontSizePx}px ${family}`
}

function pairKernInk(m: StyleMetrics, span: SpanStyle | undefined, previous: string, next: string, measure?: MeasureFn): number {
    if (!previous) return 0
    // In …*⃣ the base stays in the preceding primary face run. The FE0F
    // of …*️⃣ breaks that kerning pair before the emoji combining mark.
    if (measure?.emojiFontReady) next = emojiKerningBase(next) ?? next
    if (previous.length > 1) previous = previous.normalize('NFC')
    if (next.length > 1) next = next.normalize('NFC')
    const face = spanFontKey(m, span)
    const forms = openLigatures(face)
    const primary = OPEN_FONT_ADVANCES[face]
    const fractionLeft = primary?.['0.numr'] !== undefined ? fractionGlyphs(previous)?.at(-1)?.glyph : undefined
    const fractionRight = primary?.['0.numr'] !== undefined ? fractionGlyphs(next)?.[0]?.glyph : undefined
    const left = fractionLeft ?? forms?.[previous] ?? primaryTextSelector(previous, m, span) ?? previous
    const right = fractionRight ?? forms?.[next] ?? primaryTextSelector(next, m, span) ?? next
    const leftPrimary = primary?.[left.normalize('NFC')] !== undefined
    const rightPrimary = primary?.[right.normalize('NFC')] !== undefined
    if (leftPrimary !== rightPrimary) return 0
    if (!leftPrimary) {
        if (!measure?.supportsShaping?.()) return 0
        const left = openFallbackInk(previous, m, span)
        const right = openFallbackInk(next, m, span)
        if (left === undefined || right === undefined) return 0
        const leftFace = deviceScriptGlyph(previous, span?.italic)?.face
        const rightFace = deviceScriptGlyph(next, span?.italic)?.face
        if (leftFace || rightFace) {
            if (leftFace !== rightFace) return 0
            const font = canvasFont(m, span, `'Weft ${leftFace} ${m.emInk}'`, true)
            return measure(previous + next, font) - left - right
        }
        const secondary = devanagariWidths.has(previous)
        if (secondary !== devanagariWidths.has(next)) return 0
        const family = secondary ? 'Devanagari' : 'Fallback'
        const font = `${fallbackWeight(m, span)} ${m.emInk}px 'Weft ${family} ${m.emInk}'`
        return measure(previous + next, font) - left - right
    }
    return primaryPairKern(m, face, left, right)
}

/** Pen positions for a run: x offset of each glyph (from pen start) plus the
 *  final pen. Uses the same metrics as the wrapping pass. */
function* linePaintUnits(text: string, m: StyleMetrics, span: SpanStyle | undefined, fragments: readonly FractionGlyph[]) {
    let at = 0
    for (const fragment of fragments) {
        for (const segment of fontPaintUnits(text.slice(at, fragment.index), m, span)) {
            yield { segment, glyph: segment, feature: undefined }
        }
        yield fragment
        at = fragment.index + fragment.segment.length
    }
    for (const segment of fontPaintUnits(text.slice(at), m, span)) {
        yield { segment, glyph: segment, feature: undefined }
    }
}

/** Inline role overrides for a broken fraction. Adjacent digits with the
 * same role shape together so caret boundaries remain native text positions. */
export function fractionLineStyles(
    text: string, metrics: StyleMetrics, span: SpanStyle, fragments: readonly FractionGlyph[],
) {
    if (!fragments.length) return []
    const units = Array.from(linePaintUnits(text, metrics, span, fragments))
    const styles: { from: number; to: number; feature: FractionFeature; before: number; after: number }[] = []
    let offset = 0
    for (const [index, { segment, glyph, feature }] of units.entries()) {
        const from = offset
        offset += segment.length
        if (!feature) continue
        const previous = units[index - 1]
        const next = units[index + 1]
        const keycap = !!unqualifiedKeycapBase(segment)
        const after = !keycap && next && !next.feature ? pairKernInk(metrics, span, glyph, next.glyph) : 0
        const last = styles.at(-1)
        if (!keycap && last?.to === from && last.feature === feature) {
            last.to = offset
            last.after = after
        } else {
            const before = !keycap && previous ? pairKernInk(metrics, span, previous.glyph, glyph) : 0
            styles.push({ from, to: offset, feature, before, after })
        }
    }
    return styles
}

export function penPositions(
    text: string,
    m: StyleMetrics,
    span?: SpanStyle,
    measure?: MeasureFn,
    fragments: readonly FractionGlyph[] = fractionLineGlyphs(fractionRuns(text, m, span), 0, text.length),
): { xs: number[]; units: string[]; features: (FractionFeature | undefined)[]; end: number } {
    const xs: number[] = []
    const units: string[] = []
    const features: (FractionFeature | undefined)[] = []
    let pen = 0
    let previous = ''
    for (const { segment, glyph, feature } of linePaintUnits(text, m, span, fragments)) {
        if (isHiddenBreak(segment)) continue
        units.push(segment)
        features.push(feature)
        pen += pairKernInk(m, span, previous, glyph, measure)
        xs.push(pen)
        pen += paintUnitAdvance({ segment, glyph, feature }, m, span, measure)
        previous = glyph
    }
    return { xs, units, features, end: pen }
}

interface LineBox {
    top: number
    baseline: number
    bottom: number
}

export interface ParagraphLayout {
    /** Line boxes in ink units relative to the column origin. */
    lineBoxes: LineBox[]
    /** UTF-16 offsets at grapheme boundaries, shared with native char IDs. */
    lineStarts: number[]
    /** Painted advance of each line, excluding trailing ASCII spaces. */
    lineWidthsInk: number[]
    /** Lines whose last UTF-16 unit is a painted discretionary hyphen. */
    lineHyphens: boolean[]
    /** A terminal glyph's overhang changed a wrap boundary. */
    hasBearingBreak: boolean
    /** Shared visual origin of each line (left edge in the column). */
    lineLeftInk: number[]
    /** Run shaping uses paragraph direction for every wrapped line. */
    direction?: TextDirection
    style: number
}

/** Qt consumes the whole whitespace cluster at a wrap, including any marks
 * attached to its space. Expose that paint boundary without editing the text. */
export function markedTrailingSpaceStart(text: string, start: number, end: number): number | undefined {
    const line = text.slice(start, end)
    if (!/ \p{Mark}/u.test(line)) return
    const tail = /(?: \p{Mark}*)+$/u.exec(line)
    if (tail && /\p{Mark}/u.test(tail[0])) return start + tail.index
}

let graphemes: Intl.Segmenter | undefined

function* wrapUnits(text: string): Iterable<{ index: number; segment: string }> {
    // Printable ASCII cannot contain a multi-code-unit grapheme.
    if (/^[ -~]*$/.test(text)) {
        for (let i = 0; i < text.length; i++) yield { index: i, segment: text[i]! }
        return
    }
    // An older engine may lack Segmenter. Overflow instead of splitting an
    // unknown grapheme cluster or corrupting its UTF-16 anchor offsets.
    if (typeof Intl.Segmenter !== 'function') {
        yield { index: 0, segment: text }
        return
    }
    graphemes ??= new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    for (const { index, segment } of graphemes.segment(text)) {
        // A modifier following ordinary text forms an extended grapheme
        // (UAX #29) but still permits a line break (UAX #14). Keep joined
        // modifier-base emoji intact and expose only legal internal breaks.
        if (segment.length > 2 && /\p{Emoji_Modifier}/u.test(segment)) {
            let from = 0
            for (const { position } of unicodeLineBreaks.breaks(segment)) {
                if (!/^\p{Emoji_Modifier}/u.test(segment.slice(position))) continue
                yield { index: index + from, segment: segment.slice(from, position) }
                from = position
            }
            yield { index: index + from, segment: segment.slice(from) }
        } else {
            yield { index, segment }
        }
    }
}

/** Shape a grapheme as one unit while preserving its source UTF-16 range.
 * No Segmenter: retain legacy glyph metrics and overflow on unknown wraps. */
function paintUnits(text: string): Iterable<string> {
    if (/^[ -~]*$/.test(text) || typeof Intl.Segmenter !== 'function') return text
    return shapedUnits(text)
}

function* shapedUnits(text: string): Iterable<string> {
    for (const { segment } of wrapUnits(text)) yield segment
}

/** Keep contextual OpenType shaping within a single styled span. Fractions
 * retain their constituent source characters and editable caret boundaries. */
export function* fontPaintUnits(text: string, metrics: StyleMetrics, span?: SpanStyle): Iterable<string> {
    const face = spanFontKey(metrics, span)
    const ligatures = text.includes('f') ? openLigatures(face) : undefined
    const hasFractions = OPEN_FONT_ADVANCES[face]?.['0.numr'] !== undefined && text.includes(FRACTION_SLASH)
    if (!ligatures && !hasFractions) {
        yield* paintUnits(text)
        return
    }
    const units = Array.from(paintUnits(text))
    let afterNumerator = 0
    for (let i = 0; i < units.length; i++) {
        const first = units[i]!
        if (hasFractions && i >= afterNumerator && DECIMAL_DIGIT.test(first)) {
            afterNumerator = i + 1
            while (afterNumerator < units.length && DECIMAL_DIGIT.test(units[afterNumerator]!)) afterNumerator++
            let end = afterNumerator
            while (units[end] === FRACTION_SLASH && FRACTION_TRAILING_DIGIT.test(units[end + 1] ?? '') &&
                !QUALIFIED_KEYCAP.test(units[end + 1]!)) {
                end += 2
                while (end < units.length && DECIMAL_DIGIT.test(units[end]!)) end++
                if (!DECIMAL_DIGIT.test(units[end - 1]!)) break
            }
            if (end > afterNumerator) {
                yield units.slice(i, end).join('')
                i = end - 1
                continue
            }
        }
        if (ligatures && first === 'f') {
            const pair = first + (units[i + 1] ?? '')
            const triple = pair + (units[i + 2] ?? '')
            if (units[i + 2] && ligatures[triple]) {
                yield triple
                i += 2
                continue
            }
            if (units[i + 1] && ligatures[pair]) {
                yield pair
                i++
                continue
            }
        }
        yield first
    }
}

type TextSpan = TextParagraph['spans'][number] & SpanStyle
function visibleTextMarks(source: readonly TextSpan[]): readonly TextSpan[] {
    if (!source.some(span => span.hideBold || span.hideItalic)) return source
    const runs: TextSpan[] = []
    for (const span of source) {
        const bold = span.bold && !span.hideBold
        const italic = span.italic && !span.hideItalic
        const last = runs.at(-1)
        if (last && last.bold === bold && last.italic === italic) last.text += span.text
        else runs.push({ text: span.text, bold, italic })
    }
    return runs
}

/** A formatting mark inside a grapheme is not a shaping boundary: keep the
 * cluster whole for display, with the style of its first code unit. Native
 * source ranges and serialized formatting are left untouched. */
export function textPaintSpans(source: readonly TextSpan[]): readonly TextSpan[] {
    const spans = visibleTextMarks(source)
    if (spans.length < 2 || typeof Intl.Segmenter !== 'function') return spans
    const text = spans.map(span => span.text).join('')
    if (/^[ -~]*$/.test(text)) return spans
    const edges = new Set<number>()
    for (const { index } of wrapUnits(text)) edges.add(index)
    edges.add(text.length)
    const out: TextSpan[] = []
    let from = 0
    let end = 0
    for (const span of spans) {
        end += span.text.length
        if (end <= from) continue
        let to = end
        while (!edges.has(to)) to++
        if (to > from) out.push({ ...span, text: text.slice(from, to) })
        from = to
    }
    return out
}

/** The live editor shapes Noto JP at its design advance. Apply the same
 * FreeType advance rounding as the saved layout between whole graphemes. */
export function japaneseEditorSpacing(spans: readonly TextSpan[], style: StyleMetrics, paintReady = true) {
    const ranges: { from: number; to: number; spacingInk: number; widthInk?: number }[] = []
    let offset = 0
    for (const span of scriptFontSpans(textPaintSpans(spans), style)) {
        if (span.family) {
            offset += span.text.length
            continue
        }
        const primary = OPEN_FONT_ADVANCES[spanFontKey(style, span)]
        for (const { segment } of wrapUnits(span.text)) {
            const from = offset
            offset += segment.length
            const advances = japaneseAdvances.get(segment)
            // A Japanese cmap entry can also have a native emoji or symbol
            // presentation. The selected paint face already supplies its width.
            if (!advances || primary?.[segment] !== undefined || emojiParts(segment, span.italic)) continue
            const ink = advances.ink[style.emInk]
            if (ink === undefined) continue
            // A system fallback face can have a different advance. Give each
            // unloaded glyph its native width without stretching its outline.
            if (!paintReady) {
                ranges.push({ from, to: offset, spacingInk: 0, widthInk: ink })
                continue
            }
            const spacingInk = ink - advances.designEm * style.emInk
            if (!spacingInk) continue
            const last = ranges.at(-1)
            if (last?.to === from && last.spacingInk === spacingInk) last.to = offset
            else ranges.push({ from, to: offset, spacingInk })
        }
    }
    return ranges
}

// Chromium can render a missing precomposed character with the primary's
// base and accent even when Qt found the whole character in its next face.
// An uncovered mark after a primary base also has its own native paint face.
function* fallbackSpellingSpans(span: TextSpan, metrics: StyleMetrics, family: string) {
    const primary = OPEN_FONT_ADVANCES[spanFontKey(metrics, span)]
    if (!primary || !/[^ -~]/.test(span.text)) {
        yield span
        return
    }
    let from = 0
    for (const { index, segment } of wrapUnits(span.text)) {
        const normalized = segment.normalize('NFC')
        // A browser may synthesize Unicode space widths from the primary
        // face, or substitute the ASCII hyphen and apply its pair kerning.
        const synthetic = /^(?:\p{Space_Separator}|[\u2010\u2011])$/u.test(normalized)
        if (primary[normalized] !== undefined || !synthetic && normalized.normalize('NFD') === normalized && !/[\p{Mark}\u200c\u200d]/u.test(segment)) continue
        let fallbackFrom = index
        if (!openFallbackWidths.has(normalized)) {
            const [base, ...marks] = Array.from(segment)
            if (!base || !marks.length || primary[base] === undefined ||
                !marks.every(mark => /[\p{Mark}\u200c\u200d]/u.test(mark) && primary[mark] === undefined && openFallbackWidths.has(mark))) continue
            fallbackFrom += base.length
        }
        if (fallbackFrom > from) yield { ...span, text: span.text.slice(from, fallbackFrom) }
        from = index + segment.length
        yield { ...span, text: span.text.slice(fallbackFrom, from), family }
    }
    if (from < span.text.length) yield from ? { ...span, text: span.text.slice(from) } : span
}

/** Qt chooses the Noto face for the entire Devanagari shaping item, including
 * spaces following its letters. CSS fallback alone uses the primary space.
 * Preserve the UTF-16 content and style while carrying this choice to each view.
 */
function* baseScriptFontSpans(spans: readonly TextSpan[], metrics: StyleMetrics): Iterable<TextSpan & { family?: string; indic?: boolean }> {
    const family = `'Weft Fallback ${metrics.emInk}'`
    for (const span of spans) {
        let from = 0
        for (const match of span.text.matchAll(DEVANAGARI_ITEM)) {
            if (match.index > from) yield* fallbackSpellingSpans({ ...span, text: span.text.slice(from, match.index) }, metrics, family)
            const itemFamily = metrics.emInk === 64 && !span.bold && !span.italic ? "'Weft Indic 64'" : family
            yield { ...span, text: match[0], family: itemFamily, indic: true }
            from = match.index + match[0].length
        }
        if (from < span.text.length) yield* fallbackSpellingSpans(from ? { ...span, text: span.text.slice(from) } : span, metrics, family)
    }
}

// The dedicated Devanagari face supplies only characters absent from the
// generic Noto face. Qt retains the generic base when an added Vedic mark
// comes from that second face, even inside a single grapheme.
function* indicScriptFontSpans(spans: readonly TextSpan[], metrics: StyleMetrics): Iterable<TextSpan & { family?: string; indic?: boolean; indicMark?: boolean }> {
    for (const span of baseScriptFontSpans(spans, metrics)) {
        const extended = Array.from(span.text).some(ch => devanagariWidths.has(ch))
        if (!extended) {
            yield span
            continue
        }
        const secondary = span.family === "'Weft Indic 64'" ? "'Weft Indic secondary 64'" : `'Weft Devanagari ${metrics.emInk}'`
        const inherited = `'Weft Inherited ${metrics.emInk}'`
        let start = 0
        let offset = 0
        let family = span.family
        for (const ch of span.text) {
            const next = !devanagariWidths.has(ch) ? span.family : !span.indic && /\p{Mark}/u.test(ch) ? inherited : secondary
            if (next !== family) {
                if (offset > start) yield { ...span, text: span.text.slice(start, offset), family, indicMark: span.indic && family === secondary }
                start = offset
                family = next
            }
            offset += ch.length
        }
        yield { ...span, text: span.text.slice(start), family, indicMark: span.indic && family === secondary }
    }
}

type ScriptFontSpan = TextSpan & { family?: string; scriptFace?: DeviceScriptFace; indic?: boolean; indicMark?: boolean }

export function* scriptFontSpans(spans: readonly TextSpan[], metrics: StyleMetrics): Iterable<ScriptFontSpan> {
    for (const span of indicScriptFontSpans(mixedMissingMarkSpans(cjkContextSpans(spans, metrics), metrics), metrics)) {
        if (span.missingMark) {
            yield { ...span, family: "'" + span.missingMark.family + "'" }
            continue
        }
        if (span.cjkSymbolFace) {
            const light = fallbackWeight(metrics, span) === 300 ? ' Light' : ''
            yield { ...span, family: `'Weft ${span.cjkSymbolFace} Symbols${light} ${metrics.emInk}'` }
            continue
        }
        if (span.japaneseLocalized) {
            yield { ...span, family: `'Weft Japanese Localized ${metrics.emInk}'` }
            continue
        }
        if (span.family || !/[^ -~]/.test(span.text)) {
            yield span
            continue
        }
        const primary = OPEN_FONT_ADVANCES[spanFontKey(metrics, span)]
        let from = 0
        let face: DeviceScriptFace | undefined
        for (const { index, segment } of wrapUnits(span.text)) {
            const normalized = segment.normalize('NFC')
            // Compatibility ideographs may use a different native fallback
            // from their unified equivalents. Look up the authored scalar first.
            const base = Array.from(segment)[0]!
            const italicFace = emojiTextFace(segment, span.italic) === 'Garamond'
            const selected = italicFace ? garamondGlyph(base, true) : deviceScriptGlyph(segment, span.italic) ?? deviceScriptGlyph(base, span.italic) ?? deviceScriptGlyph(normalized, span.italic)
            const next = primary?.[base] === undefined && !openFallbackWidths.has(base) && !emojiParts(segment, span.italic)
                ? selected?.face : undefined
            if (face === next) continue
            if (from < index) yield { ...span, text: span.text.slice(from, index), ...(face && { scriptFace: face, family: `'Weft ${face} ${metrics.emInk}'` }) }
            from = index
            face = next
        }
        yield { ...span, text: span.text.slice(from), ...(face && { scriptFace: face, family: `'Weft ${face} ${metrics.emInk}'` }) }
    }
}

// Keep the established word breaks for Latin text. Use the Unicode
// boundaries for unspaced East Asian text, emoji and discretionary hyphens.
const UNICODE_WRAP_UNIT = /[\p{Emoji_Modifier}\p{Extended_Pictographic}\p{Regional_Indicator}\p{Ideographic}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}]/u
const unicodeLineBreaks = new LineBreakRules()

const bidi = bidiFactory()
const RTL_TEXT = /[\p{Script=Arabic}\p{Script=Hebrew}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u

// Some visible Arabic number signs have Script=Common. Their numeric bidi
// class persists even when no Arabic letters accompany the sign.
export function hasArabicNumberMark(text: string): boolean {
    if (!/\p{Format}/u.test(text)) return false
    for (const ch of text) {
        if (/\p{Format}/u.test(ch) && bidi.getBidiCharTypeName(ch) === 'AN') return true
    }
    return false
}

function paragraphDirection(text: string): TextDirection | undefined {
    if (!RTL_TEXT.test(text) && !hasArabicNumberMark(text)) return /[\p{Script=Devanagari}\p{Script=Thai}\p{Script=Lao}]/u.test(text) ? 'ltr' : undefined
    const level = bidi.getEmbeddingLevels(text).paragraphs[0]?.level ?? 0
    return level % 2 ? 'rtl' : 'ltr'
}

// bidi-js reads UTF-16 code units. Preserve astral emoji's neutral class
// and the boundary-neutral tag class without shifting source offsets.
export function bidiSource(text: string): string {
    return text.replace(/[\p{Extended_Pictographic}\p{Emoji_Modifier}]/gu,
        char => char.length === 2 ? '\ufffc\ufffc' : char)
        .replace(/[\u{e0020}-\u{e007f}]/gu, '\u2063\u2063')
}

const BIDI_MARKS = ['\u200e', '\u061c', '\u200f'] as const
const BIDI_CONTEXTS: readonly (readonly [string, string])[] = [
    ...BIDI_MARKS.map(mark => [mark, ''] as const),
    ...BIDI_MARKS.map(mark => ['', mark] as const),
    ...BIDI_MARKS.flatMap(head => BIDI_MARKS.map(tail => [head, tail] as const)),
]

/** SVG resolves each wrapped line as its own bidi paragraph. Restore the
 * omitted paragraph context only when the boundary marks reproduce the
 * original embedding levels. The source and wrap decisions stay intact. */
export function wrappedBidiContext(text: string, direction: TextDirection) {
    const normalized = bidiSource(text)
    const target = bidi.getEmbeddingLevels(normalized, direction).levels
    return (start: number, end: number): (readonly [string, string]) | undefined => {
        const line = normalized.slice(start, end)
        const wanted = target.subarray(start, end)
        const matches = (head: string, tail: string) => {
            const { levels } = bidi.getEmbeddingLevels(head + line + tail, direction)
            return wanted.every((level, offset) => level === levels[offset + head.length])
        }
        if (matches('', '')) return undefined
        return BIDI_CONTEXTS.find(([head, tail]) => matches(head, tail))
    }
}

/** Shaped text must be measured in the same contiguous styled runs that
 * the SVG lays out. Measuring Arabic as isolated letters loses joins and
 * ligatures and can then put a whole word on the wrong line. */
function measureShapedText(
    spans: Iterable<ScriptFontSpan>,
    m: StyleMetrics,
    measureForSpan: (span: ScriptFontSpan) => MeasureFn,
    direction: TextDirection,
) {
    let offset = 0
    const records = Array.from(spans, span => {
        const measure = measureForSpan(span)
        const record = { start: offset, end: offset + span.text.length, text: span.text,
            font: canvasFont(m, span, span.family, measure.nativeSize), span, measure,
            fractions: fractionRuns(span.text, m, span) }
        offset = record.end
        return record
    })
    return (start: number, end: number) => {
        let first = 0
        let last = records.length
        while (first < last) {
            const middle = (first + last) >>> 1
            if (records[middle]!.end <= start) first = middle + 1
            else last = middle
        }
        let advance = 0
        for (let i = first; i < records.length && records[i]!.start < end; i++) {
            const r = records[i]!
            const { measure } = r
            const scale = measure.nativeSize ? 1 : RM_SCALE
            const from = Math.max(0, start - r.start)
            const to = Math.min(end, r.end) - r.start
            const raw = r.text.slice(from, to)
            const text = raw.replace(/[\u00ad\u200b]/g, '')
            const measureRun = (slice: string) => {
                // Canvas can choose a platform font after an Indic space. Address
                // the selected open .notdef directly for this measurement only.
                if (r.span.indic && /\p{Mark}/u.test(slice)) {
                    slice = slice.replace(/\p{Mark}/gu, ch => missingGlyph(ch, m.emInk,
                        nativeTextWeight(m.emInk, r.span), r.span.italic) ? '\u{10fffd}' : ch)
                }
                return measure(slice, r.font, direction) / scale
            }
            const fragments = fractionLineGlyphs(r.fractions, from, to)
            if (fragments.length) {
                // Preserve unrelated shaped fallback joins in the canvas run.
                const standalone = fractionLineGlyphs(fractionRuns(raw, m, r.span), 0, raw.length)
                advance += (penPositions(raw, m, r.span, measure, fragments).end -
                    penPositions(raw, m, r.span, measure, standalone).end)
            }
            if (!text) continue
            if (r.span.indicMark && /^\p{Mark}/u.test(text)) {
                // A strong character and a non-joining boundary preserve
                // Indic script in an isolated canvas measurement. Both
                // advances come from the same offline secondary face.
                const context = '\ua8f2\u2060'
                advance += (measure(context + text, r.font, direction) - measure(context, r.font, direction)) / scale
                continue
            }
            let painted = 0
            for (const { index, parts, segment, kernBeforeInk, kernAfterInk } of devicePaintRanges(text, m, r.span, measure)) {
                if (painted < index) advance += measureRun(text.slice(painted, index))
                advance += kernBeforeInk + kernAfterInk + parts.reduce((total, part) => total + part.widthInk, 0)
                painted = index + segment.length
            }
            if (painted < text.length) advance += measureRun(text.slice(painted))
        }
        return advance
    }
}

/** Only the fonts that can affect a Canvas advance. Table-backed glyphs
 * still lay out without waiting for their paint faces. */
export function contextualFontLoads(paragraphs: readonly LayoutParagraph[]): { font: string; text: string }[] {
    const requests = new Map<string, Set<string>>()
    const add = (font: string, text: string) => {
        const sample = requests.get(font) ?? new Set<string>()
        for (const char of text) if (!/^[\p{Default_Ignorable_Code_Point}\p{Control}]$/u.test(char)) sample.add(char)
        if (sample.size) requests.set(font, sample)
    }
    for (const paragraph of paragraphs) {
        const text = paragraph.spans.map(span => span.text).join('')
        if (!/[^\x00-\x7f]/.test(text)) continue
        const m = metricsFor(paragraph.style, paragraph.sizeCode, paragraph.indentLevel)
        const direction = paragraphDirection(text)
        const sized = (name: string) => "'Weft " + name + ' ' + m.emInk + "'"
        const spans = scriptFontSpans(textPaintSpans(paragraph.spans), m)
        const captureFor = (span: ScriptFontSpan): MeasureFn => {
            const primary = OPEN_FONT_ADVANCES[spanFontKey(m, span)]
            const capture: MeasureFn = (value, font) => {
                if (!font.includes(',')) {
                    add(font, value)
                    return 0
                }
                for (const char of value.normalize('NFC')) {
                    const family = primary?.[char] !== undefined ? sized('Text')
                        : openFallbackWidths.has(char) ? sized('Fallback')
                        : devanagariWidths.has(char) ? sized('Devanagari')
                        : /\p{Script_Extensions=Arabic}/u.test(char) ? sized('Arabic')
                        : /\p{Script_Extensions=Hebrew}/u.test(char) ? sized('Hebrew')
                        : japaneseAdvances.has(char) ? "'RM Noto Japanese'"
                        : m.fontKey === 'serifSmall' ? "'RM Noto Serif'" : "'RM Noto Sans'"
                    add(canvasFont(m, span, family, true), char)
                }
                return 0
            }
            capture.nativeSize = true
            capture.supportsShaping = () => true
            capture.emojiFontReady = () => true
            capture.japaneseFontReady = () => true
            return capture
        }
        if (direction) measureShapedText(spans, m, captureFor, direction)(0, text.length)
        else for (const span of spans) penPositions(span.text, m, span, captureFor(span))
    }
    return Array.from(requests, ([font, chars]) => ({ font, text: Array.from(chars).join('') }))
}

type WrapBreak = { next: number; paintEnd: number; hyphenInk?: number }

interface MeasuredUnit {
    index: number
    segment: string
    glyph: string
    span: TextSpan
    previous?: MeasuredUnit
    next?: MeasuredUnit
}

/** Measure the same styled segments the SVG paints, including a discretionary
 * hyphen's advance only when the selected line ends there. */
function wrapParagraph(
    spans: readonly TextParagraph['spans'][number][],
    m: StyleMetrics,
    availInk: number,
    measure?: MeasureFn,
): Pick<ParagraphLayout, 'lineStarts' | 'lineWidthsInk' | 'lineHyphens' | 'direction' | 'hasBearingBreak'> {
    const text = spans.map((s) => s.text).join('')
    const direction = paragraphDirection(text)
    const source = textPaintSpans(spans)
    const painted = mixedMissingMarkSpans(cjkContextSpans(source, m), m)
    const shapedWidth = measure && direction && (measure.supportsShaping?.() ?? true)
        ? measureShapedText(scriptFontSpans(source, m), m, () => measure, direction)
        : undefined
    const cumulative = new Float64Array(text.length + 1)
    const hyphens = new Map<number, number>()
    const leadingKern = new Float64Array(text.length)
    const shapedInteriors = new Map<number, MeasuredUnit>()
    let at = 0
    for (const span of painted) {
        const ligatures = openLigatures(spanFontKey(m, span))
        let previous: MeasuredUnit | undefined
        for (const { segment: char, glyph, feature } of measuredPaintUnits(span.text, m, span)) {
            const unit: MeasuredUnit = { index: at, segment: char, glyph, span, previous }
            const next = at + char.length
            if (isHiddenBreak(char)) {
                if (char === SOFT_HYPHEN) {
                    hyphens.set(at, glyphAdvanceInk('-', m, span, measure) +
                        pairKernInk(m, span, previous?.glyph ?? '', '-', measure))
                }
                cumulative[next] = cumulative[at]!
            } else {
                const kern = pairKernInk(m, span, previous?.glyph ?? '', glyph, measure)
                leadingKern[at] = kern
                if (!shapedWidth) cumulative[next] = cumulative[at]! + kern + paintUnitAdvance({ segment: char, glyph, feature }, m, span, measure)
                if (ligatures?.[char]) {
                    for (let position = at + 1; position < next; position++) shapedInteriors.set(position, unit)
                }
                if (previous) previous.next = unit
                previous = unit
            }
            at = next
        }
    }
    const width = (start: number, end: number): number => {
        if (start >= end) return 0
        if (shapedWidth) return shapedWidth(start, end)

        // A forced source break can divide a shaped unit. Re-shape the cut
        // edges and keep the prefix sums for the rest of the line.
        const first = shapedInteriors.get(start)
        const last = shapedInteriors.get(end)
        if (first && first === last) return penPositions(text.slice(start, end), m, first.span, measure).end
        const from = first ? first.index + first.segment.length : start
        const to = last?.index ?? end
        let advance = from < to ? cumulative[to]! - cumulative[from]! - leadingKern[from]! : 0
        let suffix: string | undefined
        if (first) {
            const pen = penPositions(text.slice(start, from), m, first.span, measure)
            suffix = pen.units.at(-1)
            advance += pen.end
            const next = first.next
            if (next && next.index < to) {
                if (next.index !== from) advance -= leadingKern[next.index]!
                advance += pairKernInk(m, first.span, suffix ?? '', next.glyph, measure)
            }
        }
        if (last) {
            const pen = penPositions(text.slice(to, end), m, last.span, measure)
            const previous = last.previous
            const left = previous && previous.index >= from ? previous.glyph
                : first && previous === first ? suffix : undefined
            advance += pen.end + pairKernInk(m, last.span, left ?? '', pen.units[0]!, measure)
        }
        return advance
    }
    const reserve = createTerminalReserve(painted, m, measure)
    let hasBearingBreak = false
    const lineStarts = [0]
    const lineWidthsInk: number[] = []
    const lineHyphens: boolean[] = []
    let start = 0
    let candidate: WrapBreak | undefined
    const deferred: WrapBreak[] = []
    let lastNonSpace = 0
    const unicodeBreaks = UNICODE_WRAP_UNIT.test(text) || text.includes(SOFT_HYPHEN)
        ? new Set(Array.from(unicodeLineBreaks.breaks(text), (boundary) => boundary.position))
        : undefined
    const breakWidth = (point: WrapBreak) => width(start, point.paintEnd) + (point.hyphenInk ?? 0)
    // Qt fits the final shaped glyph's overhang at a potential break. It
    // never adds that margin to the pen or to the next glyph's position.
    const exceedsLine = (advance: number, end: number, terminal: boolean, hyphen = false) => {
        if (advance > availInk) return true
        if (!terminal || reserve(start, end, hyphen, availInk - advance) <= availInk - advance) return false
        hasBearingBreak = true
        return true
    }
    const fitsBreak = (point: WrapBreak) =>
        !exceedsLine(breakWidth(point), point.paintEnd, true, point.hyphenInk !== undefined)
    const rememberBreak = (point: WrapBreak) => {
        if (point.hyphenInk !== undefined && !fitsBreak(point)) {
            deferred.push(point)
        } else {
            candidate = point
            deferred.length = 0
        }
    }
    let previousUnicodeUnit = false
    const finalHyphen = hyphens.get(text.length - 1)
    // Paint can switch faces inside a cluster. Fit only at source boundaries,
    // including the native standalone emoji-modifier breaks from wrapUnits.
    const boundaries: number[] = []
    for (const { index, segment } of wrapUnits(text)) {
        boundaries.push(index)
        const end = index + segment.length
        if (unicodeBreaks) {
            const unicodeUnit = UNICODE_WRAP_UNIT.test(segment)
            if ((unicodeUnit || previousUnicodeUnit) && index > (candidate?.next ?? start) && unicodeBreaks.has(index)) {
                rememberBreak({ next: index, paintEnd: lastNonSpace })
            }
            previousUnicodeUnit = unicodeUnit
        }
        if (segment === ' ' || /^ [\p{Mark}]+$/u.test(segment) || segment === ZERO_WIDTH_SPACE) {
            rememberBreak({ next: end, paintEnd: lastNonSpace })
            continue
        }
        if (segment === SOFT_HYPHEN && end < text.length) {
            const hyphenInk = hyphens.get(index)
            if (hyphenInk !== undefined && unicodeBreaks?.has(end)) rememberBreak({ next: end, paintEnd: index, hyphenInk })
            continue
        }
        const extra = end === text.length ? finalHyphen ?? 0 : 0
        const terminal = end === text.length || text[end] === ' ' || text[end] === ZERO_WIDTH_SPACE ||
            segment === '-' || !!unicodeBreaks?.has(end)
        while (index > start && exceedsLine(width(start, end) + extra, end, terminal, extra !== 0)) {
            const beforeDeferred = deferred[0]?.paintEnd
            let forced = beforeDeferred !== undefined && beforeDeferred > start ? beforeDeferred : index
            if (!candidate && forced === index) {
                // The whole word failed. Retry at grapheme boundaries, retaining
                // at least its first grapheme even when that glyph is too wide.
                for (let i = boundaries.length - 1; i > 0 && boundaries[i - 1]! > start; i--) {
                    if (!exceedsLine(width(start, forced), forced, true)) break
                    forced = boundaries[i - 1]!
                }
            }
            const selected = candidate ?? { next: forced, paintEnd: forced }
            lineWidthsInk.push(breakWidth(selected))
            lineHyphens.push(selected.hyphenInk !== undefined)
            lineStarts.push(selected.next)
            start = selected.next
            candidate = undefined
            // A hyphen that missed on the old line can fit after moving a
            // preceding word to its own line. Keep its original source offset.
            for (let i = deferred.length - 1; i >= 0; i--) {
                const point = deferred[i]!
                if (point.next <= start) {
                    deferred.splice(0, i + 1)
                    break
                }
                if (fitsBreak(point)) {
                    candidate = point
                    deferred.splice(0, i + 1)
                    break
                }
            }
        }
        lastNonSpace = end
        if (segment === '-') rememberBreak({ next: end, paintEnd: end })
    }
    lineWidthsInk.push(width(start, lastNonSpace) + (finalHyphen ?? 0))
    lineHyphens.push(finalHyphen !== undefined)
    return { lineStarts, lineWidthsInk, lineHyphens, direction, hasBearingBreak }
}

// The native body uses a fixed line spacing in addition to Qt's rounded
// typographic height. Heading styles use that height directly.
const BODY_LINE_SPACING_INK = 7.546875
const ARABIC_SCRIPT = /(?!\p{Default_Ignorable_Code_Point})\p{Script=Arabic}/u
const HEBREW_SCRIPT = /(?!\p{Default_Ignorable_Code_Point})\p{Script=Hebrew}/u

const EMOJI_EXTENTS = { ascent: 1900 / 2048, descent: 500 / 2048 }
const SECONDARY_EXTENTS = { ascent: 896 / 1000, descent: 408 / 1000 }
type LineFace = DeviceScriptFace | 'Emoji' | 'Japanese' | 'Arabic' | 'Hebrew' | 'Fallback' | 'Devanagari'
type ExtentItem = { start: number; end: number; faces: Set<LineFace> }

// One Qt script item can draw from several fallback fonts. All of its lines
// use the maximum ascent and descent of the faces actually selected. Resolve
// those faces from the same paint spans used for text and horizontal layout.
function fontExtentItems(spans: readonly TextSpan[], text: string, m: StyleMetrics, measure?: MeasureFn): ExtentItem[] {
    if (!/[^ -~]/.test(text)) return []
    const painted = textPaintSpans(spans)
    const levels = RTL_TEXT.test(text) || hasArabicNumberMark(text) ? bidi.getEmbeddingLevels(bidiSource(text)).levels : undefined
    const items = textFontItems(text, painted, levels).map(item => ({ ...item, faces: new Set<LineFace>() }))
    let nextItem = 0
    function add(start: number, end: number, face: LineFace) {
        while (nextItem < items.length && items[nextItem]!.end <= start) nextItem++
        for (let i = nextItem; i < items.length && items[i]!.start < end; i++) items[i]!.faces.add(face)
    }
    let offset = 0
    for (const span of scriptFontSpans(painted, m)) {
        const start = offset
        offset += span.text.length
        if (span.missingMark) continue
        const family = span.family ?? ''
        const explicit = span.cjkSymbolFace ?? (span.japaneseLocalized ? 'Japanese' : span.scriptFace)
        if (explicit) { add(start, offset, explicit); continue }
        if (/^'Weft (Devanagari|Indic secondary|Inherited) /.test(family)) { add(start, offset, 'Devanagari'); continue }
        if (/^'Weft (Fallback|Indic) /.test(family)) { add(start, offset, 'Fallback'); continue }
        if (!/[^ -~]/.test(span.text)) continue
        const primary = OPEN_FONT_ADVANCES[spanFontKey(m, span)]
        for (const { index, segment } of wrapUnits(span.text)) {
            const from = start + index
            const end = from + segment.length
            const emoji = availableEmojiParts(segment, measure, span.italic)
            if (emoji) {
                for (const part of emoji) if (part.family) add(from, end, part.family === EMOJI_FONT ? 'Emoji' : 'Japanese')
                continue
            }
            const presentation = measure?.emojiFontReady && emojiTextFace(segment, span.italic)
            if (presentation) { add(from, end, presentation); continue }
            const normalized = segment.normalize('NFC')
            if (primary?.[normalized] !== undefined) continue
            if (ARABIC_SCRIPT.test(segment) || hasArabicNumberMark(segment)) add(from, end, 'Arabic')
            if (HEBREW_SCRIPT.test(segment)) add(from, end, 'Hebrew')
            for (const ch of normalized) {
                if (primary?.[ch] !== undefined) continue
                if (openFallbackWidths.has(ch) && (ch === ZERO_WIDTH_SPACE || ch === WORD_JOINER ||
                    !/\p{Default_Ignorable_Code_Point}/u.test(ch))) add(from, end, 'Fallback')
                else if (devanagariWidths.has(ch)) add(from, end, 'Devanagari')
                else if (hasJapaneseAdvance(ch)) add(from, end, 'Japanese')
            }
        }
    }
    return items.filter(item => item.faces.size)
}

function lineMetrics(text: string, style: StyleMetrics, scripts: Set<LineFace>): { baseline: number; height: number } {
    const faces = Array.from(scripts, face => {
        if (face === 'Emoji') return EMOJI_EXTENTS
        if (face === 'Japanese' || face === 'Arabic' || face === 'Hebrew') return OPEN_SCRIPT_EXTENTS[face]
        if (face === 'Fallback') return DEVICE_SCRIPT_EXTENTS.Mono
        if (face === 'Devanagari') return SECONDARY_EXTENTS
        return DEVICE_SCRIPT_EXTENTS[face]
    }) as { ascent: number; descent: number }[]
    if (ARABIC_SCRIPT.test(text) || hasArabicNumberMark(text)) faces.push(OPEN_SCRIPT_EXTENTS.Arabic)
    if (HEBREW_SCRIPT.test(text)) faces.push(OPEN_SCRIPT_EXTENTS.Hebrew)
    const boxGlyphs = REQUIRES_STOCK_SHAPING.test(text)
        ? Array.from(wrapUnits(text.trimEnd()), ({ segment }) => {
            if (/^[\p{Default_Ignorable_Code_Point}\p{Control}]+$/u.test(segment)) return undefined
            return missingGlyph(segment, style.emInk, 400)?.family === SCRIPT_BOX_FONT
        }).filter(value => value !== undefined)
        : []
    const hasScriptBox = boxGlyphs.includes(true)
    const onlyScriptBoxes = hasScriptBox && !boxGlyphs.includes(false)
    if (hasScriptBox) faces.push({ ascent: 1, descent: 0 })
    if (!faces.length) return { baseline: style.baselineInk, height: style.lineStrideInk }

    const extra = style.emInk === BODY_EM_INK ? BODY_LINE_SPACING_INK : 0
    const primaryAscent = style.baselineInk - DOCUMENT_MARGIN_INK
    let ascent = primaryAscent
    // Using the rounded line height to infer descent adds the rounding
    // remainder back to the raw extents when fallback raises the baseline.
    let descent = onlyScriptBoxes ? 0 : toFixedInk(PRIMARY_DESCENT_EM * style.emInk)
    for (const face of faces) {
        ascent = Math.max(ascent, toFixedInk(face.ascent * style.emInk))
        descent = Math.max(descent, toFixedInk(face.descent * style.emInk))
    }
    const boxLeading = hasScriptBox ? Math.ceil(toFixedInk(.15) * style.emInk) : 0
    return { baseline: ascent + DOCUMENT_MARGIN_INK, height: Math.ceil(ascent + descent) + extra + boxLeading }
}

export type LayoutParagraph = Omit<TextParagraph, 'startId'>

/**
 * The one layout: line boxes + baselines in ink units relative to the text
 * top (posY). Anchors, the SVG renderer and hit boxes all consume this.
 */
export function layoutText(
    paragraphs: readonly LayoutParagraph[],
    widthInk: number,
    measure?: MeasureFn,
): { paras: ParagraphLayout[]; lastLineTopInk: number; bottomInk: number } {
    const paras: ParagraphLayout[] = []
    let previousBottom: number | undefined
    let lastLine = { top: 0, baseline: 0, bottom: BODY_LINE_STRIDE_INK }
    for (const p of paragraphs) {
        const m = metricsFor(p.style, p.sizeCode, p.indentLevel)
        const avail = Math.max(
            1,
            widthInk -
                (m.indentInk > 0 ? m.indentInk : DEVICE_TEXT_LEFT_MARGIN_INK) -
                DEVICE_TEXT_RIGHT_MARGIN_INK,
        )
        const lines = wrapParagraph(p.spans, m, avail, measure)
        const inset = m.indentInk || DEVICE_TEXT_LEFT_MARGIN_INK
        const lineLeftInk = lines.lineWidthsInk.map(width => lines.direction === 'rtl'
            ? widthInk - inset - width
            : inset)
        const text = p.spans.map(span => span.text).join('')
        const extentItems = fontExtentItems(p.spans, text, m, measure)
        let firstItem = 0
        let top = previousBottom === undefined ? 0 : previousBottom + m.marginTopInk
        const lineBoxes = lines.lineStarts.map((start, i) => {
            const end = lines.lineStarts[i + 1] ?? text.length
            while (firstItem < extentItems.length && extentItems[firstItem]!.end <= start) firstItem++
            const faces = new Set<LineFace>()
            for (let i = firstItem; i < extentItems.length && extentItems[i]!.start < end; i++) {
                for (const face of extentItems[i]!.faces) faces.add(face)
            }
            const extents = lineMetrics(text.slice(start, end), m, faces)
            const line = { top, baseline: top + extents.baseline, bottom: top + extents.height }
            top = line.bottom
            return line
        })
        paras.push({ ...lines, lineLeftInk, lineBoxes, style: p.style })
        lastLine = lineBoxes.at(-1)!
        previousBottom = lastLine.bottom
    }
    return { paras, lastLineTopInk: lastLine.top, bottomInk: lastLine.bottom }
}

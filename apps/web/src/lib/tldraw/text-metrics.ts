/** Shared layout for typed text, its hit boxes, and anchored ink. */

import bidiFactory from 'bidi-js'
import { Rules as LineBreakRules } from '@cto.af/linebreak'
import type { TextParagraph } from '@weft/rm-format'
import { RM_SCALE } from '@weft/rm-ink'
import { OPEN_FONT_ADVANCES, OPEN_FONT_KERNING, OPEN_FONT_LIGATURES, OPEN_SCRIPT_EXTENTS } from './noto-font-advances'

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

const IPA_FALLBACK = "'RM Noto IPA'"
const RTL_FALLBACK = "'RM Noto Sans Arabic', 'RM Noto Sans Hebrew'"

export const BODY_FAMILY = `${IPA_FALLBACK}, 'RM Noto Sans', ${RTL_FALLBACK}, sans-serif`
const SERIF_FAMILY = `${IPA_FALLBACK}, 'RM Noto Serif', ${RTL_FALLBACK}, serif`
export const SCRIPT_FONT_PRELOADS = [
    { font: "16px 'RM Noto IPA'", text: 'ɐ' },
    { font: "700 16px 'RM Noto IPA'", text: 'ɐ' },
    { font: "italic 16px 'RM Noto IPA'", text: 'ɐ' },
    { font: "16px 'RM Noto Sans Arabic'", text: 'سلام' },
    { font: "16px 'RM Noto Sans Hebrew'", text: 'שלום' },
]
export const TEXT_FONT_PRELOADS = [
    "10px 'RM Noto Sans'", "700 10px 'RM Noto Sans'", "italic 10px 'RM Noto Sans'",
    "16px 'RM Noto Serif'", "700 16px 'RM Noto Serif'",
]

/** body em 32 ink: the device's Qt pixelSize. */
export const BODY_EM_INK = 32
export const BODY_PX = BODY_EM_INK * RM_SCALE

/** marker right-align edge: indent minus this. */
export const MARKER_RIGHT_GAP_INK = 16.8125
/** markers draw this far (ink) below the text baseline. */
export const MARKER_BASELINE_DROP_INK = 0.40625

/** additive paragraph-step model: step(prev,cur) = STEP_D[prev] + STEP_A[cur],
 *  keyed by em, gauged A(32)=0. */
const STEP_D: Record<number, number> = { 32: 69.546875, 64: 70.390625, 36: 63.296875, 46: 66.046875 }
const STEP_A: Record<number, number> = { 32: 0, 64: 93.609375, 36: 19.703125, 46: 44.953125 }
/** first-line baseline from the column top. */
const FIRST_BASELINE: Record<number, number> = { 32: 33.59375, 64: 63.203125, 36: 37.296875, 46: 46.546875 }

export function paraStepInk(prevEm: number, curEm: number): number {
    return (STEP_D[prevEm] ?? STEP_D[32]!) + (STEP_A[curEm] ?? STEP_A[32]!)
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
    baselineInk: FIRST_BASELINE[32]!,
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
    baselineInk: FIRST_BASELINE[64]!,
    marginTopInk: 164 - 76,
}
const BOLD_PARA: StyleMetrics = {
    ...BODY,
    font: `500 ${36 * RM_SCALE}px ${BODY_FAMILY}`,
    css: { fontFamily: BODY_FAMILY, fontSizePx: 36 * RM_SCALE, fontWeight: 500 },
    emInk: 36,
    fontKey: 'sansMedium',
    lineStrideInk: 43,
    baselineInk: FIRST_BASELINE[36]!,
    marginTopInk: 83 - 43,
}

/** legacy size property (style-entry property 2): 1 XL serif (= HEADING),
 *  2 medium bold sans (= BOLD_PARA), 3 large serif @46. */
const SIZE3: StyleMetrics = {
    ...HEADING,
    font: `${46 * RM_SCALE}px ${SERIF_FAMILY}`,
    css: { fontFamily: SERIF_FAMILY, fontSizePx: 46 * RM_SCALE },
    emInk: 46,
    lineStrideInk: 55,
    baselineInk: FIRST_BASELINE[46]!,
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
    supportsShaping?: () => boolean
}

/** canvas measureText fallback for glyphs outside the device tables. */
export function canvasMeasure(): MeasureFn {
    let context: CanvasRenderingContext2D | null | undefined
    const getContext = () => {
        // Create the canvas only when measuring text outside the tables.
        if (context === undefined) {
            context = typeof document === 'undefined' ? null : document.createElement('canvas').getContext('2d')
        }
        return context
    }
    const measure: MeasureFn = (text, font, direction) => {
        const ctx = getContext()
        if (!ctx) return 0.55 * Number(font.match(/([\d.]+)px/)?.[1] ?? BODY_PX)
        ctx.font = font
        ctx.direction = direction ?? 'ltr'
        return ctx.measureText(text).width
    }
    measure.supportsShaping = () => getContext() !== null
    return measure
}

export const INK_PER_PX = 1 / RM_SCALE

export interface SpanStyle {
    bold?: boolean
    italic?: boolean
}

/** static-table key for an inline span within a style. The device drops
 *  overlapping bold+italic and renders plain; mirror that. (The write path
 *  sanitizes overlaps to italic-only, so both flags here means a
 *  device-authored crossing.) */
function spanFontKey(m: StyleMetrics, span?: SpanStyle): string {
    if (!span || (!span.bold && !span.italic) || (span.bold && span.italic)) return m.fontKey
    if (m.fontKey === 'sansRegular' || m.fontKey === 'sansMedium') {
        return span.italic ? 'sansItalic' : 'sansBold'
    }
    if (m.fontKey === 'serifSmall' && span.bold) return 'serifSmallBold'
    return m.fontKey // serif italics keep regular metrics
}

function openLigatures(font: string): Record<string, string> | undefined {
    return OPEN_FONT_LIGATURES[font === 'sansMedium' ? 'sansRegular' : font]
}

// The stock IPA Extensions repertoire uses Noto Sans, with the
// exception of U+0292 (ezh), which is present in the primary face.
const IPA_SCRIPT_FALLBACK = /[\u0250-\u0291\u0293-\u02af]/u

const SOFT_HYPHEN = '\u00ad'
const ZERO_WIDTH_SPACE = '\u200b'

function isHiddenBreak(text: string): boolean {
    return text === SOFT_HYPHEN || text === ZERO_WIDTH_SPACE
}

/** Glyph advance in ink units using the selected font profile. */
export function glyphAdvanceInk(
    ch: string,
    m: StyleMetrics,
    span?: SpanStyle,
    measure?: MeasureFn,
): number {
    if (isHiddenBreak(ch)) return 0
    const both = span?.bold && span?.italic
    const bold = span?.bold && !both
    if (IPA_SCRIPT_FALLBACK.test(ch)) {
        const known = OPEN_FONT_ADVANCES[bold ? 'sansBold' : 'sansRegular']?.[ch]
        if (known !== undefined) return known * m.emInk
    }
    const font = spanFontKey(m, span)
    const glyph = openLigatures(font)?.[ch] ?? ch
    const advance = OPEN_FONT_ADVANCES[font]?.[glyph]
    if (advance !== undefined) return advance * m.emInk
    if (measure) return measure(ch, canvasFont(m, span)) * INK_PER_PX
    return 0.55 * m.emInk
}

function canvasFont(m: StyleMetrics, span?: SpanStyle): string {
    const style = span?.italic && !span.bold ? 'italic ' : ''
    const weight = span?.bold && !span.italic ? 700 : m.css.fontWeight ?? 400
    return `${style}${weight} ${m.css.fontSizePx}px ${m.css.fontFamily}`
}

function pairKernInk(m: StyleMetrics, span: SpanStyle | undefined, previous: string, next: string): number {
    if (!previous) return 0
    const firstIPA = IPA_SCRIPT_FALLBACK.test(previous)
    const secondIPA = IPA_SCRIPT_FALLBACK.test(next)
    if (firstIPA !== secondIPA) return 0
    const face = firstIPA
        ? (span?.bold && !span.italic ? 'sansBold' : 'sansRegular')
        : spanFontKey(m, span)
    const pairs = OPEN_FONT_KERNING[face === 'sansMedium' ? 'sansRegular' : face]
    const ligatures = openLigatures(face)
    const left = pairs?.left[ligatures?.[previous] ?? previous]
    const right = pairs?.right[ligatures?.[next] ?? next]
    if (!pairs || left === undefined || right === undefined) return 0
    const pair = pairs.adjustments[left]?.[right]
    return pair ? Math.round(pair * m.emInk * 64 / pairs.unitsPerEm) / 64 : 0
}

/** Pen positions for a run: x offset of each glyph (from pen start) plus the
 *  final pen. Uses the same metrics as the wrapping pass. */
export function penPositions(
    text: string,
    m: StyleMetrics,
    span?: SpanStyle,
    measure?: MeasureFn,
): { xs: number[]; units: string[]; end: number } {
    const xs: number[] = []
    const units: string[] = []
    let pen = 0
    let previous = ''
    for (const ch of fontPaintUnits(text, m, span)) {
        if (isHiddenBreak(ch)) continue
        units.push(ch)
        pen += pairKernInk(m, span, previous, ch)
        xs.push(pen)
        pen += glyphAdvanceInk(ch, m, span, measure)
        previous = ch
    }
    return { xs, units, end: pen }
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
    /** Shared visual origin of each line (left edge in the column). */
    lineLeftInk: number[]
    /** Run shaping uses paragraph direction for every wrapped line. */
    direction?: TextDirection
    style: number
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
    yield* graphemes.segment(text)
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

/** Use default OpenType ligatures only between whole graphemes in the
 * same styled span. The unit retains the original source characters and
 * UTF-16 length so paint and line anchors agree with the editor. */
function* fontPaintUnits(text: string, metrics: StyleMetrics, span?: SpanStyle): Iterable<string> {
    const ligatures = openLigatures(spanFontKey(metrics, span))
    if (!ligatures || !text.includes('f')) {
        yield* paintUnits(text)
        return
    }
    const units = Array.from(paintUnits(text))
    for (let i = 0; i < units.length; i++) {
        const first = units[i]!
        if (first === 'f') {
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

type TextSpan = TextParagraph['spans'][number]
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

// Keep the established word breaks for Latin text. Use the Unicode
// boundaries for unspaced East Asian text, emoji and discretionary hyphens.
const UNICODE_WRAP_UNIT = /[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Ideographic}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}]/u
const unicodeLineBreaks = new LineBreakRules()

const bidi = bidiFactory()
const RTL_TEXT = /[\p{Script=Arabic}\p{Script=Hebrew}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u

function paragraphDirection(text: string): TextDirection | undefined {
    if (!RTL_TEXT.test(text)) return undefined
    const level = bidi.getEmbeddingLevels(text).paragraphs[0]?.level ?? 0
    return level % 2 ? 'rtl' : 'ltr'
}

/** Shaped text must be measured in the same contiguous styled runs that
 * the SVG lays out. Measuring Arabic as isolated letters loses joins and
 * ligatures and can then put a whole word on the wrong line. */
function measureShapedText(spans: readonly TextSpan[], m: StyleMetrics, measure: MeasureFn, direction: TextDirection) {
    let offset = 0
    const records = spans.map(span => {
        const record = { start: offset, end: offset + span.text.length, text: span.text, font: canvasFont(m, span) }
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
            const text = r.text.slice(Math.max(0, start - r.start), Math.min(end, r.end) - r.start)
                .replace(/[\u00ad\u200b]/g, '')
            if (text) advance += measure(text, r.font, direction)
        }
        return advance * INK_PER_PX
    }
}

type WrapBreak = { next: number; paintEnd: number; hyphenInk?: number }

interface MeasuredUnit {
    index: number
    segment: string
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
): Pick<ParagraphLayout, 'lineStarts' | 'lineWidthsInk' | 'lineHyphens' | 'direction'> {
    const text = spans.map((s) => s.text).join('')
    const direction = paragraphDirection(text)
    const painted = textPaintSpans(spans)
    const shapedWidth = measure && direction && (measure.supportsShaping?.() ?? true)
        ? measureShapedText(painted, m, measure, direction)
        : undefined
    const cumulative = new Float64Array(text.length + 1)
    const hyphens = new Map<number, number>()
    const leadingKern = new Float64Array(text.length)
    const measuredUnits: MeasuredUnit[] = []
    const ligatureInteriors = new Map<number, MeasuredUnit>()
    let at = 0
    for (const span of painted) {
        const ligatures = openLigatures(spanFontKey(m, span))
        let previous: MeasuredUnit | undefined
        for (const char of fontPaintUnits(span.text, m, span)) {
            const unit: MeasuredUnit = { index: at, segment: char, span, previous }
            measuredUnits.push(unit)
            const next = at + char.length
            if (isHiddenBreak(char)) {
                if (char === SOFT_HYPHEN) {
                    hyphens.set(at, glyphAdvanceInk('-', m, span, measure) +
                        pairKernInk(m, span, previous?.segment ?? '', '-'))
                }
                cumulative[next] = cumulative[at]!
            } else {
                const kern = pairKernInk(m, span, previous?.segment ?? '', char)
                leadingKern[at] = kern
                if (!shapedWidth) cumulative[next] = cumulative[at]! + kern + glyphAdvanceInk(char, m, span, measure)
                if (ligatures?.[char]) {
                    for (let position = at + 1; position < next; position++) ligatureInteriors.set(position, unit)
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

        // A forced source break can divide a Latin ligature. Re-shape just
        // the cut edges, keeping the prefix sums for the rest of the line.
        const first = ligatureInteriors.get(start)
        const last = ligatureInteriors.get(end)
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
                advance += pairKernInk(m, first.span, suffix ?? '', next.segment)
            }
        }
        if (last) {
            const pen = penPositions(text.slice(to, end), m, last.span, measure)
            const previous = last.previous
            const left = previous && previous.index >= from ? previous.segment
                : first && previous === first ? suffix : undefined
            advance += pen.end + pairKernInk(m, last.span, left ?? '', pen.units[0]!)
        }
        return advance
    }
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
    const rememberBreak = (point: WrapBreak) => {
        if (point.hyphenInk !== undefined && breakWidth(point) > availInk) {
            deferred.push(point)
        } else {
            candidate = point
            deferred.length = 0
        }
    }
    let previousUnicodeUnit = false
    const finalHyphen = hyphens.get(text.length - 1)
    const needsUnicodeSegmentation = !/^[ -~]*$/.test(text)
    const units = ligatureInteriors.size || (needsUnicodeSegmentation && typeof Intl.Segmenter !== 'function')
        ? wrapUnits(text)
        : measuredUnits
    for (const { index, segment } of units) {
        const end = index + segment.length
        if (unicodeBreaks) {
            const unicodeUnit = UNICODE_WRAP_UNIT.test(segment)
            if ((unicodeUnit || previousUnicodeUnit) && index > (candidate?.next ?? start) && unicodeBreaks.has(index)) {
                rememberBreak({ next: index, paintEnd: lastNonSpace })
            }
            previousUnicodeUnit = unicodeUnit
        }
        if (segment === ' ' || segment === ZERO_WIDTH_SPACE) {
            rememberBreak({ next: end, paintEnd: lastNonSpace })
            continue
        }
        if (segment === SOFT_HYPHEN && end < text.length) {
            const hyphenInk = hyphens.get(index)
            if (hyphenInk !== undefined && unicodeBreaks?.has(end)) rememberBreak({ next: end, paintEnd: index, hyphenInk })
            continue
        }
        const extra = end === text.length ? finalHyphen ?? 0 : 0
        while (index > start && width(start, end) + extra > availInk) {
            const beforeDeferred = deferred[0]?.paintEnd
            const forced = beforeDeferred !== undefined && beforeDeferred > start ? beforeDeferred : index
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
                if (breakWidth(point) <= availInk) {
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
    return { lineStarts, lineWidthsInk, lineHyphens, direction }
}

const DOCUMENT_MARGIN_INK = 4
// The native body uses a fixed line spacing in addition to Qt's rounded
// typographic height. Heading styles use that height directly.
const BODY_LINE_SPACING_INK = 7.546875
const ARABIC_SCRIPT = /(?!\p{Default_Ignorable_Code_Point})\p{Script=Arabic}/u
const HEBREW_SCRIPT = /(?!\p{Default_Ignorable_Code_Point})\p{Script=Hebrew}/u
const toFixedInk = (value: number) => Math.floor(value * 64) / 64

// Qt gathers fallback extents before wrapping. A Latin script item can
// therefore set the line height on both sides of a soft wrap. Inline marks
// delimit script items, as do changes to a different strong script.
const LATIN_SCRIPT_ITEM = /(?:(?![\p{Extended_Pictographic}\p{Regional_Indicator}])[\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}])+/gu

function ipaFallbackRuns(spans: readonly TextSpan[], text: string): { start: number; end: number }[] {
    if (!IPA_SCRIPT_FALLBACK.test(text)) return []
    const runs: { start: number; end: number }[] = []
    let spanStart = 0
    for (const span of textPaintSpans(spans)) {
        for (const match of span.text.matchAll(LATIN_SCRIPT_ITEM)) {
            if (IPA_SCRIPT_FALLBACK.test(match[0])) {
                const start = spanStart + match.index
                runs.push({ start, end: start + match[0].length })
            }
        }
        spanStart += span.text.length
    }
    return runs
}

function lineMetrics(text: string, style: StyleMetrics, ipa: boolean): { baseline: number; height: number } {
    // Arabic has larger extents than either of the other open fallbacks,
    // and Noto Sans has slightly larger extents than Noto Sans Hebrew.
    const face = ARABIC_SCRIPT.test(text) ? OPEN_SCRIPT_EXTENTS.Arabic
        : ipa ? OPEN_SCRIPT_EXTENTS.IPA
        : HEBREW_SCRIPT.test(text) ? OPEN_SCRIPT_EXTENTS.Hebrew : undefined
    if (!face) return { baseline: style.baselineInk, height: style.lineStrideInk }

    const extra = style.emInk === BODY_EM_INK ? BODY_LINE_SPACING_INK : 0
    const ascent = Math.max(style.baselineInk - DOCUMENT_MARGIN_INK, toFixedInk(face.ascent * style.emInk))
    const nativeHeight = style.lineStrideInk - extra
    const descent = Math.max(nativeHeight - (style.baselineInk - DOCUMENT_MARGIN_INK),
        toFixedInk(face.descent * style.emInk))
    return { baseline: ascent + DOCUMENT_MARGIN_INK, height: Math.ceil(ascent + descent) + extra }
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
    let previous: { baseline: number; descentDelta: number; em: number } | undefined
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
        const fallbackRuns = ipaFallbackRuns(p.spans, text)
        let nextFallback = 0
        let top = previous
            ? previous.baseline + paraStepInk(previous.em, m.emInk) + previous.descentDelta - m.baselineInk
            : 0
        const lineBoxes = lines.lineStarts.map((start, i) => {
            const end = lines.lineStarts[i + 1] ?? text.length
            while (fallbackRuns[nextFallback] && fallbackRuns[nextFallback]!.end <= start) nextFallback++
            const fallback = fallbackRuns[nextFallback]
            const extents = lineMetrics(text.slice(start, end), m, fallback !== undefined && fallback.start < end)
            const line = { top, baseline: top + extents.baseline, bottom: top + extents.height }
            top = line.bottom
            return line
        })
        paras.push({ ...lines, lineLeftInk, lineBoxes, style: p.style })
        lastLine = lineBoxes.at(-1)!
        previous = {
            baseline: lastLine.baseline,
            descentDelta: (lastLine.bottom - lastLine.baseline) - (m.lineStrideInk - m.baselineInk),
            em: m.emInk,
        }
    }
    return { paras, lastLineTopInk: lastLine.top, bottomInk: lastLine.bottom }
}

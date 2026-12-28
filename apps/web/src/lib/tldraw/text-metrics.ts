/** Shared layout for typed text, its hit boxes, and anchored ink. */

import type { TextParagraph } from '@weft/rm-format'
import { RM_SCALE } from '@weft/rm-ink'
import { nativeList } from './native-list'
import measured from './stock-text-metrics.generated.json'
import { OPEN_FONT_ADVANCES, OPEN_FONT_CELLS, OPEN_FONT_LEFTS, OPEN_FONT_UNITS } from './noto-font-advances'
import { nativeFontProfile, PROFILE_SANS, PROFILE_SERIF, usesNativeFontFaces } from './native-font-profile'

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

export const BODY_FAMILY = usesNativeFontFaces
    ? `'${PROFILE_SANS}', 'RM Noto Sans', sans-serif`
    : "'RM Noto Sans', sans-serif"
const SERIF_FAMILY = usesNativeFontFaces
    ? `'${PROFILE_SERIF}', 'RM Noto Serif', serif`
    : "'RM Noto Serif', serif"
/** body em 32 ink: the device's Qt pixelSize. */
export const BODY_EM_INK = 32
export const BODY_PX = BODY_EM_INK * RM_SCALE

/** marker right-align edge: indent minus this. */
export const MARKER_RIGHT_GAP_INK = 16.8125
/** markers draw this far (ink) below the text baseline. */
export const MARKER_BASELINE_DROP_INK = 0.40625

/** additive paragraph-step model: step(prev,cur) = STEP_D[prev] + STEP_A[cur],
 *  keyed by em, gauged A(32)=0. */
const STEP_D: Record<number, number> = { 32: 69.546875, 64: 70.40625, 36: 63.296875, 46: 66.046875 }
const STEP_A: Record<number, number> = { 32: 0, 64: 93.609375, 36: 19.703125, 46: 44.953125 }
/** first-line baseline from the column top. */
const FIRST_BASELINE: Record<number, number> = { 32: 33.59375, 64: 63.1875, 36: 37.296875, 46: 46.546875 }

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

export function metricsFor(style: number, sizeCode?: number, indentLevel?: number): StyleMetrics {
    if (sizeCode === 1) return HEADING
    if (sizeCode === 2) return BOLD_PARA
    if (sizeCode === 3) return SIZE3
    const list = nativeList(style, indentLevel)
    if (!list) return style === 2 ? HEADING : style === 3 ? BOLD_PARA : BODY
    const { depth, type, checked } = list
    const indentInk = 52 + 48 * depth
    if (type === 'taskList') return {
        ...BODY, indentInk,
        checkbox: { xInk: 10.666667 + 48 * depth, checked },
        ...(checked && { strike: true }),
    }
    const glyph = type === 'orderedList' ? '#' : nativeBulletGlyph(depth)
    return { ...BODY, indentInk, marker: { glyph, xInk: 24 + 48 * depth } }
}

export type MeasureFn = (text: string, font: string) => number

/** canvas measureText fallback for glyphs outside the device tables. */
export function canvasMeasure(): MeasureFn {
    let ctx: CanvasRenderingContext2D | null | undefined
    return (text, font) => {
        // Create a canvas only if a glyph was absent from our tables. Tests
        // and non-browser consumers use the same estimate as no measurer.
        if (ctx === undefined) {
            ctx = typeof document === 'undefined' ? null : document.createElement('canvas').getContext('2d')
        }
        if (!ctx) return 0.55 * Number(font.match(/([\d.]+)px/)?.[1] ?? BODY_PX)
        ctx.font = font
        return ctx.measureText(text).width
    }
}

export const INK_PER_PX = 1 / RM_SCALE

export interface SpanStyle {
    bold?: boolean
    italic?: boolean
}

/** Only settle faces used by this page's SVG text. Glyph measurement
 * already uses the same styles and reflows when these faces arrive. */
export function nativeTextFontSpecs(paragraphs: TextParagraph[]): Set<string> {
    const specs = new Set<string>()
    for (const paragraph of paragraphs) {
        const metrics = metricsFor(paragraph.style, paragraph.sizeCode, paragraph.indentLevel)
        const family = metrics.css.fontFamily.split(',')[0]!
        if (metrics.marker) specs.add(`400 10px ${family}`)
        for (const span of paragraph.spans) {
            if (!span.text.trim()) continue
            const italic = span.italic ? 'italic ' : ''
            const weight = span.bold ? 700 : metrics.css.fontWeight ?? 400
            specs.add(`${italic}${weight} 10px ${family}`)
        }
    }
    return specs
}

function spanFontKey(m: StyleMetrics, span?: SpanStyle): string {
    if (!span || (!span.bold && !span.italic)) return m.fontKey
    if (m.fontKey === 'sansRegular' || m.fontKey === 'sansMedium') {
        return span.italic ? (span.bold ? 'sansBoldItalic' : 'sansItalic') : 'sansBold'
    }
    if (m.fontKey === 'serifSmall') {
        const italicKey = span.bold ? 'serifSmallBoldItalic' : 'serifSmallItalic'
        if (span.italic && nativeFontProfile?.staticAdvances[italicKey]) return italicKey
        if (span.bold) return 'serifSmallBold'
    }
    return m.fontKey
}

// From independent stock PDF pen deltas in 1/64 native units. Only the
// four observed sizes and printable ASCII are covered. Native profiles own
// their entire shaping path, including unavailable-glyph fallback.
type StockFace = { advances: number[]; pairs: Record<string, number | undefined> }
const stock: Record<number, StockFace[]> = measured

function stockFace(m: StyleMetrics, span?: SpanStyle) {
    return stock[m.emInk]?.[(span?.bold ? 1 : 0) + (span?.italic ? 2 : 0)]
}

function kernTable(m: StyleMetrics, span?: SpanStyle) {
    return nativeFontProfile ? nativeFontProfile.kerning[spanFontKey(m, span)] : stockFace(m, span)?.pairs
}

// Use Noto for glyph outlines while retaining measured pens and baselines.
// The open fallback covers printable ASCII at the four observed em sizes.
// Do not split a grapheme or substitute metrics in a staged native profile.
const facesBySize = new Map([BODY, BOLD_PARA, SIZE3, HEADING].map(m => [m.emInk, m]))
type PaintRun = SpanStyle & { text: string; xs: number[] }
type Part = { text: string; x: string; scale: number; run: PaintRun }
export function svgTextParts(runs: PaintRun[], emInk: number): Part[] {
    const m = nativeFontProfile ? undefined : facesBySize.get(emInk)
    if (!m) return runs.map(run => ({ run, text: run.text, x: run.xs.join(' '), scale: 1 }))
    const unit = emInk / OPEN_FONT_UNITS
    const factors = runs.map(run => new Float64Array(run.xs.length).fill(1))
    let previous: { scales: Float64Array; i: number; x: number; right: number; low: number; high: number } | undefined
    // Fit each outline to the advance, including negative kerning. A second
    // glyph can extend to the left of its own pen. Share that adjustment
    // across the pair so narrow punctuation remains visible before italic J.
    for (const [j, run] of runs.entries()) {
        const { text, xs } = run
        const face = stockFace(m, run)
        const key = spanFontKey(m, run)
        const font = key === 'sansMedium' ? 'sansRegular' : key
        // Only the open serif faces use browser-synthesized italics.
        // Include the slanted outline in the same cell and pair tests.
        const cells = OPEN_FONT_CELLS[run.italic && font.startsWith('serif') ? font + 'Slanted' : font]
        const scales = factors[j]!
        for (const [i, x] of xs.entries()) {
            const cluster = text.length !== xs.length
            const code = cluster ? -1 : text.charCodeAt(i)
            const edge = cells?.[code - 33]
            const ticks = face?.advances[code - 32]
            if (!edge || !ticks) {
                // Preserve the neighbor's pen, full accent and shaping.
                // NFC is only a lookup key, including for a multi-unit
                // cluster emitted as a single SVG chunk.
                if (previous && (cluster || code > 126)) {
                    const ch = cluster ? text.normalize('NFC') : text[i]!
                    let overhang = OPEN_FONT_LEFTS[font]?.[ch]
                    if (!overhang && cluster && /^\p{L}\p{M}+$/u.test(ch)) {
                        const base = String.fromCodePoint(ch.codePointAt(0)!)
                        const cell = cells?.[base.charCodeAt(0) - 33]
                        overhang = cell && cell[0] < 0 ? [cell[0], cell[3], cell[4]] : OPEN_FONT_LEFTS[font]?.[base]
                    }
                    if (overhang && overhang[1] < previous.high && overhang[2] > previous.low) {
                        const left = overhang[0]!
                        const space = x - previous.x - 0.5
                        const room = space + left * unit
                        if (space > 0 && room < previous.right) {
                            if (room >= previous.right / 2) {
                                previous.scales[previous.i]! *= room / previous.right
                            } else {
                                // With a deep overhang even a zero-width
                                // first glyph may be insufficient. Fit the
                                // two outlines together as for ASCII below.
                                scales[i] = space / (previous.right - left * unit)
                                previous.scales[previous.i]! *= scales[i]!
                            }
                        }
                    }
                }
                previous = undefined
                continue
            }
            const [left, right, advance, low, high] = edge
            const cell = Math.min(ticks / 64, (xs[i + 1] ?? Infinity) - x)
            let scale = Math.min(1, cell / (unit * Math.max(right, advance)))
            if (previous) {
                // Reserve half a native pixel for raster rounding.
                const space = x - previous.x - 0.5
                const ink = previous.right - Math.min(0, left * unit * scale)
                if (space > 0 && ink > space) {
                    const ratio = space / ink
                    previous.scales[previous.i]! *= ratio
                    scale *= ratio
                }
            }
            scales[i] = scale
            previous = { scales, i, x, right: right * unit * scale, low, high }
        }
    }

    const parts: Part[] = []
    runs.forEach((run, j) => {
        const scales = factors[j]!
        for (let i = 0; i < scales.length;) {
            const scale = scales[i]!
            let end = i + 1
            while (end < scales.length && scales[end] === scale) end++
            const x = run.xs.slice(i, end).map(value => value / scale).join(' ')
            const text = run.xs.length === 1 ? run.text : run.text.slice(i, end)
            parts.push({ run, x, text, scale })
            i = end
        }
    })
    return parts
}

const PROFILE_ADVANCE_TABLE: Record<number, string> = {
    32: 'sans32', 36: 'med36', 46: 'serif46', 64: 'serif64',
}

/** Glyph advance in ink units using the selected font profile. */
export function glyphAdvanceInk(
    ch: string,
    m: StyleMetrics,
    span?: SpanStyle,
    measure?: MeasureFn,
): number {
    const italic = span?.italic
    const bold = span?.bold
    const font = spanFontKey(m, span)
    if (nativeFontProfile) {
        const key = !bold && !italic ? PROFILE_ADVANCE_TABLE[m.emInk]
            : m.emInk === 32 && !(bold && italic) ? italic ? 'ital32' : 'bold32' : undefined
        const hinted = key === undefined ? undefined : nativeFontProfile.advances[key]?.[ch]
        const design = nativeFontProfile.staticAdvances[font]?.[ch]
        if (design !== undefined) {
            // The stock faces have 1000 design units per em. Quantize each
            // glyph before advancing the pen, as in the FreeType 26.6 layout.
            const units = Math.round(design * 1000)
            const scale = Math.floor((m.emInk * 64 * 65536 + 500) / 1000)
            return Math.floor((units * scale + 32) / 65536) / 64
        }
        if (hinted !== undefined) return hinted * m.emInk
    } else {
        if (ch.length === 1) {
            const observed = stockFace(m, span)?.advances[ch.charCodeAt(0) - 32]
            if (observed !== undefined) return observed / 64
        }
        const advance = OPEN_FONT_ADVANCES[font]?.[ch]
        if (advance !== undefined) return advance * m.emInk
    }
    if (measure) {
        const style = italic ? 'italic ' : ''
        const weight = bold ? 700 : m.css.fontWeight ?? 400
        return measure(ch, `${style}${weight} ${m.css.fontSizePx}px ${m.css.fontFamily}`) * INK_PER_PX
    }
    return 0.55 * m.emInk
}

function pairKernInk(
    table: Record<string, number | undefined> | undefined,
    previous: string,
    next: string,
    emInk: number,
): number {
    const pair = previous && table?.[previous + next]
    if (!pair) return 0
    return nativeFontProfile ? Math.round(pair * emInk * 64 / 1000) / 64 : pair / 64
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
    const kerning = kernTable(m, span)
    for (const ch of paintUnits(text)) {
        units.push(ch)
        pen += pairKernInk(kerning, previous, ch, m.emInk)
        xs.push(pen)
        pen += glyphAdvanceInk(ch, m, span, measure)
        previous = ch
    }
    return { xs, units, end: pen }
}

export interface ParagraphLayout {
    /** ink-unit top of the paragraph's FIRST line box, relative to text top. */
    topInk: number
    /** first line's alphabetic baseline, relative to text top. */
    firstBaselineInk: number
    /** baseline offset within each line box (baseline - top). */
    baselineOffsetInk: number
    lineStrideInk: number
    /** UTF-16 offsets at grapheme boundaries, shared with native char IDs. */
    lineStarts: number[]
    /** Painted advance of each line, excluding trailing ASCII spaces. */
    lineWidthsInk: number[]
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

type TextSpan = TextParagraph['spans'][number]

/** A formatting mark inside a grapheme is not a shaping boundary: keep the
 * cluster whole for display, with the style of its first code unit. Native
 * source ranges and serialized formatting are left untouched. */
export function graphemePaintSpans(spans: readonly TextSpan[]): readonly TextSpan[] {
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

/** Measure the same styled segments the SVG paints. Prefix positions keep
 * the greedy wrapping pass linear, even for a long line with no breaks. */
function wrapParagraph(
    spans: readonly TextParagraph['spans'][number][],
    m: StyleMetrics,
    availInk: number,
    measure?: MeasureFn,
): { lineStarts: number[]; lineWidthsInk: number[] } {
    const text = spans.map((s) => s.text).join('')
    const cumulative = new Float64Array(text.length + 1)
    const leadingKern = new Float64Array(text.length)
    let at = 0
    for (const span of graphemePaintSpans(spans)) {
        const kerning = kernTable(m, span)
        let previous = ''
        for (const char of paintUnits(span.text)) {
            const kern = pairKernInk(kerning, previous, char, m.emInk)
            const next = at + char.length
            leadingKern[at] = kern
            cumulative[next] = cumulative[at]! + kern + glyphAdvanceInk(char, m, span, measure)
            at = next
            previous = char
        }
    }
    // The first glyph on a new line doesn't kern against the previous line.
    const width = (start: number, end: number) =>
        start < end ? cumulative[end]! - cumulative[start]! - leadingKern[start]! : 0
    const lineStarts = [0]
    const lineWidthsInk: number[] = []
    let start = 0
    let candidate = 0
    let candidateEnd = 0
    let lastNonSpace = 0
    for (const { index, segment } of wrapUnits(text)) {
        const end = index + segment.length
        if (segment === ' ') {
            candidate = end
            candidateEnd = lastNonSpace
            continue // trailing spaces neither force wrapping nor count in width
        }
        while (index > start && width(start, end) > availInk) {
            const keepWord = candidate > start
            const breakAt = keepWord ? candidate : index
            lineWidthsInk.push(width(start, keepWord ? candidateEnd : index))
            lineStarts.push(breakAt)
            start = breakAt
            candidate = start
        }
        lastNonSpace = end
        if (segment === '-') candidate = candidateEnd = end
    }
    lineWidthsInk.push(width(start, lastNonSpace))
    return { lineStarts, lineWidthsInk }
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
    let prevBaseline: number | null = null
    let prevEm = 32
    let lastTop = 0
    let lastStride = BODY_LINE_STRIDE_INK
    for (const p of paragraphs) {
        const m = metricsFor(p.style, p.sizeCode, p.indentLevel)
        const avail = Math.max(
            1,
            widthInk -
                (m.indentInk > 0 ? m.indentInk : DEVICE_TEXT_LEFT_MARGIN_INK) -
                DEVICE_TEXT_RIGHT_MARGIN_INK,
        )
        const lines = wrapParagraph(p.spans, m, avail, measure)
        const nativeTop = paras.length ? lastTop + lastStride + m.marginTopInk : 0
        const firstBaseline: number = nativeFontProfile ? nativeTop + m.baselineInk
            : prevBaseline === null ? m.baselineInk : prevBaseline + paraStepInk(prevEm, m.emInk)
        const topInk = nativeFontProfile ? nativeTop : firstBaseline - m.baselineInk
        paras.push({
            topInk,
            firstBaselineInk: firstBaseline,
            baselineOffsetInk: m.baselineInk,
            lineStrideInk: m.lineStrideInk,
            ...lines,
            style: p.style,
        })
        const lineOffset = (lines.lineStarts.length - 1) * m.lineStrideInk
        const lastBaseline: number = firstBaseline + lineOffset
        lastTop = nativeFontProfile ? topInk + lineOffset : lastBaseline - m.baselineInk
        lastStride = m.lineStrideInk
        prevBaseline = lastBaseline
        prevEm = m.emInk
    }
    return {
        paras,
        lastLineTopInk: lastTop,
        bottomInk: lastTop + lastStride,
    }
}

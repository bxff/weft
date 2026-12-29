/** Shared layout for typed text, its hit boxes, and anchored ink. */

import type { TextParagraph } from '@weft/rm-format'
import { RM_SCALE } from '@weft/rm-ink/pure'
import { rowProvider, type NativeRow } from './native-row-provider'
import { LineBreaker } from 'linebreak'
import { OPEN_FONT_ADVANCES } from './noto-font-advances'
import { type FaceMetrics, nativeFontProfile, PROFILE_SANS, PROFILE_SERIF, usesNativeFontFaces } from './native-font-profile'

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

/** Native style property 3 overrides the legacy style, including checkboxes.
 * Depth k places its text at 52 + 48k and its marker at 24 + 48k. */
export function indentMetrics(level: number): StyleMetrics {
    const k = Math.max(0, level)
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
    if (indentLevel !== undefined && indentLevel >= 0) {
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

export function columnWidthInk(editorWidth: number): number {
    // Native columns store a float32. Undoing the editor scale in double
    // precision can put an exact fit just under its original wrap boundary.
    return Math.fround(editorWidth / RM_SCALE)
}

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

const PROFILE_ADVANCE_TABLE: Record<number, string> = {
    32: 'sans32', 36: 'med36', 46: 'serif46', 64: 'serif64',
}

// Source text and its character clocks always retain their original spelling.
function metricKey(unit: string) {
    if (unit === '\u00a0') return ' '
    if (unit === 'ﬁ') return 'fi'
    if (unit === 'ﬂ') return 'fl'
    return unit.length < 2 ? unit : unit.replaceAll('\u00ad', '').normalize('NFC')
}

function advanceInInk(units: number, em: number, size: number) {
    const scale = Math.floor((size * 64 * 65536 + Math.floor(em / 2)) / em)
    return Math.floor((units * scale + 32) / 65536) / 64
}

function advanceKey(m: StyleMetrics, span?: SpanStyle) {
    return !span?.bold && !span?.italic ? PROFILE_ADVANCE_TABLE[m.emInk]
        : m.emInk === 32 && !(span?.bold && span.italic) ? span?.italic ? 'ital32' : 'bold32' : undefined
}

function fallbackFace(ch: string, m: StyleMetrics, span?: SpanStyle) {
    const profile = nativeFontProfile
    const family = profile?.fallbackFaces?.[m.fontKey]
    if (!family || !profile || /^(?:\t|\u00ad|\u200b|\u00a0)$/.test(ch)) return
    const face = family.faces.find(f => Object.hasOwn(f.advances, ch))
    if (!face) return
    const key = advanceKey(m, span)
    const font = spanFontKey(m, span)
    const table = profile.staticAdvances[font]
    if (table?.[ch] !== undefined || (profile.latinKerning?.[font] && table?.[metricKey(ch)] !== undefined) ||
        (key && profile.advances[key]?.[ch] !== undefined)) return
    return face
}

/** Glyph advance in ink units using the selected font profile. */
export function glyphAdvanceInk(
    ch: string,
    m: StyleMetrics,
    span?: SpanStyle,
    measure?: MeasureFn,
): number {
    if (ch === '\u00ad' || ch === '\u200b') return 0
    if (ch === '\u00a0') ch = ' '
    const italic = span?.italic
    const bold = span?.bold
    const font = spanFontKey(m, span)
    if (nativeFontProfile) {
        const key = advanceKey(m, span)
        const hinted = key === undefined ? undefined : nativeFontProfile.advances[key]?.[ch]
        const table = nativeFontProfile.staticAdvances[font]
        const latin = nativeFontProfile.latinKerning?.[font]
        const design = table?.[ch] ?? (latin && table?.[metricKey(ch)])
        if (design !== undefined) {
            // Earlier stock bundles used 1000 design units per em. Quantize
            // each glyph before advancing the pen, as in the 26.6 layout.
            const em = latin?.unitsPerEm ?? 1000
            const units = Math.round(design * em)
            return advanceInInk(units, em, m.emInk)
        }
        if (hinted !== undefined) return hinted * m.emInk
        const fallback = fallbackFace(ch, m, span)
        if (fallback) return advanceInInk(fallback.advances[ch]!, fallback.unitsPerEm, m.emInk)
    } else {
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
    face: string | undefined,
    previous: string,
    next: string,
    emInk: number,
): number {
    if (!previous || !next || !face || !nativeFontProfile) return 0
    const table = nativeFontProfile.latinKerning?.[face]
    const pairs = nativeFontProfile.kerning[face]
    const a = table ? metricKey(previous) : previous === '\u00a0' ? ' ' : previous
    const b = table ? metricKey(next) : next === '\u00a0' ? ' ' : next
    const l = table?.left[a], r = table?.right[b]
    const single = a.length === 1 && b.length === 1
    const pair = single && pairs && (Object.hasOwn(pairs, a + b) || (a <= '~' && b <= '~'))
        ? pairs[a + b] : l === undefined || r === undefined ? 0 : table?.values[l]?.[r]
    return pair ? Math.round(pair * emInk * 64 / 1000) / 64 : 0
}

/** Pen positions for a run: x offset of each glyph (from pen start) plus the
 *  final pen. Uses the same metrics as the wrapping pass. */
export function penPositions(text: string, m: StyleMetrics, span?: SpanStyle, measure?: MeasureFn, lineOffset = 0) {
    return positionUnits(paintUnits(text, m, span), m, span, measure, lineOffset)
}

function positionUnits(
    shaped: string | string[], m: StyleMetrics, span: SpanStyle | undefined,
    measure: MeasureFn | undefined, lineOffset: number, after = '', next = '',
) {
    const xs: number[] = []
    const units: string[] = []
    let pen = 0
    const kerning = nativeFontProfile ? spanFontKey(m, span) : undefined
    const latin = kerning && nativeFontProfile?.latinKerning?.[kerning]
    for (let i = 0; i < shaped.length; i++) {
        const ch = shaped[i]!
        units.push(ch)
        pen += pairKernInk(kerning, shaped[i - 1] ?? '', latin && ch === '\u00ad' ? shaped[i + 1] ?? after : ch, m.emInk)
        xs.push(pen)
        pen += ch === '\t' ? tabAdvance(lineOffset + pen) : glyphAdvanceInk(ch, m, span, measure)
    }
    // The font shapes a word before the line is cut. The pair adjustment
    // belongs to the last glyph of this row, even at a soft wrap.
    if (latin && after) pen += pairKernInk(kerning, units.at(-1) ?? '', after === '\u00ad' ? next : after, m.emInk)
    return { xs, units, end: pen }
}

function tabAdvance(pen: number): number {
    // Qt rounds the quotient to 26.6 before truncating the tab index.
    // A pen half a quotient tick short already reaches the next stop.
    const stop = 48
    return (Math.floor((pen + stop / 128) / stop) + 1) * stop - pen
}

type LineBox = { top: number; baseline: number; height: number }
export interface ParagraphLayout {
    glyphRows?: NativeRow[]
    /** Set only when at least one wrapped row uses another face. */
    lineBoxes?: LineBox[]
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
    /** First offset that inherits word-only wrapping from a previous line. */
    wordsOnlyFrom?: number
    style: number
}

export function lineBox(p: ParagraphLayout, row: number): LineBox {
    return p.lineBoxes?.[row] ?? {
        top: p.topInk + row * p.lineStrideInk,
        baseline: p.firstBaselineInk + row * p.lineStrideInk,
        height: p.lineStrideInk,
    }
}

// A taller face enlarges only the rows that use it. Preserve the paragraph's
// original leading and baseline inset, including the fractional body leading.
function fallbackBoxes(p: ParagraphLayout, spans: readonly TextSpan[], m: StyleMetrics) {
    const family = nativeFontProfile?.fallbackFaces?.[m.fontKey]
    if (!family) return
    const used: Set<FaceMetrics>[] = []
    let at = 0, row = 0
    for (const span of graphemePaintSpans(spans)) {
        for (const ch of paintUnits(span.text, m, span)) {
            while (at >= (p.lineStarts[row + 1] ?? Infinity)) row++
            const face = fallbackFace(ch, m, span)
            if (face) (used[row] ??= new Set<FaceMetrics>()).add(face)
            at += ch.length
        }
    }
    if (!used.length) return
    const metrics = (face: FaceMetrics) => {
        const scale = (v: number) => Math.trunc(v * m.emInk * 64 / face.unitsPerEm) / 64
        const ascent = scale(face.ascent)
        return { ascent, descent: scale(face.descent), above: ascent + scale(face.lineGap) }
    }
    const base = metrics(family.primary)
    let top = p.topInk
    return p.lineStarts.map((_, i) => {
        let { ascent, descent, above } = base
        for (const face of used[i] ?? []) {
            const f = metrics(face)
            ascent = Math.max(ascent, f.ascent)
            descent = Math.max(descent, f.descent)
            above = Math.max(above, f.above)
        }
        const baseline = top + m.baselineInk + ascent - base.ascent
        const height = m.lineStrideInk + Math.ceil(above + descent) - Math.ceil(base.above + base.descent)
        const box = { top, baseline, height }
        top += height
        return box
    })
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
function paintUnits(text: string, m: StyleMetrics, span?: SpanStyle) {
    const chars = /^[ -~]*$/.test(text) ? text : typeof Intl.Segmenter !== 'function'
        ? Array.from(text) : Array.from(wrapUnits(text), part => part.segment)
    if (!nativeFontProfile) return chars
    const face = spanFontKey(m, span)
    const table = nativeFontProfile.staticAdvances[face]
    if (!table || !nativeFontProfile.latinKerning?.[face]) return chars
    // The staged Latin substitutions consume two or three letters. A soft
    // hyphen inside a joined glyph has a clock but no separate glyph.
    const out: string[] = []
    for (let i = 0; i < chars.length;) {
        let key = chars[i]!, end = i + 1
        for (let j = end; key.length < 3 && j < chars.length; j++) {
            if (chars[j] === '\u00ad') j++
            if (!/^[A-Za-z]$/.test(chars[j] ?? '')) break
            key += chars[j]
            if (Object.hasOwn(table, key)) end = j + 1
        }
        const part = chars.slice(i, end)
        out.push(typeof part === 'string' ? part : part.join(''))
        i = end
    }
    return out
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

/** One X per UTF-16 unit, except a shaped cluster has a single SVG origin. */
export interface GlyphRun extends TextSpan { xs: number[] }

/** Walk the formatted spans and the chosen breaks in lockstep. The editor,
 * anchored handwriting and SVG must use the same kerning and tab stops. */
export function* positionedRows(
    spans: readonly TextSpan[], m: StyleMetrics, starts: readonly number[], measure?: MeasureFn,
    widthInk = Infinity,
) {
    const paint = graphemePaintSpans(spans)
    const length = paint.reduce((n, s) => n + s.text.length, 0)
    const left = m.indentInk || DEVICE_TEXT_LEFT_MARGIN_INK
    let part = 0, base = 0, unit = 0
    let shaped: string | string[] | undefined
    for (const [i, from] of starts.entries()) {
        const to = starts[i + 1] ?? length
        let pen = left
        const runs: GlyphRun[] = []
        for (let at = from; at < to;) {
            const s = paint[part]!
            const end = Math.min(base + s.text.length, to)
            const span = { bold: s.bold, italic: s.italic }
            // Shape each span once. Across a break the next unit may be
            // a ligature instead of the single letter at the cut.
            shaped ??= paintUnits(s.text, m, span)
            const first = unit
            while (at < end) at += shaped[unit++]!.length
            // Native fallback faces can break a row inside a cluster the SVG
            // painter groups together. Keep the rest for the next row.
            if (at > end && Array.isArray(shaped)) {
                const cluster = shaped[unit - 1]!
                const split = cluster.length - (at - end)
                shaped.splice(unit - 1, 1, cluster.slice(0, split), cluster.slice(split))
                at = end
            }
            const pp = positionUnits(shaped.slice(first, unit), m, span, measure, pen - left, shaped[unit], shaped[unit + 1])
            // A discretionary dash has its own advance. A literal '-' here
            // would kern against the preceding letter.
            if (end === to && pp.units.at(-1) === '\u00ad') {
                pp.units[pp.units.length - 1] = '-'
                pp.end += glyphAdvanceInk('-', m, span, measure)
            }
            let plain: GlyphRun | undefined
            pp.units.forEach((unit, j) => {
                const x = pen + pp.xs[j]!
                // A second SVG position within a cluster can split it.
                if (unit.length > 1) {
                    runs.push({ ...span, text: unit, xs: [x] })
                    plain = undefined
                } else {
                    if (!plain) {
                        plain = { ...span, text: '', xs: [] }
                        runs.push(plain)
                    }
                    plain.text += unit
                    plain.xs.push(x)
                }
            })
            pen += pp.end
            if (end === base + s.text.length) {
                part++
                base = end
                unit = 0
                shaped = undefined
            }
        }
        // The last painted character can precede spaces that did not
        // fit. Expose that dash without moving the space or newline caret.
        if (to < length || pen > widthInk - DEVICE_TEXT_RIGHT_MARGIN_INK) {
            for (let j = runs.length - 1; j >= 0; j--) {
                const run = runs[j]!
                let end = run.text.length
                while (end && run.text[end - 1] === ' ') end--
                if (!end) continue
                if (run.text[end - 1] === '\u00ad')
                    run.text = run.text.slice(0, end - 1) + '-' + run.text.slice(end)
                break
            }
        }
        yield { i, from, to, runs, penEnd: pen }
    }
}

/** An interior UTF-16 clock uses the next grapheme boundary. A Latin
 * ligature instead has a caret for each component on the 26.6 grid. A paragraph
 * made only of spaces retains their advances. On a soft wrap or after text
 * the last tab or the final run of spaces stops at the right margin. */
export function caretXs(runs: readonly GlyphRun[], penEnd: number, width: number, softWrap = false): number[] {
    const xs = [penEnd]
    let trailing = 0
    for (let i = runs.length - 1; i >= 0; i--) {
        const { text, xs: positions } = runs[i]!
        if (positions.length === 1 && text.length > 1) {
            const start = positions[0]!, end = xs.at(-1)!
            const joined = /^[A-Za-z](?:\u00ad?[A-Za-z]){1,2}$/.test(text)
            for (let j = text.length - 1; j > 0; j--) {
                xs.push(joined ? start + Math.trunc((end - start) * 64 * j / text.length) / 64 : end)
            }
        }
        for (let j = positions.length - 1; j >= 0; j--) {
            if (xs.length === trailing + 1 && text[j] === ' ') trailing++
            xs.push(positions[j]!)
        }
    }
    // A lone tab retains the full stop, even in a column narrower than the tab.
    if (xs.length > 2 && runs.at(-1)?.text.endsWith('\t')) trailing = 1
    if (trailing && (softWrap || trailing < xs.length - 1)) {
        const right = Math.max(xs[trailing]!, width - DEVICE_TEXT_RIGHT_MARGIN_INK)
        for (let i = 0; i < trailing; i++) xs[i] = Math.min(xs[i]!, right)
    }
    return xs.reverse()
}

/** The last glyph can need more room than its advance. Fit the ink
 * edge, tabs and discretionary hyphens before retrying an oversized row
 * at its natural width. Only advances move the pen. */
function wrapShaped(
    spans: readonly TextSpan[], m: StyleMetrics, column: number,
    breaks: Set<number>, measure?: MeasureFn,
): Pick<ParagraphLayout, 'lineStarts' | 'lineWidthsInk' | 'wordsOnlyFrom'> {
    const units: {
        char: string; to: number; width: number; dash: number
        overhang: number; run: number; boundary: boolean
    }[] = []
    let to = 0, run = 0
    let face: string | undefined
    for (const span of graphemePaintSpans(spans)) {
        const kern = nativeFontProfile ? spanFontKey(m, span) : undefined
        if (kern !== face) run = units.length
        face = kern
        const latin = kern ? nativeFontProfile?.latinKerning?.[kern] : undefined
        const edges = latin?.overhang?.[m.emInk]
        const shaped = paintUnits(span.text, m, span)
        for (let i = 0; i < shaped.length; i++) {
            const char = shaped[i]!
            to += char.length
            const next = shaped[i + 1] ?? ''
            const width = char === '\t' ? 0 : glyphAdvanceInk(char, m, span, measure)
            const pair = pairKernInk(kern, char, latin && next === '\u00ad' ? shaped[i + 2] ?? '' : next, m.emInk)
            const dash = char === '\u00ad' ? glyphAdvanceInk('-', m, span, measure) : 0
            const overhang = edges?.[metricKey(char)] ?? 0
            units.push({ char, to, width: width + pair, dash, overhang, run, boundary: !next })
        }
    }
    const lineStarts = [0]
    const lineWidthsInk: number[] = []
    const limit = Math.max(0, column)
    let wordsOnlyFrom: number | undefined
    function opportunity(i: number) {
        // A leading discretionary dash can separate from the next word.
        const unit = units[i]!
        if (breaks.has(unit.to)) return true
        if (!unit.dash || !/^[\p{Letter}\p{Connector_Punctuation}]/u.test(units[i + 1]?.char ?? '')) return false
        return !i || units[i - 1]!.char === ' ' || units[i - 1]!.char === '\t'
    }
    function fit(start: number, max: number, anywhere: boolean) {
        let at = start, end = start
        let advance = 0, pending = 0, dash = 0, ink = 0
        let accepted = false
        // Spaces belong to this row even if the next word moves down.
        function spaces() {
            while (units[at]?.char === ' ') pending += units[at++]!.width
            end = at
        }
        spaces()
        if (units[at]?.char === '\t') {
            advance = pending
            pending = 0
        }
        if (pending > max) return { end, natural: 0, ink }
        while (at < units.length) {
            if (units[at]!.char === '\t') {
                if (pending && advance + pending > max && at > start) break
                advance += pending
                pending = dash = 0
                const tab = tabAdvance(advance)
                if (at > start && advance + tab > max) {
                    end = at + 1
                    break
                }
                accepted = true
                advance += tab
                at++
                spaces()
                if (pending > max) break
                continue
            }
            let next = advance + pending
            do {
                next += units[at++]!.width
                // A word can span many rows. Stop at the first overflow
                // instead of scanning the same suffix once per line.
                if (!anywhere && wordsOnlyFrom === undefined && !accepted && next > max) return
            } while (!anywhere && at < units.length && units[at]!.char !== ' ' &&
                units[at]!.char !== '\t' && !opportunity(at - 1))
            const last = units[at - 1]!
            const charge = last.dash && (last.boundary || units[at]?.char === '\t' || opportunity(at - 1))
                ? last.dash : 0
            // Right overhang affects whether this glyph fits, never the pen advance.
            if (next + (advance ? charge : 0) + last.overhang > max) {
                if (accepted) break
                if (!anywhere && wordsOnlyFrom === undefined) return
            }
            if (next !== advance || charge) dash = charge
            accepted = true
            advance = next
            ink = next
            pending = 0
            spaces()
        }
        // A forced cut can paint a dash that contributed no break cost.
        // Tabs and trailing spaces affect carets but add no visible ink.
        let painted = end
        if (end < units.length || advance + pending > max)
            while (painted > start && units[painted - 1]!.char === ' ') painted--
        const shown = painted > start ? units[painted - 1]!.dash : 0
        // At a style boundary before spaces, Qt can use the same glyph
        // offset in the next run to choose the width of its retry.
        let edge = painted > start ? units[painted - 1] : undefined
        if (edge && painted < end) {
            if (end === units.length) edge = undefined
            else if (edge.char !== '\t' && units[painted]!.run === painted) {
                const offset = painted - 1 - edge.run
                const other = units[painted + offset]
                if (other?.run === painted) edge = other
            }
        }
        return { end, natural: advance + dash + (edge?.overhang ?? 0), ink: ink + shown }
    }
    for (let start = 0; start < units.length;) {
        let row = fit(start, limit, false)
        if (!row || (wordsOnlyFrom === undefined && row.natural > limit)) row = fit(start, limit, true)!
        // Compare to the signed width. A deep indent can exhaust the
        // column even on a row with zero natural width.
        if (row.natural > column) {
            row = fit(start, row.natural, true)!
            wordsOnlyFrom ??= units[row.end - 1]!.to
        }
        lineWidthsInk.push(row.ink)
        start = row.end
        if (start < units.length) lineStarts.push(units[start - 1]!.to)
    }
    return { lineStarts, lineWidthsInk, wordsOnlyFrom }
}

/** Keep the width of the current line and of the word since the last
 * break. Subtracting two paragraph-wide sums can make a word that just
 * fits on one line overflow on the next. Each glyph is measured once. */
function wrapParagraph(
    spans: readonly TextParagraph['spans'][number][],
    m: StyleMetrics,
    columnInk: number,
    measure?: MeasureFn,
): Pick<ParagraphLayout, 'lineStarts' | 'lineWidthsInk' | 'wordsOnlyFrom'> {
    const availInk = Math.max(1, columnInk)
    const text = spans.map(s => s.text).join('')
    const canWrap = typeof Intl.Segmenter === 'function' || /^[ -~]*$/.test(text)
    // Ordinary words need only the space check. Elsewhere take Unicode
    // line opportunities only at the ends of complete graphemes.
    const breaks = canWrap && /[^a-zA-Z0-9 ]/.test(text)
        ? new Set(Array.from(new LineBreaker(text), b => b.position)) : undefined
    // Use one wrap policy across tab stops and discretionary hyphens.
    // Otherwise removing a completed tab row can reflow the next word.
    const faces = nativeFontProfile?.latinKerning
    const hasEdges = faces && spans.some(s => faces[spanFontKey(m, s)]?.overhang)
    if ((canWrap && text && hasEdges) || (breaks && /[\t\u00ad]/.test(text))) {
        return wrapShaped(spans, m, columnInk, breaks ?? new Set(), measure)
    }
    const lineStarts = [0]
    const lineWidthsInk: number[] = []
    let start = 0, at = 0
    let pen = 0, visible = 0
    let candidate = 0, candidateWidth = 0, word = 0
    // On Paper Pro a row which still overflows after wrapping at a
    // grapheme leaves the rest of this paragraph in word-wrap mode.
    let wordsOnlyFrom: number | undefined
    let candidateOverflows = false
    function finish(end: number, width: number, overflows: boolean) {
        if (overflows) wordsOnlyFrom ??= end
        lineWidthsInk.push(width)
        lineStarts.push(end)
        start = end
    }
    for (const span of graphemePaintSpans(spans)) {
        const kerning = nativeFontProfile ? spanFontKey(m, span) : undefined
        const latin = kerning && nativeFontProfile?.latinKerning?.[kerning]
        const shaped = paintUnits(span.text, m, span)
        let previous = ''
        for (let j = 0; j < shaped.length; j++) {
            const char = shaped[j]!
            const index = at
            at += char.length
            const following = shaped[j + 1] ?? ''
            const kern = pairKernInk(kerning, previous, char, m.emInk)
            const advance = char === '\t' ? tabAdvance(pen) : glyphAdvanceInk(char, m, span, measure)
            // Qt shapes the word before it tests the break. The last
            // letter can kern against the following letter across the cut.
            const trailing = pairKernInk(kerning, char, following, m.emInk)
            previous = char
            let next = pen + kern + advance
            // Without a grapheme segmenter, leave a non-ASCII paragraph intact.
            if (!canWrap) {
                pen = visible = next
                continue
            }
            if (char === ' ') {
                pen = next
                candidate = at
                // The first space can kern the preceding glyph. Trim
                // the spaces' advances without losing that adjustment.
                if (text[index - 1] !== ' ') candidateWidth = visible + kern
                candidateOverflows = visible + kern > availInk
                word = 0
                continue
            }
            if (candidate > start && candidateWidth > 0) {
                // A new line cannot kern against the preceding space or hyphen.
                const wordEnd = (index === candidate ? 0 : word + kern) + advance
                if (next + trailing > availInk) {
                    finish(candidate, candidateWidth, candidateOverflows)
                    visible = word
                    next = wordEnd
                }
                word = wordEnd
            }
            // Even on its own line the word may need a break inside it.
            // Always let the first grapheme through, however wide it is.
            if (wordsOnlyFrom === undefined && char !== '\u200b' && index > start &&
                next + trailing > availInk && (visible || pen + kern > availInk)) {
                // A row of leading spaces has zero painted width, even
                // when the final space kerns against the next word.
                finish(index, latin && visible ? visible + kern : visible, visible + kern > availInk)
                next = advance
            }
            pen = visible = next
            if (breaks?.has(at)) {
                candidate = at
                candidateWidth = visible + (latin ? trailing : 0)
                candidateOverflows = visible + trailing > availInk
                word = 0
            }
        }
    }
    lineWidthsInk.push(candidate === at ? candidateWidth : visible)
    return { lineStarts, lineWidthsInk, wordsOnlyFrom }
}

export type LayoutParagraph = Omit<TextParagraph, 'startId'> & { deviceStyle?: number }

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
        const left = m.indentInk > 0 ? m.indentInk : DEVICE_TEXT_LEFT_MARGIN_INK
        const avail = widthInk - left - DEVICE_TEXT_RIGHT_MARGIN_INK
        const glyphRows = rowProvider.rows?.(p, m, widthInk, paras.length)
        const lines = glyphRows ? {
            glyphRows, lineStarts: glyphRows.map(r => r.start), lineWidthsInk: glyphRows.map(r => r.advance),
        } : wrapParagraph(p.spans, m, avail, measure)
        const nativeTop = paras.length ? lastTop + lastStride + m.marginTopInk : 0
        const firstBaseline: number = nativeFontProfile ? nativeTop + m.baselineInk
            : prevBaseline === null ? m.baselineInk : prevBaseline + paraStepInk(prevEm, m.emInk)
        const topInk = nativeFontProfile ? nativeTop : firstBaseline - m.baselineInk
        const para: ParagraphLayout = {
            topInk,
            firstBaselineInk: firstBaseline,
            baselineOffsetInk: m.baselineInk,
            lineStrideInk: m.lineStrideInk,
            ...lines,
            style: p.style,
        }
        const boxes = glyphRows?.map(r => ({
            top: topInk + r.top, baseline: topInk + r.baseline, height: r.height,
        })) ?? fallbackBoxes(para, p.spans, m)
        if (boxes) {
            para.lineBoxes = boxes
            para.firstBaselineInk = boxes[0]!.baseline
        }
        paras.push(para)
        const last = lineBox(para, lines.lineStarts.length - 1)
        lastTop = last.top
        lastStride = last.height
        prevBaseline = last.baseline
        prevEm = m.emInk
    }
    return {
        paras,
        lastLineTopInk: lastTop,
        bottomInk: lastTop + lastStride,
    }
}

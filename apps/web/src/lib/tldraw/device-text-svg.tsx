/**
 * Static typed-text renderer. Positions glyphs with the shared layout metrics.
 * SVG user units are ink units;
 * baselines are unrounded. Editing swaps to the TipTap DOM (isEditing).
 */

import { memo, useMemo } from 'react'

/** Content bounds (ink) of the rendered lines, including empty lines'
 *  vertical extent. What the selection indicator hugs. */
export function svgContentBounds(
    lines: { top: number; bottom: number; startX: number; endX: number }[],
): { x0: number; y0: number; x1: number; y1: number } | null {
    if (!lines.length) return null
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
    for (const l of lines) {
        if (l.top < y0) y0 = l.top
        if (l.bottom > y1) y1 = l.bottom
        if (l.startX < x0) x0 = l.startX
        if (l.endX > x1) x1 = l.endX
    }
    if (x1 <= x0) x1 = x0 + 1
    return { x0, y0, x1, y1 }
}
import type { TLRichText } from 'tldraw'
import {
    canvasMeasure,
    DEVICE_TEXT_LEFT_MARGIN_INK,
    MARKER_BASELINE_DROP_INK,
    MARKER_RIGHT_GAP_INK,
    graphemePaintSpans,
    layoutText,
    type LayoutParagraph,
    type MeasureFn,
    type StyleMetrics,
    metricsFor,
    penPositions,
    svgTextParts,
} from './text-metrics'
import { nativeListMarker, nativeListProperty } from './native-list'
import { richTextToLines, styleForNodeKind, type RichLine } from './device-text-richtext'
import { DEVICE_TEXT_INK } from './device-text-style'
import { nativeFontProfile } from './native-font-profile'
import stockMarkerBounds from './stock-marker-bounds.generated.json'

const markerBounds: Record<string, { left: number; right: number }> | undefined =
    nativeFontProfile ? nativeFontProfile.numberedMarkerBounds : stockMarkerBounds

interface SvgRun {
    /** One x per single-unit glyph, or one x for an entire shaped cluster. */
    xs: number[]
    text: string
    bold: boolean
    italic: boolean
}

interface SvgLine {
    /** alphabetic baseline, ink units from the text top (exact, unrounded). */
    y: number
    /** line box top/bottom (ink), including empty lines. */
    top: number
    bottom: number
    /** pen x where the line's trimmed text starts / ends (ink). */
    startX: number
    endX: number
    emInk: number
    weight: number
    family: string
    runs: SvgRun[]
    source: { paragraph: number; from: number; to: number; penEnd: number }
    /** strike line from x0 to x1 at the device offset, if checked. */
    strike?: { x0: number; x1: number }
    /** text marker (bullets, numbers) at its device position. */
    marker?: { text: string; x: number; xs?: number[] }
    /** vector checkbox at its device position. */
    checkbox?: { x: number; checked: boolean }
}

/** device checkbox geometry (relative to marker x / baseline):
 *  26.667-ink square beginning 8.667 units below the line top. */
const CHECKBOX_SIZE_INK = 80 / 3
const CHECKBOX_LINE_TOP_INK = 26 / 3

export function checkboxBounds(line: Pick<SvgLine, 'top'>) {
    return { top: line.top + CHECKBOX_LINE_TOP_INK, size: CHECKBOX_SIZE_INK }
}
/** strike line: 1.59375 wide, 9.864583 above the baseline. */
const STRIKE_RISE_INK = 9.864583
const STRIKE_WIDTH_INK = 1.59375

/** Heading size codes: h2 = 3 (large serif), h3 = 2 (medium bold sans);
 *  h1 = legacy HEADING style, no size code. */
function effectiveSizeCode(line: RichLine): number | undefined {
    if (line.kind === 'heading2') return 3
    if (line.kind === 'heading3') return 2
    return undefined
}

function toParagraph(line: RichLine): LayoutParagraph {
    const style = styleForNodeKind(line.kind, line.deviceStyle).value
    return {
        style,
        sizeCode: effectiveSizeCode(line),
        indentLevel: nativeListProperty(style, line.listDepth),
        spans: line.segments,
    }
}

// Advance numbering once per paragraph, including resets on non-list
// paragraphs. Hit testing and the SVG must agree on the first marker pen.
export function listMarker(
    counters: number[], m: StyleMetrics, depth: number | undefined, measure: MeasureFn,
): SvgLine['marker'] {
    const text = nativeListMarker(counters, m.marker?.glyph, depth)
    if (!text || !m.marker) return
    if (m.marker.glyph !== '#') return { text, x: m.marker.xInk }
    const pens = penPositions(text, m, undefined, measure)
    let x = Math.round(m.indentInk - MARKER_RIGHT_GAP_INK - pens.end)
    const bounds = markerBounds
    if (bounds && pens.units.every(char => bounds[char])) {
        let left = Infinity
        let right = 0
        for (const [index, char] of pens.units.entries()) {
            const glyph = bounds[char]!
            const pen = pens.xs[index]!
            left = Math.min(left, pen + glyph.left)
            right = Math.max(right, Math.ceil(pen) + glyph.right)
        }
        x = m.indentInk - 18 - Math.round(right - left)
    }
    return { text, x, xs: bounds ? pens.xs.map(pen => x + pen) : undefined }
}

export function buildSvgLines(richText: TLRichText, widthInk: number): SvgLine[] {
    const lines = richTextToLines(richText)
    const paragraphs = lines.map(toParagraph)
    const measure = canvasMeasure()
    const layout = layoutText(paragraphs, widthInk, measure)
    const out: SvgLine[] = []
    const counters: number[] = []
    lines.forEach((line, i) => {
        const para = layout.paras[i]
        if (!para) return
        const { style, sizeCode, indentLevel, spans } = paragraphs[i]!
        const m = metricsFor(style, sizeCode, indentLevel)
        const xStart = m.indentInk > 0 ? m.indentInk : DEVICE_TEXT_LEFT_MARGIN_INK
        const full = line.text
        const marker = listMarker(counters, m, line.listDepth, measure)
        const paintSpans = graphemePaintSpans(spans)
        para.lineStarts.forEach((start, li) => {
            const end =
                li + 1 < para.lineStarts.length ? para.lineStarts[li + 1]! : full.length
            const y = para.firstBaselineInk + li * para.lineStrideInk
            // slice segments to this wrapped line, laying pens continuously
            const runs: SvgRun[] = []
            let pen = xStart
            let pos = 0
            for (const seg of paintSpans) {
                const s0 = pos
                const s1 = pos + seg.text.length
                pos = s1
                const a = Math.max(start, s0)
                const b = Math.min(end, s1)
                if (b <= a) continue
                const text = seg.text.slice(a - s0, b - s0)
                const span = { bold: seg.bold, italic: seg.italic }
                const pp = penPositions(text, m, span, measure)
                let plain: SvgRun | undefined
                pp.units.forEach((unit, j) => {
                    const x = pen + pp.xs[j]!
                    // An SVG position inside a cluster (including surrogate
                    // pairs) can break shaping or position following glyphs
                    // incorrectly. Give the cluster a separate text chunk.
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
            }
            const lastGlyphEnd = xStart + para.lineWidthsInk[li]!
            const sl: SvgLine = {
                y,
                top: y - para.baselineOffsetInk,
                bottom: y - para.baselineOffsetInk + para.lineStrideInk,
                startX: li === 0 ? m.checkbox?.xInk ?? marker?.x ?? xStart : xStart,
                endX: Math.max(lastGlyphEnd, xStart),
                emInk: m.emInk,
                weight: m.css.fontWeight ?? 400,
                family: m.css.fontFamily,
                runs,
                source: { paragraph: i, from: start, to: end, penEnd: pen },
            }
            if (li === 0) {
                if (m.checkbox) sl.checkbox = { x: m.checkbox.xInk, checked: m.checkbox.checked }
                else if (marker) sl.marker = marker
            }
            // The stock text painter ends a checked rule at the last
            // whole ink unit. Leave the fractional caret position intact.
            if (m.strike) {
                const x1 = nativeFontProfile ? lastGlyphEnd : Math.floor(lastGlyphEnd)
                if (x1 > xStart) sl.strike = { x0: xStart, x1 }
            }
            out.push(sl)
        })
    })
    return out
}

let preparedEditorLayout: { content: string; width: number; generation: number; lines: SvgLine[] } | undefined
let savedLayout: { richText: TLRichText; width: number; generation: number; lines: SvgLine[] } | undefined

export function prepareEditorSvgLines(richText: TLRichText, width: number, generation: number) {
    const lines = buildSvgLines(richText, width)
    preparedEditorLayout = { content: JSON.stringify(richText), width, generation, lines }
    return lines
}

export function notesPaintLines(richText: TLRichText, width: number, generation: number) {
    const cached = savedLayout
    if (cached?.richText === richText && cached.width === width && cached.generation === generation) return cached.lines
    const editor = preparedEditorLayout
    const lines = editor?.width === width && editor.generation === generation &&
        editor.content === JSON.stringify(richText) ? editor.lines : buildSvgLines(richText, width)
    savedLayout = { richText, width, generation, lines }
    return lines
}

function Checkbox({ x, top, size, checked }: { x: number; top: number; size: number; checked: boolean }) {
    if (!checked) {
        return (
            <svg x={x} y={top} width={size} height={size} viewBox="0 0 64 64">
                {/* The empty box has a six-unit inset and a quarter circle at the lower left. */}
                <path
                    d="M0 0H64V64H0Z M6 6H58V58H27A21 21 0 0 1 6 37Z"
                    fill={DEVICE_TEXT_INK}
                    fillRule="evenodd"
                />
            </svg>
        )
    }
    // filled box + white check (device geometry, path from its own PDF)
    const cx = x + size / 2
    const cy = top + size / 2
    return (
        <g>
            <rect x={x} y={top} width={size} height={size} fill={DEVICE_TEXT_INK} />
            <path
                d={`M ${cx - 5.9} ${cy + 0.6} L ${cx - 1.9} ${cy + 4.6} L ${cx + 6.1} ${cy - 4.4}`}
                fill="none"
                stroke="#ffffff"
                strokeWidth={2.5}
                strokeLinecap="round"
                strokeLinejoin="round"
            />
        </g>
    )
}

function textElements(line: SvgLine, marker?: SvgLine['marker']) {
    const runs = marker ? [{ text: marker.text, xs: marker.xs ?? [marker.x] }] : line.runs
    return svgTextParts(runs, line.emInk).map(({ text, x, scale, run }, index) => (
        <text
            key={index}
            x={x}
            transform={scale === 1 ? undefined : 'scale(' + scale + ' 1)'}
            y={marker ? line.y + MARKER_BASELINE_DROP_INK : line.y}
            fontSize={line.emInk}
            fontFamily={line.family}
            fontWeight={marker ? undefined : run.bold ? 700 : line.weight}
            fontStyle={run.italic ? 'italic' : undefined}
            fill={DEVICE_TEXT_INK}
            xmlSpace={marker ? undefined : 'preserve'}
            style={marker ? undefined : { whiteSpace: 'pre' }}
        >
            {text}
        </text>
    ))
}

/** Inner SVG content in ink units. Mount inside an <svg> or, scaled by
 *  RM_SCALE, inside tldraw's SVGContainer. Must share the ink strokes' SVG
 *  pipeline: on a separate layer, pixel snapping shifts text against ink
 *  during camera motion. */
export const DeviceTextSvgContent = memo(function DeviceTextSvgContent({
    richText,
    widthInk,
    layoutGen,
    band,
    exporting,
}: {
    richText: TLRichText
    widthInk: number
    layoutGen: number
    band?: { top: number; bottom: number }
    exporting?: boolean
}) {
    const lines = useMemo(() => notesPaintLines(richText, widthInk, layoutGen), [richText, widthInk, layoutGen])
    return (
        // geometricPrecision: glyph outlines must scale like the ink paths.
        // The default hint-snaps glyphs to the device-pixel grid, re-quantizing
        // at every zoom step so text jitters against ink while zooming.
        // The native raster hides this group on the live canvas. It is
        // absent from SDK exports, where the text itself must be visible.
        <g textRendering="geometricPrecision" style={exporting ? { opacity: 1 } : undefined}>
            {lines.map((l, i) => band && (l.bottom < band.top || l.top > band.bottom) ? null : (
                <g key={i}>
                    {l.marker && textElements(l, l.marker)}
                    {l.checkbox && <Checkbox x={l.checkbox.x} {...checkboxBounds(l)} checked={l.checkbox.checked} />}
                    {textElements(l)}
                    {l.strike && (
                        <line
                            x1={l.strike.x0}
                            y1={l.y - STRIKE_RISE_INK}
                            x2={l.strike.x1}
                            y2={l.y - STRIKE_RISE_INK}
                            stroke={DEVICE_TEXT_INK}
                            strokeWidth={STRIKE_WIDTH_INK}
                        />
                    )}
                </g>
            ))}
        </g>
    )
})

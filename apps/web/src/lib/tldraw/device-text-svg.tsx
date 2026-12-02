/**
 * Static typed-text renderer. Positions glyphs with the shared layout metrics.
 * SVG user units are ink units;
 * baselines are unrounded. Editing swaps to the TipTap DOM (isEditing).
 */

import { useMemo } from 'react'
import { deviceListMarkers } from './device-list-markers'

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
    markedTrailingSpaceStart,
    fractionLineGlyphs,
    fractionLineStyles,
    fractionRuns,
    type FractionFeature,
    MARKER_BASELINE_DROP_INK,
    scriptFontSpans,
    textPaintSpans,
    wrappedBidiContext,
    devicePaintRanges,
    positionedDeviceParts,
    layoutText,
    metricsFor,
    nativeTextWeight,
    penPositions,
} from './text-metrics'
import { richLineToParagraph, richTextToLines } from './device-text-richtext'

interface SvgRun {
    /** One x per single-unit glyph, or one x for an entire shaped cluster. */
    xs: number[]
    text: string
    bold: boolean
    italic: boolean
    family?: string
    fractionFeature?: FractionFeature
    dx?: number
    parts?: NonNullable<ReturnType<typeof positionedDeviceParts>>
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
    textOriginX: number
    direction?: 'ltr' | 'rtl'
    bidiContext?: readonly [string, string]
    family: string
    runs: SvgRun[]
    /** strike line from x0 to x1 at the device offset, if checked. */
    strike?: { x0: number; x1: number }
    /** text marker (bullets, numbers) at its device position. */
    marker?: { text: string; x: number }
    markerBaseline?: number
    /** vector checkbox at its device position. */
    checkbox?: { x: number; checked: boolean }
}

/** device checkbox geometry (relative to marker x / baseline):
 *  26.667-ink square from baseline-24.917 to baseline+1.75. */
const CHECKBOX_SIZE_INK = 26.666667
const CHECKBOX_TOP_INK = -24.916667
const CHECKBOX_STROKE_INK = 1.59375
/** strike line: 1.59375 wide, 9.864583 above the baseline. */
const STRIKE_RISE_INK = 9.864583
const STRIKE_WIDTH_INK = 1.59375

export function buildSvgLines(richText: TLRichText, widthInk: number): SvgLine[] {
    const lines = richTextToLines(richText)
    const paragraphs = lines.map(richLineToParagraph)
    const measure = canvasMeasure()
    const layout = layoutText(paragraphs, widthInk, measure)
    const out: SvgLine[] = []
    const markers = deviceListMarkers(paragraphs)
    lines.forEach((line, i) => {
        const para = layout.paras[i]
        if (!para) return
        const { style, sizeCode, indentLevel, spans } = paragraphs[i]!
        const m = metricsFor(style, sizeCode, indentLevel)
        const full = line.text
        const marker = markers[i]
        const paintSpans = Array.from(scriptFontSpans(textPaintSpans(spans), m),
            span => ({ ...span, fractions: fractionRuns(span.text, m, span) }))
        const bidiContext = para.direction && para.lineStarts.length > 1
            ? wrappedBidiContext(full, para.direction)
            : undefined
        para.lineStarts.forEach((start, li) => {
            const rawEnd = para.lineStarts[li + 1] ?? full.length
            const trailingMark = markedTrailingSpaceStart(full, start, rawEnd)
            const end = trailingMark ?? (para.direction && !para.lineHyphens[li]
                ? start + full.slice(start, rawEnd).replace(/ +$/, '').length
                : rawEnd)
            const xStart = para.lineLeftInk[li]!
            const box = para.lineBoxes[li]!
            const y = box.baseline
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
                const source = seg.text.slice(a - s0, b - s0)
                const text = para.lineHyphens[li] && b === end ? source.slice(0, -1) + '-' : source
                const span = { bold: seg.bold, italic: seg.italic, family: seg.family, missingMark: seg.missingMark, japaneseLocalized: seg.japaneseLocalized, cjkSymbolFace: seg.cjkSymbolFace }
                const fractionGlyphs = fractionLineGlyphs(seg.fractions, a - s0, b - s0)
                if (para.direction) {
                    const special: { from: number; to: number; run: SvgRun; after?: number }[] = []
                    for (const { index, segment, parts, feature, kernBeforeInk, kernAfterInk } of devicePaintRanges(text, m, span, measure, fractionGlyphs)) {
                        special.push({ from: index, to: index + segment.length,
                            run: { ...span, text: segment, xs: [], parts, fractionFeature: feature,
                                dx: feature || parts[0]?.replacement ? kernBeforeInk : undefined }, after: kernAfterInk })
                    }
                    for (const { from, to, feature, before, after } of fractionLineStyles(text, m, span, fractionGlyphs)) {
                        if (special.some(entry => entry.from === from && entry.to === to)) continue
                        special.push({ from, to, run: { ...span, text: text.slice(from, to), xs: [],
                            fractionFeature: feature, dx: before }, after })
                    }
                    let last = 0
                    let dx = 0
                    for (const { from, to, run, after } of special.sort((a, b) => a.from - b.from)) {
                        const prefix = text.slice(last, from).replace(/[\u00ad\u200b]/g, '')
                        if (prefix) {
                            runs.push({ ...span, text: prefix, xs: [], dx })
                            dx = 0
                        }
                        runs.push({ ...run, dx: dx + (run.dx ?? 0) })
                        dx = after ?? 0
                        last = to
                    }
                    const after = text.slice(last).replace(/[\u00ad\u200b]/g, '')
                    if (after) runs.push({ ...span, text: after, xs: [], dx })
                    continue
                }
                const pp = penPositions(text, m, span, measure, fractionGlyphs)
                let plain: SvgRun | undefined
                pp.units.forEach((unit, j) => {
                    const x = pen + pp.xs[j]!
                    // An SVG position inside a cluster (including surrogate
                    // pairs) can break shaping or position following glyphs
                    // incorrectly. Give the cluster a separate text chunk.
                    const fractionFeature = pp.features[j]
                    const parts = positionedDeviceParts(unit, m, span, measure, fractionFeature)
                    if (unit.length > 1 || parts || fractionFeature) {
                        runs.push({ ...span, text: unit, xs: [x], fractionFeature, ...(parts && { parts }) })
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
                top: box.top,
                bottom: box.bottom,
                startX: li === 0 ? Math.min(xStart, m.checkbox?.xInk ?? marker?.x ?? xStart) : xStart,
                endX: Math.max(lastGlyphEnd, xStart),
                emInk: m.emInk,
                weight: m.css.fontWeight ?? 400,
                textOriginX: para.direction === 'rtl' ? lastGlyphEnd : xStart,
                direction: para.direction,
                bidiContext: bidiContext?.(start, end),
                family: m.css.fontFamily,
                runs,
            }
            if (li === 0) {
                if (m.checkbox) sl.checkbox = { x: m.checkbox.xInk, checked: m.checkbox.checked }
                else if (marker && m.marker) {
                    // The marker stays on the primary font's baseline even
                    // when a taller fallback raises the text on this line.
                    sl.markerBaseline = box.top + m.baselineInk
                    sl.marker = marker
                }
            }
            if (m.strike && lastGlyphEnd > xStart) {
                sl.strike = { x0: xStart, x1: lastGlyphEnd }
            }
            out.push(sl)
        })
    })
    return out
}

function paintDeviceParts(parts: NonNullable<SvgRun['parts']>, origin?: number) {
    let x = origin
    return parts.map(({ text, family, widthInk, inheritWeight, disableKerning }, index) => {
        const props = x === undefined ? {} : { x }
        if (x !== undefined) x += widthInk
        return <tspan key={index} {...props} fontFamily={family && JSON.stringify(family)}
            fontStyle={family ? 'normal' : undefined} fontWeight={family && !inheritWeight ? 400 : undefined}
            style={disableKerning ? { fontKerning: 'none' } : undefined}>{text}</tspan>
    })
}

const INK_COLOR = '#1a1a18'

function Checkbox({ x, y, checked }: { x: number; y: number; checked: boolean }) {
    const top = y + CHECKBOX_TOP_INK
    if (!checked) {
        return (
            <rect
                x={x}
                y={top}
                width={CHECKBOX_SIZE_INK}
                height={CHECKBOX_SIZE_INK}
                fill="none"
                stroke={INK_COLOR}
                strokeWidth={CHECKBOX_STROKE_INK}
            />
        )
    }
    // filled box + white check (device geometry, path from its own PDF)
    const cx = x + CHECKBOX_SIZE_INK / 2
    const cy = top + CHECKBOX_SIZE_INK / 2
    return (
        <g>
            <rect x={x} y={top} width={CHECKBOX_SIZE_INK} height={CHECKBOX_SIZE_INK} fill={INK_COLOR} />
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

/** Inner SVG content in ink units. Mount inside an <svg> or, scaled by
 *  RM_SCALE, inside tldraw's SVGContainer. Must share the ink strokes' SVG
 *  pipeline: on a separate layer, pixel snapping shifts text against ink
 *  during camera motion. */
export function DeviceTextSvgContent({
    richText,
    widthInk,
    layoutGen,
}: {
    richText: TLRichText
    widthInk: number
    layoutGen: number
}) {
    const lines = useMemo(() => buildSvgLines(richText, widthInk), [richText, widthInk, layoutGen])
    return (
        // geometricPrecision: glyph outlines must scale like the ink paths.
        // The default hint-snaps glyphs to the device-pixel grid, re-quantizing
        // at every zoom step so text jitters against ink while zooming.
        <g textRendering="geometricPrecision">
            {lines.map((l, i) => (
                <g key={i}>
                    {l.marker && (
                        <text
                            x={l.marker.x}
                            y={(l.markerBaseline ?? l.y) + MARKER_BASELINE_DROP_INK}
                            fontSize={l.emInk}
                            fontFamily={l.family}
                            fill={INK_COLOR}
                        >
                            {l.marker.text}
                        </text>
                    )}
                    {l.checkbox && <Checkbox x={l.checkbox.x} y={l.y} checked={l.checkbox.checked} />}
                    {l.direction ? (
                        <text
                            x={l.textOriginX}
                            y={l.y}
                            fontFamily={l.family}
                            fontSize={l.emInk}
                            fontWeight={l.weight}
                            direction={l.direction}
                            textAnchor="start"
                            fill={INK_COLOR}
                            xmlSpace="preserve"
                            style={{ whiteSpace: 'pre' }}
                        >
                            {l.bidiContext?.[0]}
                            {l.runs.map((r, j) => (
                                <tspan key={j} fontFamily={r.family} fontWeight={nativeTextWeight(l.emInk, r)}
                                    dx={r.dx || undefined} fontStyle={r.italic ? 'italic' : undefined}
                                    style={r.fractionFeature ? { fontFeatureSettings: '"' + r.fractionFeature + '" 1' } : undefined}>
                                    {r.parts ? paintDeviceParts(r.parts) : r.text}
                                </tspan>
                            ))}
                            {l.bidiContext?.[1]}
                        </text>
                    ) : l.runs.map((r, j) =>
                        r.text ? (
                            <text
                                key={j}
                                x={r.xs.join(' ')}
                                data-weft-emoji={r.parts && !r.parts[0]!.replacement ? r.text : undefined}
                                data-weft-missing={r.parts?.[0]?.replacement === 'missing' ? r.text : undefined}
                                aria-label={r.parts && (r.parts.length > 1 || r.parts[0]!.replacement) ? r.text : undefined}
                                y={l.y}
                                fontSize={l.emInk}
                                fontFamily={r.family ?? l.family}
                                fontWeight={nativeTextWeight(l.emInk, r)}
                                fontStyle={r.italic ? 'italic' : undefined}
                                fill={INK_COLOR}
                                // x-list is per glyph: collapsing whitespace
                                // would shift every later glyph one slot left
                                xmlSpace="preserve"
                                style={{ whiteSpace: 'pre', fontFeatureSettings: r.fractionFeature ? '"' + r.fractionFeature + '" 1' : undefined }}
                            >
                                {r.parts ? paintDeviceParts(r.parts, r.xs[0]) : r.text}
                            </text>
                        ) : null,
                    )}
                    {l.strike && (
                        <line
                            x1={l.strike.x0}
                            y1={l.y - STRIKE_RISE_INK}
                            x2={l.strike.x1}
                            y2={l.y - STRIKE_RISE_INK}
                            stroke={INK_COLOR}
                            strokeWidth={STRIKE_WIDTH_INK}
                        />
                    )}
                </g>
            ))}
        </g>
    )
}

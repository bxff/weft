/**
 * Text -> glyph contour strokes, with per-glyph sub-parts.
 *
 * Each glyph cluster gets a `partKey` so the sync engine can repair partial
 * tablet erases semantically (e.g. "ABCD" -> "ABC"). Pure except for
 * opentype.js; fonts are passed in (no fetching here).
 */

import type { Font, Glyph, Path } from 'opentype.js'
import type { Xy } from './points'
import { polylineToPoints, type InkStroke } from './points'
import { tldrawWidthToRmMarkerWidth, tldrawWidthToRmWidth, rmMarkerWidthToRadius, RM_SCALE } from './pen'
import { insetGlyphFill } from './glyph-fill'
import { glyphPaths, type Disc } from './glyph-path'
import { mapToRmSpace, type ShapeTransform } from './transform'

export interface TextLayout {
    text: string
    fontSize: number
    lineHeight?: number
}

export interface GlyphPart {
    /** Stable sub-part key: first source code point of this grapheme. */
    partKey: string
    /** Number of source code points when the grapheme spans more than one. */
    sourceLength?: number
    strokes: InkStroke[]
}

let graphemes: Intl.Segmenter | undefined

/** Keep the fallback face and the native erase units on the same boundaries.
 * Older WebViews can also import pages before Segmenter is available. */
export function* glyphClusters(text: string): Iterable<string> {
    if (typeof Intl.Segmenter === 'function') {
        graphemes ??= new Intl.Segmenter('und', { granularity: 'grapheme' })
        for (const { segment } of graphemes.segment(text)) yield segment
    } else {
        const unit = /\p{Regional_Indicator}{2}|[^\r\n][\p{Mark}\p{Emoji_Modifier}]*(?:\u200d[^\r\n][\p{Mark}\p{Emoji_Modifier}]*)*|[\r\n]/gu
        for (const match of text.matchAll(unit)) yield match[0]
    }
}

/** Combining marks and joined characters are one erase unit. Retain the
 * original source interval even when a composed outline is available. */
function sourceClusters(text: string) {
    const clusters = new Map<number, { start: number; length: number; composed?: string }>()
    if (/^[\x20-\x7e\n]*$/.test(text)) return clusters
    let start = 0
    for (const segment of glyphClusters(text)) {
        const length = [...segment].length
        if (length > 1) {
            const composed = segment.normalize('NFC')
            const range = { start, length, ...([...composed].length === 1 && { composed }) }
            for (let i = 0; i < length; i++) clusters.set(start + i, range)
        }
        start += length
    }
    return clusters
}

function isFiniteNum(v: number): boolean {
    return typeof v === 'number' && Number.isFinite(v)
}

/** Extract closed contours from an opentype glyph path. */
export function extractContours(path: Path): Xy[][] {
    const contours: Xy[][] = []
    let current: Xy[] = []
    for (const cmd of path.commands) {
        switch (cmd.type) {
            case 'M':
                if (current.length >= 2) contours.push(current)
                current = []
                if (isFiniteNum(cmd.x) && isFiniteNum(cmd.y)) current.push({ x: cmd.x, y: cmd.y })
                break
            case 'L':
                if (isFiniteNum(cmd.x) && isFiniteNum(cmd.y)) current.push({ x: cmd.x, y: cmd.y })
                break
            case 'Q': {
                const prev = current[current.length - 1]
                if (!prev || !isFiniteNum(cmd.x) || !isFiniteNum(cmd.x1)) break
                for (let t = 1; t <= 8; t++) {
                    const u = t / 8
                    const inv = 1 - u
                    current.push({
                        x: inv * inv * prev.x + 2 * inv * u * cmd.x1 + u * u * cmd.x,
                        y: inv * inv * prev.y + 2 * inv * u * cmd.y1 + u * u * cmd.y,
                    })
                }
                break
            }
            case 'C': {
                const prev = current[current.length - 1]
                if (!prev || !isFiniteNum(cmd.x) || !isFiniteNum(cmd.x1) || !isFiniteNum(cmd.x2)) break
                for (let t = 1; t <= 10; t++) {
                    const u = t / 10
                    const inv = 1 - u
                    current.push({
                        x:
                            inv * inv * inv * prev.x +
                            3 * inv * inv * u * cmd.x1 +
                            3 * inv * u * u * cmd.x2 +
                            u * u * u * cmd.x,
                        y:
                            inv * inv * inv * prev.y +
                            3 * inv * inv * u * cmd.y1 +
                            3 * inv * u * u * cmd.y2 +
                            u * u * u * cmd.y,
                    })
                }
                break
            }
            case 'Z':
                if (current.length >= 2) {
                    const first = current[0]!
                    const last = current[current.length - 1]!
                    if (Math.abs(first.x - last.x) > 0.5 || Math.abs(first.y - last.y) > 0.5) {
                        current.push({ x: first.x, y: first.y })
                    }
                    contours.push(current)
                }
                current = []
                break
        }
    }
    if (current.length >= 2) contours.push(current)
    return contours
}

/**
 * Even-odd scanline fill of closed contours -> serpentine fill polylines.
 *
 * The plotter-classic approach: intersect each horizontal scanline with all
 * contour edges, sort crossings, fill alternate spans (even-odd keeps glyph
 * holes like 'O' empty), then chain vertically-adjacent spans into
 * boustrophedon polylines so a glyph fills with a handful of strokes
 * instead of one per scanline.
 */
export function fillContours(contours: Xy[][], pitch: number): Xy[][] {
    if (contours.length === 0 || !(pitch > 0)) return []
    let minY = Infinity
    let maxY = -Infinity
    for (const c of contours) {
        for (const p of c) {
            if (p.y < minY) minY = p.y
            if (p.y > maxY) maxY = p.y
        }
    }
    if (!Number.isFinite(minY) || maxY - minY < pitch * 0.5) return []

    type Span = { x0: number; x1: number }
    const rows: { y: number; spans: Span[] }[] = []
    // half-pitch inset so the fill stays inside the stroked outline
    for (let y = minY + pitch * 0.5; y <= maxY - pitch * 0.25; y += pitch) {
        const xs: number[] = []
        for (const c of contours) {
            for (let i = 0; i < c.length; i++) {
                const a = c[i]!
                const b = c[(i + 1) % c.length]!
                // half-open rule avoids double-counting shared vertices
                if (a.y <= y === b.y <= y) continue
                xs.push(a.x + ((y - a.y) / (b.y - a.y)) * (b.x - a.x))
            }
        }
        xs.sort((p, q) => p - q)
        const spans: Span[] = []
        for (let i = 0; i + 1 < xs.length; i += 2) {
            if (xs[i + 1]! - xs[i]! > pitch * 0.3) spans.push({ x0: xs[i]!, x1: xs[i + 1]! })
        }
        if (spans.length > 0) rows.push({ y, spans })
    }

    // chain spans across adjacent rows into serpentine polylines
    const out: Xy[][] = []
    const used = rows.map((r) => r.spans.map(() => false))
    for (let r0 = 0; r0 < rows.length; r0++) {
        for (let s0 = 0; s0 < rows[r0]!.spans.length; s0++) {
            if (used[r0]![s0]) continue
            let r = r0
            let s = s0
            let leftToRight = true
            const line: Xy[] = []
            for (;;) {
                used[r]![s] = true
                const { y } = rows[r]!
                const span = rows[r]!.spans[s]!
                if (leftToRight) {
                    line.push({ x: span.x0, y }, { x: span.x1, y })
                } else {
                    line.push({ x: span.x1, y }, { x: span.x0, y })
                }
                // continue into an overlapping unused span on the NEXT row
                const next = rows[r + 1]
                if (!next || Math.abs(next.y - rows[r]!.y) > pitch * 1.5) break
                let found = -1
                for (let i = 0; i < next.spans.length; i++) {
                    const cand = next.spans[i]!
                    if (!used[r + 1]![i] && cand.x0 < span.x1 && cand.x1 > span.x0) {
                        found = i
                        break
                    }
                }
                if (found < 0) break
                r += 1
                s = found
                leftToRight = !leftToRight
            }
            if (line.length >= 2) out.push(line)
        }
    }
    return out
}

/**
 * Project a text run to contour strokes, one GlyphPart per glyph.
 * Coordinates are produced in RM page space using `shape`'s transform.
 * Glyph interiors are filled with inset marker strokes, rather than thickening
 * the letter by tracing a marker centered on its outer and inner boundaries.
 */
export interface TextBox {
    /** Select width encoding and contour inset together. Legacy callers use Marker. */
    nib?: 'marker' | 'fineliner'
    /** Reproduce earlier accepted Fineliner strokes during ownership checks. */
    legacyScanlines?: boolean
    /** Wrap width in the SAME units as fontSize (shape-local px, scale folded
     *  in). Omit / non-finite for autoSize text: only explicit '\n' break. */
    width?: number
    /** Horizontal alignment of each visual line within `width`. Needs width. */
    align?: 'start' | 'middle' | 'end'
    /** BROWSER-measured spans (tldraw's TextManager.measureTextSpans): the
     *  exact word runs and rects the DOM rendered, shape-local px, scale
     *  folded in. When present they REPLACE the internal wrap/align — the
     *  re-implemented wrap always drifts from the browser's (letter-spacing,
     *  break-word, font hinting), which read as "a different render path"
     *  on the device. Span concatenation must cover the source text in
     *  order (tldraw guarantees this; empty lines gain one space). */
    spans?: MeasuredSpan[]
}

/** One measured word/whitespace run from the browser's own text layout. */
export interface MeasuredSpan {
    text: string
    x: number
    y: number
    w: number
    /** Range-rect height = the CSS line box (fontSize * lineHeight). */
    h: number
    /** Outline face selected by the browser for this styled run. */
    font?: Font
    fontSize?: number
    sourceIndex?: number
    color?: string
    /** Browser-shaped fallback ink in local display units. An empty path
     * array means this scalar is covered by its cluster's first span. */
    fallback?: { width: number; paths: Xy[][] }
    /** Measured baseline y in the same scaled shape-local coordinates as y. */
    baseline?: number
    /** Inline marks painted in the text color, attached to their source glyphs. */
    decorations?: { underline?: boolean; strike?: boolean }
    /** Optional browser-measured pen offset (shape-local px, scale folded) of
     *  each code point relative to `x`; offsets[0] === 0. Suffix-independent,
     *  so a growing word never moves earlier glyphs (no re-mint churn). One per
     *  code point of `text`; when absent or length-mismatched, glyphs fall back
     *  to opentype advances scaled to `w`. */
    offsets?: number[]
}

/** Greedy word-wrap that PRESERVES every source character (concatenation of
 *  the returned lines === `para`), so a glyph's source index is unchanged by
 *  wrapping: the tablet-erase repair keys on that index. */
function wrapParagraph(para: string, maxW: number, advanceOf: (ch: string) => number): string[] {
    if (!(maxW > 0) || !Number.isFinite(maxW)) return [para]
    const tokens = para.match(/(\s+|\S+)/g)
    if (!tokens) return ['']
    const widthOf = (s: string): number => {
        let w = 0
        for (const ch of s) w += advanceOf(ch)
        return w
    }
    const lines: string[] = []
    let cur = ''
    let curW = 0
    for (const tok of tokens) {
        const tw = widthOf(tok)
        // break BEFORE a word that overflows (never before whitespace, so the
        // breaking space trails the previous line and is trimmed for measure)
        if (cur !== '' && /\S/.test(tok) && curW + tw > maxW) {
            lines.push(cur)
            cur = ''
            curW = 0
        }
        // a word WIDER than the box breaks mid-word, like the overflow-wrap:
        // break-word tldraw labels render with — word-only wrapping left the
        // whole word on one ink line while the browser stacked it.
        if (/\S/.test(tok) && tw > maxW) {
            for (const ch of tok) {
                const cw = advanceOf(ch)
                if (cur !== '' && curW + cw > maxW) {
                    lines.push(cur)
                    cur = ''
                    curW = 0
                }
                cur += ch
                curW += cw
            }
            continue
        }
        cur += tok
        curW += tw
    }
    lines.push(cur)
    return lines
}

// Fallback selection uses NFC. Match it at outline and advance lookup
// even for a single source code point such as the Angstrom sign.
function outlineCharacter(char: string): string {
    if (char.charCodeAt(0) < 128) return char
    const normalized = char.normalize('NFC')
    return [...normalized].length === 1 ? normalized : char
}

/** Match placement and wrap calculation, including the missing-glyph fallback. */
function glyphAdvance(font: Font, fontSize: number, ch: string): number {
    try {
        const glyph = font.charToGlyph(outlineCharacter(ch))
        return ((glyph.advanceWidth ?? 0) / font.unitsPerEm) * fontSize
    } catch {
        return fontSize * 0.5
    }
}

function decorationLines(font: Font, size: number, marks: NonNullable<MeasuredSpan['decorations']>) {
    const toLocal = size / font.unitsPerEm
    const metric = (value: number | undefined, fallback: number) =>
        value && Number.isFinite(value) ? value * toLocal : size * fallback
    const post = font.tables?.post as { underlinePosition?: number; underlineThickness?: number } | undefined
    const os2 = font.tables?.os2 as { yStrikeoutPosition?: number; yStrikeoutSize?: number } | undefined
    const lines: { offset: number; width: number }[] = []
    if (marks.underline) lines.push({
        offset: -metric(post?.underlinePosition, -0.12),
        width: Math.max(0.3, metric(post?.underlineThickness, 0.05)),
    })
    if (marks.strike) lines.push({
        offset: -metric(os2?.yStrikeoutPosition, 0.30),
        width: Math.max(0.3, metric(os2?.yStrikeoutSize, 0.05)),
    })
    return lines
}

// Cache only font-local geometry, never placement, source ranges, or paint.
// A failed constraint also has a stable result for this bundled glyph.
const outlines = new WeakMap<Font, Map<Glyph, Disc[][] | undefined>>()

function compactPaths(font: Font, glyph: Glyph) {
    let cache = outlines.get(font)
    if (!cache) {
        cache = new Map()
        outlines.set(font, cache)
    }
    if (!cache.has(glyph)) {
        if (cache.size >= 256) cache.delete(cache.keys().next().value!)
        cache.set(glyph, glyphPaths(extractContours(glyph.getPath(0, 0, 1000))))
    }
    return cache.get(glyph)
}

export function textToGlyphParts(
    font: Font,
    layout: TextLayout,
    shape: ShapeTransform,
    rmColor: string,
    box: TextBox = {},
): GlyphPart[] {
    const lineHeight = layout.lineHeight ?? 1.35
    const fontSize = layout.fontSize
    // CSS inline layout: the browser centers the font's ascent+descent in the
    // line box and puts the baseline at half-leading + ascent, not at the
    // box bottom. A naive `(n+1)*fontSize*lineHeight` baseline sits visibly
    // too low relative to the tldraw text.
    const asc = (font.ascender / font.unitsPerEm) * fontSize
    const desc = (Math.abs(font.descender) / font.unitsPerEm) * fontSize
    const lineBox = fontSize * lineHeight
    const baselineOf = (line: number) => line * lineBox + (lineBox - (asc + desc)) / 2 + asc
    const advanceOf = (ch: string) => glyphAdvance(font, fontSize, ch)
    const wrapW = box.width && box.width > 0 ? box.width : Infinity
    const align = box.align ?? 'start'
    const wireWidth = box.nib === 'fineliner' ? tldrawWidthToRmWidth : tldrawWidthToRmMarkerWidth
    const radius = box.nib === 'fineliner' ? (width: number) => width * RM_SCALE / 8 : rmMarkerWidthToRadius

    const parts: GlyphPart[] = []
    const clusters = sourceClusters(layout.text)
    const grouped = new Map<number, GlyphPart>()
    const emitGlyph = (
        ch: string, x: number, baseline: number, srcIdx: number,
        face = font, decorationEnd?: number, lines?: ReturnType<typeof decorationLines>,
        size = fontSize, color = rmColor, fallback?: MeasuredSpan['fallback'],
    ): void => {
        const cluster = clusters.get(srcIdx)
        const start = cluster?.start ?? srcIdx
        const strokes: InkStroke[] = []
        const composed = cluster?.composed && face.charToGlyphIndex?.(cluster.composed) ? cluster.composed : undefined
        if (fallback) {
            const width = wireWidth(fallback.width)
            for (const path of fallback.paths) {
                strokes.push({ points: polylineToPoints(mapToRmSpace(path, shape), { width }), color })
            }
        // Gecko can assign the full width of e + combining acute to the
        // accent's range, leaving the base with no rectangle. Paint the
        // composed outline once, at the first measured cell in the cluster.
        } else if (!composed || !grouped.has(start)) try {
            if (composed) ch = composed
            const glyph = face.charToGlyph(outlineCharacter(ch))
            const paths = box.nib === 'fineliner' && !box.legacyScanlines ? compactPaths(face, glyph) : undefined
            if (paths) {
                const unit = size / 1000
                for (const path of paths) {
                    const placed = path.map(p => ({ x: x + p.x * unit, y: baseline + p.y * unit }))
                    const points = polylineToPoints(mapToRmSpace(placed, shape), { width: 1 })
                    for (const [i, p] of path.entries()) points[i]!.width = wireWidth(2 * p.r * unit)
                    strokes.push({ points, color })
                }
            } else {
                const path = glyph.getPath(x, baseline, size)
                const strokeWidth = Math.max(0.3, size * 0.04)
                const width = wireWidth(strokeWidth)
                const widths = [...new Set([width, Math.max(1, Math.floor(width / 2)), 1])]
                const radii = widths.map(radius)
                const contours = extractContours(path).filter((c) => c.length >= 4)
                for (const { paths, widthIndex } of insetGlyphFill(contours, radii)) {
                    for (const path of paths) {
                        strokes.push({
                            points: polylineToPoints(mapToRmSpace(path, shape), { width: widths[widthIndex]! }),
                            color,
                        })
                    }
                }
            }
        } catch {
            // A missing outline leaves this character uncovered.
        }
        // The editor retries an incomplete label. An underline by itself
        // must not make a missing character look successfully rendered.
        if (!strokes.length && !grouped.has(start) && !/\s/u.test(ch)) return
        if (decorationEnd !== undefined && Number.isFinite(x) && Number.isFinite(decorationEnd) && x !== decorationEnd) {
            for (const { offset, width } of lines ?? []) {
                const y = baseline + offset
                strokes.push({
                    points: polylineToPoints(mapToRmSpace([{ x, y }, { x: decorationEnd, y }], shape), { width: wireWidth(width) }),
                    color,
                })
            }
        }
        if (!strokes.length) return
        const prior = grouped.get(start)
        if (prior) {
            prior.strokes.push(...strokes)
        } else {
            const part = { partKey: `glyph:${start}`, strokes, ...(cluster && { sourceLength: cluster.length }) }
            grouped.set(start, part)
            parts.push(part)
        }
    }

    // Browser-measured spans: place glyphs exactly where the DOM put them.
    // An empty measured run (e.g. a zero-width space) deliberately has
    // no ink. Only absent spans should fall back to font advances.
    if (box.spans) {
        // CODE-POINT cursor, never raw string indexing: partKey indices are
        // consumed by repairText's [...text] filter (code points), and raw
        // source[i]/indexOf are UTF-16 offsets — one emoji before a glyph
        // desynced every later index and silently broke tail-erase repair.
        const source = [...layout.text]
        let src = 0 // lockstep cursor over the SOURCE code points (partKey indices)
        for (const span of box.spans) {
            const chars = [...span.text]
            // Per-glyph x-positions. PREFER browser-measured cumulative offsets
            // (span.offsets: the DOM pen position of each glyph, suffix-
            // independent, so appending a letter never moves the earlier ones).
            // FALL BACK to opentype advances scaled to the run width when the
            // measurer can't give per-glyph offsets (tests / no DOM).
            //
            // Why offsets and not `advance * (span.w/total)`: that whole-word
            // ratio drifts as the word grows, since span.w carries a roughly
            // constant measurement overhead so span.w/total decays. Because it
            // scales every glyph, each edit moves every glyph after the first,
            // changing its contentHash and re-minting the entire word (N chars
            // -> ~N^2/2 strokes). Prefix offsets are overhead-free and stable.
            const face = span.font ?? font
            const size = span.fontSize ?? fontSize
            const lines = span.decorations ? decorationLines(face, size, span.decorations) : undefined
            const advances = chars.map(face === font && size === fontSize ? advanceOf : (ch) => glyphAdvance(face, size, ch))
            const total = advances.reduce((a, b) => a + b, 0)
            const fit = total > 0 && span.w > 0 && Number.isFinite(span.w) ? span.w / total : 1
            const offsets = span.offsets
            const xOf = (i: number): number =>
                offsets && offsets.length === chars.length
                    ? span.x + offsets[i]!
                    : span.x + advances.slice(0, i).reduce((a, b) => a + b, 0) * fit
            const runAsc = (face.ascender / face.unitsPerEm) * size
            const runDesc = (Math.abs(face.descender) / face.unitsPerEm) * size
            const baseline = Number.isFinite(span.baseline) ? span.baseline! :
                span.y + (span.h - (runAsc + runDesc)) / 2 + runAsc
            const right = span.x + span.w
            let ci = 0
            if (span.sourceIndex !== undefined) src = span.sourceIndex
            for (const ch of span.text) {
                let srcIdx: number | null = null
                if (source[src] === ch) {
                    srcIdx = src
                    src++
                } else if (!/\s/.test(ch)) {
                    // defensive resync (normalization only touches whitespace)
                    const at = source.indexOf(ch, src)
                    if (at >= 0) {
                        srcIdx = at
                        src = at + 1
                    }
                }
                // Whitespace mismatches are normalizeTextForDom artifacts
                // (an empty line renders as one space). Never assign such a
                // spacer to a source glyph or join marks across explicit wraps.
                const index = ci++
                const marked = !!lines?.length && srcIdx !== null && !/[\r\n]/.test(ch)
                const isWhitespace = /\s/.test(ch)
                if (!marked && isWhitespace) continue
                const x = xOf(index)
                let end: number | undefined
                if (marked && span.w > 0 && Number.isFinite(right)) {
                    const bound = ci < chars.length ? xOf(ci) : right
                    if (bound > x && bound > span.x && x < right) end = Math.min(bound, right)
                }
                if (!isWhitespace || end !== undefined) {
                    emitGlyph(ch, x, baseline, srcIdx ?? src, face, end, lines, size, span.color, span.fallback)
                }
            }
        }
        return parts
    }

    const paragraphs = layout.text.replace(/\n$/, '').split('\n')
    let sourceIdx = 0 // source code-point index (newlines counted), the partKey base
    let visualLine = 0 // running VISUAL line (wraps advance it, source '\n's too)

    for (const para of paragraphs) {
        const lines = wrapParagraph(para, wrapW, advanceOf)
        let idxInPara = 0
        for (const lineStr of lines) {
            const baseline = baselineOf(visualLine)
            // trailing wrap-whitespace must not shift a middle/end aligned line
            let lineW = 0
            for (const ch of lineStr.replace(/\s+$/, '')) lineW += advanceOf(ch)
            let xCursor =
                align === 'middle'
                    ? (wrapW - lineW) / 2
                    : align === 'end'
                      ? wrapW - lineW
                      : 0
            if (!Number.isFinite(xCursor)) xCursor = 0 // no width -> left align
            for (const ch of lineStr) {
                emitGlyph(ch, xCursor, baseline, sourceIdx + idxInPara)
                idxInPara++
                xCursor += advanceOf(ch)
            }
            visualLine++
        }
        sourceIdx += [...para].length + 1 // + the '\n' that separated paragraphs
    }
    return parts
}

/** Visual line count after wrapping to `width` (Infinity/omitted = no wrap,
 *  only explicit '\n'). Lets a caller vertically center a wrapped label. */
export function wrappedLineCount(font: Font, layout: TextLayout, width?: number): number {
    const fontSize = layout.fontSize
    const advanceOf = (ch: string) => glyphAdvance(font, fontSize, ch)
    const wrapW = width && width > 0 ? width : Infinity
    let n = 0
    for (const para of layout.text.replace(/\n$/, '').split('\n')) {
        n += wrapParagraph(para, wrapW, advanceOf).length
    }
    return n
}

/** Approximate rendered text width in tldraw px (for layout checks). */
export function measureText(font: Font, layout: TextLayout): { width: number; height: number } {
    const lineHeight = layout.lineHeight ?? 1.35
    const lines = layout.text.replace(/\n$/, '').split('\n')
    let width = 0
    for (const line of lines) {
        let w = 0
        for (const ch of line) w += glyphAdvance(font, layout.fontSize, ch)
        width = Math.max(width, w)
    }
    return { width, height: lines.length * layout.fontSize * lineHeight }
}

export { RM_SCALE }

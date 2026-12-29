import { RM_SCALE } from '@weft/rm-ink/pure'
import type { NativeRasterRegion } from '@weft/rm-ink/paper-pro'
import type { Text } from '@weft/rm-format'
import type { DeviceTextShape } from './DeviceTextShapeUtil'
import { checkboxBounds, notesPaintLines, STRIKE_RISE_INK, STRIKE_WIDTH_INK } from './device-text-svg'
import { displayParagraphs } from './text-anchor-layout'
import { canvasMeasure, columnWidthInk, DEVICE_TEXT_LEFT_MARGIN_INK, layoutText, MARKER_BASELINE_DROP_INK, metricsFor } from './text-metrics'
import { rowProvider, type StockNotdef } from './native-row-provider'
import { nativeFontProfile, PROFILE_SANS, PROFILE_SERIF, usesNativeFontFaces, type NativeNotesRaster } from './native-font-profile'

type Glyph = { glyphId?: number; stockNotdef?: StockNotdef; ch: string; font: string; em: number; x: number; y: number; marker: boolean }
export type NotesFacePhase = { delta: [number, number]; transform: [number, number, number, number] }
export type NotesTextPaint = {
    textOrigin: { x: number; y: number }
    repaint?: NativeRasterRegion
    glyphs: Glyph[]
    browserGlyphs: ({ path: string; x: number; y: number } | Omit<Glyph, 'marker'>)[]
    boxes: { x: number; y: number; size: number; checked?: boolean; height?: number; scriptBox?: true }[]
    raster: NativeNotesRaster
}

export function notesRasterSetup() {
    return usesNativeFontFaces ? nativeFontProfile?.notesRaster : undefined
}

export function notesTextOrigin(shape: DeviceTextShape) {
    // The native origin is a double. A scale round trip can move a glyph
    // onto a different outline phase. Use the original axis until it moves.
    const axis = (position: number, native: unknown) =>
        typeof native === 'number' && position === native * RM_SCALE ? native : position / RM_SCALE
    return { x: axis(shape.x, shape.meta.weftTextX), y: axis(shape.y, shape.meta.weftTextY) }
}

function face(serif: boolean, weight: number, italic: boolean): string {
    if (serif) return 'serif' + (weight === 700 ? '-bold' : '') + (italic ? '-italic' : '')
    if (weight === 700) return italic ? 'bold-italic' : 'bold'
    if (italic) return 'italic'
    return weight === 500 ? 'medium' : 'regular'
}

// Use one bitmap for one positioned cluster. In the stock sans faces
// the fi and fl substitutions have their own Unicode mappings. The
// corresponding serif ligatures require glyph indices instead.
export function notesGlyph(cluster: string, serif: boolean): string | undefined {
    if (/^[ -~]$/.test(cluster)) return cluster
    if (!serif && cluster === 'fi') return '\ufb01'
    if (!serif && cluster === 'fl') return '\ufb02'
    const composed = cluster.normalize('NFC')
    return /^[\u00c0-\u00ff]$/.test(composed) ? composed : undefined
}

// On an immediate turn back, the tablet redraws the column in a separate
// surface. It starts with a body layout, then grows to fit the styled rows.
// Keep the bounds in page units until the worker knows the viewport.
export function returnTextBounds(text: Text, paintedBottom: number): NativeRasterRegion | undefined {
    const paragraphs = displayParagraphs(text)
    if (paragraphs.length === 1 && !paragraphs[0]!.spans.some(s => s.text.length)) return
    const body = metricsFor(1)
    const plain = paragraphs.map(p => ({ ...p, style: 1, sizeCode: undefined, indentLevel: undefined }))
    const initial = layoutText(plain, text.width, canvasMeasure())
    const inset = DEVICE_TEXT_LEFT_MARGIN_INK
    // A taller fallback face can invalidate the whole column even for one
    // character. An implicit body line keeps its natural 38-unit box.
    const single = initial.bottomInk === body.lineStrideInk
    const implicit = text.styles.size === 0
    const left = Math.floor(text.posX) - (single ? inset : 0)
    const top = Math.floor(text.posY) + (implicit ? inset : 0)
    if (single && implicit) {
        const advance = initial.paras[0]!.lineWidthsInk[0]!
        // This box includes one fifth of the natural line height at each
        // end. Round outwards after translating the fractional origin.
        const height = 38
        const padding = height / 5
        return {
            left: Math.floor(text.posX + inset - padding), top,
            right: Math.ceil(text.posX + inset + advance + padding),
            bottom: Math.ceil(text.posY + inset + height),
        }
    }
    let height = paintedBottom + 2 * inset
    const metrics = paragraphs.map(p => metricsFor(p.style, p.sizeCode, p.indentLevel))
    if (metrics.some(m => m.emInk !== body.emInk)) {
        const rows = initial.paras.reduce((count, p) => count + p.lineStarts.length, 0)
        const steps = metrics.reduce((sum, m) => sum + m.marginTopInk + m.lineStrideInk, 4 * inset)
        height = Math.max(height, Math.floor(steps + (rows - paragraphs.length) * body.lineStrideInk))
    }
    return {
        left, top,
        right: Math.ceil(text.posX + text.width),
        bottom: Math.ceil(text.posY + height),
    }
}

export function prepareNotesTextPaint(shape: DeviceTextShape, raster: NativeNotesRaster, returned?: Text): NotesTextPaint | undefined {
    if (shape.rotation !== 0 || shape.opacity !== 1) return
    const generation = typeof shape.meta.layoutGen === 'number' ? shape.meta.layoutGen : 0
    const lines = notesPaintLines(shape.props.richText, columnWidthInk(shape.props.w), generation)
    const glyphs: Glyph[] = []
    const browserGlyphs: NotesTextPaint['browserGlyphs'] = []
    const boxes: NotesTextPaint['boxes'] = []
    for (const line of lines) {
        if ((line.strike || line.checkbox?.checked) && !raster.decorations) return
        const serif = line.family.includes(PROFILE_SERIF)
        if (!serif && !line.family.includes(PROFILE_SANS)) return
        const marker = line.marker
        if (marker) {
            const chars = Array.from(marker.text)
            const positions = marker.xs ?? [marker.x]
            if (chars.length !== positions.length) return
            for (const [index, ch] of chars.entries()) {
                glyphs.push({ ch, font: face(serif, 400, false), em: line.emInk,
                    x: positions[index]!, y: (marker.baseline ?? line.y) + MARKER_BASELINE_DROP_INK, marker: true })
            }
        }
        if (line.shaped) {
            if (!raster.glyphIds) return
            for (const entry of line.shaped.scriptBoxes ?? []) {
                if (raster.missingGlyphs !== 'stock-sdk-diagnostic-v1' || !rowProvider.confirmsAbsence?.(entry) ||
                    !Number.isFinite(entry.x) || !Number.isFinite(entry.dy)) return
                boxes.push({ scriptBox: true, x: entry.x, y: line.y + entry.dy - line.emInk, size: line.emInk })
            }
            for (const entry of line.shaped.glyphs) {
                const { glyphId, font, ch, x, dy, stockNotdef } = entry
                if (!raster.faces.includes(font)) return
                if (stockNotdef !== undefined) {
                    if (raster.missingGlyphs !== 'stock-sdk-diagnostic-v1' || !rowProvider.confirmsAbsence?.(entry) ||
                        glyphId !== 0 || (stockNotdef !== 'no-cmap' && stockNotdef !== 'upright-only' && stockNotdef !== 'unloaded-face') ||
                        !Number.isFinite(x) || !Number.isFinite(dy) || [...ch].length !== 1) return
                    glyphs.push({ glyphId, stockNotdef, font, ch, x, y: line.y + dy, em: line.emInk, marker: false })
                    continue
                }
                if (!Number.isSafeInteger(glyphId) || glyphId <= 0 || glyphId > 65535) return
                glyphs.push({ glyphId, font, ch, x, y: line.y + dy, em: line.emInk, marker: false })
            }
        } else for (const run of line.runs) {
            const chars = run.xs.length === 1 ? [run.text] : Array.from(run.text)
            if (chars.length !== run.xs.length) return
            const font = face(serif, run.bold ? 700 : line.weight, run.italic)
            if (!raster.faces.includes(font)) return
            for (const [index, ch] of chars.entries()) {
                const glyph = { ch, font, em: line.emInk, x: run.xs[index]!, y: line.y }
                const scalar = notesGlyph(ch, serif)
                if (scalar !== undefined) glyphs.push({ ...glyph, ch: scalar, marker: false })
                else browserGlyphs.push(glyph)
            }
        }
        if (line.checkbox) {
            const { top, size } = checkboxBounds(line)
            boxes.push({ x: line.checkbox.x, y: top, size, ...(line.checkbox.checked && { checked: true }) })
        }
        if (line.strike) {
            // The line ends at the last whole ink unit before the advance.
            const width = Math.floor(line.strike.x1) - line.strike.x0
            if (width > 0) boxes.push({
                x: line.strike.x0, y: line.y - STRIKE_RISE_INK - STRIKE_WIDTH_INK / 2,
                size: width, height: STRIKE_WIDTH_INK,
            })
        }
    }
    const paint: NotesTextPaint = { textOrigin: notesTextOrigin(shape), glyphs, browserGlyphs, boxes, raster }
    const last = lines.at(-1)
    if (returned && last) {
        const bounds = returnTextBounds(returned, last.bottom)
        if (bounds) paint.repaint = bounds
    }
    return paint
}

function sameEntries<T extends object>(a: readonly T[], b: readonly T[]) {
    return a.length === b.length && a.every((entry, i) => {
        const left = Object.entries(entry)
        const right = b[i]! as Record<string, unknown>
        return left.length === Object.keys(right).length &&
            left.every(([key, value]) => Object.is(value, right[key]))
    })
}

// Font readiness can replace the text record with the same exact paint
// geometry. Avoid abandoning an eligible frame for that bookkeeping change.
export function sameNotesPaint(a: NotesTextPaint | undefined, b: NotesTextPaint | undefined): boolean {
    return a === b || !!(a && b && a.raster === b.raster &&
        (a.repaint === b.repaint || a.repaint && b.repaint && sameEntries([a.repaint], [b.repaint])) &&
        Object.is(a.textOrigin.x, b.textOrigin.x) && Object.is(a.textOrigin.y, b.textOrigin.y) &&
        sameEntries(a.glyphs, b.glyphs) && sameEntries(a.boxes, b.boxes) && sameEntries(a.browserGlyphs, b.browserGlyphs))
}

import { RM_SCALE } from '@weft/rm-ink/pure'
import type { DeviceTextShape } from './DeviceTextShapeUtil'
import { checkboxBounds, notesPaintLines, STRIKE_RISE_INK, STRIKE_WIDTH_INK } from './device-text-svg'
import { columnWidthInk, MARKER_BASELINE_DROP_INK } from './text-metrics'
import { nativeFontProfile, PROFILE_SANS, PROFILE_SERIF, usesNativeFontFaces, type NativeNotesRaster } from './native-font-profile'

type Glyph = { glyphId?: number; ch: string; font: string; em: number; x: number; y: number; marker: boolean }
export type NotesFacePhase = { delta: [number, number]; transform: [number, number, number, number] }
export type NotesTextPaint = {
    textOrigin: { x: number; y: number }
    glyphs: Glyph[]
    browserGlyphs: ({ path: string; x: number; y: number } | Omit<Glyph, 'marker'>)[]
    boxes: { x: number; y: number; size: number; checked?: boolean; height?: number }[]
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

export function prepareNotesTextPaint(shape: DeviceTextShape, raster: NativeNotesRaster): NotesTextPaint | undefined {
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
            for (const { glyphId, font, ch, x, dy } of line.shaped.glyphs) {
                if (!raster.faces.includes(font) || !Number.isSafeInteger(glyphId) || glyphId <= 0) return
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
    return { textOrigin: notesTextOrigin(shape), glyphs, browserGlyphs, boxes, raster }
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
        Object.is(a.textOrigin.x, b.textOrigin.x) && Object.is(a.textOrigin.y, b.textOrigin.y) &&
        sameEntries(a.glyphs, b.glyphs) && sameEntries(a.boxes, b.boxes) && sameEntries(a.browserGlyphs, b.browserGlyphs))
}

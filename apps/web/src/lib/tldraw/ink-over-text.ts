import { PaperProPen, Pen } from '@weft/rm-format'
import { RM_SCALE } from '@weft/rm-ink'
import { viewerInkColor, type NativeStroke } from '@weft/rm-ink/paper-pro'
import type { DeviceTextShape } from './DeviceTextShapeUtil'
import { notesPaintLines } from './device-text-svg'
import { columnWidthInk, metricsFor } from './text-metrics'

// Worker selection and ink ordering must agree on which columns paint.
// Blank headings may retain an earlier checkbox style hidden by their size.
export function needsTextPaint(richText: DeviceTextShape['props']['richText']) {
    return richText.content.some(node => {
        if (!node || typeof node !== 'object' || !('type' in node)) return true
        if (node.type !== 'paragraph' && node.type !== 'heading') return true
        if ('content' in node && (!Array.isArray(node.content) || node.content.length)) return true
        const attrs = 'attrs' in node ? node.attrs : null
        if (node.type !== 'paragraph' || !attrs || typeof attrs !== 'object' || !('deviceStyle' in attrs)) return false
        const style = metricsFor(Number(attrs.deviceStyle))
        return !!(style.checkbox || style.marker)
    })
}

const bands = new WeakMap<DeviceTextShape, {top: number; bottom: number}>()

// Include glyphs extending outside the layout row, such as stacked accents.
// The layout generation changes when the browser finishes loading a face.
function textBand(text: DeviceTextShape) {
    const cached = bands.get(text)
    if (cached) return cached
    const generation = typeof text.meta.layoutGen === 'number' ? text.meta.layoutGen : 0
    const rows = notesPaintLines(text.props.richText, columnWidthInk(text.props.w), generation)
    const context = typeof document !== 'undefined' && document.createElement('canvas').getContext('2d')
    if (context === null) return
    let top = Infinity, bottom = -Infinity
    for (const row of rows) {
        if (!(row.marker || row.checkbox || row.strike || row.runs.some(run => run.text.length))) continue
        top = Math.min(top, row.top)
        bottom = Math.max(bottom, row.bottom)
        if (!context) continue
        for (const run of row.runs) {
            context.font = (run.italic ? 'italic ' : '') + (run.bold ? 700 : row.weight) + ' ' + row.emInk + 'px ' + row.family
            const box = context.measureText(run.text)
            top = Math.min(top, row.y - box.actualBoundingBoxAscent)
            bottom = Math.max(bottom, row.y + box.actualBoundingBoxDescent)
        }
    }
    if (!(top < bottom)) return
    const band = { top: text.y / RM_SCALE + top, bottom: text.y / RM_SCALE + bottom }
    bands.set(text, band)
    return band
}

// A sheet surface makes white transparent. An opaque, non-white copy is
// independent of the backdrop. Other brushes need the real text wherever
// they overlap, including the softened edge of a solid stroke.
export function sheetScaleOverText(text: DeviceTextShape, strokes: readonly NativeStroke[]) {
    if (text.rotation || text.opacity !== 1) return
    const band = textBand(text)
    if (!band) return
    let gap = Infinity
    for (const { line, argb } of strokes) {
        if (line.tool === Pen.ERASER) continue
        if (line.tool === PaperProPen.PENCIL_2 || line.tool === PaperProPen.MECHANICAL_PENCIL_2 ||
            line.tool === Pen.MARKER_2 || line.tool === Pen.PAINTBRUSH_2) {
            const [r, g, b, a] = viewerInkColor(line.tool, line.color, argb)
            if (a === 255 && (r !== 255 || g !== 255 || b !== 255)) continue
        }
        let top = Infinity, bottom = -Infinity, radius = 0
        for (const p of line.points) {
            top = Math.min(top, p.y)
            bottom = Math.max(bottom, p.y)
            radius = Math.max(radius, Math.abs(p.width) / 8)
        }
        gap = Math.min(gap, Math.max(band.top - bottom, top - band.bottom) - radius)
        if (!(gap > 0)) return
    }
    // Leave a device pixel on each side for rounding and the pen feather.
    return 2 / gap
}

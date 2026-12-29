import { Mat } from 'tldraw'
import { RM_SCALE, polylineToPoints, type InkStroke, type Xy } from '@weft/rm-ink'

type Rect = Xy & { w: number; h: number }

const stored = (v: number) => Math.fround(Math.round(v * 100) / 100)
const samePoint = (a: Xy, b: Xy) => stored(a.x) === stored(b.x) && stored(a.y) === stored(b.y)

/** A white cover stroke would also erase unrelated content under the arrow.
 * Split the shaft where it enters/exits the label or a convex closed head.
 * The mask and the ink are in the same native page coordinates. */
export function maskConvex(strokes: InkStroke[], polygon: Xy[]): InkStroke[] {
    return cutConvex(strokes, polygon, 'outside')
}

function cutConvex(strokes: InkStroke[], polygon: Xy[], keep: 'inside' | 'outside',
    trimEnd?: (line: Xy[], width: number) => void): InkStroke[] {
    let area = 0
    const edges = polygon.map((a, i) => {
        const b = polygon[(i + 1) % polygon.length]!
        area += a.x * b.y - b.x * a.y
        return { a, x: b.x - a.x, y: b.y - a.y }
    })
    if (Math.abs(area) < 1e-8) return keep === 'inside' ? [] : strokes
    const sign = Math.sign(area)
    const side = ({ a, x, y }: typeof edges[number], p: Xy) => sign * (x * (p.y - a.y) - y * (p.x - a.x))
    const pieces: InkStroke[] = []
    for (const stroke of strokes) {
        const points = stroke.points
        if (keep === 'inside' && points.every(p => edges.every(edge => side(edge, p) >= -1e-8))) {
            pieces.push(stroke)
            continue
        }
        if (keep === 'outside' && points.length === 1 && edges.some(edge => side(edge, points[0]!) < 0)) pieces.push(stroke)
        let line: (Xy & { width?: number })[] = []
        let cutStart = false
        const finish = (cutEnd = false) => {
            if (trimEnd && line.length > 1) {
                if (!cutStart && !cutEnd) {
                    pieces.push(stroke)
                    return
                }
                if (cutEnd) trimEnd(line, points[0]!.width)
                if (cutStart) {
                    trimEnd(line.reverse(), points[0]!.width)
                    line.reverse()
                }
            }
            // Clipping can leave a sliver smaller than one stored coordinate.
            // Unlike a genuine dot this remnant has no round cap of its own.
            const first = line[0]
            if (first && line.some(p => !samePoint(p, first))) {
                const clipped = polylineToPoints(line, { width: points[0]!.width })
                // A glyph can widen along a single native path. Preserve the
                // original widths, including interpolation at the crop edge.
                if (keep === 'inside') for (const [i, p] of line.entries()) clipped[i]!.width = p.width!
                pieces.push({ ...stroke, points: clipped })
            }
            line = []
        }
        for (let i = 1; i < points.length; i++) {
            const p = points[i - 1]!, q = points[i]!
            const at = (t: number) => ({
                x: p.x + (q.x - p.x) * t, y: p.y + (q.y - p.y) * t,
                width: Math.round(p.width + (q.width - p.width) * t),
            })
            let start = 0, end = 1
            for (const edge of edges) {
                const a = side(edge, p), b = side(edge, q)
                if (a < -1e-8 && b < -1e-8) {
                    end = -1
                    break
                }
                if (a < -1e-8) start = Math.max(start, a / (a - b))
                if (b < -1e-8) end = Math.min(end, a / (a - b))
            }
            if (keep === 'inside') {
                if (start < end) {
                    if (!line.length) line.push(start > 1e-8 ? at(start) : p)
                    line.push(end < 1 - 1e-8 ? at(end) : q)
                }
                if (end < 1 - 1e-8 || start >= end) finish()
                continue
            }
            if (!line.length) line.push(p)
            if (start < end) {
                if (start > 1e-8) line.push(at(start))
                finish(true)
                cutStart = true
                if (end < 1 - 1e-8) line.push(at(end), q)
            } else line.push(q)
        }
        finish()
    }
    return pieces
}

/** A geo clips its HTML label to its rectangular container, including for
 * nonrectangular outlines. Ink has round caps and no native clip path. */
export function clipGeoLabel(strokes: InkStroke[], transform: Mat, w: number, h: number): InkStroke[] {
    const polygon = [{ x: 0, y: 0 }, { x: w, y: 0 }, { x: w, y: h }, { x: 0, y: h }]
    return cutConvex(strokes, polygon.map(point => {
        const p = transform.applyToPoint(point)
        return { x: p.x / RM_SCALE, y: p.y / RM_SCALE }
    }), 'inside')
}

export function maskLabel(strokes: InkStroke[], transform: Mat, { x, y, w, h }: Rect, radius = 0, legacy = false): InkStroke[] {
    const r = Math.min(radius, w / 2, h / 2)
    const corners = [{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }]
    const polygon = r <= 0 ? corners : corners.flatMap((p, i) => {
        const cx = p.x + (p.x === x ? r : -r), cy = p.y + (p.y === y ? r : -r)
        return Array.from({ length: 7 }, (_, j) => {
            const angle = Math.PI + (i + j / 6) * Math.PI / 2
            return { x: cx + r * Math.cos(angle), y: cy + r * Math.sin(angle) }
        })
    })
    const native = polygon.map(point => {
        const p = transform.applyToPoint(point)
        return { x: p.x / RM_SCALE, y: p.y / RM_SCALE }
    })
    if (legacy) return maskConvex(strokes, native)

    // Only new cuts acquire an unwanted round cap. A Fineliner nib fits
    // outside the rounded box when its center clears the inner rectangle
    // by the corner radius plus half the stored width. Work in label space
    // (the page transform is rigid). Walking one radius along an oblique
    // shaft would leave part of its cap underneath the label.
    const inverse = Mat.Inverse(transform)
    return cutConvex(strokes, native, 'outside', (line, width) => {
        const reach = r + width * RM_SCALE / 8
        const fits = (p: Xy) => {
            const local = Mat.applyToPoint(inverse, { x: p.x * RM_SCALE, y: p.y * RM_SCALE })
            const dx = Math.max(x + r - local.x, local.x - (x + w - r), 0)
            const dy = Math.max(y + r - local.y, local.y - (y + h - r), 0)
            return dx * dx + dy * dy >= reach * reach
        }
        // Consume as many curve samples as necessary. A very short
        // remnant can disappear if a full-width cap cannot fit anywhere.
        let inside: Xy | undefined
        while (line.length && !fits(line.at(-1)!)) inside = line.pop()
        let outside = line.at(-1)
        if (!inside || !outside) return
        // Distance to a convex set has one crossing on this bracket.
        for (let i = 0; i < 40; i++) {
            const mid: Xy = { x: (inside.x + outside.x) / 2, y: (inside.y + outside.y) / 2 }
            if (fits(mid)) outside = mid
            else inside = mid
        }
        if (!samePoint(line.at(-1)!, outside)) line.push(outside)
    })
}

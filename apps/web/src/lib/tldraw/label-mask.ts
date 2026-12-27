import { Mat } from 'tldraw'
import { RM_SCALE, polylineToPoints, type InkStroke, type Xy } from '@weft/rm-ink'

type Rect = Xy & { w: number; h: number }

/** A white cover stroke would also erase unrelated content under the arrow.
 * Split the shaft where it enters/exits the label or a convex closed head.
 * The mask and the ink are in the same native page coordinates. */
export function maskConvex(strokes: InkStroke[], polygon: Xy[]): InkStroke[] {
    return cutConvex(strokes, polygon, 'outside')
}

function cutConvex(strokes: InkStroke[], polygon: Xy[], keep: 'inside' | 'outside'): InkStroke[] {
    let area = 0
    const edges = polygon.map((a, i) => {
        const b = polygon[(i + 1) % polygon.length]!
        area += a.x * b.y - b.x * a.y
        return { a, x: b.x - a.x, y: b.y - a.y }
    })
    if (Math.abs(area) < 1e-8) return keep === 'inside' ? [] : strokes
    const sign = Math.sign(area)
    const side = ({ a, x, y }: typeof edges[number], p: Xy) => sign * (x * (p.y - a.y) - y * (p.x - a.x))
    const stored = (v: number) => Math.fround(Math.round(v * 100) / 100)
    const pieces: InkStroke[] = []
    for (const stroke of strokes) {
        const points = stroke.points
        if (keep === 'inside' && points.every(p => edges.every(edge => side(edge, p) >= -1e-8))) {
            pieces.push(stroke)
            continue
        }
        if (keep === 'outside' && points.length === 1 && edges.some(edge => side(edge, points[0]!) < 0)) pieces.push(stroke)
        let line: Xy[] = []
        const finish = () => {
            // Clipping can leave a sliver smaller than one stored coordinate.
            // Unlike a genuine dot this remnant has no round cap of its own.
            const first = line[0]
            if (first && line.some(p => stored(p.x) !== stored(first.x) || stored(p.y) !== stored(first.y))) {
                pieces.push({ ...stroke, points: polylineToPoints(line, { width: points[0]!.width }) })
            }
            line = []
        }
        for (let i = 1; i < points.length; i++) {
            const p = points[i - 1]!, q = points[i]!
            const at = (t: number) => ({ x: p.x + (q.x - p.x) * t, y: p.y + (q.y - p.y) * t })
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
                finish()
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

export function maskLabel(strokes: InkStroke[], transform: Mat, { x, y, w, h }: Rect, radius = 0): InkStroke[] {
    const r = Math.min(radius, w / 2, h / 2)
    const corners = [{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }]
    const polygon = r <= 0 ? corners : corners.flatMap((p, i) => {
        const cx = p.x + (p.x === x ? r : -r), cy = p.y + (p.y === y ? r : -r)
        return Array.from({ length: 7 }, (_, j) => {
            const angle = Math.PI + (i + j / 6) * Math.PI / 2
            return { x: cx + r * Math.cos(angle), y: cy + r * Math.sin(angle) }
        })
    })
    return maskConvex(strokes, polygon.map(point => {
        const p = transform.applyToPoint(point)
        return { x: p.x / RM_SCALE, y: p.y / RM_SCALE }
    }))
}

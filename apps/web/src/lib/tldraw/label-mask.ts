import { Mat } from 'tldraw'
import { RM_SCALE, polylineToPoints, type InkStroke } from '@weft/rm-ink'

type Point = { x: number; y: number }
type Rect = Point & { w: number; h: number }

/** The browser masks the shaft under the arrow label. Split at the box
 * crossings in shape space so the gap also follows bent and rotated arrows.
 * White cover strokes would erase unrelated content underneath the arrow. */
export function maskLabel(strokes: InkStroke[], transform: Mat, box: Rect): InkStroke[] {
    const inverse = Mat.Inverse(transform)
    const local = (p: Point) => Mat.applyToPoint(inverse, { x: p.x * RM_SCALE, y: p.y * RM_SCALE })
    const pieces: InkStroke[] = []
    for (const stroke of strokes) {
        const points = stroke.points
        if (!points.length) continue
        let line: Point[] = []
        const finish = () => {
            if (line.length > 1) pieces.push({ ...stroke, points: polylineToPoints(line, { width: points[0]!.width }) })
            line = []
        }
        let a = local(points[0]!)
        if (points.length === 1) {
            if (a.x < box.x || a.x > box.x + box.w || a.y < box.y || a.y > box.y + box.h) pieces.push(stroke)
            continue
        }
        for (let i = 1; i < points.length; i++) {
            const p = points[i - 1]!, q = points[i]!
            const at = (t: number) => ({ x: p.x + (q.x - p.x) * t, y: p.y + (q.y - p.y) * t })
            const b = local(q)
            let start = 0, end = 1
            for (const key of ['x', 'y'] as const) {
                const d = b[key] - a[key]
                const min = box[key] - a[key]
                const max = min + (key === 'x' ? box.w : box.h)
                if (!d) {
                    if (min > 0 || max < 0) end = -1
                } else {
                    start = Math.max(start, (d > 0 ? min : max) / d)
                    end = Math.min(end, (d > 0 ? max : min) / d)
                }
            }
            if (!line.length) line.push(p)
            if (start < end) {
                if (start > 0) line.push(at(start))
                finish()
                if (end < 1) line.push(at(end), q)
            } else {
                line.push(q)
            }
            a = b
        }
        finish()
    }
    return pieces
}

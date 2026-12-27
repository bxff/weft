import {
    insetContourFill, insetScanlines, polylineToPoints, RM_SCALE, tldrawWidthToRmWidth,
    type GlyphPart, type InkStroke, type Xy,
} from '@weft/rm-ink'
import { fillColor, flatInk, paperColor } from './native-paint'

const budget = 65536
const tooLarge = () => RangeError('This fill needs too many native strokes. Reduce the shape size or choose a simpler fill.')

/** At normal zoom tldraw repeats an 8 × 8 tile with three short diagonal
 * capsules, cut out of paper to reveal the pattern color. In axes rotated
 * 45 degrees this is a staggered grid. Clip each dash before transforming
 * back so flipping, translating or rotating never slides the pattern. */
function* pattern(contours: Xy[][], scale: number, radius: number, rule: 'nonzero' | 'evenodd'): Generator<Xy[]> {
    let top = Infinity, bottom = -Infinity, points = 0
    const rotated = contours.map(line => line.map(p => {
        const x = (p.x - p.y) * Math.SQRT1_2, y = (p.x + p.y) * Math.SQRT1_2
        top = Math.min(top, y)
        bottom = Math.max(bottom, y)
        points++
        return { x, y }
    }))
    const pitch = 8 * scale * Math.SQRT1_2
    const half = pitch / 6
    const first = Math.ceil(top * 3 / pitch), last = Math.floor(bottom * 3 / pitch)
    if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || (last - first + 1) * points > 16_000_000) {
        throw tooLarge()
    }
    const spans = insetScanlines(rotated, radius, rule)
    for (let i = first; i <= last; i++) {
        const y = pitch * i / 3
        const phase = i % 2 ? 0 : pitch
        const at = (x: number) => ({ x: (x + y) * Math.SQRT1_2, y: (y - x) * Math.SQRT1_2 })
        for (const [lo, hi] of spans(y)) {
            const start = Math.ceil((lo - half - phase) / (2 * pitch))
            const end = Math.floor((hi + half - phase) / (2 * pitch))
            if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end - start > budget) throw tooLarge()
            for (let j = start; j <= end; j++) {
                const center = phase + 2 * j * pitch
                const a = Math.max(lo, center - half), b = Math.min(hi, center + half)
                if (b - a > 0.01) yield [at(a), at(b)]
            }
        }
    }
}

/** Blending a feathered edge over the same opaque color can truncate it
 * by one level. A four-unit Fineliner on a page-grid line has its feather
 * between pixel centers at native scale. Re-space only the interior of a
 * rectangular sweep. Keep the subpixel edge tangencies and at least half
 * a nib of overlap at smaller scales. This remains one editable stroke. */
function rectangularPasses(path: Xy[], axis: 'x' | 'y') {
    const start = path[0]![axis], end = path.at(-1)![axis]
    const sign = Math.sign(end - start)
    const a = Math.floor(sign * start)
    // Page coordinates serialize at hundredth precision. Do not add a
    // duplicate row when the last tangent rounds onto an interior pass.
    const b = Math.round(sign * end * 100) / 100
    const steps = Math.ceil((b - a) / 2)
    if (steps < 2 || steps >= 8192) return path
    // Keep the pitch uniform. An extra short pass in the middle would
    // overlap both neighbors' feathers when zoomed out.
    const points = path.slice(0, 2)
    for (let i = 1; i <= steps; i++) {
        // Paint the end tangent before its neighboring grid pass. That
        // last opaque pass covers the tangent's inward feather, too.
        const k = Number.isInteger(b) ? i : i === steps ? steps - 1 : i === steps - 1 ? steps : i
        const at = k === steps ? end : sign * (a + 2 * k)
        const reverse = i % 2
        points.push({ ...path[reverse]!, [axis]: at }, { ...path[1 - reverse]!, [axis]: at })
    }
    return points
}

export function fillWidth(extent: number) {
    return tldrawWidthToRmWidth(Math.min(2.5, extent / 3))
}

export function shapeFill(
    contours: Xy[][], fill: string, color: string, scale: number, toRm: (p: Xy) => Xy,
    rule: 'nonzero' | 'evenodd' = 'evenodd', gridAxis?: 'x' | 'y',
): GlyphPart[] {
    if (fill === 'none' || !contours.length) return []
    let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity
    for (const line of contours) for (const p of line) {
        left = Math.min(left, p.x)
        right = Math.max(right, p.x)
        top = Math.min(top, p.y)
        bottom = Math.max(bottom, p.y)
    }
    const extent = Math.min(right - left, bottom - top)
    if (!(extent > 0)) return []
    if (!(scale > 0) || !Number.isFinite(scale) || !Number.isFinite(extent)) throw tooLarge()
    const patterned = fill === 'pattern'
    const argb = fillColor(color, fill)
    const parts: GlyphPart[] = []
    const add = (paths: Iterable<Xy[]>, width: number, paint: number, align?: 'x' | 'y') => {
        const ink = flatInk(color, paint)
        // A separate native stroke for every separated dash. Share provenance
        // within a small batch so a large patterned shape stays manageable.
        let strokes: InkStroke[] = []
        for (const path of paths) {
            if (!strokes.length || strokes.length === 128) {
                if (parts.length >= budget / 128) throw tooLarge()
                strokes = []
                parts.push({ partKey: 'fill:' + parts.length, strokes })
            }
            const points = path.map(toRm)
            strokes.push({ ...ink, points: polylineToPoints(align ? rectangularPasses(points, align) : points, { width }) })
        }
    }
    // Use a narrow pen along the contour even on a borderless shape.
    // Small arrowheads and narrow shapes may need a smaller second try.
    // Keep solid areas opaque when the SDK's style scale is very small.
    // Scale the tile separately. The native pen feather is screen-relative.
    let width = fillWidth(extent)
    while (true) {
        const fine = Math.min(width, 2)
        const { paths, details } = insetContourFill(contours, width * RM_SCALE / 8, fine * RM_SCALE / 8, rule)
        if (paths.length || width === 1) {
            const rectangle = width === 16 && gridAxis && contours.length === 1 && paths.length === 1 &&
                contours[0]!.length === 5 && contours[0]!.every(p =>
                    (p.x === left || p.x === right) && (p.y === top || p.y === bottom))
            add(paths, width, patterned ? paperColor : argb, rectangle ? gridAxis : undefined)
            add(details, fine, patterned ? paperColor : argb)
            break
        }
        width = Math.floor(width / 2)
    }
    if (patterned) {
        const dash = tldrawWidthToRmWidth(1.25 * scale)
        add(pattern(contours, scale, dash * RM_SCALE / 8, rule), dash, argb)
    }
    return parts
}

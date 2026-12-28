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

export function shapeFill(
    contours: Xy[][], fill: string, color: string, scale: number, toRm: (p: Xy) => Xy,
    rule: 'nonzero' | 'evenodd' = 'evenodd',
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
    const add = (paths: Iterable<Xy[]>, width: number, paint: number) => {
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
            strokes.push({ ...ink, points: polylineToPoints(path.map(toRm), { width }) })
        }
    }
    // Use a narrow pen along the contour even on a borderless shape.
    // Small arrowheads and narrow shapes may need a smaller second try.
    // Keep solid areas opaque when the SDK's style scale is very small.
    // Scale the tile separately. The native pen feather is screen-relative.
    let width = tldrawWidthToRmWidth(Math.min(2.5, extent / 3))
    while (true) {
        const fine = Math.min(width, 2)
        const { paths, details } = insetContourFill(contours, width * RM_SCALE / 8, fine * RM_SCALE / 8, rule)
        if (paths.length || width === 1) {
            add(paths, width, patterned ? paperColor : argb)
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

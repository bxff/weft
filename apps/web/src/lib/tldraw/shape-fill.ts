import {
    insetContourFill, insetScanlines, polylineToPoints, RM_SCALE, tldrawWidthToRmWidth,
    type GlyphPart, type InkStroke, type Xy,
} from '@weft/rm-ink'
import { fillColor, flatInk, paperColor } from './native-paint'

const budget = 65536
class FillLimitError extends RangeError {}
const tooLarge = () => new FillLimitError('This fill needs too many native strokes. Reduce the shape size or choose a simpler fill.')

/** At normal zoom tldraw repeats an 8 × 8 tile with three short diagonal
 * capsules, cut out of paper to reveal the pattern color. In axes rotated
 * 45 degrees this is a staggered grid. Clip each dash before transforming
 * back so flipping, translating or rotating never slides the pattern. */
function* pattern(contours: Xy[][], scale: number, radius: number, rule: 'nonzero' | 'evenodd',
    reach = 0, outline = 0, connect = false, primaryRadius = 0): Generator<Xy[]> {
    let top = Infinity, bottom = -Infinity, points = 0
    const rotated = contours.map(line => line.map(p => {
        const x = (p.x - p.y) * Math.SQRT1_2, y = (p.x + p.y) * Math.SQRT1_2
        top = Math.min(top, y)
        bottom = Math.max(bottom, y)
        points++
        return { x, y }
    }))
    const pitch = 8 * scale * Math.SQRT1_2
    const first = Math.ceil((top - reach) * 3 / pitch), last = Math.floor((bottom + reach) * 3 / pitch)
    if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || (last - first + 1) * points > 16_000_000) {
        throw tooLarge()
    }
    // Where a full-width dash cannot fit anywhere, sweep a finer nib
    // across its capsule. Each center must clear both the shape boundary
    // and the rounded ends of the original dash. Bound the extra scans.
    // A tiny arrowhead may expose only the tip of a capsule. Overlap
    // the finer passes there, skipping segments hidden under its outline.
    const steps = Math.min(6, Math.ceil(reach / (outline ? radius : 2 * radius)))
    const scans = (last - first + 1) * (2 * steps + (primaryRadius ? 2 : 1))
    if (steps && (scans > budget || scans * points > 16_000_000)) return
    const spans = insetScanlines(rotated, Math.max(radius, outline / 2 - radius), rule)
    // On an edge pass, replay the normal scan first for each tile row.
    // Remember only that row and never double-paint an existing capsule.
    const primary = primaryRadius ? insetScanlines(rotated, primaryRadius, rule) : undefined
    const covered = new Set<number>()
    const unrotate = ({ x, y }: Xy) => ({ x: (x + y) * Math.SQRT1_2, y: (y - x) * Math.SQRT1_2 })
    // At most 13 stripes per clipped capsule. Hold only one tile row
    // and bound the buffer even for very wide, rotated shapes.
    const open = new Map<number, { k: number; path: Xy[] }>()
    for (let i = first; i <= last; i++) for (let k = -steps - (primary ? 1 : 0); k <= steps; k++) {
        const replay = k < -steps ? primary : undefined
        if (replay) covered.clear()
        const offset = steps && !replay ? k * reach / steps : 0
        const half = pitch / 6 + (replay ? 0 : Math.sqrt(Math.max(0, reach * reach - offset * offset)))
        const y = pitch * i / 3 + offset
        const phase = i % 2 ? 0 : pitch
        for (const [lo, hi] of (replay ?? spans)(y)) {
            const start = Math.ceil((lo - half - phase) / (2 * pitch))
            const end = Math.floor((hi + half - phase) / (2 * pitch))
            if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end - start > budget) throw tooLarge()
            for (let j = start; j <= end; j++) {
                const center = phase + 2 * j * pitch
                const a = Math.max(lo, center - half), b = Math.min(hi, center + half)
                if (b - a <= 0.01) continue
                if (replay) {
                    covered.add(j)
                    continue
                }
                if (primary && covered.has(j)) continue
                const left = { x: a, y }, right = { x: b, y }
                if (!steps || !connect) {
                    yield [unrotate(left), unrotate(right)]
                    continue
                }
                // Rows with the same i and j share one convex SDK capsule.
                // Also check the possibly concave, clipped shape itself.
                const prior = open.get(j)
                if (prior) {
                    const tail = prior.path.at(-1)!
                    const reverse = Math.abs(tail.x - b) < Math.abs(tail.x - a)
                    const start = reverse ? right : left
                    // A clipped spot under an arrowhead outline can rely
                    // entirely on the two round caps for its visible tip.
                    const tiny = outline > 0 && b - a < radius && Math.abs(tail.x - prior.path.at(-2)!.x) < radius
                    if (!tiny && prior.k === k - 1 && spans.canJoin(tail, start)) {
                        prior.path.push(start, reverse ? left : right)
                        prior.k = k
                        continue
                    }
                    yield prior.path.map(unrotate)
                }
                if (open.size >= 256 && !prior) yield [unrotate(left), unrotate(right)]
                else open.set(j, { k, path: [left, right] })
            }
        }
        if (k === steps && open.size) {
            for (const { path } of open.values()) yield path.map(unrotate)
            open.clear()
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
    rule: 'nonzero' | 'evenodd' = 'evenodd', layout?: 'x' | 'y' | 'legacy' | 'narrow' | { headWidth: number }, finePattern = false,
    compact: { solids: boolean; hatches: boolean; edges?: (start: number) => void } = { solids: true, hatches: true },
): GlyphPart[] {
    if (fill === 'none' || !contours.length) return []
    const gridAxis = layout === 'x' || layout === 'y' ? layout : undefined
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
    const wire = (n: number) => Math.fround(Math.round(n * 100) / 100)
    const collapsed = (p: Xy, q: Xy) => wire(p.x) === wire(q.x) && wire(p.y) === wire(q.y)
    // Drop unpaintable slivers before linking passes. Otherwise a buried
    // one-point remnant could turn into a visible extra line.
    const join = compact.solids && layout !== 'legacy' ? {
        keepDetail: (path: Xy[]) => path.length !== 2 || !collapsed(toRm(path[0]!), toRm(path[1]!)),
    } : undefined
    const add = (paths: Iterable<Xy[]>, width: number, paint: number, pass?: 'x' | 'y' | 'detail') => {
        const ink = flatInk(color, paint)
        // A separate native stroke for every separated dash. Share provenance
        // within a small batch so a large patterned shape stays manageable.
        let strokes: InkStroke[] = []
        for (const path of paths) {
            const points = path.map(toRm)
            // An isolated fine pass has no native area if both ends encode
            // to one point. Keep primary passes and legacy ownership intact.
            if (pass === 'detail' && points.length === 2 && collapsed(points[0]!, points[1]!)) continue
            if (!strokes.length || strokes.length === 128) {
                if (parts.length >= budget / 128) throw tooLarge()
                strokes = []
                parts.push({ partKey: 'fill:' + parts.length, strokes })
            }
            const line = pass && pass !== 'detail' ? rectangularPasses(points, pass) : points
            strokes.push({ ...ink, points: polylineToPoints(line, { width }) })
        }
    }
    // Use a narrow pen along the contour even on a borderless shape.
    // Small arrowheads and narrow shapes may need a smaller second try.
    // Keep solid areas opaque when the SDK's style scale is very small.
    // Scale the tile separately. The native pen feather is screen-relative.
    // Allow one native hundredth for rounding a projected cap in both
    // axes. Keep the encoded nib at one wire unit.
    const tipRadius = layout === 'narrow' ? (1 / 8 + 0.01) * RM_SCALE : undefined
    let width = fillWidth(extent)
    while (true) {
        const fine = Math.min(width, 2)
        const { paths, details, tips, joinedDetails } = insetContourFill(contours, width * RM_SCALE / 8, fine * RM_SCALE / 8,
            rule, tipRadius, join)
        if (paths.length || width === 1) {
            const rectangle = width === 16 && gridAxis && contours.length === 1 && paths.length === 1 &&
                contours[0]!.length === 5 && contours[0]!.every(p =>
                    (p.x === left || p.x === right) && (p.y === top || p.y === bottom))
            const paint = patterned ? paperColor : argb
            const broad = () => add(paths, width, paint, rectangle ? gridAxis : undefined)
            // Draw fine turns first so the opaque interior also paints
            // over their feather. Keep the original order if no turns were added.
            if (!joinedDetails) broad()
            add(details, fine, paint, layout === 'legacy' ? undefined : 'detail')
            if (tips.length) add(tips, 1, paint, 'detail')
            if (joinedDetails) broad()
            break
        }
        width = Math.floor(width / 2)
    }
    if (patterned) {
        const dash = tldrawWidthToRmWidth(1.25 * scale)
        // Some curved paths extend beyond the stored box. Preserve their
        // ordinary dashes whenever a full-width nib may already fit.
        const unit = RM_SCALE / 4
        if (finePattern && parts.length && dash > 1 && extent < dash * unit) {
            const fine = Math.max(1, Math.floor(extent / (3 * unit)))
            const radius = fine * unit / 2 + 0.01 * RM_SCALE
            add(pattern(contours, scale, radius, rule, 1.25 * scale / 2 - radius, 0, compact.hatches), fine, argb)
        } else {
            const before = parts.length
            add(pattern(contours, scale, dash * RM_SCALE / 8, rule), dash, argb)
            // A shape can fit a full nib but expose only the end of
            // the next dash. Sweep just the missing capsules with a
            // finer nib, still leaving a pen lift between them.
            if (compact.edges && before && dash > 1) {
                const fine = Math.max(1, Math.floor(dash / 4))
                const radius = fine * unit / 2 + 0.01 * RM_SCALE
                const start = parts.length
                try {
                    add(pattern(contours, scale, radius, rule, 1.25 * scale / 2 - radius, 0, true,
                        dash * unit / 2), fine, argb, 'detail')
                } catch (error) {
                    if (!(error instanceof FillLimitError)) throw error
                    // Optional detail must not displace a full primary pass.
                    parts.length = start
                }
                if (parts.length > start) compact.edges(start)
            }
            // A small head can straddle two tiles without containing a
            // single full-width dash. Sweep the clipped capsules only if
            // the ordinary pass left this entire head unpatterned.
            if (typeof layout === 'object' && before > 0 && parts.length === before && dash > 1) {
                const fine = Math.max(1, Math.floor(dash / 3))
                const radius = fine * unit / 2 + 0.01 * RM_SCALE
                add(pattern(contours, scale, radius, rule, 1.25 * scale / 2 - radius, layout.headWidth,
                    compact.hatches), fine, argb, 'detail')
            }
        }
    }
    return parts
}

import type { Xy } from './points'

type Edge = readonly [Xy, Xy]
type Interval = [number, number]
const EPS = 1e-7

function edgesOf(contours: Xy[][]): Edge[] {
    return contours.flatMap((c) => c.flatMap((a, i): Edge[] => {
        const b = c[(i + 1) % c.length]!
        return a.x === b.x && a.y === b.y ? [] : [[a, b]]
    }))
}

function inside(p: Xy, edges: Edge[]): boolean {
    let hit = false
    for (const [a, b] of edges) {
        if ((a.y > p.y) !== (b.y > p.y) &&
            p.x < a.x + ((p.y - a.y) * (b.x - a.x)) / (b.y - a.y)) hit = !hit
    }
    return hit
}

/** Intersection of a horizontal line with the radius-r capsule around an edge. */
function forbiddenX([a, b]: Edge, y: number, r: number): Interval | undefined {
    if (y < Math.min(a.y, b.y) - r || y > Math.max(a.y, b.y) + r) return
    let lo = Infinity
    let hi = -Infinity
    for (const p of [a, b]) {
        const dy = Math.abs(y - p.y)
        if (dy > r) continue
        const dx = Math.sqrt(Math.max(0, r * r - dy * dy))
        lo = Math.min(lo, p.x - dx)
        hi = Math.max(hi, p.x + dx)
    }
    const dx = b.x - a.x
    const dy = b.y - a.y
    const len = Math.hypot(dx, dy)
    const nx = (-dy * r) / len
    const ny = (dx * r) / len
    for (const sign of [-1, 1]) {
        const ay = a.y + sign * ny
        const by = b.y + sign * ny
        if (y < Math.min(ay, by) || y > Math.max(ay, by)) continue
        const ax = a.x + sign * nx
        const bx = b.x + sign * nx
        if (ay === by) {
            lo = Math.min(lo, ax, bx)
            hi = Math.max(hi, ax, bx)
        } else {
            const x = ax + ((y - ay) * (bx - ax)) / (by - ay)
            lo = Math.min(lo, x)
            hi = Math.max(hi, x)
        }
    }
    return Number.isFinite(lo) ? [lo, hi] : undefined
}

type FillRule = 'nonzero' | 'evenodd'
const complexFill = () => RangeError('This fill is too complex for a native page. Reduce its size or simplify its outline.')

/** Keep only the boundary of a nonzero fill for nib clearance. At a
 * self-intersection a single edge can be partly internal. Split there,
 * then test winding on both sides of each piece in its longer axis.
 * Sweep the overlapping coordinate ranges rather than comparing every
 * sample with every other sample of a long freehand contour. */
function boundary(edges: Edge[]): Edge[] {
    const out: Edge[] = []
    let budget = 16_000_000
    for (const u of ['x', 'y'] as const) {
        const v = u === 'x' ? 'y' : 'x'
        const low = ([a, b]: Edge) => Math.min(a[u], b[u])
        const high = ([a, b]: Edge) => Math.max(a[u], b[u])
        const sorted = edges.slice().sort((a, b) => low(a) - low(b))
        const active = new Set<Edge>()
        let cursor = 0
        for (const edge of sorted) {
            const [a, b] = edge
            const du = b[u] - a[u], dv = b[v] - a[v]
            if (u === 'x' ? Math.abs(du) < Math.abs(dv) : Math.abs(du) <= Math.abs(dv)) continue
            while (cursor < sorted.length && low(sorted[cursor]!) <= high(edge)) active.add(sorted[cursor++]!)
            const cuts = [0, 1]
            const add = (t: number) => { if (t > EPS && t < 1 - EPS) cuts.push(t) }
            const near: Edge[] = []
            for (const other of active) {
                if (--budget < 0) throw complexFill()
                if (high(other) < low(edge)) { active.delete(other); continue }
                if (low(other) > high(edge)) continue
                near.push(other)
                if (other === edge) continue
                const [c, d] = other
                const x = c[u] - a[u], y = c[v] - a[v], dx = d[u] - c[u], dy = d[v] - c[v]
                const det = du * dy - dv * dx
                if (Math.abs(det) <= EPS) {
                    if (Math.abs(x * dv - y * du) <= EPS) {
                        add(x / du)
                        add((x + dx) / du)
                    }
                } else {
                    const t = (x * dv - y * du) / det
                    if (t >= -EPS && t <= 1 + EPS) add((x * dy - y * dx) / det)
                }
            }
            cuts.sort((a, b) => a - b)
            const at = (t: number) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t })
            for (let i = 1; i < cuts.length; i++) {
                const start = cuts[i - 1]!, end = cuts[i]!
                if (end - start < EPS) continue
                if ((budget -= near.length) < 0) throw complexFill()
                const p = at((start + end) / 2)
                let before = 0, change = 0
                for (const [c, d] of near) {
                    if ((c[u] > p[u]) === (d[u] > p[u])) continue
                    const intercept = c[v] + (d[v] - c[v]) * ((p[u] - c[u]) / (d[u] - c[u]))
                    const sign = Math.sign(d[u] - c[u])
                    if (Math.abs(intercept - p[v]) <= EPS) change += sign
                    else if (intercept < p[v]) before += sign
                }
                if ((!before) !== (!(before + change))) out.push([at(start), at(end)])
            }
        }
    }
    return out
}

function subtract(runs: Interval[], masks: Interval[]): Interval[] {
    if (!masks.length || !runs.length) return runs
    masks.sort((a, b) => a[0] - b[0])
    const spans: Interval[] = []
    let i = 0
    for (const [start, end] of runs) {
        let at = start
        while (i < masks.length) {
            const [lo, hi] = masks[i]!
            if (lo >= end) break
            if (lo - at > EPS) spans.push([at, lo])
            at = Math.max(at, hi)
            if (at >= end) break
            i++
        }
        if (end - at > EPS) spans.push([at, end])
    }
    return spans
}

function safeSpans(edges: Edge[], y: number, r: number, rule: FillRule, limits = edges): Interval[] {
    const crossings: Interval[] = []
    const forbidden: Interval[] = []
    for (const e of edges) {
        const [a, b] = e
        if ((a.y > y) !== (b.y > y)) {
            const x = a.x + ((y - a.y) * (b.x - a.x)) / (b.y - a.y)
            crossings.push([x, rule === 'evenodd' ? 1 : Math.sign(b.y - a.y)])
        }
    }
    for (const e of limits) {
        const blocked = forbiddenX(e, y, r)
        if (blocked) forbidden.push(blocked)
    }
    crossings.sort((a, b) => a[0] - b[0])
    const runs: Interval[] = []
    let start = 0, winding = 0
    for (const [x, change] of crossings) {
        if (!winding) start = x
        winding = rule === 'evenodd' ? 1 - winding : winding + change
        if (!winding && x - start > EPS) runs.push([start, x])
    }
    return subtract(runs, forbidden)
}

function pointDistance2(p: Xy, a: Xy, b: Xy): number {
    const dx = b.x - a.x
    const dy = b.y - a.y
    const length2 = dx * dx + dy * dy
    const t = length2 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / length2)) : 0
    return (p.x - a.x - t * dx) ** 2 + (p.y - a.y - t * dy) ** 2
}

function side(a: Xy, b: Xy, p: Xy): number {
    return (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x)
}

// Only connect passes if the whole round marker still fits, including at a hole or angled edge.
function safeJoin(a: Xy, b: Xy, edges: Edge[], r: number): boolean {
    const limit = Math.max(0, r * r - EPS)
    for (const [c, d] of edges) {
        if (Math.max(a.x, b.x) + r < Math.min(c.x, d.x) ||
            Math.max(c.x, d.x) + r < Math.min(a.x, b.x) ||
            Math.max(a.y, b.y) + r < Math.min(c.y, d.y) ||
            Math.max(c.y, d.y) + r < Math.min(a.y, b.y)) continue
        if (side(a, b, c) * side(a, b, d) < 0 && side(c, d, a) * side(c, d, b) < 0) return false
        if (Math.min(pointDistance2(a, c, d), pointDistance2(b, c, d),
            pointDistance2(c, a, b), pointDistance2(d, a, b)) < limit) return false
    }
    return true
}

type Row = { y: number; spans: Interval[] }

function fill(edges: Edge[], lo: number, hi: number, r: number,
    shape?: { rule: FillRule; limits: Edge[]; record?: Row[]; exclude?: (y: number) => Interval[]; refinement?: boolean }): Xy[][] {
    const coverEdges = !!shape
    const limits = shape?.limits ?? edges
    const height = hi - lo - 2 * r
    if (height < -EPS) return []
    // Preserve glyph spacing. Shape infill overlaps enough to cover the native
    // Fineliner's feather even when a page is viewed at less than 1:1.
    const steps = Math.max(1, Math.ceil(height / (r * (coverEdges ? 1.2 : 1.55))))
    const count = coverEdges ? steps + 1 : Math.min(256, steps)
    if (coverEdges && (count > (shape.exclude ? 65536 : 8192) || count * Math.max(edges.length, limits.length) > (shape.exclude ? 128_000_000 : 16_000_000))) {
        // Keep previously exportable shapes when the additional tip sweep
        // alone would exceed the scan budget. Required passes still fail.
        if (shape.refinement) return []
        throw complexFill()
    }
    // A filled shape must reach a horizontal edge even with no outline.
    // Stay just inside a tangent so the edge does not exclude the entire row.
    const inset = coverEdges ? Math.min(0.005, Math.max(0, height) * 0.25) : 0
    const pitch = Math.max(0, height - 2 * inset) / (coverEdges ? steps : count)
    // Never use a degenerate path; a short pass still draws a rounded dot.
    const out: Xy[][] = []
    let previous: { last: Xy; path: Xy[]; reverse: boolean; span: Interval }[] = []
    for (let row = 0; row < count; row++) {
        const y = lo + r + inset + (coverEdges ? row : row + 0.5) * pitch
        let spans = safeSpans(edges, y, r, shape?.rule ?? 'evenodd', limits)
        if (shape?.exclude) spans = subtract(spans, shape.exclude(y))
        if (spans.length) shape?.record?.push({ y, spans })
        const used = new Set<Xy[]>()
        previous = spans.map(([x0, x1]) => {
            for (const p of previous) {
                const end = p.reverse ? x1 : x0
                const start = { x: end, y }
                if (used.has(p.path) || Math.abs(p.last.x - end) > 4 * r) continue
                if (!safeJoin(p.last, start, limits, r)) {
                    // Where a straight turnaround would graze a curved edge,
                    // backtrack slightly down the completed pass before turning.
                    const low = Math.max(p.span[0], x0)
                    const high = Math.min(p.span[1], x1)
                    if (high <= low) continue
                    const x = p.reverse ? Math.max(low, high - r * 0.5)
                        : Math.min(high, low + r * 0.5)
                    const a = { x, y: p.last.y }
                    const b = { x, y }
                    if (Math.abs(x - end) > 3 * r || Math.abs(x - p.last.x) > 3 * r ||
                        !safeJoin(a, b, limits, r)) continue
                    p.path.push(a, b)
                }
                const last = { x: p.reverse ? x0 : x1, y }
                p.path.push(start, last)
                used.add(p.path)
                return { path: p.path, last, reverse: !p.reverse, span: [x0, x1] }
            }
            const last = { x: x1, y }
            const path = [{ x: x0, y }, last]
            out.push(path)
            return { path, last, reverse: true, span: [x0, x1] }
        })
    }
    return out
}

// Keep each pass outside the footprint of earlier rows. Call in increasing y.
function rowMasks(rows: Row[], reach: number) {
    let start = 0
    return (y: number) => {
        while (start < rows.length && rows[start]!.y < y - reach) start++
        const masks: Interval[] = []
        for (let i = start; i < rows.length && rows[i]!.y <= y + reach; i++) {
            const row = rows[i]!
            const dx = Math.sqrt(Math.max(0, reach ** 2 - (y - row.y) ** 2))
            for (const [a, b] of row.spans) masks.push([a - dx, b + dx])
        }
        return masks
    }
}

/** Thin edge sweeps are often broken into hundreds of short pieces by the
 * broad pass they refine. A gap in that sweep is safe to cross only if the
 * original shape contains the full round pen all the way across. Never
 * mix widths or connect two independent dashed/patterned marks here. */
function joinPasses(paths: Xy[][], limits: Edge[], radius: number, pitch: number) {
    if (paths.length < 2 || paths.length > 8192 || !limits.length) return paths
    // A path owns endpoints 2i and 2i+1. Each open chain tracks its two
    // free ends, so linking two chains never requires copying their points.
    const ends = paths.flatMap(path => [path[0]!, path.at(-1)!])
    const free = ends.map((_, i) => i ^ 1)
    const links = new Int32Array(ends.length).fill(-1)
    const count = ends.map((_, i) => paths[i >> 1]!.length)
    let budget = 2_000_000
    function pass(indices: number[], reach: number, neighbors: number) {
        const candidates: [number, number, number][] = []
        indices.sort((i, j) => ends[i]!.y - ends[j]!.y || ends[i]!.x - ends[j]!.x)
        for (const [k, i] of indices.entries()) {
            const a = ends[i]!
            for (let l = k + 1; l < indices.length && l <= k + neighbors; l++) {
                const j = indices[l]!, b = ends[j]!
                if (b.y - a.y > reach) break
                if (j === free[i]) continue
                const d = (a.x - b.x) ** 2 + (a.y - b.y) ** 2
                if (d <= reach * reach) candidates.push([d, i, j])
            }
        }
        candidates.sort((a, b) => a[0] - b[0])
        for (const [, i, j] of candidates) {
            if (links[i] !== -1 || links[j] !== -1 || free[i] === j) continue
            const n = count[i]! + count[j]!
            if (n > 8192) continue
            // A tangled or huge shape can keep the separate, already safe
            // passes if proving further joins would be too expensive.
            if ((budget -= limits.length) < 0) return
            if (!safeJoin(ends[i]!, ends[j]!, limits, radius)) continue
            const a = free[i]!, b = free[j]!
            links[i] = j
            links[j] = i
            free[a] = b
            free[b] = a
            count[a] = count[b] = n
        }
    }
    pass(ends.map((_, i) => i), 8 * pitch, 12)
    // A few fine chains can still meet across the interior. Their joins
    // go beneath the solid pass. Never add a long broad turn here, since
    // its feather can tint pixels in an otherwise flat interior.
    const open = free.flatMap((_, i) => links[i] === -1 ? [i] : [])
    if (radius < pitch && open.length > 2 && open.length <= 64 && budget > 0)
        pass(open, 256 * pitch, 64)
    const out: Xy[][] = []
    for (const start of open) {
        if (links[start] !== -1 || start > free[start]!) continue
        const line: Xy[] = []
        for (let i = start; i !== -1; i = links[i ^ 1]!) {
            const path = paths[i >> 1]!
            if (i & 1) for (let j = path.length - 1; j >= 0; j--) line.push(path[j]!)
            else for (const p of path) line.push(p)
        }
        out.push(line)
    }
    return out
}

/** Scan-convert a shape in its own axes. Spans and turns are inset by
 * the actual encoded nib radius. This also protects holes in the path. */
export function insetContourFill(contours: Xy[][], radius: number, fine: number, rule: FillRule, minimum?: number,
    compact?: { keepDetail: (path: Xy[]) => boolean },
): { paths: Xy[][]; details: Xy[][]; tips: Xy[][]; joinedDetails?: boolean } {
    const edges = edgesOf(contours)
    let lo = Infinity, hi = -Infinity
    for (const [p] of edges) {
        lo = Math.min(lo, p.y)
        hi = Math.max(hi, p.y)
    }
    const rows: Row[] = []
    const limits = rule === 'nonzero' ? boundary(edges) : edges
    const paths = fill(edges, lo, hi, radius, { rule, limits, record: rows })
    // A rectangle already has one continuous pass to each edge. A finer
    // scan here would add four isolated subpixel dots at its corners.
    const rectangle = edges.length === 4 && edges.every(([a, b]) => a.x === b.x || a.y === b.y)
    if (!paths.length || rectangle) return { paths, details: [], tips: [] }

    // An acute arm can still lose a long stretch to the two-unit detail
    // nib. Keep both original sweeps and fill only the remaining slivers.
    const finer = minimum !== undefined && minimum < fine
    const detailRows: Row[] = []
    const details = fine < radius ? fill(edges, lo, hi, fine, {
        rule, limits, exclude: rowMasks(rows, radius + fine), ...(finer ? { record: detailRows } : {}),
    }) : []
    function result(tips: Xy[][] = []) {
        if (!compact) return { paths, details, tips }
        const visible = details.filter(compact.keepDetail)
        const ends = tips.filter(compact.keepDetail)
        const linked = joinPasses(visible, limits, fine, radius)
        const linkedEnds = joinPasses(ends, limits, minimum ?? fine, radius)
        return {
            paths: joinPasses(paths, limits, radius, radius),
            details: linked, tips: linkedEnds,
            joinedDetails: linked.length < visible.length || linkedEnds.length < ends.length,
        }
    }
    if (!finer) return result()
    const broad = rowMasks(rows, radius + minimum)
    const narrow = rowMasks(detailRows, fine + minimum)
    const tips = fill(edges, lo, hi, minimum, { rule, limits, refinement: true, exclude: y => broad(y).concat(narrow(y)) })
    return result(tips)
}

/** Horizontal segments that can accommodate a round nib at a given y.
 * Pattern placement and phase belong to the caller. */
export function insetScanlines(contours: Xy[][], radius: number, rule: FillRule) {
    const edges = edgesOf(contours)
    const limits = rule === 'nonzero' ? boundary(edges) : edges
    function spans(y: number) { return safeSpans(edges, y, radius, rule, limits) }
    // Supplemental stripes use the same boundary and radius as the
    // horizontal clips. Stop adding turns before a dense path can stall.
    let remaining = 2_000_000
    spans.canJoin = (a: Xy, b: Xy) => (remaining -= limits.length) >= 0 && safeJoin(a, b, limits, radius)
    return spans
}

/** Paths and radii for ink contained within the letter's original contours. */
export function insetGlyphFill(
    contours: Xy[][],
    radii: readonly number[],
): { paths: Xy[][]; widthIndex: number }[] {
    if (contours.length === 0 || !radii.length || !(radii[0]! > 0)) return []
    const edges = edgesOf(contours)
    const contourEdges = contours.map((c) => edgesOf([c]))
    const out: { paths: Xy[][]; widthIndex: number }[] = []
    for (const [i, contour] of contours.entries()) {
        const first = contour[0]
        if (!first) continue
        // Holes are not separate pieces to ink; dots and trademark accents are.
        const others = contourEdges.filter((_, j) => j !== i).flat()
        if (inside(first, others)) continue
        const lo = Math.min(...contour.map((p) => p.y))
        const hi = Math.max(...contour.map((p) => p.y))
        let covered = false
        for (const [widthIndex, r] of radii.entries()) {
            if (!(r > 0)) continue
            const paths = fill(edges, lo, hi, r).filter((path) => inside(path[0]!, contourEdges[i]!))
            if (!paths.length) continue
            out.push({ paths, widthIndex })
            covered = true
            break
        }
        // When even the smallest representable marker doesn't fit, keep this
        // component visible with a fine outline instead of dropping punctuation.
        if (!covered)
            out.push({ paths: [contour], widthIndex: radii.length - 1 })
    }
    return out
}

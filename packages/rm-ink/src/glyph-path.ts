/*! @license Delaunator 5.1.0
ISC License

Copyright (c) 2026, Mapbox

Permission to use, copy, modify, and/or distribute this software for any purpose
with or without fee is hereby granted, provided that the above copyright notice
and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND
FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS
OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER
TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF
THIS SOFTWARE.
*/
import Delaunator from 'delaunator'
import type { Xy } from './points'

// Work in thousandths of an em. The same path can be used at every origin,
// size and rotation. Radius is the distance from the pen center to the edge.
export type Disc = Xy & { r: number }
type Cell = Disc & { edge: number }
type Knot = Disc & { links: Knot[]; parent?: Knot; visit: number; reach: number }
const distance = (a: Xy, b: Xy) => Math.sqrt((a.x - b.x) ** 2 + (a.y - b.y) ** 2)
const next = (edge: number) => edge % 3 === 2 ? edge - 2 : edge + 1

/** Sample the outline, keeping each loop's closing edge. A repeated point
 * or tiny turn in a font curve can otherwise make a zero-area triangle. */
function sample(contours: Xy[][]) {
    const sites: Xy[] = []
    const successor: number[] = []
    for (const contour of contours) {
        const loop: Xy[] = []
        // Coalesce tiny turns, but keep genuinely small counters such
        // as the one in the regular Draw pound sign.
        for (const tolerance of [1.6, 0]) {
            loop.length = 0
            for (const p of contour) {
                if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) return
                if (!loop.length || distance(loop.at(-1)!, p) > tolerance) loop.push(p)
            }
            if (loop.length && distance(loop[0]!, loop.at(-1)!) <= tolerance) loop.pop()
            if (loop.length >= 3) break
        }
        if (loop.length < 3) return
        const start = sites.length
        for (const [i, a] of loop.entries()) {
            const b = loop[(i + 1) % loop.length]!
            const steps = Math.ceil(distance(a, b) / 12)
            if (sites.length + steps > 2048) return
            for (let j = 0; j < steps; j++) {
                sites.push({ x: a.x + (b.x - a.x) * j / steps, y: a.y + (b.y - a.y) * j / steps })
                successor.push(sites.length)
            }
        }
        successor[sites.length - 1] = start
    }
    return { sites, successor }
}

// Every contour edge must have survived triangulation. Walk from the
// exterior across the mesh, changing parity only at an actual outline.
// This also handles islands inside counters and disconnected dots.
function interior(sites: Xy[], successor: number[], refine = true): {
    mesh: Delaunator<Float64Array>; parity: Int8Array; border: Uint8Array
} | undefined {
    const mesh = Delaunator.from(sites, p => p.x, p => p.y)
    const { triangles, halfedges } = mesh
    const border = new Uint8Array(triangles.length)
    const seen = new Uint8Array(successor.length)
    const queue: number[] = []
    const parity = new Int8Array(triangles.length / 3)
    const visit = (edge: number, side: number) => {
        const i = Math.floor(edge / 3)
        const value = border[edge] ? -side : side
        if (parity[i]) return parity[i] === value
        parity[i] = value
        queue.push(3 * i)
        return true
    }
    for (let edge = 0; edge < triangles.length; edge++) {
        const a = triangles[edge]!, b = triangles[next(edge)]!
        if (successor[a] === b || successor[b] === a) {
            border[edge] = 1
            seen[successor[a] === b ? a : b] = 1
        }
    }
    if (seen.includes(0)) {
        // A Delaunay diagonal can skip an edge at a narrow bend. Split
        // just those edges once. Never infer a loop from a broken mesh.
        if (!refine) return
        for (let i = 0; i < seen.length; i++) if (!seen[i]) {
            if (sites.length >= 2048) return
            const j = successor[i]!, a = sites[i]!, b = sites[j]!
            successor[i] = sites.length
            successor.push(j)
            sites.push({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 })
        }
        return interior(sites, successor, false)
    }
    for (let edge = 0; edge < halfedges.length; edge++) {
        if (halfedges[edge] === -1 && !visit(edge, -1)) return
    }
    for (const i of queue) {
        for (let j = i; j < i + 3; j++) {
            const other = halfedges[j]!
            if (other !== -1 && !visit(other, parity[i / 3]!)) return
        }
    }
    return { mesh, parity, border }
}

/** The centers of the empty circumcircles trace the medial axis. Adjacent
 * triangles share two outline samples, one on each side of the stem. */
function circle(a: Xy, b: Xy, c: Xy, edge: number, border: Uint8Array): Cell {
    const dx = b.x - a.x, dy = b.y - a.y, ex = c.x - a.x, ey = c.y - a.y
    const d = dx * dx + dy * dy, e = ex * ex + ey * ey
    const divisor = 2 * (dx * ey - ex * dy)
    const x = (d * ey - e * dy) / divisor
    const y = (e * dx - d * ex) / divisor
    // At a very sharp tip the center can lie beyond a boundary edge.
    // Use the inscribed circle there, never extend the pen outside the tip.
    if ((border[edge] && dx * y > dy * x) ||
        (border[edge + 1] && (ex - dx) * (y - dy) > (ey - dy) * (x - dx)) ||
        (border[edge + 2] && ey * x > ex * y)) {
        const ab = Math.sqrt(d), ac = Math.sqrt(e), perimeter = ab + ac + distance(b, c)
        return { edge, x: a.x + (ac * dx + ab * ex) / perimeter, y: a.y + (ac * dy + ab * ey) / perimeter,
            r: Math.abs(divisor) / (2 * perimeter) }
    }
    return { edge, x: a.x + x, y: a.y + y, r: Math.sqrt(x * x + y * y) }
}

function root(p: Knot) {
    while (p.parent) {
        if (p.parent.parent) p.parent = p.parent.parent
        p = p.parent
    }
    return p
}

function connect(a: Knot, b: Knot) {
    if (a === b || a.links.includes(b)) return
    a.links.push(b)
    b.links.push(a)
    const left = root(a), right = root(b)
    if (left !== right) left.parent = right
}

/** Narrow strokes use one pass along the center. Where a stem widens,
 * follow both sides with overlapping passes instead. Stock PDF export
 * takes a single width from the first sample, so aim for a typical stem
 * radius and only vary it where the contour requires it. */
function trace(cells: Cell[], sites: Xy[], mesh: Delaunator<Float64Array>) {
    const radii = cells.map(c => c.r).sort((a, b) => a - b)
    const target = Math.max(radii[Math.floor(cells.length / 3)]!, radii.at(-1)! * 0.45)
    const knots: Knot[] = []
    function knot(x: number, y: number, r: number): Knot {
        const result: Knot = { x, y, r, links: [], visit: 0, reach: r }
        knots.push(result)
        return result
    }
    // At a notch, two large discs can pass close to the same outline
    // sample. Interpolating their widths would seal the notch. Follow
    // the clearance at the closest point while traversing the shared edge.
    function across(a: Knot, b: Knot, p: Xy, q: Xy, depth = 0) {
        const dx = b.x - a.x, dy = b.y - a.y, d = dx * dx + dy * dy
        const dr = b.r - a.r
        if (depth < 2 && d > 100 && d > dr * dr) {
            let split: Disc | undefined, error = 5
            for (const tip of [p, q]) {
                // Minimize distance to the tip minus the interpolated
                // radius. A widening pen reaches furthest past the normal.
                const tx = tip.x - a.x, ty = tip.y - a.y
                const t = (tx * dx + ty * dy + dr * Math.abs(ty * dx - tx * dy) / Math.sqrt(d - dr * dr)) / d
                if (t <= 0 || t >= 1) continue
                const x = a.x + t * dx, y = a.y + t * dy
                const r = distance(tip, { x, y })
                const excess = a.r + (b.r - a.r) * t - r
                if (r > 0 && excess > error) {
                    split = { x, y, r }
                    error = excess
                }
            }
            if (split) {
                const center = knot(split.x, split.y, split.r)
                across(a, center, p, q, depth + 1)
                across(center, b, p, q, depth + 1)
                return
            }
        }
        connect(a, b)
    }
    const corners: Knot[] = []
    const bridges: [Knot, Knot][] = []
    for (const c of cells) {
        const r = Math.max(target, c.r * 0.54)
        const center = c.r <= r ? knot(c.x, c.y, c.r) : undefined
        for (let edge = c.edge; edge < c.edge + 3; edge++) {
            const p = sites[mesh.triangles[edge]!]!
            corners[edge] = center ?? knot(p.x + (c.x - p.x) * r / c.r, p.y + (c.y - p.y) * r / c.r, r)
        }
    }
    for (const c of cells) for (let edge = c.edge; edge < c.edge + 3; edge++) {
        const a = corners[edge]!, b = corners[next(edge)]!
        const other = mesh.halfedges[edge]!
        if (!corners[other]) connect(a, b)
        else if (edge < other) {
            const p = sites[mesh.triangles[edge]!]!, q = sites[mesh.triangles[next(edge)]!]!
            const u = corners[next(other)]!, v = corners[other]!
            across(a, u, p, q)
            if (a !== b || u !== v) across(b, v, p, q)
            if (a !== b) bridges.push([a, b])
        }
    }
    // Join the rims around a hole across their narrowest painted region.
    // Each candidate lies within one inscribed disc of this component.
    bridges.sort(([a, b], [c, d]) => distance(a, b) - distance(c, d))
    for (const [a, b] of bridges) if (root(a) !== root(b)) connect(a, b)
    if (knots.some(n => root(n) !== root(knots[0]!))) return
    return walk(knots, target)
}

// Trim short branches whose ink is covered by the next disc. Carry reach
// forward so a succession of individually tiny cuts cannot erase a stem.
function prune(knots: Knot[], target: number) {
    const leaves = knots.filter(n => n.links.length === 1)
    let start = knots[0]!
    for (const n of leaves) {
        const q = n.links[0]
        if (!q) continue
        const span = n.reach + distance(n, q)
        const corner = n.r < target * 0.88 && n.r <= q.r
        if (span > q.r + Math.max(8, corner ? target / 2 : 0)) continue
        q.reach = Math.max(q.reach, span)
        q.links.splice(q.links.indexOf(n), 1)
        n.links.length = 0
        start = q
        if (q.links.length === 1) leaves.push(q)
    }
    return start
}

// Degree is small. Traverse the same adjacency lists without allocating
// a second graph. Only the last traversal needs a spanning tree.
function tree(start: Knot, visit: number) {
    const order = [start]
    let odd: Knot | undefined
    start.visit = visit
    for (const node of order) {
        if (node.links.length % 2) odd = node
        for (const q of node.links) {
            if (q.visit === visit) continue
            q.visit = visit
            q.parent = node
            order.push(q)
        }
    }
    return { order, odd }
}

/** Walk every edge in one stroke. Pair odd branches along their existing
 * stems, never with straight jumps. Leave one distant odd end open. */
function walk(knots: Knot[], target: number) {
    const seed = prune(knots, target)
    const tip = tree(seed, 1).odd ?? seed
    const start = tree(tip, 2).order.reduce((a, b) => Math.abs(a.r - target) <= Math.abs(b.r - target) ? a : b)
    const { order, odd: end } = tree(start, 3)
    for (let i = order.length - 1; i > 0; i--) {
        const p = order[i]!, q = p.parent!
        if (p.links.length % 2 !== Number(p === end)) {
            p.links.push(q)
            q.links.push(p)
        }
    }
    const stack = [start], path: Disc[] = []
    while (stack.length) {
        const p = stack.at(-1)!, q = p.links.pop()
        if (!q) {
            path.push({ x: p.x, y: p.y, r: p.r })
            stack.pop()
        } else {
            q.links.splice(q.links.indexOf(p), 1)
            stack.push(q)
        }
    }
    return simplify(path.reverse())
}

// Bound the combined center and width deviation. A pen can change width
// along a perfectly straight section, so a position-only reduction loses ink.
function simplify(path: Disc[]) {
    const kept = new Uint8Array(path.length)
    kept[0] = kept[path.length - 1] = 1
    const ranges: [number, number][] = [[0, path.length - 1]]
    let budget = 1_000_000
    while (ranges.length) {
        const [i, j] = ranges.pop()!
        if ((budget -= j - i) < 0) return
        const a = path[i]!, b = path[j]!
        const dx = b.x - a.x, dy = b.y - a.y, d = dx * dx + dy * dy
        let limit = 5, split = -1
        for (let k = i + 1; k < j; k++) {
            const p = path[k]!, x = p.x - a.x, y = p.y - a.y
            const t = d ? Math.min(1, Math.max(0, (x * dx + y * dy) / d)) : 0
            const error = Math.sqrt((x - t * dx) ** 2 + (y - t * dy) ** 2) + Math.abs(p.r - a.r - t * (b.r - a.r))
            if (error > limit) { split = k; limit = error }
        }
        if (split < 0) continue
        kept[split] = 1
        ranges.push([i, split], [split, j])
    }
    const simple = path.filter((_, i) => kept[i])
    if (simple.length > 2 || (simple.length === 2 && distance(simple[0]!, simple[1]!) >= 0.1)) return simple
    // The viewer needs a nonzero segment to paint even a circular dot.
    const p = path.reduce((a, b) => a.r > b.r ? a : b)
    return [{ ...p, x: p.x - 0.5 }, { ...p, x: p.x + 0.5 }]
}

/** One stroke per connected component. Decline the entire glyph on a
 * broken constraint or an unsupported outline so the caller can use its
 * established scan conversion, with the same grapheme identity. */
function connectedPaths(contours: Xy[][]): Disc[][] | undefined {
    const input = sample(contours)
    if (!input || !input.sites.length) return
    const { sites, successor } = input
    const region = interior(sites, successor)
    if (!region) return
    const { mesh, parity, border } = region
    const paths: Disc[][] = []
    for (let i = 0; i < parity.length; i++) {
        if (parity[i] !== 1) continue
        const cells: Cell[] = []
        const queue = [i]
        parity[i] = 0
        for (const k of queue) {
            const edge = 3 * k
            const a = sites[mesh.triangles[edge]!]!
            const b = sites[mesh.triangles[edge + 1]!]!
            const c = sites[mesh.triangles[edge + 2]!]!
            const cell = circle(a, b, c, edge, border)
            if (!(cell.r > 0 && cell.r <= 1000)) return
            cells.push(cell)
            for (let e = edge; e < edge + 3; e++) {
                const neighbor = Math.floor(mesh.halfedges[e]! / 3)
                if (parity[neighbor] !== 1) continue
                parity[neighbor] = 0
                queue.push(neighbor)
            }
        }
        const path = trace(cells, sites, mesh)
        if (!path) return
        paths.push(path)
    }
    return paths.length ? paths : undefined
}

// Some fonts build an accent from a second, overlapping outer contour.
// Triangulation cannot preserve a crossing. Split only when the winding
// and a unique containing outline identify every counter. This also keeps
// separate dots in block shading from becoming thousands of scan rows.
export function glyphPaths(contours: Xy[][]): Disc[][] | undefined {
    const paths = connectedPaths(contours)
    if (paths || contours.length < 2 || contours.length > 64 ||
        contours.reduce((n, c) => n + c.length, 0) > 4096) return paths
    const area = contours.map(c => c.reduce((sum, a, i) => {
        const b = c[(i + 1) % c.length]!
        return sum + a.x * b.y - b.x * a.y
    }, 0))
    if (area.some(v => !Number.isFinite(v) || !v)) return
    const outer = area.reduce((a, b) => Math.abs(a) > Math.abs(b) ? a : b)
    const groups = contours.filter((_, i) => area[i]! * outer > 0).map(c => [c])
    if (groups.length < 2) return
    for (const [i, hole] of contours.entries()) {
        if (area[i]! * outer > 0) continue
        const p = hole[0]!
        const inside = groups.filter(([loop]) => {
            let hit = false
            for (const [j, a] of loop!.entries()) {
                const b = loop![(j + 1) % loop!.length]!
                if ((a.y > p.y) !== (b.y > p.y) &&
                    p.x < a.x + (p.y - a.y) * (b.x - a.x) / (b.y - a.y)) hit = !hit
            }
            return hit
        })
        if (inside.length !== 1) return
        inside[0]!.push(hole)
    }
    const separate: Disc[][] = []
    for (const group of groups) {
        const paths = connectedPaths(group)
        if (!paths) return
        separate.push(...paths)
    }
    return separate
}

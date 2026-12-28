import { Children, isValidElement } from 'react'
import {
    PathBuilder, Vec, clamp, getArrowInfo, intersectCircleCircle,
    type Editor, type Geometry2d, type TLArrowInfo, type TLArrowShape, type TLDefaultDashStyle,
} from 'tldraw'
import { flattenSvgD, RM_SCALE, type Xy } from '@weft/rm-ink'

export type PathRun = { points: Xy[]; width: number }

function ring(center: Xy, radius: number, width: number, sides: number): PathRun {
    const points = Array.from({ length: sides + 1 }, (_, i) => ({
        x: center.x + Math.cos(i * Math.PI / (sides / 2)) * radius,
        y: center.y + Math.sin(i * Math.PI / (sides / 2)) * radius,
    }))
    return { points, width }
}

// Short segments do not reliably stamp a dot with every native brush.
// The outer diameter of this ring is one stroke width.
function dot(center: Xy, width: number): PathRun {
    return ring(center, width / 4, width / 2, 12)
}

function headCap(center: Xy, width: number): PathRun {
    // Choose a whole Fineliner width that covers the center, then
    // compensate the ring radius to keep the requested outer diameter.
    const unit = RM_SCALE / 4
    const nib = Math.ceil(width / 2 / unit) * unit
    if (width - nib < 0.02) return dot(center, width)
    return ring(center, (width - nib) / 2, nib, 24)
}

// A round-capped SVG subpath can still paint when even its endpoints
// collapse to one stored coordinate (native points are rounded to 0.01).
function capped(points: Xy[], width: number): PathRun {
    return points.every(p => Vec.Dist(p, points[0]!) < 0.01)
        ? dot(points[0]!, width) : { points, width }
}

/** Carry phase across curve samples, restarting at each SDK run. */
export function splitDashRun(points: Xy[], width: number, on: number, off: number, offset: number, dotted: boolean): PathRun[] {
    if (points.length < 2 || !(width > 0)) return []
    const period = on + off
    if (!(on > 0 && off > 0 && Number.isFinite(period) && Number.isFinite(offset))) return [capped(points, width)]
    const result: PathRun[] = []
    let phase = ((offset % period) + period) % period
    let line: Xy[] = []
    const finish = () => {
        if (line.length < 2) return
        result.push(dotted ? dot(Vec.Med(line[0]!, line.at(-1)!), width) : capped(line, width))
        line = []
    }
    for (let i = 1; i < points.length; i++) {
        const a = points[i - 1]!, b = points[i]!
        const length = Vec.Dist(a, b)
        if (!Number.isFinite(length)) throw Error('Invalid stroke coordinates')
        const at = (distance: number) => Vec.Lrp(a, b, distance / length)
        let cursor = 0
        while (cursor < length) {
            const paint = phase < on
            const remaining = (paint ? on : period) - phase
            const step = Math.min(remaining, length - cursor)
            if (cursor + step === cursor || result.length >= 65536) throw RangeError('Stroke has too many dashes. Shorten the path or choose a solid stroke.')
            if (paint) {
                if (!line.length) line.push(at(cursor))
                line.push(at(cursor + step))
            }
            cursor += step
            if (step === remaining || phase + step >= (paint ? on : period)) {
                if (paint) finish()
                phase = paint ? on : 0
            } else phase += step
        }
    }
    finish()
    return result
}

// A short dotted segment can stop exactly at the start of a second dot.
// SVG uses float32 coordinates and dash intervals. In double precision a
// rounding remainder can therefore add or remove a whole round cap.
export function dottedSegment(points: Xy[], width: number, on: number, off: number, offset: number) {
    const runs = splitDashRun(points, width, on, off, offset, true)
    if (points.length !== 2 || !(on > offset && offset > 0 && off > 0) || !runs.length) return runs
    const a = points[0]!, b = points[1]!
    if (Math.abs(Vec.Dist(a, b) - (on - offset + off)) > 1e-9) return runs
    const f = Math.fround
    const x = f(f(b.x) - f(a.x)), y = f(f(b.y) - f(a.y))
    const length = f(Math.sqrt(f(f(x * x) + f(y * y))))
    const end = f(f(on) - f(offset)) + f(off)
    return length > end ? [runs[0]!, dot(b, width)] : [runs[0]!]
}

function pathLength(points: Xy[]) {
    let length = 0
    for (let i = 1; i < points.length; i++) length += Vec.Dist(points[i - 1]!, points[i]!)
    return length
}

function outline(path: PathBuilder, style: TLDefaultDashStyle, width: number, id: string, dots?: 'check' | 'arc'): PathRun[] {
    if (style === 'none') return []
    if (style === 'draw' || style === 'solid') {
        const d = style === 'draw' ? path.toDrawD({ strokeWidth: width, randomSeed: id }) : path.toD()
        return flattenSvgD(d, 0.12).map(points => capped(points, width))
    }

    // PathBuilder owns segment merging, terminal offsets and short runs.
    // Its public SVG output is available offscreen and in the CLI too.
    const svg = path.toSvg({ style, strokeWidth: width })
    if (!svg || svg.type !== 'g') throw Error('Unexpected tldraw dash group')
    type Segment = { d: string; strokeDasharray: string; strokeDashoffset: string }
    return Children.toArray(svg.props.children).flatMap(child => {
        if (!isValidElement<Segment>(child) || child.type !== 'path') throw Error('Unexpected tldraw dash run')
        const { d, strokeDasharray, strokeDashoffset } = child.props
        const [on, off] = strokeDasharray.split(' ').map(Number)
        const offset = Number(strokeDashoffset)
        // A shorter SVG dash measure can exclude the last dot. Measure at
        // a fixed 100% zoom so the camera never changes serialized ink.
        // Retain the precise curve for placement between those intervals.
        const arcs = dots === 'arc' && style === 'dotted' ? flattenSvgD(d, { parametric: 0.5 }) : undefined
        return flattenSvgD(d, 0.04).flatMap((points, i) => {
            if (dots === 'check' && style === 'dotted') return dottedSegment(points, width, on!, off!, offset)
            const distance = arcs ? pathLength(arcs[i]!) : 0
            const ratio = distance > 0 ? pathLength(points) / distance : 1
            return splitDashRun(points, width, on! * ratio, off! * ratio, offset * ratio, style === 'dotted')
        })
    })
}

export function geometryRuns(geometry: Geometry2d, style: TLDefaultDashStyle, width: number, id: string, fill: boolean, checkDots = false) {
    const runs: PathRun[] = []
    // x-box and check-box expose several children backed by the same path.
    const seen = new Set<PathBuilder>()
    const visit = (node: Geometry2d) => {
        if (node.isLabel) return
        if ('children' in node) {
            for (const child of node.children as Geometry2d[]) visit(child)
        } else if ('path' in node) {
            const path = node.path as PathBuilder
            if (seen.has(path)) return
            seen.add(path)
            if (fill) {
                const d = style === 'draw'
                    ? path.toDrawD({ strokeWidth: width, randomSeed: id, passes: 1, offset: 0, onlyFilled: true })
                    : path.toD({ onlyFilled: true })
                for (const points of flattenSvgD(d, 0.12)) runs.push({ points, width })
            } else runs.push(...outline(path, style, width, id, checkDots ? 'check' : undefined))
        } else if ((fill || style !== 'none') && node.vertices.length > 1) {
            const points = [...node.vertices]
            if (node.isClosed) points.push(points[0]!)
            runs.push({ points, width })
        }
    }
    visit(geometry)
    return runs
}

type Route = TLArrowInfo | { type: 'straight'; start: { point: Xy }; end: { point: Xy } }

// A target can collapse a route while the stored fallback endpoints are
// unchanged. It can also redirect an elbow or alter an arc between them.
export function arrowRevision(editor: Editor, shape: TLArrowShape) {
    if (shape.props.kind !== 'elbow' && !editor.getBindingsFromShape(shape, 'arrow').length) return
    const info = getArrowInfo(editor, shape)
    if (!info?.isValid) return 'invalid'
    if (info.type === 'elbow') return info.route.points.map(p => [p.x, p.y, info.route.skipPointsWhenDrawing.has(p)])
    if (info.type === 'arc') {
        const { center, radius, sweepFlag } = info.handleArc
        return [center.x, center.y, radius, sweepFlag, info.bodyArc.radius, info.bodyArc.largeArcFlag, info.bodyArc.sweepFlag]
    }
}

function shaftPath(info: Route) {
    const start = info.start.point, end = info.end.point
    const terminal = { offset: 0, roundness: 0 }
    const path = new PathBuilder().moveTo(start.x, start.y, info.type === 'elbow' ? { offset: 0 } : terminal)
    if (info.type === 'arc') {
        const arc = info.bodyArc
        return path.circularArcTo(arc.radius, !!arc.largeArcFlag, !!arc.sweepFlag, end.x, end.y, terminal)
    }
    if (info.type === 'elbow') {
        const { points, skipPointsWhenDrawing } = info.route
        for (let i = 1; i < points.length; i++) {
            const p = points[i]!
            if (!skipPointsWhenDrawing.has(p)) path.lineTo(p.x, p.y, i === points.length - 1 ? { offset: 0 } : {})
        }
        return path
    }
    return path.lineTo(end.x, end.y, terminal)
}

// Heads are outside the SDK's hit geometry. Match the chord in arrowheads.ts,
// including the shortened last leg of an elbow and the arc sweep direction.
function headBase(info: Route, side: 'start' | 'end', width: number): Xy | undefined {
    const tip = info[side].point
    const reach = (distance: number) => clamp(distance, width, 3 * width)
    if (info.type === 'arc') {
        const { center, radius, sweepFlag } = info.handleArc
        const chord = reach(Math.abs(info.bodyArc.length) / 5)
        const pair = intersectCircleCircle(tip, chord, center, radius)
        return pair[(side === 'end') === !!sweepFlag ? 0 : 1]
    }
    const other = info.type === 'elbow' ? info.route.points.at(side === 'end' ? -2 : 1)
        : info[side === 'end' ? 'start' : 'end'].point
    // A valid elbow can have a final leg shorter than Vec.Equals'
    // tolerance. The SDK still extends that direction to a full-size head.
    if (!other) return
    return Vec.Nudge(tip, other, reach(info.type === 'elbow' ? Vec.ManhattanDist(tip, other) / 2 : Vec.Dist(tip, other) / 5))
}

function headPath(tip: Xy, base: Xy, type: TLArrowShape['props']['arrowheadEnd']): Xy[] {
    const at = (along: number, across = 0) => ({
        x: tip.x + along * (base.x - tip.x) - across * (base.y - tip.y),
        y: tip.y + along * (base.y - tip.y) + across * (base.x - tip.x),
    })
    const wing = Math.sqrt(3) / 2
    const corner = 0.75 * Math.SQRT1_2
    switch (type) {
        case 'arrow': return [at(wing, 0.5), tip, at(wing, -0.5)]
        case 'bar': return [at(0, 0.5), at(0, -0.5)]
        case 'triangle': return [at(wing, 0.5), at(wing, -0.5), tip, at(wing, 0.5)]
        case 'inverted': return [at(0, 0.5), base, at(0, -0.5), at(0, 0.5)]
        case 'diamond': return [at(corner * 2), at(corner, -corner), tip, at(corner, corner), at(corner * 2)]
        case 'square': return [at(0, 0.425), at(0.85, 0.425), at(0.85, -0.425), at(0, -0.425), at(0, 0.425)]
        case 'dot': {
            // Include the exact tip and opposite point in the clipping polygon.
            const radius = Vec.Dist(tip, base) * 0.45
            const count = 2 * Math.max(10, Math.min(128, Math.ceil(Math.PI * Math.sqrt(radius / 0.08) / 2)))
            return Array.from({ length: count + 1 }, (_, i) => {
                const angle = 2 * Math.PI * i / count
                return at(0.45 * (1 - Math.cos(angle)), 0.45 * Math.sin(angle))
            })
        }
        // 'pipe' is a legacy value with no SVG in the installed SDK.
        case 'pipe': case 'none': return []
    }
}

export function arrowRuns(shape: TLArrowShape, width: number, geometry: Geometry2d, editor?: Editor) {
    const { kind, bend, dash } = shape.props
    let info: Route
    if (editor && (kind === 'elbow' || bend)) {
        const resolved = getArrowInfo(editor, shape)
        if (!resolved?.isValid) return
        info = resolved
    } else {
        // Bound straight arrows expose their resolved terminals here. The
        // CLI supplies the same Edge2d for validated unbound straight arrows.
        const edge = 'children' in geometry ? (geometry.children as Geometry2d[])[0] : geometry
        const start = edge?.vertices[0], end = edge?.vertices.at(-1)
        if (!start || !end || Vec.Equals(start, end)) return
        info = { type: 'straight', start: { point: start }, end: { point: end } }
    }
    const body = outline(shaftPath(info), dash ?? 'solid', width, shape.id, info.type === 'arc' ? 'arc' : undefined)
    const heads: (PathRun & { closed: boolean })[] = []
    for (const side of ['start', 'end'] as const) {
        const type = side === 'start' ? shape.props.arrowheadStart ?? 'none' : shape.props.arrowheadEnd ?? 'arrow'
        if (type === 'none' || type === 'pipe') continue
        const tip = info[side].point
        const base = headBase(info, side, width)
        if (!base || !Vec.IsFinite(tip)) continue
        // The SDK falls back to the tip for an impossible arc chord.
        // A coincident elbow leg gives the same zero-length, round-capped
        // path. Its cap has no interior to fill or cut out of the shaft.
        if (info.type !== 'straight' && (Vec.IsNaN(base) || (tip.x === base.x && tip.y === base.y))) {
            heads.push({ ...headCap(tip, width), closed: false })
            continue
        }
        if (!Vec.IsFinite(base)) continue
        const points = headPath(tip, base, type)
        if (points.length) heads.push({ points, width, closed: points.length >= 4 })
    }
    return { body, heads }
}

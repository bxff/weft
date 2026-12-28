/** Freehand centerlines shared by the public Marker helper and the page projector. */

import { rng, type TLDrawShape, type TLHighlightShape } from 'tldraw'
import { Pen, type Point } from '@weft/rm-format'
import { tldrawRadiusToRmMarkerWidth, tldrawWidthToRmWidth, RM_SCALE } from './pen'
import { directionByte, speedU16, type InkStroke, type Xy } from './points'
import { drawShapeRawPoints, freehandStrokePoints, type StrokeOptions } from './tldraw-internal'

const STROKE_SIZES: Record<string, number> = { s: 2, m: 3.5, l: 5, xl: 10 }

function modulate(v: number, a: [number, number], b: [number, number], clamp = false): number {
    const result = b[0] + ((v - a[0]) / (a[1] - a[0])) * (b[1] - b[0])
    if (!clamp) return result
    return Math.min(Math.max(result, Math.min(b[0], b[1])), Math.max(b[0], b[1]))
}

const PEN_EASING = (t: number) => t * 0.65 + Math.sin((t * Math.PI) / 2) * 0.35
const easeOutSine = (t: number) => Math.sin((t * Math.PI) / 2)
const linear = (t: number) => t

/** Matches tldraw DrawShapeUtil's freehand options. */
export function freehandOptions(
    dash: string,
    isPen: boolean,
    isComplete: boolean,
    strokeWidth: number,
): StrokeOptions {
    const last = isComplete
    if (dash === 'draw') {
        if (isPen) {
            return {
                size: 1 + strokeWidth * 1.2,
                thinning: 0.62,
                streamline: 0.62,
                smoothing: 0.62,
                simulatePressure: false,
                easing: PEN_EASING,
                last,
            }
        }
        return {
            size: strokeWidth,
            thinning: 0.5,
            streamline: modulate(strokeWidth, [9, 16], [0.64, 0.74], true),
            smoothing: 0.62,
            easing: easeOutSine,
            simulatePressure: true,
            last,
        }
    }
    return {
        size: strokeWidth,
        thinning: 0,
        streamline: modulate(strokeWidth, [9, 16], [0.64, 0.74], true),
        smoothing: 0.62,
        simulatePressure: false,
        easing: linear,
        last,
    }
}

/** Max gap (tldraw px) between emitted device points along the draw
 *  centerline. tldraw renders a draw shape as a quadratic spline through the
 *  midpoints of its (streamlined) stroke points; a fast stroke has very few of
 *  those, so encoding them 1:1 ships a sparse polyline the thin marker nib
 *  draws as visible corners. Sampling that same spline at this density restores
 *  the smooth curve — the 3px parity geo/line shapes already get via
 *  walkPathCommands. */
const DRAW_POINT_DENSITY = 3

interface DensePoint {
    point: Xy
    radius: number
    pressure: number
}

/** One quadratic bezier (p0 -> p1, control c) flattened to <= maxGap spacing,
 *  radius interpolated along t. Appends samples AFTER p0 (assumed already
 *  emitted) through the endpoint p1. */
function flattenQuadWithRadius(
    p0: Xy,
    c: Xy,
    p1: Xy,
    a: DensePoint,
    b: DensePoint,
    maxGap: number,
    out: DensePoint[],
): void {
    const approxLen =
        (Math.hypot(p1.x - p0.x, p1.y - p0.y) +
            Math.hypot(c.x - p0.x, c.y - p0.y) +
            Math.hypot(p1.x - c.x, p1.y - c.y)) /
        2
    const steps = Math.max(1, Math.ceil(approxLen / maxGap))
    if (!Number.isFinite(steps) || steps + out.length > 262144) throw RangeError('Freehand stroke is too long for a native page. Simplify the path.')
    for (let k = 1; k <= steps; k++) {
        const t = k / steps
        const u = 1 - t
        out.push({
            point: {
                x: u * u * p0.x + 2 * u * t * c.x + t * t * p1.x,
                y: u * u * p0.y + 2 * u * t * c.y + t * t * p1.y,
            },
            radius: a.radius + (b.radius - a.radius) * t,
            pressure: a.pressure + (b.pressure - a.pressure) * t,
        })
    }
}

/** Resample streamlined stroke points into a dense, smooth centerline that
 *  mirrors tldraw's on-screen render: a quadratic spline whose control points
 *  are the stroke points and whose anchors are their midpoints. Radius is
 *  interpolated so the taper stays smooth. Fewer than 3 points: nothing to
 *  round, pass through. */
function densifyCenterline(pts: DensePoint[], maxGap: number, closed = false): DensePoint[] {
    const n = pts.length
    if (n < 3) return pts
    const mid = (a: DensePoint, b: DensePoint): DensePoint => ({
        point: { x: (a.point.x + b.point.x) / 2, y: (a.point.y + b.point.y) / 2 },
        radius: (a.radius + b.radius) / 2,
        pressure: (a.pressure + b.pressure) / 2,
    })
    let anchor = closed ? mid(pts[0]!, pts[1]!) : pts[0]!
    const out = [anchor]
    for (let i = 1; i <= (closed ? n : n - 1); i++) {
        const control = pts[i % n]!
        const next = !closed && i === n - 1 ? control : mid(control, pts[(i + 1) % n]!)
        flattenQuadWithRadius(anchor.point, control.point, next.point, anchor, next, maxGap, out)
        anchor = next
    }
    return out
}

/** The SDK writes the vertices of a smooth SVG quadratic chain in
 * hundredths. Each T command reflects the previous control through the
 * rounded midpoint. A small length error can add an entire final dot.
 * Measure at normal zoom, independently from the dense native path. */
function dottedLength(samples: DensePoint[], closed: boolean) {
    const n = samples.length
    if (n < 3) return 0
    const at = (i: number) => samples[i % n]!.point
    const rounded = (a: Xy, b = a) => ({
        x: Math.round((a.x + b.x) * 50), y: Math.round((a.y + b.y) * 50),
    })
    let a = rounded(at(0), closed ? at(1) : at(0)), c = rounded(at(1)), length = 0
    for (let i = 1; i <= (closed ? n : n - 2); i++) {
        const b = rounded(at(i), at(i + 1))
        // Subdivide until the quadratic midpoint and chord midpoint are
        // within half an editor pixel. Each split quarters that distance.
        const error = Math.max(Math.abs(a.x + b.x - 2 * c.x), Math.abs(a.y + b.y - 2 * c.y))
        let steps = 1
        while (error > 200 * steps * steps && steps < 1024) steps *= 2
        let prev = a
        for (let j = 1; j <= steps; j++) {
            const t = j / steps, u = 1 - t
            const p = { x: u * u * a.x + 2 * u * t * c.x + t * t * b.x,
                y: u * u * a.y + 2 * u * t * c.y + t * t * b.y }
            length += Math.hypot(p.x - prev.x, p.y - prev.y)
            prev = p
        }
        c = { x: 2 * b.x - c.x, y: 2 * b.y - c.y }
        a = b
    }
    if (!closed) {
        const b = rounded(at(n - 1))
        length += Math.hypot(b.x - a.x, b.y - a.y)
    }
    return length / 100
}

/** svgInk caps each partition at a sharp turn. The point at a very
 * acute reversal is the original input location, which can be much farther
 * away than the streamlined sample. Keep one native line through those
 * partitions so the whole pressure mark stays selectable. */
function pressureCenterline(pts: ReturnType<typeof freehandStrokePoints>, legacy: boolean) {
    if (pts.length < 3) return pts
    const out: DensePoint[] = []
    let start = 0, first: DensePoint = pts[0]!
    function finish(end: number, last: DensePoint) {
        let lo = start + 1, hi = end
        const close = (p: DensePoint, q: DensePoint) =>
            Math.hypot(p.point.x - q.point.x, p.point.y - q.point.y) < (p.radius + q.radius) / 4
        while (lo < hi && close(pts[lo]!, first)) lo++
        while (hi > lo && close(pts[hi - 1]!, last)) hi--
        const partition = densifyCenterline([first, ...pts.slice(lo, hi), last], DRAW_POINT_DENSITY)
        if (out.length + partition.length > 262144) throw RangeError('Freehand stroke is too long for a native page. Simplify the path.')
        for (let j = start ? 1 : 0; j < partition.length; j++) out.push(partition[j]!)
        start = end
        first = last
    }
    for (let i = 1; i < pts.length - 1; i++) {
        const a = pts[i - 1]!, b = pts[i]!, c = pts[i + 1]!
        const dx = b.point.x - a.point.x, dy = b.point.y - a.point.y
        const ux = c.point.x - b.point.x, uy = c.point.y - b.point.y
        const l = dx * dx + dy * dy, m = ux * ux + uy * uy
        const cos = (dx * ux + dy * uy) / Math.sqrt(l * m)
        if (cos < -0.8) finish(i, { ...b, point: b.input })
        else if (cos <= 0.7 && l + m < 1.5 * ((a.radius + b.radius + c.radius) / 3) ** 2) finish(i, b)
        // After partitionAtElbows, the SDK's buildTracks still draws a
        // round cap around the raw input at hard corners. Splitting the
        // native centerline here keeps the tip without splitting the mark.
        else if (!legacy && cos <= -0.62) finish(i, { ...b, point: b.input })
    }
    finish(pts.length - 1, pts.at(-1)!)
    return out
}

function rawInput(shape: TLDrawShape | TLHighlightShape) {
    try {
        const raw = drawShapeRawPoints(shape)
        if (raw.length > 262144) throw RangeError('Freehand stroke is too long for a native page')
        if (raw.length && raw.every(p => Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z))) return raw
    } catch (err) {
        if (err instanceof RangeError) throw err
        // Reject malformed point encodings before the SDK's freehand pass.
    }
}

/**
 * Project a completed draw shape to one RM stroke in RM page coordinates.
 * A single input point projects to a native dot. Empty shapes return null.
 */
export function drawShapeToInk(
    shape: TLDrawShape,
    rmColor: string,
    /** Shape-LOCAL point -> RM page coords. Pass one built from the editor's
     *  getShapePageTransform so grouped/framed/rotated strokes land where they
     *  render on the web. Defaults to a bare shape.x/y translate (correct only
     *  for an un-nested, un-rotated shape at page root). */
    toRm: (p: Xy) => Xy = (p) => ({ x: (shape.x + p.x) / RM_SCALE, y: (shape.y + p.y) / RM_SCALE }),
): InkStroke | null {
    const raw = rawInput(shape)
    if (!raw) return null

    const props = shape.props
    const scale = props.scale ?? 1
    const sw = ((STROKE_SIZES[props.size] ?? 3.5) + 1) * scale
    const options = freehandOptions(props.dash, props.isPen, props.isComplete, sw)
    const strokePoints = freehandStrokePoints(raw, options)
    if (strokePoints.length === 0) return null

    // Resample the sparse streamlined skeleton into a dense smooth centerline
    // (matches what tldraw renders on screen) so fast strokes are not corners.
    const dense = densifyCenterline(
        strokePoints,
        DRAW_POINT_DENSITY,
    )

    const points: Point[] = []
    let prevRm: Xy | null = null
    for (let i = 0; i < dense.length; i++) {
        const d = dense[i]!
        const rm = toRm(d.point)
        // speed in RM page units (post-transform) so an ancestor scale is
        // reflected in the taper, matching the on-device stroke.
        let speed = 0
        if (prevRm) speed = Math.hypot(rm.x - prevRm.x, rm.y - prevRm.y)
        prevRm = rm
        // direction from the local backward tangent (perfect-freehand's
        // point-to-previous convention the sparse encoder used).
        const prev = dense[i - 1]?.point ?? d.point
        const next = dense[i + 1]?.point ?? d.point
        points.push({
            x: rm.x,
            y: rm.y,
            speed: speedU16(speed),
            direction: directionByte(Math.atan2(prev.y - next.y, prev.x - next.x)),
            width: tldrawRadiusToRmMarkerWidth(d.radius),
            pressure: 128,
        })
    }
    return { points, color: rmColor }
}

/** Highlighter sections have flat ends. Approximate the SDK's round caps
 * with a changing nib width in the same stroke, including for taps. */
function roundHighlighter(points: DensePoint[], radius: number): DensePoint[] {
    const cap = (p: DensePoint, other?: DensePoint) => {
        const angle = other ? Math.atan2(p.point.y - other.point.y, p.point.x - other.point.x) : 0
        const n = Math.max(6, Math.min(48, Math.ceil(Math.sqrt(radius) * 2)))
        return Array.from({ length: n }, (_, i) => {
            const a = (i + 1) * Math.PI / (2 * n)
            const distance = Math.sin(a) * radius
            return {
                point: { x: p.point.x + Math.cos(angle) * distance, y: p.point.y + Math.sin(angle) * distance },
                pressure: p.pressure, radius: Math.cos(a) * radius,
            }
        })
    }
    const first = points[0]!, last = points.at(-1)!
    // Xochitl's PDF exporter uses the first width for the entire path.
    // Start at the full nib, paint the leading cap out and back, then
    // carry on. The tablet takes maximum coverage within one highlight.
    const leading = points.length > 1 ? cap(first, points[1]) : cap(first).map(p => ({
        ...p, point: { x: first.point.x * 2 - p.point.x, y: p.point.y },
    }))
    return [first, ...leading, ...leading.slice(0, -1).reverse(), ...points, ...cap(last, points.at(-2))]
}

/** Project the SDK's completed drawing, keeping its fill contour separate.
 * A pressure stroke has open round ends even if the area it encloses is filled. */
export function projectFreehand(shape: TLDrawShape | TLHighlightShape, toRm: (p: Xy) => Xy, legacyFreehand = false) {
    const { size, isPen, segments, isComplete, scale = 1, color = 'black' } = shape.props
    // The SDK draws the origin dot for an empty completed highlighter
    // or non-pressure line. Keep the accepted shape's segment list intact.
    const originDot = isComplete && segments.every(s => s.path === '') && (shape.type === 'highlight' ||
        (shape.props.dash !== 'draw' && shape.props.dash !== 'none'))
    const raw = originDot ? [{ x: 0, y: 0, z: 0.5 }] : rawInput(shape)
    if (!raw) return
    const last = isComplete || segments.at(-1)?.type === 'straight'
    const highlight = shape.type === 'highlight'
    const dash = highlight ? 'solid' : shape.props.dash
    let width = (highlight ? { s: 18, m: 24, l: 36, xl: 44 }[size] * 1.12 : (STROKE_SIZES[size] ?? 3.5) + 1) * scale
    if (!originDot && !isPen && raw.length === 1 && (highlight || dash === 'draw')) width += rng(shape.id)() * (width / 6)
    const options: StrokeOptions = highlight ? {
        size: 1 + width, thinning: 0, streamline: 0.5, smoothing: 0.5,
        simulatePressure: false, easing: easeOutSine, last,
    } : freehandOptions(dash, isPen, last, width)
    const samples = freehandStrokePoints(raw, options)
    if (!samples.length) return
    const closed = !highlight && shape.props.isClosed && shape.props.fill !== 'none' && samples.length > 2
    const loop = closed ? densifyCenterline(samples, DRAW_POINT_DENSITY, true) : []
    let dense = dash === 'draw' ? pressureCenterline(samples, legacyFreehand) : closed ? loop : densifyCenterline(samples, DRAW_POINT_DENSITY)
    const first = dense[0]!
    const tap = dense.every(p => Math.hypot(p.point.x - first.point.x, p.point.y - first.point.y) < 0.01)
    if (tap) dense = [first]
    if (highlight) {
        // A one-point highlight uses a stroked 0.1-radius circle.
        const radius = width / 2 + (tap ? 0.1 : 0)
        dense = roundHighlighter(dense.map(p => ({ ...p, radius })), radius)
    } else if (tap) {
        // The native renderer ignores singletons and repeated coordinates.
        // Keep a subpixel segment distinct after the 0.01-unit wire rounding.
        // The non-pressure SDK dot strokes a circle of radius 0.5.
        const radius = dash !== 'draw' && samples.length < 2 ? width / 2 + 0.5 : first.radius
        dense = [-0.01, 0.01].map(dx => ({ ...first, radius, point: { x: first.point.x + dx, y: first.point.y } }))
    }
    const points = dense.map(p => toRm(p.point))
    const ink: InkStroke = {
        color, pen: highlight ? Pen.HIGHLIGHTER_2 : Pen.FINELINER_2,
        points: points.map(({ x, y }, i) => {
            const prev = points[i - 1] ?? points[i]!
            const next = points[i + 1] ?? points[i]!
            const p = dense[i]!
            return {
                x, y, width: tldrawWidthToRmWidth(p.radius * 2),
                pressure: Math.max(0, Math.min(255, Math.round(p.pressure * 255))),
                speed: speedU16(Math.hypot(x - prev.x, y - prev.y)),
                direction: directionByte(Math.atan2(prev.y - next.y, prev.x - next.x)),
            }
        }),
    }
    const measure = !legacyFreehand && !tap && dash === 'dotted' ? dottedLength(samples, closed) : 0
    let length = 0
    if (measure) for (let i = 1; i < dense.length; i++) {
        const a = dense[i - 1]!.point, b = dense[i]!.point
        length += Math.hypot(a.x - b.x, a.y - b.y)
    }
    const dotScale = measure > 0 ? length / measure : 1
    return { ink, width, tap, contour: loop.map(p => p.point), dotScale }
}

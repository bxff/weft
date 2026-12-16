import { Schema as S } from 'effect'
import { END_MARKER, Pen, PenColor, type Line, type Point } from '../../../packages/rm-format/src/index'
import { directionByte, polylineToPoints } from '../../../packages/rm-ink/src/points'

export class InputError extends Error {}

export const pens = {
    fineliner: Pen.FINELINER_2, ballpoint: Pen.BALLPOINT_2, pencil: Pen.PENCIL_2,
    mechanicalPencil: Pen.MECHANICAL_PENCIL_2, marker: Pen.MARKER_2,
    highlighter: Pen.HIGHLIGHTER_2, shader: Pen.SHADER,
    paintbrush: Pen.PAINTBRUSH_2, calligraphy: Pen.CALLIGRAPHY,
}
export const colors = {
    black: PenColor.BLACK, gray: PenColor.GRAY, white: PenColor.WHITE,
    blue: PenColor.BLUE, red: PenColor.RED, yellow: PenColor.YELLOW, green: PenColor.GREEN,
    pink: PenColor.PINK, cyan: PenColor.CYAN, magenta: PenColor.MAGENTA,
    brightGreen: PenColor.GREEN_2, brightYellow: PenColor.YELLOW_2,
}
type Brush = keyof typeof pens
type Color = keyof typeof colors
const defaults: Record<Brush, { width: number, pressure: boolean }> = {
    fineliner: { width: 3, pressure: false },
    ballpoint: { width: 3, pressure: true },
    pencil: { width: 4, pressure: true },
    mechanicalPencil: { width: 2, pressure: true },
    marker: { width: 10, pressure: false },
    highlighter: { width: 30, pressure: false },
    shader: { width: 35, pressure: true },
    paintbrush: { width: 15, pressure: true },
    calligraphy: { width: 6, pressure: false },
}
const defaultColor = (brush: Brush) => brush === 'highlighter' ? 'yellow' : 'black'
const brushes = Object.keys(pens) as Brush[]
const palette = Object.keys(colors) as Color[]
const maxStrokes = 128, maxPoints = 4096, maxTotal = 16384
const maxCubics = Math.floor((maxPoints - 1) / 3)
// A fixed writing speed keeps tone independent of curve subdivision.
const speed = 44, spacing = 4

export const brushGuide = {
    brushes: brushes.map(brush => ({
        brush, defaultColor: defaultColor(brush), defaultWidth: defaults[brush].width, pressure: defaults[brush].pressure,
    })),
    colors: palette,
    draw: {
        geometry: 'Native [x,y] points, or start and cubic segments [control1,control2,end]. X right, Y down.',
        pressure: 'Only for brushes marked pressure in the Paper Pro preview. Use pressure (0–1, default 0.5) or pressureProfile.',
        width: '0.25–100 page units, rounded to quarters. A stroke widthProfile replaces the brush or draw width.',
        profiles: 'Use [distance fraction,value] pairs from 0 to 1, strictly increasing. Values interpolate by path length.',
        sampling: { maxGap: spacing, speed, direction: 'Along the stroke' },
        highlighter: 'Choose a color other than black. The viewer renders black highlighter as yellow.',
    },
    raw: 'Per-stroke brush and width, optional color, pressure and thicknessScale. Supply points as {x,y,width?,pressure?,speed?,direction?}. Pressure and direction are bytes, speed is 0–65535. No resampling. The viewer may ignore stored channels.',
    limits: { strokes: maxStrokes, samplesPerStroke: maxPoints, totalSamples: maxTotal },
}

const brush = S.Literals(brushes)
const color = S.optionalKey(S.Literals(palette))
const layer = S.String.check(S.isBetweenLength(1, 80))
const coordinate = S.Finite.check(S.isBetween({ minimum: -100000, maximum: 100000 }))
const width = S.Finite.check(S.isBetween({ minimum: 0.25, maximum: 100 }))
const unit = S.Finite.check(S.isBetween({ minimum: 0, maximum: 1 }))
const pair = S.Tuple([coordinate, coordinate])
const controls = {
    pressure: S.optionalKey(unit),
    pressureProfile: S.optionalKey(S.Array(S.Tuple([unit, unit])).check(S.isBetweenLength(2, maxPoints))),
    widthProfile: S.optionalKey(S.Array(S.Tuple([unit, width])).check(S.isBetweenLength(2, maxPoints))),
}
const stroke = S.Union([
    S.Struct({ points: S.Array(pair).check(S.isBetweenLength(2, maxPoints)), ...controls }),
    S.Struct({
        start: pair, cubics: S.Array(S.Tuple([pair, pair, pair])).check(S.isBetweenLength(1, maxCubics)),
        ...controls,
    }),
])
export const draw = S.Struct({
    type: S.Literal('draw'), layer, brush, color, width: S.optionalKey(width),
    strokes: S.Array(stroke).check(S.isBetweenLength(1, maxStrokes)),
})

const byte = S.Int.check(S.isBetween({ minimum: 0, maximum: 255 }))
const sample = S.Struct({
    x: coordinate, y: coordinate, width: S.optionalKey(width), pressure: S.optionalKey(byte),
    speed: S.optionalKey(S.Int.check(S.isBetween({ minimum: 0, maximum: 65535 }))), direction: S.optionalKey(byte),
})
const rawStroke = S.Struct({
    brush, color, width, pressure: S.optionalKey(byte),
    thicknessScale: S.optionalKey(S.Finite.check(S.isGreaterThan(0), S.isLessThanOrEqualTo(10))),
    points: S.Array(sample).check(S.isBetweenLength(2, maxPoints)),
})
export const raw = S.Struct({
    type: S.Literal('raw'), layer, strokes: S.Array(rawStroke).check(S.isBetweenLength(1, maxStrokes)),
})

function line(brush: Brush, color: Color | undefined, points: Point[], thicknessScale = 1): Line {
    return { kind: 'line', tool: pens[brush], color: colors[color ?? defaultColor(brush)], points, thicknessScale,
        startingLength: 0, timestamp: END_MARKER, moveId: null }
}

function rawLine(s: typeof rawStroke.Type): Line {
    const points = polylineToPoints([...s.points], { width: Math.round(s.width * 4), pressure: s.pressure ?? 128 })
    for (const [i, point] of points.entries()) {
        const input = s.points[i]!
        point.x = Math.fround(point.x)
        point.y = Math.fround(point.y)
        if (input.width !== undefined) point.width = Math.round(input.width * 4)
        point.pressure = input.pressure ?? point.pressure
        point.speed = input.speed ?? point.speed
        point.direction = input.direction ?? point.direction
    }
    return line(s.brush, s.color, points, s.thicknessScale)
}

type Pair = typeof pair.Type
type Stroke = typeof stroke.Type
const midpoint = (a: Pair, b: Pair): Pair => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]

// By the convex hull property, if both controls lie within 1/8 unit of
// the finite chord, so does the curve. Clamping catches collinear reversals.
function nearChord(a: Pair, b: Pair, p: Pair): boolean {
    const dx = b[0] - a[0], dy = b[1] - a[1]
    const x = p[0] - a[0], y = p[1] - a[1]
    const t = Math.max(0, Math.min(1, (x * dx + y * dy) / (dx * dx + dy * dy || 1)))
    return Math.hypot(x - t * dx, y - t * dy) <= 0.125
}

function checkBudget(count: number, budget: number) {
    if (count > budget) throw new InputError('Limit samples to 4096 per stroke and 16384 total.')
}

function flatten(s: Stroke, budget: number) {
    const path = [{ xy: 'points' in s ? s.points[0]! : s.start, distance: 0 }]
    function append(xy: Pair) {
        const prev = path.at(-1)!
        const length = Math.hypot(xy[0] - prev.xy[0], xy[1] - prev.xy[1])
        if (!length) return
        const steps = Math.ceil(length / spacing)
        checkBudget(path.length + steps, budget)
        for (let i = 1; i < steps; i++) {
            const t = i / steps
            path.push({ xy: [prev.xy[0] + (xy[0] - prev.xy[0]) * t, prev.xy[1] + (xy[1] - prev.xy[1]) * t],
                distance: prev.distance + length * t })
        }
        path.push({ xy, distance: prev.distance + length })
    }
    function cubic(a: Pair, b: Pair, c: Pair, d: Pair) {
        if (nearChord(a, d, b) && nearChord(a, d, c)) return append(d)
        const ab = midpoint(a, b), bc = midpoint(b, c), cd = midpoint(c, d)
        const left = midpoint(ab, bc), right = midpoint(bc, cd), middle = midpoint(left, right)
        cubic(a, ab, left, middle)
        cubic(middle, right, cd, d)
    }
    if ('points' in s) {
        for (const point of s.points) append(point)
    } else {
        for (const [b, c, d] of s.cubics) cubic(path.at(-1)!.xy, b, c, d)
    }
    if (path.length < 2) throw new InputError('A stroke needs distinct positions.')
    return path
}

// Profiles and samples are ordered by distance, so each knot is visited once.
function interpolator(profile: readonly Pair[] | undefined, fallback: number) {
    if (!profile) return () => fallback
    if (profile[0]?.[0] !== 0 || profile.at(-1)?.[0] !== 1 ||
        profile.some(([t], i) => i > 0 && t <= profile[i - 1]![0])) {
        throw new InputError('Profile positions must increase strictly from 0 to 1.')
    }
    let i = 1
    return (t: number) => {
        while (profile[i]![0] < t) i++
        const [start, a] = profile[i - 1]!, [end, b] = profile[i]!
        // Snap near a knot before rounding a half-byte or quarter-unit tie.
        const fraction = (t - start) / (end - start)
        if (fraction < 1e-12) return a
        if (1 - fraction < 1e-12) return b
        return a + (b - a) * fraction
    }
}

function plannedLine(op: typeof draw.Type, s: Stroke, budget: number): Line {
    const pen = defaults[op.brush]
    if (!pen.pressure && (s.pressure !== undefined || s.pressureProfile)) {
        throw new InputError('This brush ignores pressure in the Paper Pro preview. Use a widthProfile instead.')
    }
    if (s.pressure !== undefined && s.pressureProfile) throw new InputError('Choose pressure or pressureProfile.')
    const force = interpolator(s.pressureProfile, s.pressure ?? 0.5)
    const size = interpolator(s.widthProfile, op.width ?? pen.width)
    const path = flatten(s, budget)
    const length = path.at(-1)!.distance
    // Retain narrow profile peaks even on very short straight segments.
    const positions = new Set(path.map(p => p.distance / length))
    for (const profile of [s.pressureProfile, s.widthProfile]) {
        if (profile) for (const [t] of profile) positions.add(t)
    }
    const points: Point[] = []
    let segment = 1
    for (const t of [...positions].sort((a, b) => a - b)) {
        while (path[segment]!.distance / length < t) segment++
        const a = path[segment - 1]!, b = path[segment]!
        const f = (t * length - a.distance) / (b.distance - a.distance)
        const exact = t === b.distance / length
        const x = Math.fround(exact ? b.xy[0] : a.xy[0] + f * (b.xy[0] - a.xy[0]))
        const y = Math.fround(exact ? b.xy[1] : a.xy[1] + f * (b.xy[1] - a.xy[1]))
        const pressure = Math.round(force(t) * 255), width = Math.round(size(t) * 4)
        const prev = points.at(-1)
        // A profile knot and a path vertex can differ only by floating-point noise.
        if (prev && x === prev.x && y === prev.y) {
            if (pressure !== prev.pressure || width !== prev.width) {
                throw new InputError('Profile changes are too close for native coordinate precision.')
            }
            continue
        }
        checkBudget(points.length + 1, budget)
        const direction = prev ? directionByte(Math.atan2(y - prev.y, x - prev.x)) : 0
        if (prev) prev.direction = direction
        points.push({ x, y, speed, direction, width, pressure })
    }
    if (points.length < 2) throw new InputError('A stroke needs distinct native positions.')
    return line(op.brush, op.color, points)
}

export function drawingBudget() {
    return { strokes: maxStrokes, supplied: maxTotal, samples: maxTotal }
}

export function compileDrawing(op: typeof draw.Type | typeof raw.Type, budget = drawingBudget()): Line[] {
    budget.strokes -= op.strokes.length
    if (budget.strokes < 0) throw new InputError('Limit each batch to 128 strokes.')
    if (op.type === 'draw' && op.brush === 'highlighter' && op.color === 'black') {
        throw new InputError('Black highlighter displays as yellow. Choose a different color.')
    }
    // Count the supplied geometry separately, even if repeated vertices coalesce.
    for (const s of op.strokes) {
        const count = 'points' in s ? s.points.length : 1 + 3 * s.cubics.length
        checkBudget(count, Math.min(maxPoints, budget.supplied))
        budget.supplied -= count
    }
    const lines: Line[] = []
    for (let i = 0; i < op.strokes.length; i++) {
        const limit = Math.min(budget.samples, maxPoints)
        const next = op.type === 'raw' ? rawLine(op.strokes[i]!) : plannedLine(op, op.strokes[i]!, limit)
        checkBudget(next.points.length, limit)
        budget.samples -= next.points.length
        lines.push(next)
    }
    return lines
}

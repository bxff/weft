import { Schema as S } from 'effect'
import { END_MARKER, PaperProPen, Pen, PenColor, type Line, type Point } from '../../../packages/rm-format/src/index'
import { InputError, penSettings, stylusSampler, thicknessScale, tiltAngle, usesTilt } from './pen-dynamics'

export { InputError }

export const pens = {
    fineliner: Pen.FINELINER_2, ballpoint: PaperProPen.BALLPOINT_2, pencil: PaperProPen.PENCIL_2,
    mechanicalPencil: PaperProPen.MECHANICAL_PENCIL_2, marker: Pen.MARKER_2,
    highlighter: Pen.HIGHLIGHTER_2, shader: Pen.SHADER,
    paintbrush: Pen.PAINTBRUSH_2, calligraphy: Pen.CALLIGRAPHY,
}
export const colors = {
    black: PenColor.BLACK, gray: PenColor.GRAY, white: PenColor.WHITE,
    blue: PenColor.BLUE, red: PenColor.RED, yellow: PenColor.YELLOW, green: PenColor.GREEN,
    pink: PenColor.PINK, cyan: PenColor.CYAN, magenta: PenColor.MAGENTA,
    brightGreen: PenColor.GREEN_2, brightYellow: PenColor.YELLOW_2,
    grayOverlap: PenColor.GRAY_OVERLAP, custom: PenColor.HIGHLIGHT,
}
type Brush = keyof typeof pens
type Color = keyof typeof colors
const brushes = Object.keys(pens) as Brush[]
const palette = Object.keys(colors) as Color[]
const maxStrokes = 128, maxPoints = 4096, maxTotal = 16384
const maxCubics = Math.floor((maxPoints - 1) / 3)
const spacing = 4

export const brushGuide = {
    brushes: brushes.map(brush => ({
        brush, tool: pens[brush],
        requires: [
            ...(usesTilt(brush) ? ['tiltX', 'tiltY'] : []),
            ...(brush === 'paintbrush' ? ['zoom'] : []),
            ...(brush === 'calligraphy' ? ['rightHandMode', 'rotationDegrees'] : []),
        ],
    })),
    colors: palette,
    custom: 'For color "custom" supply argb as an unsigned 32-bit integer (0xAARRGGBB) on draw or each custom raw stroke.',
    draw: {
        required: 'Set brush, color, thicknessScale, pressure and the inputs listed for that pen. Pen equations calculate width, direction and filtered samples. No width override.',
        geometry: 'Use points or start and cubics [[control1,control2,end],...]. Vertices, start and ends take [x,y] or {x,y,pressure?,speed?,tiltX?,tiltY?}. X right, Y down.',
        channels: 'Pressure 0–1. Tilt axes in radians from −π/2 to π/2. Set once on draw or on each stroke. For variation, set both endpoints and optional interior values, or use pressureProfile, speedProfile, tiltXProfile or tiltYProfile with increasing [distance fraction,value] pairs from 0 to 1.',
        speed: 'Derived from sample distance, optionally multiplied by speedScale. Alternatively supply unfiltered speed (0–16383.75) before brush calculations.',
        sampling: { maxGap: spacing, direction: 'Computed from the path before brush filtering' },
        highlighter: 'Choose a color other than black. The viewer renders black highlighter as yellow.',
    },
    raw: 'Copy brush, color, thicknessScale and startingLength (0 for new ink) from stroke and points from read_page items. Each sample needs x,y (float32), width and speed (uint16), direction and pressure (uint8). Width is in quarter units. No resampling or synthesis.',
    limits: { strokes: maxStrokes, samplesPerStroke: maxPoints, totalSamples: maxTotal },
}

const brush = S.Literals(brushes)
const paint = {
    color: S.Literals(palette),
    argb: S.optionalKey(S.Int.check(S.isBetween({ minimum: 0, maximum: 0xffffffff }))),
}
const layer = S.String.check(S.isBetweenLength(1, 80))
const coordinate = S.Finite.check(S.isBetween({ minimum: -100000, maximum: 100000 }))
const speed = S.Finite.check(S.isBetween({ minimum: 0, maximum: 65535 / 4 }))
const unit = S.Finite.check(S.isBetween({ minimum: 0, maximum: 1 }))
const pair = S.Tuple([coordinate, coordinate])
const channels = {
    pressure: S.optionalKey(unit),
    speed: S.optionalKey(speed),
    tiltX: S.optionalKey(tiltAngle), tiltY: S.optionalKey(tiltAngle),
}
const vertex = S.Union([pair, S.Struct({ x: coordinate, y: coordinate, ...channels })])
const controls = {
    ...channels,
    pressureProfile: S.optionalKey(S.Array(S.Tuple([unit, unit])).check(S.isBetweenLength(2, maxPoints))),
    speedProfile: S.optionalKey(S.Array(S.Tuple([unit, speed])).check(S.isBetweenLength(2, maxPoints))),
    tiltXProfile: S.optionalKey(S.Array(S.Tuple([unit, tiltAngle])).check(S.isBetweenLength(2, maxPoints))),
    tiltYProfile: S.optionalKey(S.Array(S.Tuple([unit, tiltAngle])).check(S.isBetweenLength(2, maxPoints))),
}
const stroke = S.Union([
    S.Struct({ points: S.Array(vertex).check(S.isBetweenLength(2, maxPoints)), ...controls }),
    S.Struct({
        start: vertex, cubics: S.Array(S.Tuple([pair, pair, vertex])).check(S.isBetweenLength(1, maxCubics)),
        ...controls,
    }),
])
export const draw = S.Struct({
    type: S.Literal('draw'), layer, brush, ...paint, ...penSettings, ...channels,
    strokes: S.Array(stroke).check(S.isBetweenLength(1, maxStrokes)),
})

const byte = S.Int.check(S.isBetween({ minimum: 0, maximum: 255 }))
const word = S.Int.check(S.isBetween({ minimum: 0, maximum: 65535 }))
const sample = S.Struct({ x: coordinate, y: coordinate, width: word, pressure: byte, speed: word, direction: byte })
const rawStroke = S.Struct({
    brush, ...paint, thicknessScale,
    startingLength: S.Finite.check(S.isBetween({ minimum: 0, maximum: 3.4028234663852886e38 })),
    points: S.Array(sample).check(S.isBetweenLength(2, maxPoints)),
})
export const raw = S.Struct({
    type: S.Literal('raw'), layer, strokes: S.Array(rawStroke).check(S.isBetweenLength(1, maxStrokes)),
})

function line(pen: { brush: Brush, color: Color, thicknessScale: number }, points: Point[], startingLength: number): Line {
    return { kind: 'line', tool: pens[pen.brush], color: colors[pen.color], points, thicknessScale: pen.thicknessScale,
        startingLength, timestamp: END_MARKER, moveId: null }
}

function rawLine(s: typeof rawStroke.Type): Line {
    return line(s, s.points.map(p => ({ ...p, x: Math.fround(p.x), y: Math.fround(p.y) })), Math.fround(s.startingLength))
}

type Pair = typeof pair.Type
type Stroke = typeof stroke.Type
type Vertex = typeof vertex.Type
const position = (p: Vertex): Pair => 'x' in p ? [p.x, p.y] : p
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
    const start = 'points' in s ? s.points[0]! : s.start
    const path = [{ xy: position(start), distance: 0 }]
    const knots: Record<keyof typeof channels, Pair[]> = { pressure: [], speed: [], tiltX: [], tiltY: [] }
    function record(p: Vertex) {
        if (!('x' in p)) return
        const distance = path.at(-1)!.distance
        for (const channel of ['pressure', 'speed', 'tiltX', 'tiltY'] as const) {
            const value = p[channel]
            if (value === undefined) continue
            const last = knots[channel].at(-1)
            if (last?.[0] === distance) {
                if (last[1] !== value) throw new InputError(`Conflicting ${channel} at a repeated position.`)
            } else knots[channel].push([distance, value])
        }
    }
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
    record(start)
    if ('points' in s) {
        for (const point of s.points.slice(1)) {
            append(position(point))
            record(point)
        }
    } else {
        for (const [b, c, d] of s.cubics) {
            cubic(path.at(-1)!.xy, b, c, position(d))
            record(d)
        }
    }
    if (path.length < 2) throw new InputError('A stroke needs distinct positions.')
    return { path, knots }
}

// Profiles and samples are ordered by distance, so each knot is visited once.
function interpolator(profile: readonly Pair[]) {
    if (profile[0]?.[0] !== 0 || profile.at(-1)?.[0] !== 1 ||
        profile.some(([t], i) => i > 0 && t <= profile[i - 1]![0])) {
        throw new InputError('Profile positions must increase strictly from 0 to 1.')
    }
    let i = 1
    return (t: number) => {
        while (profile[i]![0] < t) i++
        const [start, a] = profile[i - 1]!, [end, b] = profile[i]!
        // Arc lengths accumulate rounding error, even on a symmetric curve.
        const fraction = (t - start) / (end - start)
        if (fraction < 1e-12) return a
        if (1 - fraction < 1e-12) return b
        if (Math.abs(fraction - 0.5) < 1e-12) return (a + b) / 2
        return a + (b - a) * fraction
    }
}

// An arc-length midpoint can fall a few ulps from a profile knot. Compare
// each channel before filtering so real input changes still fail loudly.
function agrees(a: number | undefined, b: number | undefined) {
    return a === b || (a !== undefined && b !== undefined &&
        Math.abs(a - b) <= 1e-12 * Math.max(1, Math.abs(a), Math.abs(b)))
}

function plannedLine(op: typeof draw.Type, s: Stroke, budget: number): Line {
    const { path, knots } = flatten(s, budget)
    const length = path.at(-1)!.distance
    const positions = new Set(path.map(p => p.distance / length))
    const simulate = stylusSampler(op.brush, op)
    function channel(key: keyof typeof channels) {
        const profile = s[`${key}Profile`]
        const constant = s[key] ?? op[key]
        const supplied = constant !== undefined || profile || knots[key].length
        if ((key === 'tiltX' || key === 'tiltY') && !usesTilt(op.brush)) {
            if (supplied) throw new InputError(op.brush + ' does not use tilt.')
            return
        }
        if (key === 'speed') {
            if (!supplied) return
            if (op.speedScale !== undefined) throw new InputError('Choose speed or speedScale.')
        }
        if (profile) {
            if (s[key] !== undefined || knots[key].length) throw new InputError(`Choose ${key} values or ${key}Profile.`)
            for (const [t] of profile) positions.add(t)
            return interpolator(profile)
        }
        const values = knots[key].map(([distance, value]): Pair => [distance / length, value])
        if (constant === undefined) {
            if (values[0]?.[0] !== 0 || values.at(-1)?.[0] !== 1) {
                throw new InputError(`Set ${key} on draw, stroke, both endpoints or a complete profile.`)
            }
        } else {
            if (!values.length) return () => constant
            if (values[0]![0] !== 0) values.unshift([0, constant])
            if (values.at(-1)![0] !== 1) values.push([1, constant])
        }
        return interpolator(values)
    }
    const force = channel('pressure')!
    const velocity = channel('speed')
    const tiltX = channel('tiltX'), tiltY = channel('tiltY')
    const points: Point[] = []
    let segment = 1
    let previous: Parameters<typeof simulate>[2] | undefined
    for (const t of [...positions].sort((a, b) => a - b)) {
        while (path[segment]!.distance / length < t) segment++
        const a = path[segment - 1]!, b = path[segment]!
        const f = (t * length - a.distance) / (b.distance - a.distance)
        const exact = t === b.distance / length
        const x = Math.fround(exact ? b.xy[0] : a.xy[0] + f * (b.xy[0] - a.xy[0]))
        const y = Math.fround(exact ? b.xy[1] : a.xy[1] + f * (b.xy[1] - a.xy[1]))
        const input = { pressure: force(t), speed: velocity?.(t), tiltX: tiltX?.(t), tiltY: tiltY?.(t) }
        const prev = points.at(-1)
        // Coincident profile knots must agree before applying any pen feedback.
        if (prev && previous && x === prev.x && y === prev.y) {
            if (!agrees(input.pressure, previous.pressure) || !agrees(input.speed, previous.speed) ||
                !agrees(input.tiltX, previous.tiltX) || !agrees(input.tiltY, previous.tiltY)) {
                throw new InputError('Profile changes are too close for native coordinate precision.')
            }
            continue
        }
        checkBudget(points.length + 1, budget)
        points.push(simulate(x, y, input, prev))
        previous = input
    }
    if (points.length < 2) throw new InputError('A stroke needs distinct native positions.')
    return line(op, points, 0)
}

export function drawingBudget() {
    return { strokes: maxStrokes, supplied: maxTotal, samples: maxTotal }
}

export function compileDrawing(op: typeof draw.Type | typeof raw.Type, budget = drawingBudget()) {
    budget.strokes -= op.strokes.length
    if (budget.strokes < 0) throw new InputError('Limit each batch to 128 strokes.')
    if (op.type === 'draw' && op.brush === 'highlighter' && op.color === 'black') {
        throw new InputError('Black highlighter displays as yellow. Choose a different color.')
    }
    // Budget supplied samples separately, even when vertices or knots coalesce.
    // Aligned channels share a sample. Distinct positions also count on output.
    for (const s of op.strokes) {
        const geometry = 'points' in s ? s.points.length : 1 + 3 * s.cubics.length
        const count = 'brush' in s ? geometry : Math.max(geometry,
            s.pressureProfile?.length ?? 0, s.tiltXProfile?.length ?? 0, s.tiltYProfile?.length ?? 0, s.speedProfile?.length ?? 0)
        checkBudget(count, Math.min(maxPoints, budget.supplied))
        budget.supplied -= count
    }
    const lines: { source: Line, argb: number | undefined }[] = []
    for (let i = 0; i < op.strokes.length; i++) {
        const { color, argb } = op.type === 'raw' ? op.strokes[i]! : op
        if ((color === 'custom') !== (argb !== undefined)) {
            throw new InputError('Supply argb exactly when color is custom.')
        }
        const limit = Math.min(budget.samples, maxPoints)
        const next = op.type === 'raw' ? rawLine(op.strokes[i]!) : plannedLine(op, op.strokes[i]!, limit)
        checkBudget(next.points.length, limit)
        budget.samples -= next.points.length
        lines.push({ source: next, argb })
    }
    return lines
}

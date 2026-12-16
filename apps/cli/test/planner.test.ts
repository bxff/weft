import { expect, test } from 'bun:test'
import { Schema as S } from 'effect'
import { Pen, PenColor } from '../../../packages/rm-format/src/index'
import { rasterizePaperProInk } from '../../../packages/rm-ink/src/paper-pro'
import { brushGuide, compileDrawing, draw, InputError, pens, raw } from '../src/planner'

const decode = S.decodeUnknownSync(S.Union([draw, raw]), { onExcessProperty: 'error' })
const compile = (op: unknown) => compileDrawing(decode(op))
const points = [[5, 12], [105, 12]]
const base = { type: 'draw', brush: 'pencil', layer: 'L', strokes: [{ points }] }
const rawBase = { type: 'raw', layer: 'L' }
const precise = { brush: 'fineliner', width: 3.1, points: [{ x: 0, y: 0 }, { x: 3, y: 4 }] }

test('compact defaults give nine visible native brushes with accurate pressure support', () => {
    expect(brushGuide.brushes).toHaveLength(9)
    for (const { brush, defaultWidth, defaultColor, pressure } of brushGuide.brushes) {
        function render(force?: number) {
            const strokes = force === undefined ? [{ points }] : [{ points, pressure: force }]
            const line = compile({ ...base, brush, strokes })[0]!
            expect(line.tool).toBe(pens[brush])
            expect(line.color).toBe(defaultColor === 'yellow' ? PenColor.YELLOW : PenColor.BLACK)
            expect(line.points[0]!.width).toBe(defaultWidth * 4)
            if (force === undefined) expect(line.points[0]!.pressure).toBe(128)
            return rasterizePaperProInk([{ line }], { x: 0, y: 0, width: 110, height: 26, scale: 1 })
        }
        expect(render().some(c => c < 255)).toBe(true)
        if (pressure) expect(render(0.1)).not.toEqual(render(0.9))
        else expect(() => render(0)).toThrow(InputError)
    }
})

test('profiles use arc length and retain knots, corners and endpoints at quarter-unit precision', () => {
    const [line] = compile({ ...base, width: 6, color: 'blue', strokes: [{
        points: [[0, 0], [0, 8], [32, 8]], pressureProfile: [[0, 0], [0.25, 1], [1, 0]],
        widthProfile: [[0, 1], [0.25, 3.6], [1, 1.25]],
    }] })
    expect(line!.color).toBe(PenColor.BLUE)
    expect(line!.points[0]).toEqual({ x: 0, y: 0, direction: 64, speed: 44, width: 4, pressure: 0 })
    expect(line!.points[2]).toEqual({ x: 0, y: 8, direction: 0, speed: 44, width: 12, pressure: 204 })
    expect(line!.points[3]).toEqual({ x: 2, y: 8, direction: 0, speed: 44, width: 14, pressure: 255 })
    expect(line!.points.at(-1)).toEqual({ x: 32, y: 8, direction: 0, speed: 44, width: 5, pressure: 0 })
})

test('cubic subdivision retains curvature, joins, collinear reversals and endpoints', () => {
    const curve = { start: [0, 0], cubics: [
        [[0, 100], [100, 100], [100, 0]],
        [[200, 0], [200, 0], [100, 0]],
    ] }
    const [line] = compile({ ...base, strokes: [curve] })
    const samples = line!.points
    expect(samples.some(p => p.x === 50 && p.y === 75)).toBe(true)
    expect(samples.filter(p => p.x === 100 && p.y === 0)).toHaveLength(2)
    expect(Math.max(...samples.map(p => p.x))).toBe(175)
    expect(samples.at(-1)).toMatchObject({ x: 100, y: 0, direction: 128 })
    expect(samples.every((p, i) => !i || Math.hypot(p.x - samples[i - 1]!.x, p.y - samples[i - 1]!.y) <= 4.001)).toBe(true)
})

test('a profile peak on a symmetric cubic produces one native sample at the midpoint', () => {
    const [line] = compile({ ...base, strokes: [{
        start: [20, 80], cubics: [[[20, 6], [100, 6], [100, 80]]],
        pressureProfile: [[0, 0], [0.5, 0.5], [1, 0]], widthProfile: [[0, 2], [0.5, 8], [1, 3]],
    }] })
    const peak = line!.points.filter(p => p.x === 60 && p.y === 24.5)
    expect(peak).toHaveLength(1)
    expect(peak[0]).toMatchObject({ pressure: 128, width: 32 })
})

test('raw preserves exact channel overrides and derives only omitted channels, without expanding', () => {
    const [a, b] = compile({ ...rawBase, strokes: [precise, {
        ...precise, pressure: 0, thicknessScale: 1.2,
        points: [{ x: 1.1, y: 2, speed: 65535, direction: 255, pressure: 255, width: 0.25 },
            { x: 100000, y: 2, direction: 0, speed: 0 }],
    }] })
    expect(a!.points).toEqual([
        { x: 0, y: 0, width: 12, pressure: 128, speed: 0, direction: 38 },
        { x: 3, y: 4, width: 12, pressure: 128, speed: 20, direction: 38 },
    ])
    expect(b!.tool).toBe(Pen.FINELINER_2)
    expect(b!.thicknessScale).toBe(1.2)
    expect(b!.points).toEqual([
        { x: Math.fround(1.1), y: 2, speed: 65535, direction: 255, pressure: 255, width: 1 },
        { x: 100000, y: 2, direction: 0, speed: 0, width: 12, pressure: 0 },
    ])
})

test('rejects extra fields, invalid controls, misleading settings and degenerate paths', () => {
    for (const stroke of [
        { points, speed: 8 }, { points, start: [0, 0], cubics: [[[1, 2], [3, 4], [5, 6]]] },
        { points: [[0, 0], [0, 0]] }, { points: [[0, 0], [1, 2, 3]] },
        { points, pressure: 25 }, { points, widthProfile: [[0, 0], [1, 2]] },
        { points, pressure: 0, pressureProfile: [[0, 0], [1, 1]] },
        { points, widthProfile: [[0, 2], [0, 1], [1, 4]] },
        { points, pressureProfile: [[0.1, 1], [1, 0]] },
    ]) expect(() => compile({ ...base, strokes: [stroke] })).toThrow()
    expect(() => compile({ ...base, brush: 'highlighter', color: 'black' })).toThrow(InputError)
    expect(() => compile({ ...rawBase, strokes: [{ ...precise, pressure: 1.5 }] })).toThrow()
    expect(() => compile({ ...rawBase, strokes: [{ ...precise, points: [{ x: 1, y: 2, extra: true }, { x: 3, y: 4 }] }] })).toThrow()
})

test('budgets cover declared and expanded inputs including curves, knots and aggregate raw samples', () => {
    const full = { points: [[0, 0], [4095 * 4, 0]] }
    expect(compile({ ...base, strokes: Array(4).fill(full) })).toHaveLength(4)
    for (const strokes of [
        Array(129).fill({ points }), Array(5).fill(full), [{ points: Array(4097).fill([0, 0]) }],
        Array(5).fill({ points: [...Array(4095).fill([0, 0]), [1, 1]] }),
        [{ start: [0, 0], cubics: [[[50000, 50000], [50000, -50000], [0, 0]]] }],
        [{ ...full, pressureProfile: [[0, 0], [0.5, 1], [1, 0]] }],
    ]) expect(() => compile({ ...base, strokes })).toThrow()
    const many = { ...precise, points: Array(4096).fill({ x: 0, y: 0 }) }
    expect(() => compile({ ...rawBase, strokes: Array(5).fill(many) })).toThrow(InputError)
})

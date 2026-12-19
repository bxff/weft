import { expect, test } from 'bun:test'
import { Schema as S } from 'effect'
import { Pen, PenColor, RmDocument } from '../../../packages/rm-format/src/index'
import { applyOps } from '../../../packages/sync-engine/src/apply-ops'
import { RefResolver } from '../../../packages/sync-engine/src/refs'
import { rasterizePaperProInk } from '../../../packages/rm-ink/src/paper-pro'
import { brushGuide, compileDrawing, draw, InputError, pens, raw } from '../src/planner'

const decode = S.decodeUnknownSync(S.Union([draw, raw]), { onExcessProperty: 'error' })
const compile = (op: unknown) => compileDrawing(decode(op)).map(mark => mark.source)
const points = [[5, 12], [105, 12]]
const base = { type: 'draw', brush: 'ballpoint', color: 'black', thicknessScale: 1, layer: 'L', pressure: 1, strokes: [{ points }] }
const rawBase = { type: 'raw', layer: 'L' }
const precise = { brush: 'fineliner', color: 'black', startingLength: 0, thicknessScale: 1, points: [
    { x: 1.1, y: 2, width: 0, speed: 65535, direction: 255, pressure: 255 },
    { x: 100000, y: 2, width: 65535, speed: 0, direction: 0, pressure: 0 },
] }

test('the brush guide specifies all nine pens and the exact extra inputs needed to draw', () => {
    expect(brushGuide.brushes).toHaveLength(9)
    const options = { tiltX: 0.6, tiltY: 0, rightHandMode: true, rotationDegrees: 0, zoom: 1 }
    for (const { brush, requires, tool } of brushGuide.brushes) {
        const inputs = Object.fromEntries(Object.entries(options).filter(([k]) => requires.includes(k)))
        const op = { ...base, brush, ...inputs, color: brush === 'highlighter' ? 'yellow' : 'black' }
        const line = compile(op)[0]!
        expect(line.tool).toBe(tool)
        expect(tool).toBe(pens[brush])
        expect(line.color).toBe(brush === 'highlighter' ? PenColor.YELLOW : PenColor.BLACK)
        expect(rasterizePaperProInk([{ line }], { x: 0, y: 0, width: 110, height: 26, scale: 1 }).some(c => c < 255)).toBe(true)
        for (const key of requires) {
            const missing = { ...op }
            Reflect.deleteProperty(missing, key)
            expect(() => compile(missing)).toThrow(InputError)
        }
    }
})

test('all nine pens survive a native Paper Pro fixture edit under their actual wire IDs', async () => {
    const tools = { mechanicalPencil: 13, pencil: 14, ballpoint: 15, marker: 16, fineliner: 17,
        highlighter: 18, paintbrush: 12, calligraphy: 21, shader: 23 }
    const options = { tiltX: 0.6, tiltY: 0, rightHandMode: true, rotationDegrees: 0, zoom: 1 }
    const bytes = await Bun.file(new URL('../../../fixtures/ferrari-bridge-real-page.rm', import.meta.url)).bytes()
    const doc = RmDocument.parse(bytes)
    const old = doc.blocks.flatMap(b => b.type === 'sceneLineItem' && b.line ? [b] : [])
    expect(old).toHaveLength(7)
    const ops = brushGuide.brushes.map(({ brush, requires }) => {
        const inputs = Object.fromEntries(Object.entries(options).filter(([k]) => requires.includes(k)))
        const source = compile({ ...base, brush, ...inputs, color: brush === 'highlighter' ? 'yellow' : 'black' })[0]!
        return { type: 'paste-ink' as const, source }
    })
    const result = applyOps(doc, { shapes: [] }, ops, { authorUuid: crypto.randomUUID() })
    const saved = RmDocument.parse(doc.serialize())
    const resolver = new RefResolver(saved)
    for (const block of old) expect(saved.findLineItem(block.itemId)).toEqual(block)
    for (const [i, op] of ops.entries()) {
        const id = resolver.toId(result.nativeIds!.get(op)!)!
        const line = saved.findLineItem(id)!.line!
        expect(line.tool).toBe(tools[brushGuide.brushes[i]!.brush])
        expect(line.points).toEqual(op.source.points)
    }
})

test('pressure varies over arc length, including off-grid knots and corners', () => {
    const [line] = compile({ ...base, color: 'blue', strokes: [{
        points: [[0, 0], [0, 8], [32, 8]], pressureProfile: [[0, 0], [0.25, 1], [1, 0]], speed: 11,
    }] })
    expect(line!.color).toBe(PenColor.BLUE)
    expect(line!.points[0]).toEqual({ x: 0, y: 0, direction: 0, speed: 44, width: 8, pressure: 0 })
    expect(line!.points[2]).toEqual({ x: 0, y: 8, direction: 64, speed: 44, width: 10, pressure: 204 })
    expect(line!.points[3]).toEqual({ x: 2, y: 8, direction: 0, speed: 44, width: 12, pressure: 255 })
    expect(line!.points.at(-1)).toEqual({ x: 32, y: 8, direction: 0, speed: 44, width: 8, pressure: 0 })
})

test('each channel interpolates independently and a new stroke resets pen feedback', () => {
    const stroke = { pressure: 0, speed: 1, tiltX: 0,
        points: [[0, 0], { x: 4, y: 0, tiltX: 1 }, { x: 4, y: 4, pressure: 1, speed: 0 },
            [4, 8], { x: 4, y: 12, speed: 16383.75, tiltX: 0 }] }
    const [line] = compile({ ...base, brush: 'marker', tiltY: 0, strokes: [stroke] })
    expect(line!.points.map(p => [p.width, p.pressure, p.speed])).toEqual([
        [10, 0, 4], [40, 128, 2], [28, 255, 0], [13, 128, 32768], [10, 0, 65535],
    ])
    const inputs = { ...base, brush: 'pencil', tiltY: 0, strokes: [stroke, stroke] }
    const lines = compile(inputs)
    expect(lines[1]).toEqual(lines[0])
    expect(lines[0]!.points[1]!.pressure).toBe(26)
})

test('connected curves preserve control inputs at start, join and end by segment length', () => {
    const [line] = compile({ ...base, strokes: [{
        start: { x: 0, y: 0, pressure: 0, speed: 0 },
        cubics: [
            [[0, 40], [40, 40], { x: 40, y: 0, pressure: 1, speed: 10 }],
            [[40, 0], [40, 0], { x: 48, y: 0, pressure: 0.2, speed: 12.125 }],
        ],
    }] })
    const samples = line!.points
    expect(samples[0]).toMatchObject({ pressure: 0, speed: 0, width: 8 })
    expect(samples.find(p => p.x === 20 && p.y === 30)).toMatchObject({ pressure: 128, speed: 20, width: 8 })
    expect(samples.at(-3)).toMatchObject({ x: 40, y: 0, pressure: 255, speed: 40, width: 12 })
    expect(samples.at(-2)).toMatchObject({ x: 44, y: 0, pressure: 153, speed: 44, width: 8 })
    expect(samples.at(-1)).toMatchObject({ x: 48, y: 0, pressure: 51, speed: 49, width: 8 })
})

test('tilt and speed profiles retain peaks and reject conflicting coincident inputs', () => {
    const start = { x: 0, y: 0, pressure: 0 }
    const stroke = { points: [start, start, { x: 0, y: 0, tiltX: 0 }, { x: 4, y: 0, tiltX: 0, pressure: 1 }],
        tiltYProfile: [[0, 0], [0.25, 1], [1, 0]], speedProfile: [[0, 0], [0.25, 3.125], [1, 0]] }
    expect(compile({ ...base, brush: 'marker', strokes: [stroke] })[0]!.points).toEqual([
        { x: 0, y: 0, width: 10, speed: 0, pressure: 0, direction: 0 },
        { x: 1, y: 0, width: 35, speed: 13, pressure: 64, direction: 0 },
        { x: 4, y: 0, width: 10, speed: 0, pressure: 255, direction: 0 },
    ])
    for (const points of [
        [start, { ...start, pressure: 1 }, [4, 0]],
        [{ x: 10000, y: 0, speed: 0 }, { x: 10000.00001, y: 0, speed: 5 }, { x: 10004, y: 0, speed: 0 }],
    ]) expect(() => compile({ ...base, strokes: [{ points }] })).toThrow(InputError)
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
    expect(samples.at(-1)).toMatchObject({ x: 100, y: 0, direction: 127 })
    expect(samples.every((p, i) => !i || Math.hypot(p.x - samples[i - 1]!.x, p.y - samples[i - 1]!.y) <= 4.001)).toBe(true)
})

test('a profile peak on a symmetric cubic produces one native sample at the midpoint', () => {
    const [line] = compile({ ...base, strokes: [{
        start: [20, 80], cubics: [[[20, 6], [100, 6], [100, 80]]],
        pressureProfile: [[0, 0], [0.5, 0.5], [1, 0]],
    }] })
    const peak = line!.points.filter(p => p.x === 60 && p.y === 24.5)
    expect(peak).toHaveLength(1)
    expect(peak[0]).toMatchObject({ pressure: 128, width: 8 })
})

test('a curve midpoint and profile knot that coincide within rounding apply pen feedback once', () => {
    const curve = { start: [20, 80], cubics: [[[20, 9], [100, 9], [100, 80]]],
        pressureProfile: [[0, 0.1], [0.5, 1], [1, 0.1]], tiltXProfile: [[0, 0.1], [0.75, 0.8], [1, 0.7]] }
    const op = { ...base, brush: 'pencil', tiltY: 0, thicknessScale: 2, strokes: [curve] }
    const samples = compile(op)[0]!.points
    expect(samples.filter(p => p.x === 60 && p.y === 26.75)).toHaveLength(1)
    const conflict = { ...curve, tiltXProfile: [[0, 0], [0.5, 0], [0.50000000001, 1], [1, 1]] }
    expect(() => compile({ ...op, strokes: [conflict] })).toThrow('too close')
})

test('stylus samples use raw averages or packed feedback as required by each brush', () => {
    const points = [{ x: 0, y: 0, pressure: 0 }, { x: 0, y: 4, pressure: 1 }, { x: 4, y: 4, pressure: 1 }]
    const tilt = { tiltX: 1, tiltY: 0 }
    function samples(brush: string, options = {}) {
        const line = compile({ ...base, brush, color: brush === 'highlighter' ? 'yellow' : 'black',
            speedScale: 2, ...options, strokes: [{ points }] })[0]!
        expect(line.thicknessScale).toBe(1)
        return line.points.map(p => [p.pressure, p.speed, p.width, p.direction])
    }
    expect(samples('ballpoint')).toEqual([[0, 0, 8, 0], [255, 32, 12, 64], [255, 32, 12, 0]])
    expect(samples('mechanicalPencil')).toEqual([[179, 0, 16, 0], [255, 32, 16, 64], [255, 32, 16, 0]])
    expect(samples('pencil', tilt)).toEqual([[0, 0, 68, 0], [51, 32, 69, 64], [92, 32, 69, 0]])
    expect(samples('marker', tilt)).toEqual([[0, 0, 30, 0], [255, 32, 50, 64], [255, 32, 50, 0]])
    expect(samples('shader')).toEqual([[0, 0, 16, 0], [255, 3, 48, 64], [255, 6, 48, 0]])
    expect(samples('fineliner')).toEqual([[0, 0, 8, 0], [128, 16, 8, 32], [255, 32, 8, 32]])
    expect(samples('highlighter')).toEqual([[0, 0, 120, 0], [128, 16, 120, 32], [255, 32, 120, 32]])
    expect(samples('paintbrush', { ...tilt, zoom: 2 })).toEqual([[64, 0, 18, 0], [125, 16, 19, 32], [245, 32, 33, 32]])
    expect(samples('calligraphy', { ...tilt, rightHandMode: true, rotationDegrees: 50 }))
        .toEqual([[0, 0, 6, 0], [255, 32, 6, 64], [255, 32, 10, 0]])
})

test('missing inputs, incompatible controls and unencodable pen results are rejected', () => {
    for (const key of ['pressure', 'color', 'thicknessScale']) {
        const op = { ...base }
        Reflect.deleteProperty(op, key)
        expect(() => compile(op)).toThrow()
    }
    for (const invalid of [
        { speedScale: 1, speed: 2 }, { zoom: 2 }, { tiltX: 0 }, { rightHandMode: false },
        { speedScale: 0 }, { speedScale: 1e6 }, { thicknessScale: 0.01 }, { width: 1 },
        { strokes: [{ points, stylus: { thicknessScale: 1, speedScale: 1 } }] },
        { strokes: [{ points: [{ x: 0, y: 1, tiltX: 1 }, [2, 3]] }] },
        { strokes: [{ points: [{ x: 0, y: 1, speed: 1 }, [2, 3]] }] },
    ]) expect(() => compile({ ...base, ...invalid })).toThrow()
})

test('raw requires every channel, preserves packed extremes and never resamples', () => {
    const line = compile({ ...rawBase, strokes: [precise] })[0]!
    expect(line.tool).toBe(Pen.FINELINER_2)
    expect(line.points).toEqual([{ ...precise.points[0]!, x: Math.fround(1.1) }, precise.points[1]!])
    const first = precise.points[0]!
    for (const key of Object.keys(first)) {
        const incomplete = { ...first }
        Reflect.deleteProperty(incomplete, key)
        expect(() => compile({ ...rawBase, strokes: [{ ...precise, points: [incomplete, first] }] })).toThrow()
    }
    for (const invalid of [{ width: 3.5 }, { speed: 65536 }, { width: -1 }, { pressure: 256 }, { direction: 0.1 }]) {
        expect(() => compile({ ...rawBase, strokes: [{ ...precise, points: [first, { ...first, ...invalid }] }] })).toThrow()
    }
})

test('custom colors require a uint32 ARGB value, including zero, on the matching stroke only', () => {
    for (const argb of [0, 0x80aaffff, 0xffffffff]) {
        const custom = { color: 'custom', argb }
        const [mark] = compileDrawing(decode({ ...base, ...custom }))
        expect(mark!.source.color).toBe(PenColor.HIGHLIGHT)
        expect(mark!.argb).toBe(argb)
        const batch = compileDrawing(decode({ ...rawBase, strokes: [precise, { ...precise, ...custom }] }))
        expect(batch.map(s => s.argb)).toEqual([undefined, argb])
    }
    for (const invalid of [{ color: 'custom' }, { argb: 0 }, { color: 'custom', argb: -1 },
        { color: 'custom', argb: 0x100000000 }, { color: 'custom', argb: 0.5 }]) {
        expect(() => compile({ ...base, ...invalid })).toThrow()
        expect(() => compile({ ...rawBase, strokes: [{ ...precise, ...invalid }] })).toThrow()
    }
})

test('rejects extra fields, invalid controls, misleading settings and degenerate paths', () => {
    for (const stroke of [
        { points, speed: -1 }, { points, start: [0, 0], cubics: [[[1, 2], [3, 4], [5, 6]]] },
        { points: [[0, 0], [0, 0]] }, { points: [[0, 0], [1, 2, 3]] },
        { points, pressure: 25 }, { points, widthProfile: [[0, 0], [1, 2]] },
        { points, pressure: 0, pressureProfile: [[0, 0], [1, 1]] },
        { points, speedProfile: [[0, 1], [1, 16384]] },
        { points: [{ x: 0, y: 0, speed: 1 }, [2, 3]], speedProfile: [[0, 1], [1, 0]] },
        { points: [{ x: 0, y: 0, direction: 1 }, [2, 3]] },
        { points: [{ x: 0, y: 0, speed: Infinity }, [2, 3]] },
        { start: [0, 0], cubics: [[{ x: 0, y: 1, width: 1 }, [3, 4], [5, 6]]] },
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
        [{ ...full, speedProfile: [[0, 0], [0.5, 1], [1, 0]] }],
    ]) expect(() => compile({ ...base, strokes })).toThrow()
    const many = { ...precise, points: Array(4096).fill(precise.points[0]) }
    expect(() => compile({ ...rawBase, strokes: Array(5).fill(many) })).toThrow(InputError)
})

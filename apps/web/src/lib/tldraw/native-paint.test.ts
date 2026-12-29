import { expect, test } from 'bun:test'
import {
    DEFAULT_THEME, DefaultColorStyle, DefaultDashStyle, DefaultFillStyle, DefaultSizeStyle, DrawShapeUtil,
    GeoShapeUtil, HighlightShapeUtil, Mat, b64Vecs, getColorValue, type TLDrawShape, type TLHighlightShape,
} from 'tldraw'
import { crdtIdKey, Pen, PenColor, RmDocument } from '@weft/rm-format'
import { polylineToPoints, projectFreehand, RM_SCALE, type GlyphPart, type InkStroke } from '@weft/rm-ink'
import { rasterizePaperProInk, readViewerInkArgb } from '@weft/rm-ink/paper-pro'
import { applyOps, hashStrokes } from '../../../../../packages/sync-engine/src/apply-ops'
import { createHeadlessProjector } from './headless-projection'
import { shapeFill } from './shape-fill'

const project = createHeadlessProjector(() => { throw Error('Unexpected font') })
const origin = { x: 0, y: 0, rotation: 0, id: 'shape:coverage-test' }
const authorUuid = '89f46836-408c-4932-9366-750b82662f00'
const palette = DEFAULT_THEME.colors.light
const hex = (s: string, alpha = 255) => alpha * 0x1000000 + Number.parseInt(s.slice(1), 16)

function saved(parts: GlyphPart[]) {
    const doc = RmDocument.empty(authorUuid)
    applyOps(doc, { shapes: [] }, [{ type: 'upsert-shape', shape: {
        shapeId: origin.id, kind: 'geo', props: {}, x: 0, y: 0, rotation: 0,
        version: { ts: 1, actor: authorUuid }, renderRevision: '1',
    }, parts }], { authorUuid })
    const decoded = RmDocument.parse(doc.serialize(), { strictFraming: true })
    const tags = new Map(decoded.blocks.flatMap(b => b.type === 'sceneLineItem'
        ? [[crdtIdKey(b.itemId), readViewerInkArgb(b.extraValueData)] as const] : []))
    const live = [...decoded.tree().walk()].flatMap(([id, line]) =>
        line.kind === 'line' ? [{ line, argb: tags.get(crdtIdKey(id))! }] : [])
    expect(live).toHaveLength(parts.reduce((n, part) => n + part.strokes.length, 0))
    return live
}

test('the serialized page keeps all light palette, fill, tint, pattern and highlight values distinct where the SDK does', () => {
    const roles = { solid: 'semi', fill: 'fill', 'lined-fill': 'linedFill', pattern: 'pattern' } as const
    const observed = new Map<string, number>()
    for (const color of DefaultColorStyle.values) {
        const lookup = (key: Parameters<typeof getColorValue>[2]) => getColorValue(palette, color, key)
        for (const fill of DefaultFillStyle.values) {
            const props = { ...GeoShapeUtil.prototype.getDefaultProps(), color, fill, w: 40, h: 24, dash: 'solid' }
            const marks = saved(project({ ...origin, type: 'geo', props }).parts)
            expect(marks.every(({ line }) => line.tool === Pen.FINELINER_2 && line.color === PenColor.HIGHLIGHT)).toBe(true)
            const stroke = marks.pop()!
            observed.set(color, stroke.argb)
            expect(stroke.argb).toBe(hex(lookup('solid')))
            if (fill === 'none') expect(marks).toHaveLength(0)
            else {
                if (fill === 'pattern') {
                    expect(marks.shift()!.argb).toBe(hex(palette.solid))
                    expect(marks).toHaveLength(45)
                } else expect(marks).toHaveLength(1)
                const expected = hex(fill === 'semi' ? palette.solid : lookup(roles[fill]))
                expect(marks.every(mark => mark.argb === expected)).toBe(true)
            }
        }
        for (const size of DefaultSizeStyle.values) {
            const path = b64Vecs.encodePoints([{ x: -5, y: 0, z: 0.3 }, { x: 150, y: 0, z: 0.7 }])
            const props = { ...HighlightShapeUtil.prototype.getDefaultProps(), color, size, isComplete: true,
                scale: 1.3, segments: [{ type: 'free', path }] }
            const [highlight] = saved(project({ ...origin, type: 'highlight', props }).parts)
            expect(highlight!.argb).toBe(hex(lookup('highlightSrgb'), 225))
            expect(highlight!.line.tool).toBe(Pen.HIGHLIGHTER_2)
            const width = { s: 18, m: 24, l: 36, xl: 44 }[size] * 1.12 * 1.3
            expect(Math.max(...highlight!.line.points.map(p => p.width))).toBe(Math.round(width * 4 / RM_SCALE))
            expect(highlight!.line.points[0]!.width).toBe(Math.round(width * 4 / RM_SCALE))
            expect(highlight!.line.points[0]!.x * RM_SCALE).toBeCloseTo(-5)
            expect(Math.min(...highlight!.line.points.map(p => p.x)) * RM_SCALE).toBeCloseTo(-5 - width / 2)
            expect(highlight!.line.points.at(-1)!.x * RM_SCALE).toBeCloseTo(150 + width / 2)
        }
    }
    expect(observed.size).toBe(13)
    expect(observed.get('orange')).not.toBe(observed.get('red'))
    expect(observed.get('light-violet')).not.toBe(observed.get('violet'))
}, 90000)

test('flat interior at six zoom levels, with no fill leaking across a hole or the concave return', () => {
    const local = (p: { x: number; y: number }) => ({ x: p.x / RM_SCALE, y: p.y / RM_SCALE })
    const outline = [[0, 0], [120, 0], [120, 32], [64, 32], [64, 43], [120, 43], [120, 80], [0, 80]]
    const hole = [[20, 20], [40, 20], [40, 60], [20, 60]]
    const contours = [outline, hole].map(c => c.map(([x, y]) => ({ x: x!, y: y! })))
    for (const style of ['fill', 'pattern']) {
        const strokes = saved(shapeFill(contours, style, 'black', 0.75, local))
        expect(strokes.length).toBeGreaterThan(1)
        for (const zoom of [0.637, 0.9, 1, 1.25, 1.57, 2]) {
            const width = 260, height = 180
            const backing = new Uint8ClampedArray(width * height * 4).fill(255)
            for (let i = 0; i < backing.length; i += 4) backing[i] = 90
            const image = rasterizePaperProInk(strokes, { width, height, x: 5, y: 5, scale: RM_SCALE * zoom }, backing)
            const at = (x: number, y: number) => image[4 * (5 + Math.floor(x * zoom) + (5 + Math.floor(y * zoom)) * width)]!
            let leaks = 0, lightest = 0, darkest = 255
            for (let y = 4; y < 76; y++) for (let x = 4; x < 116; x++) {
                const v = at(x, y)
                if ((x >= 23 && x <= 37 && y >= 23 && y <= 57) || (x >= 68 && y >= 35 && y <= 40)) {
                    if (v !== 90) leaks++
                }
                if (x <= 16 || (x >= 45 && x <= 58) || y <= 15 || y >= 65) {
                    lightest = Math.max(lightest, v)
                    darkest = Math.min(darkest, v)
                }
            }
            expect(leaks).toBe(0)
            if (style === 'fill') {
                expect(lightest).toBeLessThanOrEqual(30)
                expect(darkest).toBeGreaterThanOrEqual(26)
            } else {
                expect(lightest).toBeGreaterThan(245)
                expect(darkest).toBeLessThan(200)
            }
        }
    }
    const huge = [contours[0]!.map(p => ({ ...p, y: p.y * 1e8 }))]
    expect(() => shapeFill(huge, 'fill', 'blue', 1, local)).toThrow(/complex/)
    expect(() => shapeFill(contours, 'pattern', 'blue', Number.MIN_VALUE, local)).toThrow()
}, 90000)

test('taps remain visible on the native raster for every brush, size, input kind and segment encoding', () => {
    const cases = []
    for (const brush of [...DefaultDashStyle.values, 'highlight'] as const)
    for (const size of DefaultSizeStyle.values)
    for (const isPen of [false, true])
    for (const dim of [2, 3] as const)
    for (const length of [1, 2]) {
        const path = b64Vecs.encodePoints(Array.from({ length }, () => ({ x: 40, y: 40, z: 0.65 })), dim)
        const base = { size, isPen, color: 'blue', isComplete: true, segments: [{ type: 'free', path, dim }] }
        const projection = brush === 'highlight'
            ? project({ ...origin, type: 'highlight', props: { ...HighlightShapeUtil.prototype.getDefaultProps(), ...base } })
            : project({ ...origin, type: 'draw', props: { ...DrawShapeUtil.prototype.getDefaultProps(), ...base, dash: brush } })
        const strokes = saved(projection.parts)
        if (brush === 'none') expect(strokes).toHaveLength(0)
        else {
            expect(strokes).toHaveLength(1)
            if (brush === 'highlight') {
                const { points } = strokes[0]!.line
                expect(points[0]!.width).toBe(Math.max(...points.map(p => p.width)))
                expect(Math.min(...points.map(p => p.width))).toBe(1)
            }
            const image = rasterizePaperProInk(strokes, { x: 0, y: 0, width: 80, height: 80, scale: RM_SCALE })
            const area = image.filter((value, i) => i % 4 === 0 && value < 164).length
            expect(area, [brush, size, isPen, dim, length].join('/')).toBeGreaterThan(2)
            expect(image[4 * (40 + 40 * 80)]).toBeLessThan(164)
        }
        cases.push(brush)
    }
    expect(cases.length).toBe(192)
}, 90000)

test('pressure caps follow sharp input turns while earlier open and filled revisions remain verifiable', () => {
    function hook(y: number, isClosed: boolean) {
        const path = b64Vecs.encodePoints([
            { x: 0, y: 0, z: 0.4 }, { x: 100, y: 0, z: 0.5 }, { x: 0, y, z: 0.6 },
        ])
        return { ...origin, id: 'shape:hook', type: 'draw' as const, props: { ...DrawShapeUtil.prototype.getDefaultProps(),
            isPen: true, isComplete: true, isClosed, fill: isClosed ? 'solid' : 'none', size: 's',
            dash: 'draw', segments: [{ type: 'free', path }] } }
    }
    // Recorded before the hard-corner fix. The filled hook also owns its
    // original paper and detail passes, independent of the pressure line.
    for (const [closed, key, hashes] of [
        [false, '2e55e85e', ['2:acb4965c']],
        [true, 'daac30d6', ['2:b92653bc', '2:a8b6a1b9', '2:acb4965c']],
    ] as const) {
        const old = project(hook(59, closed), key)
        expect(old.renderRevision).toBe(key)
        expect(old.parts.map(p => hashStrokes(p.strokes))).toEqual([...hashes])
        for (const y of [35, 36, 48, 59, 60]) {
            const current = project(hook(y, closed))
            expect(current.renderRevision).not.toBe(key)
            const line = current.parts.find(p => p.partKey === 'whole')!
            expect(line.strokes).toHaveLength(1)
            const right = Math.max(...saved([line])[0]!.line.points.map(p => p.x)) * RM_SCALE
            if (y === 60) expect(right).toBeLessThan(40)
            else expect(right).toBeCloseTo(100, 2)
            if (y === 59 && closed) {
                const separate = project(hook(y, true), 'f7250563')
                expect(separate.renderRevision).toBe('f7250563')
                expect(separate.parts.slice(0, -1)).toEqual(old.parts.slice(0, -1))
                expect(separate.parts.at(-1)).toEqual(line)
                expect(separate.parts.flatMap(p => p.strokes)).toHaveLength(32)
                expect(current.parts.flatMap(p => p.strokes)).toHaveLength(3)
            }
            if (y === 59 && !closed) expect(current.parts).toEqual([line])
        }
    }
})

test('a dotted endpoint can end in a gap, then regain a cap one resize step later', () => {
    const points = [[-31, -14], [-20, -24], [-7, -27], [30, -21], [26, 22], [0, 25],
        [-22, 12], [11, 1], [-28, -2]].map(([x, y]) => ({ x: x!, y: y!, z: 0.5 }))
    const path = b64Vecs.encodePoints(points, 2)
    const dotted = (scaleX: number) => ({ ...origin, id: 'shape:hook', type: 'draw' as const,
        props: { ...DrawShapeUtil.prototype.getDefaultProps(), isPen: true, isComplete: true,
            isClosed: false, fill: 'solid', size: 'm', dash: 'dotted', scale: 0.93, scaleX, scaleY: 0.81,
            segments: [{ type: 'free', dim: 2, path }] } })
    const earlier = project(dotted(1.04), 'f47f1bfc')
    expect(earlier.renderRevision).toBe('f47f1bfc')
    expect(hashStrokes(earlier.parts.flatMap(p => p.strokes))).toBe('2:9f02388e')
    expect(earlier.parts).toHaveLength(14)
    for (const x of [1.03, 1.04, 1.05]) {
        const current = project(dotted(x))
        expect(current.renderRevision).not.toBe(earlier.renderRevision)
        expect(saved(current.parts)).toHaveLength(x < 1.05 ? 13 : 14)
    }
})

test('a resized pressure stroke preserves variation and follows the full page transform', () => {
    const samples = [0.1, 0.3, 0.95, 0.9, 0.2].map((z, i) => ({ x: i * 25, y: 10 + i * 6 + (i === 2 ? 16 : 0), z }))
    const transform = Mat.Translate(17, 11).rotate(Math.PI / 2)
    const toPage = (p: { x: number; y: number }) => transform.applyToPoint(p)
    const props = { ...DrawShapeUtil.prototype.getDefaultProps(), scaleX: -2, scaleY: 1.5,
        isPen: true, segments: [{ type: 'free', path: b64Vecs.encodePoints(samples) }] }
    const { ink } = projectFreehand({ ...origin, type: 'draw', props: { ...props, isComplete: true } } as TLDrawShape, toPage)!
    expect(ink.points[0]!.x).toBeCloseTo(2)
    expect(ink.points[0]!.y).toBeCloseTo(11)
    expect(ink.points.at(-1)!.x).toBeCloseTo(-34)
    expect(ink.points.at(-1)!.y).toBeCloseTo(-189)
    for (const key of ['width', 'pressure', 'speed', 'direction'] as const) {
        expect(new Set(ink.points.map(p => p[key])).size, key).toBeGreaterThan(1)
    }
    const straight = (isComplete: boolean) => projectFreehand({
        ...origin, type: 'highlight', props: { ...HighlightShapeUtil.prototype.getDefaultProps(), isComplete,
            segments: [{ type: 'straight', path: b64Vecs.encodePoints(samples) }] },
    } as TLHighlightShape, toPage)
    expect(straight(false)).toEqual(straight(true))
})

test('thick Fineliner strokes cross both stock tile boundaries without a missing band', () => {
    for (const horizontal of [false, true]) for (const scale of [1, 1.5]) {
        const [width, height, seam] = horizontal ? [100, 1120, 1080] : [850, 100, 810]
        const ink: InkStroke = {
            color: 'black', argb: 0xff000000, pen: Pen.FINELINER_2,
            points: polylineToPoints([10, 90].map(a => {
                const b = (seam - 5) / scale
                return horizontal ? { x: a, y: b } : { x: b, y: a }
            }), { width: 64 }),
        }
        const [stroke] = saved([{ partKey: 'whole', strokes: [ink] }])
        const coverage = (thicknessScale: number) => {
            const image = rasterizePaperProInk([{ ...stroke!, line: { ...stroke!.line, thicknessScale } }],
                { x: 0, y: 0, width, height, scale })
            let n = 0
            for (let t = seam - 25; t < seam + 25; t++) {
                if (image[4 * (horizontal ? 50 + t * width : t + 50 * width)]! < 128) n++
            }
            return n
        }
        expect(coverage(stroke!.line.thicknessScale)).toBe(16 * scale)
        expect(coverage(1)).toBeLessThan(16 * scale)
    }
})

test('a pressure reversal reaches the input elbow and the SDK dot includes its stroked 0.5 radius', () => {
    for (const isPen of [false, true]) {
        const path = b64Vecs.encodePoints([{ x: 0, y: 20, z: 0.6 }, { x: 120, y: 20, z: 0.6 }, { x: 0, y: 25, z: 0.6 }])
        const props = { ...DrawShapeUtil.prototype.getDefaultProps(), size: 'm', isComplete: true, isPen,
            dash: 'draw', segments: [{ type: 'free', path }] }
        const [stroke] = saved(project({ ...origin, type: 'draw', props }).parts)
        // svgInk caps the extended first partition at x=120, even though
        // the furthest streamlined sample is less than half that distance.
        const right = Math.max(...stroke!.line.points.map(p => (p.x + p.width / 8) * RM_SCALE))
        expect(Math.abs(right - (isPen ? 124.07 : 122.82))).toBeLessThan(0.1)
        for (const dash of ['solid', 'dashed', 'dotted']) {
            const tap = b64Vecs.encodePoints([{ x: 120, y: 20, z: 0.6 }])
            const parts = project({ ...origin, type: 'draw', props: { ...props, dash, segments: [{ type: 'free', path: tap }] } }).parts
            expect(saved(parts)[0]!.line.points[0]!.width).toBe(Math.round(5.5 * 4 / RM_SCALE))
        }
    }
})

test('preflight counts stretched straight segments before SDK interpolation, including flips and cumulative work', () => {
    for (const dim of [2, 3] as const) {
        const path = b64Vecs.encodePoints([{ x: 0, y: 0, z: 0.6 }, { x: 160, y: 0, z: 0.6 }], dim)
        const projected = (scaleX: number, n = 1) => project({ ...origin, type: 'draw', props: {
            ...DrawShapeUtil.prototype.getDefaultProps(), scaleX, isComplete: true,
            segments: Array.from({ length: n }, () => ({ type: 'straight', path, dim })),
        } })
        expect(projected(-1).parts.length).toBeGreaterThan(0)
        expect(() => projected(-30_000)).toThrow(/too long/)
        expect(() => projected(5_000, 6)).toThrow(/too long/)
        expect(() => projected(Number.MAX_VALUE)).toThrow(/too long/)
    }
})

test('rotated clockwise freehand loops use nonzero winding and the fine pass reaches thin extensions', () => {
    const render = (path: number[][], angle: number, fill: string) => {
        const points = path.map(([x, y]) => ({ x: x!, y: y!, z: 0.6 }))
        const { parts } = project({ ...origin, x: 60, y: 10, type: 'draw', rotation: angle, props: {
            ...DrawShapeUtil.prototype.getDefaultProps(), size: 'm', isPen: true, isComplete: true, isClosed: true,
            dash: 'none', color: 'black', fill, segments: [{ type: 'free', path: b64Vecs.encodePoints(points) }],
        } })
        const raster = rasterizePaperProInk(saved(parts), { width: 440, height: 320, x: 0, y: 0, scale: RM_SCALE * 2 })
        return (x: number, y: number) => {
            const col = Math.floor(2 * (60 + x * Math.cos(angle) - y * Math.sin(angle)))
            const row = Math.floor(2 * (10 + x * Math.sin(angle) + y * Math.cos(angle)))
            return raster[4 * (col + 440 * row)]!
        }
    }
    const square = [[0, 0], [100, 0], [100, 100], [0, 100], [0, 0]]
    for (const angle of [0, 0.412, 0.82]) {
        const red = render([...square, ...square.slice(1)], angle, 'fill')
        expect(red(50, 45)).toBeLessThan(40)
    }
    for (const thickness of [1, 2, 3]) {
        const corners = [[0, 0], [40, 0], [40, 20], [140, 20], [140, 20 + thickness],
            [40, 20 + thickness], [40, 40], [0, 40], [0, 0]]
        const outline = corners.flatMap(([x, y], i) => {
            if (!i) return [[0, 0]]
            const [a, b] = corners[i - 1]!
            const n = Math.ceil(Math.hypot(x! - a!, y! - b!) / 4)
            return Array.from({ length: n }, (_, j) => [a! + (x! - a!) * (j + 1) / n, b! + (y! - b!) * (j + 1) / n])
        })
        const red = render(outline, 0.17, 'fill')
        expect(red(95, 20 + thickness / 2)).toBeLessThan(160)
        expect(red(95, 26)).toBe(255)
        expect(red(95, 18)).toBe(255)
    }
})

test('the visible winding boundary has no seam on an interior loop but protects a counterwound hole', () => {
    const local = (p: { x: number; y: number }) => ({ x: p.x / RM_SCALE, y: p.y / RM_SCALE })
    const inner = [[25, 25.5], [75, 25.5], [75, 75.5], [25, 75.5], [25, 25.5]]
    for (const reversed of [false, true]) {
        const loop = [[0, 0], [100, 0], [100, 100], [0, 100], [0, 0], ...(reversed ? inner.slice().reverse() : inner)]
        const points = loop.map(([x, y]) => ({ x: x!, y: y! }))
        const lines = saved(shapeFill([points], 'fill', 'black', 1, local, 'nonzero'))
        for (const zoom of [1, 1.57, 2, 4]) {
            const data = rasterizePaperProInk(lines, { width: 420, height: 420, x: 0, y: 0, scale: zoom * RM_SCALE })
            let lightest = 0
            for (let x = Math.floor(38 * zoom); x < 63 * zoom; x++) {
                for (let y = Math.floor(21 * zoom); y < 80 * zoom; y++) {
                    const red = data[(x + y * 420) * 4]!
                    if (!reversed || y < 22 * zoom || y > 78 * zoom) lightest = Math.max(lightest, red)
                }
            }
            expect(lightest).toBeLessThan(40)
            if (reversed) expect(data[(Math.floor(50 * zoom) * 421) * 4]!).toBe(255)
        }
    }
})

test('the native page grid preserves all opaque palette interiors through quarter turns and fractional placement', () => {
    const props = GeoShapeUtil.prototype.getDefaultProps()
    const roles = ['semi', 'solid', 'fill', 'lined-fill'] as const
    const size = 88
    const center = 44
    let patches = 0
    for (const color of DefaultColorStyle.values) for (const fill of roles) for (let turn = 0; turn < 4; turn++) {
        const w = 34.25, h = 33.375
        const rotation = turn * Math.PI / 2
        const delta = Mat.Rotate(rotation).applyToPoint({ x: w / 2, y: h / 2 })
        const x = (center + 0.32) * RM_SCALE - delta.x, y = (center - 0.19) * RM_SCALE - delta.y
        const projection = project({ ...origin, x, y, rotation, type: 'geo', props: {
            ...props, color, geo: 'rectangle', w, h, fill, dash: 'none',
        } })
        const strokes = saved(projection.parts)
        expect(strokes).toHaveLength(1)
        const expected = hex(fill === 'semi' ? palette.solid
            : getColorValue(palette, color, fill === 'solid' ? 'semi' : fill === 'fill' ? 'fill' : 'linedFill'))
        const channels = [expected >>> 16 & 255, expected >>> 8 & 255, expected & 255]
        const samples = strokes[0]!.line.points
        const axis = turn % 2 ? 'x' : 'y'
        const levels = samples.filter((_, i) => i % 2 === 0).map(p => p[axis]).sort((a, b) => a - b)
        expect(levels.slice(1, -1).every(Number.isInteger)).toBe(true)
        expect(levels.every((v, i) => !i || Math.abs(v - levels[i - 1]!) <= 2.01)).toBe(true)
        for (const scale of [0.41, 0.637, 0.796, 1, 1.25]) {
            const offset = center * (1 - scale)
            const pixels = rasterizePaperProInk(strokes,
                { width: size, height: size, x: offset, y: offset, scale }, new Uint8ClampedArray(size * size * 4).fill(128))
            let peak = 0
            const radius = Math.floor(20 * scale)
            for (let j = center - radius; j < center + radius; j++) for (let i = center - radius; i < center + radius; i++) {
                const index = (i + size * j) * 4
                for (let c = 0; c < 3; c++) peak = Math.max(peak, Math.abs(pixels[index + c]! - channels[c]!))
            }
            expect(peak, [color, fill, turn, scale].join('/')).toBeLessThanOrEqual(scale === 1 ? 0 : 1)
            patches++
        }
    }
    expect(patches).toBe(1040)
}, 90000)

test('a fractional tangent cannot tint the opposite edge of its own pass', () => {
    for (const x of [5.3, 5.8]) for (const y of [5.3, 5.6, 5.99])
    for (const h of [12, 13.4, 44]) for (const dash of ['solid', 'none']) {
        const w = 45
        const props = { ...GeoShapeUtil.prototype.getDefaultProps(), geo: 'rectangle', dash, color: 'blue',
            fill: 'solid', size: 'm', w: w * RM_SCALE, h: h * RM_SCALE }
        const strokes = saved(project({ ...origin, x: x * RM_SCALE, y: y * RM_SCALE, type: 'geo', props }).parts)
        const image = rasterizePaperProInk(strokes, { width: 64, height: 64, x: 0, y: 0, scale: 1 })
        const distinct = new Set<number>()
        // A medium border reaches 2.75 native units plus its 0.375 feather.
        for (let i = 0; i < 64; i++) for (let j = 0; j < 64; j++) {
            const u = i + 0.5 - x, v = j + 0.5 - y
            if (Math.min(u, w - u, v, h - v) < 3.25) continue
            const at = (64 * j + i) * 4
            distinct.add(image[at]! << 16 | image[at + 1]! << 8 | image[at + 2]!)
        }
        expect([...distinct]).toEqual([0xdce1f8])
    }
})

test('serialized diamond turns stay inside the boundary to native coordinate precision', () => {
    const rim = [{ x: 100, y: 0 }, { x: 200, y: 100 }, { x: 100, y: 200 }, { x: 0, y: 100 }]
    for (const [x, y, angle] of [[0, 0, 0], [-31.07, 100.79, -0.63], [400.21, -673.33, 1.2]] as const) {
        const t = Mat.Translate(x, y).rotate(angle)
        const inv = Mat.Inverse(t)
        const toRm = (p: { x: number; y: number }) => {
            const q = Mat.applyToPoint(t, p)
            return { x: q.x / RM_SCALE, y: q.y / RM_SCALE }
        }
        const page = (solids: boolean) => saved(shapeFill([rim], 'fill', 'black', 1, toRm, 'evenodd', undefined,
            false, { solids, hatches: false }))
        const before = page(false), after = page(true)
        const samples = (lines: typeof after) => lines.flatMap(({ line }) =>
            line.points.map(p => [p.width, p.x, p.y].join('/'))).sort()
        expect(samples(after)).toEqual(samples(before))
        expect(after).toHaveLength(2)
        // A convex diamond eroded by the nib radius is convex too, so
        // checking both caps bounds the entire segment, even long joins.
        // Native coords here are < 2048. Each rounds by at most 0.005,
        // then by half one float32 step before reaching the stock reader.
        const tolerance = Math.SQRT2 * (0.005 + 2 ** -14)
        let worst = -Infinity
        for (const { line } of after) for (const p of line.points) {
            const q = Mat.applyToPoint(inv, { x: p.x * RM_SCALE, y: p.y * RM_SCALE })
            const clearance = (100 - Math.abs(q.x - 100) - Math.abs(q.y - 100)) / (Math.SQRT2 * RM_SCALE)
            worst = Math.max(worst, p.width / 8 - clearance)
        }
        expect(worst).toBeLessThanOrEqual(tolerance)
    }
})

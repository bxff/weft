import { expect, test } from 'bun:test'
import {
    ArrowShapeArrowheadEndStyle, ArrowShapeArrowheadStartStyle, ArrowShapeUtil,
    b64Vecs, DefaultDashStyle, DefaultFillStyle, DefaultSizeStyle, DEFAULT_THEME, DrawShapeUtil, GeoShapeGeoStyle,
    GeoShapeUtil, LineShapeUtil, Mat, toRichText, type Editor, type TLGeoShape, type TLLineShape,
} from 'tldraw'
import { crdtIdKey, RmDocument } from '@weft/rm-format'
import { flattenCubic, RM_SCALE } from '@weft/rm-ink'
import { rasterizePaperProInk, readViewerInkArgb } from '@weft/rm-ink/paper-pro'
import { applyOps } from '../../../../../packages/sync-engine/src/apply-ops'
import { createHeadlessProjector } from './headless-projection'
import { projectionRevision, ShapeInkProjector } from './shape-projection'
import { geometryRuns, splitDashRun } from './vector-path'

const project = createHeadlessProjector(() => { throw Error('Unexpected label') })
const origin = { id: 'shape:test', x: 0, y: 0, rotation: 0 }

test('each geometry has the requested ink across all styles, axis reflections, scale and parent rotation', () => {
    const util = new GeoShapeUtil({ getCurrentTheme: () => DEFAULT_THEME, getColorMode: () => 'light' } as Editor)
    const matrix = Mat.Translate(-300, 17).rotate(0.71)
    const defaults = util.getDefaultProps()
    const label = () => { throw Error('Unexpected label') }
    let cases = 0
    for (const geo of GeoShapeGeoStyle.values)
    for (const size of DefaultSizeStyle.values)
    for (const dash of DefaultDashStyle.values)
    for (const fill of DefaultFillStyle.values)
    for (const flipX of [false, true])
    for (const flipY of [false, true]) {
        const props = { ...defaults, geo, size, dash, fill, flipX, flipY, w: 103, h: 83, growY: 8, scale: 0.85 }
        const shape = { ...origin, type: 'geo', props } as TLGeoShape
        const parts = new ShapeInkProjector(matrix, () => util.getGeometry(shape), { label }).project(shape)
        if (!Array.isArray(parts)) throw Error('No projection for ' + JSON.stringify(props))
        const has = (key: string) => parts.some(p => p.partKey.startsWith(key))
        if (has('fill:') !== (fill !== 'none') || has('contour:') !== (dash !== 'none')) {
            throw Error('Unexpected ink for ' + JSON.stringify(props))
        }
        for (const part of parts) for (const stroke of part.strokes) {
            if (stroke.points.length < 2 || stroke.points.some(p =>
                !Number.isFinite(p.x) || !Number.isFinite(p.y) || !(p.width > 0 && p.width <= 65535))) {
                throw Error('Invalid stroke for ' + JSON.stringify(props))
            }
        }
        cases++
    }
    expect(cases).toBe(9600)
}, 180000)

test('only dotted curves invalidate the previous arrow projection', () => {
    const key = (kind: string, bend: number, dash: string) =>
        projectionRevision('arrow', Mat.Translate(0, 0), { kind, bend, dash })
    expect(key('arc', 19, 'dotted')).not.toBe('78ee6b94')
    expect(key('arc', 0, 'dotted')).toBe('8cee947')
    expect(key('elbow', 19, 'dotted')).toBe('be23c601')
    expect(key('arc', 19, 'dashed')).toBe('651afadf')
})

test('parameter tolerance preserves order and endpoints for a returning arc', () => {
    const a = { x: 0, y: 0 }, b = { x: 75, y: 10 }, c = { x: -55, y: 26 }
    const tolerance = { parametric: 0.5 }
    const curve = flattenCubic(a, b, c, a, tolerance)
    expect(curve[0]).toEqual(a)
    expect(curve.at(-1)).toEqual(a)
    expect(curve.length).toBeGreaterThan(8)
    expect(curve).toEqual(flattenCubic(a, c, b, a, tolerance).reverse())
    expect(flattenCubic(a, a, a, a, tolerance)).toEqual([a, a])
})

test('dash phase survives a bend, repeats, negative offsets and exact boundaries', () => {
    const line = [{ x: 0, y: 0 }, { x: 4, y: 0 }, { x: 4, y: 0 }, { x: 4, y: 16 }]
    const split = (offset: number, off = 4) => splitDashRun(line, 2, 6, off, offset, false)
        .map(run => run.points.map(p => [p.x, p.y]))
    expect(split(0)).toEqual([[[0, 0], [4, 0], [4, 2]], [[4, 6], [4, 12]]])
    expect(split(-2)).toEqual([[[2, 0], [4, 0], [4, 4]], [[4, 8], [4, 14]]])
    expect(split(2)).toEqual([[[0, 0], [4, 0]], [[4, 4], [4, 10]], [[4, 14], [4, 16]]])
    expect(split(0, 0)).toHaveLength(1)
    expect(splitDashRun([], 1, 2, 2, 0, false)).toEqual([])
    expect(splitDashRun(line, 0, 2, 2, 0, false)).toEqual([])
    expect(() => splitDashRun([...line, { x: Infinity, y: 1 }], 2, 2, 2, 0, false)).toThrow()
})

test('line dashes restart at each SDK corner, including a short leg, and none retires old strokes', () => {
    const props = { ...LineShapeUtil.prototype.getDefaultProps(), points: {
        a1: { id: 'a1', index: 'a1', x: 0, y: 0 },
        a2: { id: 'a2', index: 'a2', x: 123, y: 0 },
        a3: { id: 'a3', index: 'a3', x: 123, y: 5 },
    } }
    const line = (dash: string) => project({ ...origin, type: 'line', props: { ...props, dash } })
    const parts = line('dashed').parts
    expect(parts.length).toBeGreaterThan(6)
    const leg = parts.at(-1)!.strokes[0]!.points
    expect(leg.map(p => [Math.round(p.x * RM_SCALE), Math.round(p.y * RM_SCALE)])).toEqual([[123, 0], [123, 5]])
    expect(line('none').parts).toEqual([])
})

test('freehand dashes use a continuous two-width pitch per gap at normal zoom', () => {
    const path = b64Vecs.encodePoints([0, 30, 80, 200].map(x => ({ x, y: 0, z: 0.5 })))
    const stroke = (dash: 'dashed' | 'dotted' | 'none', scale: number) => project({ ...origin, type: 'draw', props: {
        ...DrawShapeUtil.prototype.getDefaultProps(), dash, scale, size: 'm', isComplete: true,
        segments: [{ type: 'free', path }],
    } }).parts.map(p => p.strokes[0]!.points)
    for (const scale of [0.6, 1, 1.7]) {
        const dashed = stroke('dashed', scale), dotted = stroke('dotted', scale)
        const length = 2 * 4.5 * scale
        expect(dashed.length).toBeGreaterThan(2)
        expect(dotted.length).toBeGreaterThan(dashed.length)
        expect((dashed[0]!.at(-1)!.x - dashed[0]![0]!.x) * RM_SCALE).toBeCloseTo(length)
        expect((dashed[1]![0]!.x - dashed[0]!.at(-1)!.x) * RM_SCALE).toBeCloseTo(length)
        expect((dotted[1]![0]!.x - dotted[0]![0]!.x) * RM_SCALE).toBeCloseTo(length + 0.1)
        expect(stroke('none', scale)).toHaveLength(0)
    }
})

function arrow(props: object) {
    return project({ ...origin, type: 'arrow', props: {
        ...ArrowShapeUtil.prototype.getDefaultProps(), dash: 'solid', end: { x: 160, y: 0 }, ...props,
    } }).parts.flatMap(p => p.strokes.map(s => s.points.map(v => ({ x: v.x * RM_SCALE, y: v.y * RM_SCALE }))))
}

test('both terminals follow the SDK head reach and the shaft stops outside hollow heads', () => {
    const back = { arrow: 0, none: 0, bar: 0, pipe: 0, dot: 0.9, square: 0.85, diamond: 1.5 * Math.SQRT1_2,
        triangle: Math.sqrt(3) / 2, inverted: 1 }
    const visible = (head: string) => Number(head !== 'none' && head !== 'pipe')
    for (const arrowheadStart of ArrowShapeArrowheadStartStyle.values)
    for (const arrowheadEnd of ArrowShapeArrowheadEndStyle.values)
    for (const size of DefaultSizeStyle.values) {
        const props = { size, arrowheadStart, arrowheadEnd }
        const paths = arrow(props)
        const length = { s: 6, m: 10.5, l: 15, xl: 30 }[size]
        const count = visible(arrowheadStart) + visible(arrowheadEnd)
        expect(paths).toHaveLength(1 + count)
        expect(paths[0]![0]!.x).toBeCloseTo(length * back[arrowheadStart], 4)
        expect(paths[0]!.at(-1)!.x).toBeCloseTo(160 - length * back[arrowheadEnd], 4)
        expect(arrow({ ...props, dash: 'none' })).toEqual(paths.slice(1))
    }
    const tiny = arrow({ end: { x: 24, y: 0 }, arrowheadEnd: 'triangle' })
    expect(tiny[0]!.at(-1)!.x).toBeCloseTo(24 - 4.8 * Math.sqrt(3) / 2, 4)
    expect(arrow({ end: { x: 0, y: 0 } })).toEqual([])
    expect(arrow({ end: { x: 0, y: 0 }, richText: toRichText('hidden') })).toEqual([])
    // A shaft shorter than a native coordinate step disappears between the two heads.
    expect(arrow({ end: { x: 17.001, y: 0 }, size: 'xl', arrowheadStart: 'square', arrowheadEnd: 'square' })).toHaveLength(2)
})

test('a retraced cubic retains both extrema and consumes dash phase while travelling backwards', () => {
    const util = new LineShapeUtil({} as Editor)
    const runs = (xs: number[], style: 'solid' | 'dotted' | 'dashed') => {
        const points = Object.fromEntries(xs.map((x, i) => {
            const index = 'a' + (i + 1)
            return [index, { id: index, index, x, y: 0 }]
        }))
        const shape = { ...origin, type: 'line', props: { ...util.getDefaultProps(), points, spline: 'cubic' } } as TLLineShape
        return geometryRuns(util.getGeometry(shape), style, 3.5, shape.id, false).flatMap(r => r.points.map(p => p.x))
    }
    // The SDK uses -198.3333 for the first segment's second control.
    expect(Math.min(...runs([0, 10, 1000], 'solid'))).toBeCloseTo(-85.19, 0)
    expect(Math.max(...runs([0, 200, 210, 0], 'solid'))).toBeGreaterThan(237)
    for (const style of ['dashed', 'dotted'] as const) {
        expect(Math.min(...runs([0, 10, 1000], style))).toBeLessThan(-72)
    }
    const at = (x: number) => ({ x, y: 0 })
    const loop = flattenCubic(at(0), at(-100), at(100), at(0), 0.01)
    expect(Math.min(...loop.map(p => p.x))).toBeLessThan(-28)
    expect(Math.max(...loop.map(p => p.x))).toBeGreaterThan(28)
    expect(splitDashRun([at(0), at(-5), at(8)], 2, 6, 4, 0, false).map(r => r.points.map(p => Math.round(p.x))))
        .toEqual([[0, -5, -4], [0, 6]])
})

test('coincident and sub-quantum line handles leave a visible round cap after native serialization', () => {
    const authorUuid = 'c8050a7c-9999-4999-a999-000000000001'
    for (const dash of ['solid', 'draw', 'dashed', 'dotted']) for (const x of [0, 0.001]) {
        const props = { ...LineShapeUtil.prototype.getDefaultProps(), dash, points: {
            a1: { id: 'a1', index: 'a1', x: 0, y: 0 }, a2: { id: 'a2', index: 'a2', x, y: 0 },
        } }
        const { renderRevision, parts } = project({ ...origin, type: 'line', props })
        const doc = RmDocument.empty(authorUuid)
        applyOps(doc, { shapes: [] }, [{ type: 'upsert-shape', parts, shape: {
            shapeId: origin.id, x: 0, y: 0, rotation: 0, kind: 'line', props, renderRevision,
            version: { ts: 1, actor: authorUuid },
        } }], { authorUuid })
        const parsed = RmDocument.parse(doc.serialize())
        const colors = new Map(parsed.blocks.flatMap(b => b.type === 'sceneLineItem'
            ? [[crdtIdKey(b.itemId), readViewerInkArgb(b.extraValueData)] as const] : []))
        const strokes = [...parsed.tree().walk()].flatMap(([id, line]) =>
            line.kind === 'line' ? [{ line, argb: colors.get(crdtIdKey(id))! }] : [])
        for (const { line } of strokes) {
            expect(line.points.some(p => p.x !== line.points[0]!.x || p.y !== line.points[0]!.y)).toBe(true)
        }
        const rgba = rasterizePaperProInk(strokes, { x: 12, y: 12, width: 24, height: 24, scale: RM_SCALE })
        expect(rgba.filter((v, i) => i % 4 === 0 && v < 180).length).toBeGreaterThan(3)
    }
})

test('coincident closed terminals fill independently, and skinny borderless shapes keep their interiors', () => {
    for (const x of [8.5, 12]) {
        const fills = arrow({ end: { x, y: 0 }, dash: 'none', size: 'xl', fill: 'fill',
            arrowheadStart: 'square', arrowheadEnd: 'square' }).slice(0, -2)
        expect(fills.filter(points => Math.min(...points.map(p => p.x)) < x / 2 &&
            Math.max(...points.map(p => p.x)) > x / 2)).toHaveLength(2)
    }
    for (const [w, h] of [[88, 4], [1, 100], [4, 4]] as const) {
        const props = { ...GeoShapeUtil.prototype.getDefaultProps(), w, h, dash: 'none', fill: 'fill', size: 'xl' }
        const { parts } = project({ ...origin, type: 'geo', props, rotation: 0.43 })
        expect(parts.length).toBeGreaterThan(0)
        for (const part of parts) {
            expect(part.partKey).toStartWith('fill:')
            expect(part.strokes[0]!.points[0]!.width * RM_SCALE / 4).toBeLessThanOrEqual(Math.min(w, h))
        }
    }
})

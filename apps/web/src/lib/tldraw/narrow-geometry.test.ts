import { expect, test } from 'bun:test'
import {
    ArrowShapeArrowheadEndStyle, ArrowShapeUtil, createShapeId, createTLStore, DEFAULT_THEME,
    GeoShapeUtil, getArrowInfo, Mat, PageRecordType,
    ZERO_INDEX_KEY, type Editor, type TLArrowShape, type TLShapeId,
} from 'tldraw'
import { RmDocument } from '@weft/rm-format'
import { projectedLine, RM_SCALE } from '@weft/rm-ink'
import { hashStrokes } from '../../../../../packages/sync-engine/src/apply-ops'
import { createHeadlessProjector } from './headless-projection'
import { ShapeInkProjector } from './shape-projection'
import { arrowRuns } from './vector-path'

function arrowFixture() {
    const store = createTLStore()
    const editor = {
        store, getShape: (id: TLShapeId) => store.get(id), getShapeUtil: () => util,
        getEditingShapeId: () => null, getBindingsFromShape: () => [], getCurrentTheme: () => DEFAULT_THEME, getColorMode: () => 'light',
        getShapePageTransform: () => Mat.Translate(0, 0),
    } as unknown as Editor
    const util = new ArrowShapeUtil(editor)
    const shape = (end: { x: number; y: number }, start: boolean, kind: 'elbow' | 'arc'): TLArrowShape => ({
        id: createShapeId('bar'), typeName: 'shape', type: 'arrow', index: ZERO_INDEX_KEY,
        parentId: PageRecordType.createId('test'), x: 0, y: 0, rotation: 0, opacity: 1, isLocked: false, meta: {},
        props: { ...util.getDefaultProps(), kind, size: 'xl', end, dash: 'none',
            arrowheadStart: start ? 'bar' : 'none', arrowheadEnd: start ? 'none' : 'bar' },
    })
    const runs = (s: TLArrowShape) => {
        store.put([s])
        return arrowRuns(s, 10, util.getGeometry(s), editor)
    }
    return { store, editor, util, shape, runs }
}

test('a valid sub-epsilon elbow leg still orients a full SDK bar at either end', () => {
    const { store, editor, shape, runs } = arrowFixture()
    for (const x of [0.0001, 0.00009, 0.00001]) for (const start of [false, true]) {
        const projected = runs(shape({ x, y: 0 }, start, 'elbow'))
        expect(projected?.body).toHaveLength(0)
        expect(projected?.heads).toHaveLength(1)
        const head = projected!.heads[0]!
        expect(head.width).toBe(10)
        expect(head.points.map(p => p.y).sort((a, b) => a - b)).toEqual([-5, 5])
        for (const p of head.points) expect(p.x).toBeCloseTo(start ? 0 : x, 9)
    }
    // Some nonzero handles resolve to coincident endpoints. A full bar
    // must never be extrapolated from the raw handles in that case.
    const vertical = shape({ x: 0, y: 0.00009 }, false, 'elbow')
    const result = runs(vertical)
    const info = getArrowInfo(editor, vertical)!
    expect(info.start.point).toEqual(info.end.point)
    expect(result!.heads).toHaveLength(1)
    expect(result!.heads[0]!.closed).toBe(false)
    // The SDK marks the straight route invalid even where an elbow is valid.
    expect(runs(shape({ x: 0.00009, y: 0 }, false, 'arc'))).toBeUndefined()
    const hidden = shape({ x: 0.00009, y: 0 }, false, 'elbow')
    hidden.props.arrowheadEnd = 'pipe'
    expect(runs(hidden)?.heads).toHaveLength(0)
    store.dispose()
})

test('a collapsed, round-capped head paints once at the resolved tip without a fill or a shaft cut', () => {
    const { store, editor, util, shape, runs } = arrowFixture()
    const pose = Mat.Translate(-42.5, 17).rotate(0.81)
    const inverse = Mat.Inverse(pose)
    for (const [kind, x, bend] of [
        ['elbow', 0, 0], ['arc', 4, 8.5], ['arc', 7, 8.5], ['arc', 4, -8.5],
    ] as const) for (const start of [false, true]) for (const style of ArrowShapeArrowheadEndStyle.values) {
        const s = shape({ x, y: 0 }, start, kind)
        Object.assign(s.props, { bend, fill: 'pattern', [start ? 'arrowheadStart' : 'arrowheadEnd']: style })
        const head = runs(s)!.heads
        const info = getArrowInfo(editor, s)!
        const parts = new ShapeInkProjector(pose, () => util.getGeometry(s), {
            editor, get fonts(): never { throw Error('Unexpected label') },
        }).project(s)
        if (!Array.isArray(parts)) throw Error('Unresolved head')
        if (style === 'none' || style === 'pipe') {
            expect(parts).toEqual([])
            continue
        }
        expect(head).toHaveLength(1)
        expect(head[0]!.closed).toBe(false)
        expect(parts.map(p => p.partKey)).toEqual(['contour:0'])
        expect(parts[0]!.strokes).toHaveLength(1)
        const tip = info[start ? 'start' : 'end'].point
        const line = projectedLine(parts[0]!.strokes[0]!)
        // Every nib must cover the center and reach the five-unit rim.
        // The SDK may move the resolved tip away from the stored handle.
        const radius = line.points[0]!.width * RM_SCALE / 8
        const distances = line.points.map(p => {
            const q = Mat.applyToPoint(inverse, { x: p.x * RM_SCALE, y: p.y * RM_SCALE })
            return Math.hypot(q.x - tip.x, q.y - tip.y)
        })
        expect(Math.max(...distances)).toBeLessThanOrEqual(radius)
        expect(Math.max(...distances) + radius).toBeLessThan(5.01)
        expect(Math.min(...distances) + radius).toBeGreaterThan(4.99)
    }
    for (const x of [0, 0.00009]) expect(runs(shape({ x, y: 0 }, false, 'arc'))).toBeUndefined()
    store.dispose()
})

const project = createHeadlessProjector(() => { throw Error('Unexpected label') })
const triangle = {
    id: 'shape:narrow', type: 'geo' as const, x: 0, y: 0, rotation: 0,
    props: { ...GeoShapeUtil.prototype.getDefaultProps(), geo: 'triangle', w: 1.15, h: 88.8,
        fill: 'fill', dash: 'none', size: 'xl' },
}

test('a one-unit nib reaches the acute tip after wire rounding and rotation, without crossing either side', () => {
    const authorUuid = 'c8050a7c-9999-4999-a999-000000000145'
    for (const w of [1.15, 2.25, 4.25]) for (const rotation of [0, 0.49, -1.2]) {
        const obj = { ...triangle, x: -31.07, y: 100.79, rotation, props: { ...triangle.props, w } }
        const h = obj.props.h, slope = w / (2 * h)
        const inverse = Mat.Inverse(Mat.Translate(obj.x, obj.y).rotate(rotation))
        const doc = RmDocument.empty(authorUuid)
        for (const stroke of project(obj).parts.flatMap(p => p.strokes)) doc.appendLine(projectedLine(stroke), { authorUuid })
        const page = RmDocument.parse(doc.serialize(), { strictFraming: true })
        const tips = [...page.tree().walk()].flatMap(([, line]) => line.kind === 'line' && line.points[0]!.width === 1
            ? line.points.map(p => Mat.applyToPoint(inverse, { x: p.x * RM_SCALE, y: p.y * RM_SCALE })) : [])
        expect(tips.length).toBeGreaterThan(0)
        const radius = RM_SCALE / 8
        // A disk inside a convex triangle stays inside for every join to another such disk.
        const clearance = tips.map(p => Math.min(h - p.y,
            (slope * p.y - Math.abs(p.x - w / 2)) / Math.hypot(1, slope)) - radius)
        expect(Math.min(...clearance)).toBeGreaterThanOrEqual(0)
        // At y = 14, the 1.15-wide triangle admits a width-1 nib with
        // over 0.009 units of spare room. Keep that span at each width.
        expect(Math.min(...tips.map(p => p.y))).toBeLessThan(14 * 1.15 / w)
    }
})

test('an edit adds tip coverage and retains the accepted sweeps of both earlier fill revisions', () => {
    const current = project(triangle)
    // Captured independently before and after isolated collapsed strokes were removed.
    for (const revision of ['72605af8', 'bbc63ad6']) {
        const verified = project(triangle, revision)
        expect(verified.renderRevision).toBe(revision)
        expect(verified.parts).toHaveLength(1)
        expect(hashStrokes(verified.parts[0]!.strokes)).toBe('2:9ce0363f')
        expect(current.renderRevision).not.toBe(revision)
        expect(current.parts[0]).toEqual(verified.parts[0])
    }
    expect(current.parts).toHaveLength(2)
    expect(project(triangle, 'unknown')).toEqual(current)
    const props = { ...triangle.props, geo: 'star', w: 2.25 }
    const star = project({ ...triangle, props })
    const separate = project({ ...triangle, props }, 'e977d0f5')
    expect(separate.renderRevision).toBe('e977d0f5')
    expect(separate.parts.map(p => hashStrokes(p.strokes))).toEqual(['2:86e0bcd8', '2:13f5bac8', '2:f1b1b75f'])
    expect(separate.parts[2]!.strokes.every(s => s.points[0]!.width === 1)).toBe(true)
    expect(star.parts.map(p => p.strokes.length)).toEqual([1, 1, 1])
    expect(star.parts[1]!.strokes[0]!.points.every(p => p.width === 1)).toBe(true)
    expect(star.parts[2]!.strokes).toEqual(separate.parts[0]!.strokes)
    const samples = (value: typeof star) => value.parts.flatMap(p =>
        p.strokes.flatMap(s => s.points.map(pt => [pt.width, pt.x, pt.y].join('/')))).sort()
    expect(samples(star)).toEqual(samples(separate))
    const box = project({ ...triangle, props: { ...triangle.props, geo: 'rectangle' } })
    expect(box.renderRevision).toBe('1236073d')
    expect(box.parts).toHaveLength(1)
})

test('the additional sweep respects the scan limit without rejecting an already representable fill', () => {
    const long = (h: number) => ({ ...triangle, props: { ...triangle.props, w: 6, h } })
    const separate = project(long(7000), '79e61fbb')
    expect(separate.renderRevision).toBe('79e61fbb')
    const counts = ({ parts }: typeof separate) => parts.map(p => p.strokes.reduce((n, s) => n + s.points.length, 0))
    expect(counts(separate)).toEqual([7380, 21390])
    const current = project(long(7000))
    expect(counts(current)).toEqual([21390, 7380])
    expect(current.parts.map(p => p.strokes.length)).toEqual([3, 1])
    expect(() => project(long(100000))).toThrow(/too complex/)
})

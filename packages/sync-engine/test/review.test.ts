import { expect, test } from 'bun:test'
import { RmDocument, Pen, PenColor } from '@weft/rm-format'
import { RM_SCALE, polylineToPoints } from '@weft/rm-ink/pure'
import { applyOps, layerIdToRef } from '../src/apply-ops'
import { reviewShapes, type ShapeChoice } from '../src/review'
import { RefResolver } from '../src/refs'
import { type OverlayDocument, type ItemRef } from '../src/types'
import { auditOverlay } from './audit-overlay'

const writer = 'abc00001-0000-4000-a000-000000000001'
const authorUuid = 'abc00002-0000-4000-a000-000000000002'
const options = { authorUuid, clockFloor: 500 }
const version = (ts: number) => ({ ts, actor: writer })

function fixture() {
    const doc = RmDocument.empty(writer)
    const overlay: OverlayDocument = { shapes: [] }
    const layer = layerIdToRef(doc, doc.createLayer('Selected', { authorUuid: writer }))
    for (const [i, label] of ['main', 'secondary'].entries()) {
        applyOps(doc, overlay, [{
            type: 'upsert-shape', layer,
            shape: {
                shapeId: 'shape:' + label, kind: 'geo', props: { text: label }, x: 10 * RM_SCALE, y: 20 * RM_SCALE,
                rotation: 0, coordinateSpace: 'page', renderRevision: 'r1', version: version(10),
                browserIndex: 'a' + i, opacityVersion: version(90), opacity: 0.5,
            },
            parts: ['fill', 'contour:0', 'label:glyph:0'].map((partKey, j) => ({
                partKey,
                strokes: [{
                    color: 'red', pen: Pen.FINELINER_2,
                    points: polylineToPoints([{ x: 10 + j, y: 22 }, { x: 30 + j, y: 25 }], { width: 7 }),
                }],
            })),
        }], { authorUuid: writer })
    }
    const [first, second] = overlay.shapes
    const original = doc.blocks.find(b => b.type === 'sceneLineItem')!
    const loose = doc.appendLine({ ...original.line!, color: PenColor.BLACK }, { authorUuid })
    const ink = doc.serialize()
    const choice: ShapeChoice = { shapeId: first!.shapeId, shape: first!, sourceInk: ink }
    const removed = () => reviewShapes(ink, overlay, [{ shapeId: first!.shapeId, shape: null }], options)
    return { ink, overlay, first: first!, second: second!, loose, choice, removed }
}

function view(result: ReturnType<typeof reviewShapes>) {
    const doc = RmDocument.parse(result.ink)
    expect(auditOverlay(doc, result.overlay)).toEqual([])
    const refs = new RefResolver(doc)
    const line = (ref: ItemRef) => doc.findLineItem(refs.toId(ref)!)!
    const records = result.overlay.shapes
    const shape = records.find(s => s.shapeId === 'shape:main')!
    const paint = [...doc.tree().walk()].flatMap(([id, item]) => item.kind === 'line' ? [refs.toRef(id)!] : [])
    return { doc, line, shape, paint }
}

test('review uses fresh records for a deleted drawing without changing another layer or loose ink', () => {
    const f = fixture()
    const deleted = f.removed()
    const result = reviewShapes(deleted.ink, deleted.overlay, [f.choice], options)
    const { line, shape, doc, paint } = view(result)
    expect(result.clock).toBe(503)
    expect(shape.version.ts).toBeGreaterThan(deleted.overlay.tombstones![shape.shapeId]!.ts)
    expect(shape.layer).toEqual(f.first.layer)
    expect(shape.rendered.map(p => p.partKey)).toEqual(['fill', 'contour:0', 'label:glyph:0'])
    expect(paint).toEqual([
        { authorUuid, clock: f.loose.itemId.part2 },
        ...shape.rendered.flatMap(p => p.items), ...f.second.rendered.flatMap(p => p.items),
    ])
    for (const part of f.first.rendered) expect(line(part.items[0]!).deletedLength).toBe(1)
    const copied = line(shape.rendered[0]!.items[0]!)
    expect(copied.line!.moveId).toBeNull()
    expect(copied.line!.tool).toBe(Pen.FINELINER_2)
    expect(copied.line!.points[0]).toMatchObject({ x: 10, y: 22, width: 7 })
    expect(copied.parentId).toEqual(doc.layers()[1]!.nodeId)
    expect(result.overlay.shapes[0]).toEqual(f.second)
    expect(f.overlay.shapes[0]).toEqual(f.first)
    expect(reviewShapes(deleted.ink, deleted.overlay, [f.choice], options)).toEqual(result)
})

test('pose chosen from another branch rotates all donor samples around its original origin', () => {
    const f = fixture()
    const shape = { ...f.first, x: -12 * RM_SCALE, y: 60 * RM_SCALE, rotation: Math.PI / 2 }
    const result = reviewShapes(f.ink, f.overlay, [{ ...f.choice, sourceShape: f.first, shape }], options)
    const reviewed = view(result)
    for (const [i, part] of reviewed.shape.rendered.entries()) {
        const points = reviewed.line(part.items[0]!).line!.points
        expect(points[0]).toMatchObject({ x: -14, y: 60 + i, width: 7 })
        expect(points[1]).toMatchObject({ x: -17, y: 80 + i, width: 7 })
        expect(part.contentHash).toBe('')
        expect(reviewed.line(f.first.rendered[i]!.items[0]!).line).toBeNull()
    }
    expect(reviewed.shape.renderRevision).toBe('')
    expect(reviewed.shape.props).toEqual(f.first.props)
    expect(reviewed.paint).toHaveLength(7)
})

test('metadata-only choice does not mint ink, deliberate release leaves all native marks untouched', () => {
    const f = fixture()
    const next = reviewShapes(f.ink, f.overlay, [
        { ...f.choice, shape: { ...f.first, opacity: 0.8 } },
        { shapeId: f.second.shapeId, shape: null, keepInk: true },
    ], options)
    expect(next.ink).toEqual(f.ink)
    expect(next.overlay.shapes).toHaveLength(1)
    expect(next.overlay.shapes[0]!.opacity).toBe(0.8)
    expect(next.overlay.shapes[0]!.opacityVersion!.ts).toBeGreaterThan(90)
    expect(next.clock).toBe(options.clockFloor)
    expect(view(next).paint).toHaveLength(7)
})

test('review rejects mismatched or incomplete ink instead of silently accepting stale claims', () => {
    const f = fixture()
    const removed = f.removed()
    for (const choice of [
        { shapeId: f.first.shapeId, shape: f.first },
        { ...f.choice, sourceInk: removed.ink },
        { ...f.choice, sourceShape: { ...f.first, opacity: 2 } },
        { ...f.choice, sourceShape: { ...f.first, props: { text: 'other' } } },
        { ...f.choice, sourceShape: { ...f.first, layer: { authorUuid: null, clock: 11 } } },
        { ...f.choice, shape: { ...f.first, rendered: f.second.rendered } },
        { ...f.choice, shape: { ...f.first, layer: { authorUuid, clock: 999 } } },
    ]) expect(() => reviewShapes(f.ink, f.overlay, [choice], options)).toThrow()
    expect(() => reviewShapes(f.ink, f.overlay, [f.choice, f.choice], options)).toThrow()
})

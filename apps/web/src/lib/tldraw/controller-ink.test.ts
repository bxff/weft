import { expect, test } from 'bun:test'
import { Pen, PenColor, RmDocument, crdtId } from '@weft/rm-format'
import { RM_SCALE } from '@weft/rm-ink'
import { OfflineSession, itemRefKey } from '@weft/sync-engine'
import { StudioController } from './controller'

test('erase uses the changed bindings and takes Undo ink only from the current live page', () => {
    const authorUuid = 'b34189f7-235e-4511-bfd4-5233274e7f79'
    const doc = RmDocument.empty(authorUuid)
    const stroke = (y: number) => {
        const block = doc.appendLine({
            kind: 'line', tool: Pen.FINELINER_2, color: PenColor.BLACK, thicknessScale: 1,
            startingLength: 0, timestamp: crdtId(0, 0), moveId: null,
            points: [3, 17].map(x => ({ x, y, pressure: 150, width: 40, speed: 0, direction: 0 })),
        }, { authorUuid })
        const item = { authorUuid, clock: block.itemId.part2 }
        return { block, item, key: itemRefKey(item), id: 'shape:' + y }
    }
    const a = stroke(10), dead = stroke(20), detached = stroke(30), b = stroke(40)
    // A peer already removed one stroke. Neither stale display samples nor
    // the order of DOM events may decide which ink survives for Undo.
    const previous = dead.block.line!
    expect(doc.tombstone(dead.block.itemId)).toBe(true)
    const marks = [b, dead, detached, a]
    let reads = 0
    const controller = Object.assign(Object.create(StudioController.prototype), {
        session: { get document() { reads++; return doc } },
        inkShapes: new Map(marks.map(m => [m.key, m.id])),
        inkLineSources: new Map(marks.map(m => [m.key, previous])),
        inkShapeOff: new Map(), inkImageSources: new Map(), erased: new Map(),
        detachedShapes: new Set([detached.id]), detachedInk: new Set([b.id]),
    })
    const changes = new Map([['shape:browser', { kind: 'delete' }], [detached.id, { kind: 'delete' }]])
    const ops: unknown[] = []
    expect(controller.eraseNative(changes, ops)).toBe(false)
    expect(reads).toBe(0)
    expect(ops).toEqual([])
    for (const mark of marks) changes.set(mark.id, { kind: 'delete' })
    expect(controller.eraseNative(changes, ops)).toBe(true)
    expect(ops).toEqual([a, b].map(({ item }) => ({ type: 'remove-ink', items: [item] })))
    expect([...controller.erased.keys()]).toEqual([a.id, b.id])
    for (const mark of [a, b]) {
        expect(controller.erased.get(mark.id).placement.source).toBe(mark.block.line)
        expect(controller.inkShapes.has(mark.key)).toBe(false)
    }
    expect([...controller.inkShapes.keys()]).toEqual([dead.key, detached.key])
})

test('an interleaved shape rules out retained ink before placement and hiding or reordering it restores the scene', () => {
    const authorUuid = 'c8050a7c-0000-4000-a000-000000000001'
    const doc = RmDocument.empty(authorUuid)
    const stroke = (y: number) => {
        const row = doc.appendLine({
            kind: 'line', color: PenColor.BLACK, tool: Pen.FINELINER_2, thicknessScale: 1, startingLength: 0,
            timestamp: crdtId(0, 0), moveId: null,
            points: [0, 15].map(x => ({ x, y, speed: 0, direction: 0, width: 40, pressure: 150 })),
        }, { authorUuid })
        const key = itemRefKey({ authorUuid, clock: row.itemId.part2 })
        const shape = {
            id: 'shape:' + y, type: 'draw', parentId: 'page:one', opacity: 1, rotation: 0, x: 0, y: y * RM_SCALE,
            props: { scale: 1, scaleX: 1, scaleY: 1 }, meta: { rmBrush: 'fineliner' },
        }
        return { key, shape, line: row.line! }
    }
    const a = stroke(80), b = stroke(120)
    const gap = { id: 'shape:gap', type: 'geo', opacity: 1, meta: {} }
    let shapes = [a.shape, gap, b.shape]
    const hidden = new Set<string>()
    const session = new OfflineSession({
        revision: '1', authorUuid, doc, overlay: { shapes: [] }, async commit() { throw Error('Unexpected save') },
    }, () => {})
    const controller = Object.assign(Object.create(StudioController.prototype), {
        session, editor: { getCurrentPageShapesSorted: () => shapes },
        isLayerHidden: (id: string) => hidden.has(id),
        inkShapes: new Map([a, b].map(s => [s.key, s.shape.id])),
        inkLineSources: new Map([a, b].map(s => [s.key, s.line])),
        nativePaintBounds: new WeakMap(),
    })
    const points = a.line.points
    let reads = 0
    Object.defineProperty(a.line, 'points', { get() { reads++; return points } })
    expect(controller.paperProInkScene()).toBeUndefined()
    const rejectedReads = reads
    hidden.add(gap.id)
    const visible = controller.paperProInkScene()
    expect(visible?.strokes).toHaveLength(2)
    expect(visible.strokes[0].line).toBe(a.line)
    expect(visible.strokes[1].line).toBe(b.line)
    expect(reads).toBeGreaterThan(0)
    hidden.clear()
    expect(controller.paperProInkScene()).toBeUndefined()

    // A drag while normal SDK painting is active must appear in the next retained scene.
    shapes = [b.shape, { ...a.shape, x: 12 * RM_SCALE }, gap]
    const reordered = controller.paperProInkScene()
    expect(reordered?.strokes).toHaveLength(2)
    expect(reordered.strokes[0].source).toBe(b.line)
    expect(reordered.strokes[1].source).toBe(a.line)
    expect(reordered.strokes[1].line.points[0].x).toBeCloseTo(12, 4)
    expect(points[0]!.x).toBe(0)
    expect(rejectedReads).toBe(0)
})

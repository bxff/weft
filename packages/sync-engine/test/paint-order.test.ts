import { PaintEdit } from '../src/paint-order'
import { expect, test } from 'bun:test'
import { RmDocument, PenColor, crdtIdKey, type CrdtId } from '@weft/rm-format'
import { polylineToPoints } from '@weft/rm-ink/pure'
import { applyOps, layerIdToRef, type LocalOp } from '../src/apply-ops'
import { RefResolver } from '../src/refs'
import { itemRefKey, type ItemRef, type OverlayDocument } from '../src/types'
import { auditOverlay } from './audit-overlay'

const authorUuid = 'dcba0001-0000-4000-a000-000000000001'
const peer = 'dcba0002-0000-4000-a000-000000000002'
const version = (ts: number) => ({ actor: authorUuid, ts })
const shapeId = (name: string) => 'shape:' + name
function draw(name: string, browserIndex: string, ts = 1, parts = ['whole']): Extract<LocalOp, { type: 'upsert-shape' }> {
    return {
        type: 'upsert-shape',
        shape: {
            shapeId: shapeId(name), kind: 'geo', x: 0, y: 0, rotation: 0, coordinateSpace: 'page',
            props: { color: name }, browserIndex, renderRevision: name + ts, version: version(ts),
        },
        parts: parts.map((partKey, i) => ({
            partKey, strokes: [{
                points: polylineToPoints([{ x: 40, y: 10 * i }, { x: 50, y: 20 }], { width: 4 }),
                color: name,
            }],
        })),
    }
}

const order = (name: string, index: string, ts: number) => ({
    type: 'set-browser-index' as const, shapeId: shapeId(name), index, version: version(ts),
})

function fixture() {
    let doc = RmDocument.empty(authorUuid)
    let overlay: OverlayDocument = { shapes: [] }
    const apply = (...ops: LocalOp[]) => {
        const result = applyOps(doc, overlay, ops, { authorUuid })
        expect(auditOverlay(doc, overlay)).toEqual([])
        return result
    }
    const view = () => {
        doc = RmDocument.parse(doc.serialize())
        overlay = JSON.parse(JSON.stringify(overlay))
        expect(auditOverlay(doc, overlay)).toEqual([])
        const refs = new RefResolver(doc)
        const owner = new Map<string, string>()
        for (const shape of overlay.shapes) for (const part of shape.rendered) for (const ref of part.items) {
            const key = itemRefKey(ref)
            expect(owner.has(key)).toBe(false)
            owner.set(key, shape.shapeId.slice(6) + (part.partKey === 'whole' ? '' : '/' + part.partKey))
        }
        return [...doc.tree().walk()].flatMap(([id, mark]) =>
            mark.kind === 'line' ? [owner.get(itemRefKey(refs.toRef(id)!)) ?? 'pen'] : [])
    }
    const items = (name: string) => overlay.shapes.find(s => s.shapeId === shapeId(name))!.rendered.flatMap(p => p.items)
    const line = (item: ItemRef) => doc.findLineItem(new RefResolver(doc).toId(item)!)!
    const pen = () => {
        const sample = doc.blocks.find(b => b.type === 'sceneLineItem')!
        const block = doc.appendLine({ ...sample.line!, color: PenColor.GRAY }, { authorUuid: peer })
        return new RefResolver(doc).toRef(block.itemId)!
    }
    return { get doc() { return doc }, get overlay() { return overlay }, apply, view, items, line, pen }
}

test('insert between blue and red, reorder, undo, redo and reopen retain unaffected native records', () => {
    const f = fixture()
    f.apply(draw('blue', 'a1'), draw('red', 'a2'))
    const blue = structuredClone(f.items('blue')[0]!)
    const red = structuredClone(f.line(f.items('red')[0]!))
    f.apply(draw('green', 'a1V'))
    expect(f.view()).toEqual(['blue', 'green', 'red'])
    const green = structuredClone(f.line(f.items('green')[0]!))
    expect(green.leftId).toEqual(f.line(blue).itemId)
    expect(green.rightId).toEqual(red.itemId)
    f.apply(order('blue', 'a3', 2))
    expect(f.view()).toEqual(['green', 'red', 'blue'])
    expect(f.line(blue).deletedLength).toBe(1)
    expect(f.line(f.items('blue')[0]!).line!.moveId).toEqual(f.line(blue).itemId)
    const moved = f.doc.serialize()
    f.apply(order('blue', 'a3', 2), order('blue', 'a4', 3))
    expect(f.doc.serialize()).toEqual(moved)
    for (const [ts, index, expected] of [
        [4, 'a1', ['blue', 'green', 'red']], [5, 'a3', ['green', 'red', 'blue']],
        [6, 'a1Z', ['green', 'blue', 'red']], [7, 'a0', ['blue', 'green', 'red']],
    ] as const) {
        f.apply(order('blue', index, ts))
        expect(f.view()).toEqual([...expected])
        expect(f.line(f.items('blue')[0]!).line!.moveId).toEqual(f.line(blue).itemId)
        expect(f.line(f.items('green')[0]!)).toEqual(green)
        expect(f.line(f.items('red')[0]!)).toEqual(red)
    }
})

test('moving several unindexed script shapes together preserves native order across reopen', () => {
    const f = fixture()
    const unindexed = (name: string, ts: number) => {
        const op = draw(name, 'a1', ts)
        delete op.shape.browserIndex
        op.shape.x = ts * 10
        for (const part of op.parts) for (const stroke of part.strokes) for (const p of stroke.points) p.x += ts * 10
        return op
    }
    f.apply(unindexed('red', 1), unindexed('blue', 1))
    const pen = f.pen()
    const untouched = structuredClone(f.line(pen))
    f.apply(unindexed('green', 1), unindexed('black', 1))
    const before = ['red', 'blue', 'pen', 'green', 'black']
    expect(f.view()).toEqual(before)
    f.apply(unindexed('black', 2), unindexed('green', 2), unindexed('blue', 2), unindexed('red', 2))
    expect(f.view()).toEqual(before)
    expect(f.line(pen)).toEqual(untouched)
})

test('mixed peers, file normalization, layer visibility and detached ink leave pen marks in place', () => {
    const f = fixture()
    f.apply(draw('blue', 'a1'))
    const pen = f.pen()
    const untouched = structuredClone(f.line(pen))
    f.apply(draw('red', 'a3'))
    f.doc.normalizeLayout()
    const layer = layerIdToRef(f.doc, f.doc.createLayer('Upper', { authorUuid: peer }))
    f.apply({ ...draw('black', 'a0'), layer }, { type: 'set-layer-visible', layer, visible: false })
    f.apply({ ...draw('green', 'a2'), paint: { before: pen, rank: 1 } })
    expect(f.view()).toEqual(['blue', 'green', 'pen', 'red', 'black'])
    f.apply({ ...order('red', 'a0', 2), paint: { before: f.items('blue')[0]!, rank: 0 } })
    expect(f.view()).toEqual(['red', 'blue', 'green', 'pen', 'black'])
    f.apply({ ...order('blue', 'a8', 3), paint: { before: null, rank: 99 } })
    expect(f.view()).toEqual(['red', 'green', 'pen', 'blue', 'black'])
    const dark = f.overlay.shapes.find(s => s.shapeId === shapeId('black'))!
    dark.state = 'detached'
    const before = f.doc.serialize()
    f.apply(order('black', 'a9', 5))
    expect(f.doc.serialize()).toEqual(before)
    expect(f.line(pen)).toEqual(untouched)
    expect(f.doc.layers()[1]!.visible).toBe(false)
})

for (const recreated of [false, true]) test('a later arrow edit forgets a prior native endpoint, recreated='+recreated, () => {
    const f = fixture()
    f.apply(draw('blue', 'a1'))
    const item = f.pen()
    const arrow = (ts: number) => {
        const op = draw('black', 'a2', ts)
        op.shape.kind = 'arrow'
        op.shape.propsVersion = version(ts)
        return op
    }
    const first = arrow(1)
    first.inkTargets = [{ shapeId: 'shape:pen', item }]
    const next = arrow(3)
    next.parts[0]!.strokes[0]!.points[0]!.x++
    const remove: LocalOp = { type: 'remove-shape', shapeId: next.shape.shapeId, version: version(2) }
    f.apply(first, ...(recreated ? [remove] : []), next)
    expect(f.view()).toEqual(['blue', 'pen', 'black'])
    const latest = f.overlay.shapes.find(shape => shape.kind === 'arrow')!
    expect(latest.version).toEqual(version(3))
    expect(latest.inkTargets ?? []).toEqual([])
})

test('an order-only legacy upsert cannot erase a pending native endpoint', () => {
    const f = fixture()
    f.apply(draw('blue', 'a1'))
    const item = f.pen()
    const first = draw('black', 'a2')
    first.shape.kind = 'arrow'
    first.inkTargets = [{ shapeId: 'shape:pen', item }]
    const reorder = draw('black', 'a3', 2)
    reorder.shape.kind = 'arrow'
    reorder.shape.renderRevision = first.shape.renderRevision
    f.apply(first, reorder)
    const latest = f.overlay.shapes.find(shape => shape.kind === 'arrow')!
    expect(latest.version).toEqual(version(1))
    expect(latest.browserIndex).toBe('a3')
    expect(latest.inkTargets).toEqual(first.inkTargets)
})

test('replacing an arrow with the same geometry removes an explicitly cleared endpoint', () => {
    const f = fixture()
    f.apply(draw('blue', 'a1'))
    const item = f.pen()
    const first = draw('black', 'a2')
    first.shape.kind = 'arrow'
    first.inkTargets = [{ shapeId: 'shape:pen', item }]
    const next = draw('black', 'a2', 2)
    next.shape.kind = 'arrow'
    next.shape.propsVersion = version(2)
    next.shape.renderRevision = first.shape.renderRevision
    next.shape.props = { color: 'black', weftArrowLinks: [] }
    f.apply(first, next)
    const latest = f.overlay.shapes.find(shape => shape.kind === 'arrow')!
    expect(latest.version).toEqual(version(2))
    expect(latest.inkTargets ?? []).toEqual([])
})

test('a recreated group without native members must not reclaim the old group’s pen', () => {
    const f = fixture()
    f.apply(draw('blue', 'a1'))
    const item = f.pen()
    const first = draw('group', 'a2', 1, [])
    first.shape.kind = 'group'
    first.inkChildren = [{ shapeId: 'shape:pen', index: 'a1', item }]
    const next = draw('group', 'a2', 3, [])
    next.shape.kind = 'group'
    f.apply(first, { type: 'remove-shape', shapeId: next.shape.shapeId, version: version(2) }, next)
    expect(f.view()).toEqual(['blue', 'pen'])
    const latest = f.overlay.shapes.find(shape => shape.kind === 'group')!
    expect(latest.inkChildren ?? []).toEqual([])
})

test('a partial re-projection stays below other objects and preserves its live prefix', () => {
    const f = fixture()
    const parts = ['fill:0', 'contour:0', 'label:glyph:0']
    const expected = ['blue/fill:0', 'blue/contour:0', 'blue/label:glyph:0', 'pen', 'red']
    f.apply(draw('blue', 'a1', 1, parts))
    f.pen()
    f.apply(draw('red', 'a3'))
    const fill = f.items('blue')[0]!
    const prior = f.items('blue')[2]!
    const changed = draw('blue', 'a1', 2, parts)
    changed.parts[2]!.strokes[0]!.color = 'red'
    f.apply(changed)
    expect(f.view()).toEqual(expected)
    expect(f.items('blue')[0]).toEqual(fill)
    expect(f.line(prior).deletedLength).toBe(1)
    f.apply(order('blue', 'a5', 3))
    expect(f.view()).toEqual(['pen', 'red', ...expected.slice(0, 3)])
    f.apply(order('blue', 'a0', 4))
    expect(f.view()).toEqual(['pen', ...expected.slice(0, 3), 'red'])
})

test('reverse allocation and equal fractional keys use shape ID, never a future neighbor', () => {
    const f = fixture()
    f.apply(draw('red', 'a4'), draw('green', 'a1'), draw('blue', 'a1'), draw('black', 'a0'))
    expect(f.view()).toEqual(['black', 'blue', 'green', 'red'])
    const ids = new Set<string>(['0:0'])
    const lines = f.doc.blocks.filter(b => b.type === 'sceneLineItem').sort((a, b) => a.itemId.part2 - b.itemId.part2)
    for (const line of lines) {
        for (const neighbor of [line.leftId, line.rightId] as CrdtId[]) expect(ids.has(crdtIdKey(neighbor))).toBe(true)
        ids.add(crdtIdKey(line.itemId))
    }
    f.apply(order('black', 'a9', 2), order('red', 'a0', 2))
    expect(f.view()).toEqual(['red', 'blue', 'green', 'black'])
})

test('local grouped children order by ancestor slots and sibling index', () => {
    const f = fixture()
    const group = draw('group', 'a2', 1, [])
    group.shape.kind = 'group'
    const child = (name: string, index: string) => {
        const op = draw(name, index)
        op.shape.parentId = group.shape.shapeId
        return op
    }
    f.apply(draw('blue', 'a1'), draw('red', 'a3'), group, child('green', 'a0'), child('black', 'a9'))
    expect(f.view()).toEqual(['blue', 'green', 'black', 'red'])
    f.apply(order('black', 'Zz', 2))
    expect(f.view()).toEqual(['blue', 'black', 'green', 'red'])
    f.apply(order('group', 'a0', 3))
    expect(f.view()).toEqual(['black', 'green', 'blue', 'red'])
})

test('a group reorder and layer change use the final shape and preserve metadata and loose ink', () => {
    const f = fixture()
    const group = draw('group', 'a2', 1, [])
    group.shape.kind = 'group'
    const green = draw('green', 'a0')
    green.shape.parentId = group.shape.shapeId
    f.apply(draw('blue', 'a1'), group, green, draw('red', 'a3'))
    const pen = f.pen()
    const copy = structuredClone(f.line(pen))
    const earlier = f.items('red')[0]!
    const layer = layerIdToRef(f.doc, f.doc.createLayer('Upper', { authorUuid: peer }))
    f.apply(
        order('group', 'a0', 2),
        { ...draw('red', 'a3', 2), layer },
        { type: 'set-opacity', shapeId: shapeId('red'), opacity: 0.5, version: version(3) },
        { ...order('group', 'a9', 3), from: 'a2' },
        { ...order('blue', 'a6', 3), from: 'stale' },
    )
    expect(f.view()).toEqual(['green', 'blue', 'pen', 'red'])
    const red = f.overlay.shapes.find(shape => shape.shapeId === shapeId('red'))!
    expect(red.opacity).toBe(0.5)
    expect(red.layer).toEqual(layer)
    expect(f.line(earlier).deletedLength).toBe(1)
    expect(f.line(pen)).toEqual(copy)
})

test('a stale order supplied during a newer redraw cannot override the accepted native slot', () => {
    const f = fixture()
    f.apply(draw('blue', 'a1'), draw('red', 'a2'))
    f.apply(order('red', 'a9', 25))
    const changed = draw('red', 'a0', 5)
    changed.shape.browserIndexVersion = version(3)
    changed.paint = { rank: 0, before: f.items('blue')[0]! }
    changed.parts[0]!.strokes[0]!.points[0]!.x++
    f.apply(changed)
    expect(f.view()).toEqual(['blue', 'red'])
    expect(f.overlay.shapes.find(s => s.shapeId === shapeId('red'))!.browserIndex).toBe('a9')
})

test('a native reorder in the same batch can use ink the user just detached', () => {
    const f = fixture()
    f.apply(draw('blue', 'a1'), draw('red', 'a2'))
    const item = f.items('blue')[0]!
    const link = f.overlay.shapes.find(shape => shape.shapeId === shapeId('blue'))!
    link.state = 'detached'
    f.apply(
        { type: 'release-shape', shapeId: link.shapeId, expectedDetached: structuredClone(link), version: version(2) },
        { type: 'set-ink-index', item, paint: { before: null, rank: 1 } },
    )
    expect(f.view()).toEqual(['red', 'pen'])
})

test('explicit fresh draw tail shortcut is byte identical to general placement', () => {
    const prototype = PaintEdit.prototype as unknown as { appendedBatch: (...a: unknown[]) => boolean }
    const shortcut = prototype.appendedBatch
    let accepted = 0
    for (const mode of ['tail', 'reverse', 'between', 'two-parts', 'other-layer', 'existing', 'group'] as const) {
        const run = (fast: boolean) => {
            prototype.appendedBatch = function (...args) {
                const yes = fast && shortcut.apply(this, args)
                if (yes) accepted++
                return yes
            }
            try {
                const f = fixture()
                f.apply(draw('blue', 'a1'))
                const pen = f.pen()
                const previous = f.doc.serialize()
                const op = (name: string, index: string, rank: number) => {
                    const result = draw(name, index)
                    result.shape.kind = 'draw-native'
                    result.paint = { before: null, rank }
                    return result
                }
                const a = op('red', 'a2', 1), b = op('green', 'a3', 2)
                if (mode === 'reverse') [a.paint!.rank, b.paint!.rank] = [2,1]
                if (mode === 'between') a.paint!.before = pen
                if (mode === 'two-parts') a.parts.push(...draw('red','a2',1,['second']).parts)
                if (mode === 'other-layer') b.layer = layerIdToRef(f.doc, f.doc.createLayer('Upper', { authorUuid }))
                if (mode === 'existing') { a.shape.shapeId = shapeId('blue'); a.shape.version = version(2) }
                if (mode === 'group') a.shape.parentId = 'shape:group'
                f.apply(a,b)
                const bytes = f.doc.serialize()
                const overlay = JSON.stringify(f.overlay)
                const order = f.view()
                expect(previous.byteLength).toBeGreaterThan(0)
                return { bytes, overlay, order }
            } finally { prototype.appendedBatch = shortcut }
        }
        const before = accepted
        expect(run(true)).toEqual(run(false))
        expect(accepted - before).toBe(mode === 'tail' ? 1 : 0)
    }
})


test('only the proved fresh root draw batch exposes untouched prior row identities', () => {
    for (const mode of ['tail', 'existing', 'mixed', 'between', 'duplicate', 'tombstone', 'group'] as const) {
        const f = fixture()
        const first = draw('blue', 'a1')
        first.shape.kind = 'draw-native'
        f.apply(first)
        const before = f.overlay.shapes.slice()
        const snapshot = JSON.stringify(before)
        const op = (name: string, index: string, rank: number) => {
            const result = draw(name, index)
            result.shape.kind = 'draw-native'
            result.paint = { before: null, rank }
            return result
        }
        const a = op('red', 'a2', 1), b = op('green', 'a3', 2)
        let ops: LocalOp[] = [a, b]
        if (mode === 'existing') { a.shape.shapeId = first.shape.shapeId; a.shape.version = version(2) }
        if (mode === 'mixed') ops = [a, { type: 'set-opacity', shapeId: first.shape.shapeId, opacity: 0.5, version: version(2) }]
        if (mode === 'between') a.paint!.before = f.items('blue')[0]!
        if (mode === 'duplicate') b.shape.shapeId = a.shape.shapeId
        if (mode === 'tombstone') f.overlay.tombstones = { gone: version(1) }
        if (mode === 'group') a.shape.parentId = 'shape:group'
        let observed: readonly import('../src/types').OverlayShape[] | undefined
        applyOps(f.doc, f.overlay, ops, { authorUuid, freshDrawAppend: rows => { observed = rows } })
        expect(!!observed).toBe(mode === 'tail')
        if (observed) {
            expect(observed[0]).toBe(before[0])
            expect(f.overlay.shapes[0]).toBe(before[0])
            expect(JSON.stringify(observed)).toBe(snapshot)
        }
    }
})

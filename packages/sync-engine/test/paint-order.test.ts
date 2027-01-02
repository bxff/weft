import { expect, spyOn, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
    CrdtSequence, RmDocument, PenColor, crdtId, crdtIdEquals, crdtIdKey, createRootText,
    tombstoneItem, writeBlocks, type CrdtId,
} from '@weft/rm-format'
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
    expect(latest.inkTargets).toEqual([{ shapeId: 'shape:pen', item }])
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

test('an insertion before nested Mako ink keeps the full-tree gap without merging unrelated strokes', () => {
    const doc = RmDocument.parse(readFileSync(join(import.meta.dir, '../../../fixtures/mako-p1.rm')))
    doc.resolveAuthor(authorUuid)
    const before = doc.serialize()
    const parent = doc.defaultLayerId()!
    // A loose pen inside an anchored group. It is a valid paint target even
    // though the edit itself belongs to the outer layer.
    const anchor = doc.findLineItem(crdtId(1, 317))!
    const children = doc.tree().get(parent)!.children.entries()
    const at = children.findIndex(([, child]) => child.kind === 'group' && crdtIdEquals(child.nodeId, anchor.parentId))
    expect(at).toBeGreaterThan(0)
    const gap = doc.originsAt(parent, at)
    const overlay: OverlayDocument = { shapes: [] }
    const op = draw('green', 'a1', 1, Array.from({ length: 22 }, (_, i) => 'part' + i))
    const beforeRef = new RefResolver(doc).toRef(anchor.itemId)!
    op.paint = { before: { ...beforeRef, authorUuid: beforeRef.authorUuid.toUpperCase() }, rank: 0 }
    const merges = spyOn(CrdtSequence.prototype, 'merge')
    const resolved = spyOn(RefResolver.prototype, 'toRef')
    try {
        applyOps(doc, overlay, [op], { authorUuid })
        const seen = new Set(merges.mock.calls.map(([item]) => crdtIdKey(item.itemId)))
        expect(seen.has(crdtIdKey(gap.rightId))).toBeTrue()
        expect(seen.has(crdtIdKey(anchor.itemId))).toBeFalse()
        const nested = doc.blocks.filter(b => b.type === 'sceneLineItem').filter(b => !crdtIdEquals(b.parentId, parent))
        expect(nested.length).toBeGreaterThan(10000)
        expect(nested.every(b => seen.has(crdtIdKey(b.itemId)) === !!b.line?.moveId)).toBeTrue()
        const requested = new Set(resolved.mock.calls.map(([id]) => crdtIdKey(id)))
        expect(nested.some(b => !crdtIdEquals(b.itemId, anchor.itemId) && requested.has(crdtIdKey(b.itemId)))).toBeFalse()
    } finally {
        resolved.mockRestore()
        merges.mockRestore()
    }
    const reopened = RmDocument.parse(doc.serialize())
    const refs = new RefResolver(reopened)
    const ids = overlay.shapes[0]!.rendered.flatMap(part => part.items.map(ref => refs.toId(ref)!))
    expect(ids).toHaveLength(22)
    expect(reopened.findLineItem(ids[0]!)!.leftId).toEqual(gap.leftId)
    expect(reopened.findLineItem(ids.at(-1)!)!.rightId).toEqual(gap.rightId)
    const expected = children.map(([id]) => id)
    expected.splice(at, 0, ...ids)
    expect(reopened.tree().get(parent)!.children.entries().map(([id]) => id)).toEqual(expected)
    const fresh = new Set(ids.map(crdtIdKey))
    expect(writeBlocks(reopened.blocks.filter(b => !('itemId' in b) || !fresh.has(crdtIdKey(b.itemId))))).toEqual(before)
})

test('a native slot cannot substitute for a missing, ambiguous or erased paint target', () => {
    for (const kind of ['unknown', 'duplicate', 'blank', 'erased']) {
        const f = fixture()
        f.apply(draw('blue', 'a1'))
        const ref = f.items('blue')[0]!
        const row = f.line(ref)
        const table = f.doc.blocks.find(b => b.type === 'authorIds')!.authors
        if (kind === 'unknown') ref.authorUuid = peer
        if (kind === 'duplicate') table.set(7, authorUuid.toUpperCase())
        if (kind === 'blank') {
            table.set(row.itemId.part1, '')
            ref.authorUuid = ''
        }
        if (kind === 'erased') f.doc.blocks.push({ ...row, line: null, deletedLength: 1 })
        expect(() => applyOps(f.doc, f.overlay, [order('blue', 'a2', 2)], { authorUuid })).toThrow('Missing projected stroke')
    }
})

test('a reserved fresh projection scans the clock once and matches ordinary allocation', () => {
    const f = fixture()
    f.apply(draw('blue', 'a1'))
    const doc = RmDocument.parse(f.doc.serialize())
    const overlay = structuredClone(f.overlay)
    const op = draw('green', 'a2', 1, ['a', 'b'])
    op.paint = { before: null, rank: 0 }
    const opts = { authorUuid: peer, plannedAuthor: authorUuid, clockFloor: 900 }
    applyOps(doc, overlay, [op, { type: 'set-opacity', shapeId: 'absent', opacity: 1, version: version(1) }], opts)
    const clocks = spyOn(f.doc, 'maxClock')
    try {
        applyOps(f.doc, f.overlay, [op], opts)
        expect(clocks).toHaveBeenCalledTimes(1)
    } finally {
        clocks.mockRestore()
    }
    expect(f.doc.serialize()).toEqual(doc.serialize())
    expect(f.overlay).toEqual(overlay)
    expect(f.items('green')).toEqual([901, 902].map(clock => ({ authorUuid: peer, clock })))
})

test('only an arrow bound across a gap inside the same native group takes its far edge', () => {
    const doc = RmDocument.parse(readFileSync(join(import.meta.dir, '../../../fixtures/mako-p1.rm')))
    const refs = new RefResolver(doc)
    const ref = (clock: number) => refs.toRef(crdtId(1, clock))!
    const before = ref(19586)
    const arrow = (color: string, rank: number, above?: ItemRef) => {
        const op = draw(color, 'a' + rank)
        op.shape.kind = 'arrow'
        op.paint = { before, rank, ...(above && { above }) }
        if (above) op.inkTargets = [{ shapeId: shapeId('pen-' + above.clock), item: above }]
        return op
    }
    const overlay: OverlayDocument = { shapes: [] }
    applyOps(doc, overlay, [
        arrow('black', 0), arrow('blue', 1, ref(317)),
        { ...draw('green', 'a2'), paint: { before, rank: 2 } },
        arrow('red', 3, ref(19585)),
    ], { authorUuid })
    const around = () => {
        const rows = RmDocument.parse(doc.serialize()).tree().get(crdtId(0, 11))!.children.entries()
        const names = new Map(overlay.shapes.map(s => [s.rendered[0]!.items[0]!.clock, s.shapeId.slice(6)]))
        const start = rows.findIndex(([id]) => id.part2 === 19263)
        return rows.slice(start, start + 7).map(([id]) => names.get(id.part2) ?? id.part2)
    }
    expect(around()).toEqual([19263, 'black', 'blue', 'green', 19326, 'red', 20029])
    // Retaining the binding alone cannot convert an explicit reorder into
    // another request to stay above that target.
    applyOps(doc, overlay, [{ ...order('red', 'Zz', 2), paint: { before, rank: 0 } }], { authorUuid })
    expect(around()).toEqual([19263, 'black', 'blue', 'green', 'red', 19326, 20029])
})

for (const placement of ['newer before red', 'newer after red', 'reversed records', 'erased newer link']) {
    test('a bound arrow and ordinary insertion straddle the visible group link, ' + placement, () => {
        const f = fixture()
        f.apply(draw('blue', 'a1'), draw('red', 'a2'))
        const blue = f.line(f.items('blue')[0]!), red = f.line(f.items('red')[0]!)
        const child = f.doc.createLayer('Nested', { authorUuid })
        const edge = f.doc.blocks.find(b => b.type === 'sceneGroupItem' && b.nodeId && crdtIdEquals(b.nodeId, child))
        const tree = f.doc.blocks.find(b => b.type === 'sceneTree' && crdtIdEquals(b.treeId, child))
        if (edge?.type !== 'sceneGroupItem' || tree?.type !== 'sceneTree') throw Error('Missing group')
        tree.parentId = edge.parentId = blue.parentId
        const newer = { ...edge, itemId: f.doc.nextId(authorUuid) }
        // Two memberships of the same child straddle an unrelated opaque shape.
        // The higher live stamp wins regardless of either link's physical offset.
        const after = placement === 'newer after red'
        const near = after ? edge : newer, far = after ? newer : edge
        near.leftId = blue.itemId
        near.rightId = far.leftId = red.itemId
        far.rightId = crdtId(0, 0)
        const first = placement.startsWith('newer')
        f.doc.blocks.splice(f.doc.blocks.indexOf(edge) + (first ? 0 : 1), 0, newer)
        if (placement === 'erased newer link') f.doc.blocks.push({ ...newer, nodeId: null, deletedLength: 1 })
        const pen = () => f.doc.appendLine(blue.line!, { authorUuid, parentId: child }).itemId
        const target = pen(), next = pen()
        const farWins = after || placement === 'erased newer link'
        expect(f.view()).toEqual(farWins ? ['blue', 'red', 'pen', 'pen'] : ['blue', 'pen', 'pen', 'red'])
        const refs = new RefResolver(f.doc)
        const above = refs.toRef(target)!, before = refs.toRef(next)!
        const arrow = draw('green', farWins ? 'a4' : 'a1W')
        arrow.shape.kind = 'arrow'
        arrow.paint = { above, before, rank: 1 }
        arrow.inkTargets = [{ shapeId: shapeId('target'), item: above }]
        f.apply({ ...draw('black', farWins ? 'a3' : 'a1V'), paint: { before, rank: 0 } }, arrow)
        const group = ['black', 'pen', 'pen', 'green']
        expect(f.view()).toEqual(farWins ? ['blue', 'red', ...group] : ['blue', ...group, 'red'])
        expect(f.overlay.shapes.find(s => s.kind === 'arrow')!.inkTargets).toEqual(arrow.inkTargets)
    })
}

test('a compact erase of a competing move remains an anchor across a two-layer edit', () => {
    const f = fixture()
    f.apply(draw('blue', 'a1'))
    const origin = f.line(f.pen())
    const upper = f.doc.createLayer('Upper', { authorUuid: peer })
    const moved = { ...origin.line!, moveId: origin.itemId }
    tombstoneItem(origin)
    f.doc.appendLine(moved, { authorUuid: peer, parentId: origin.parentId })
    const winner = f.doc.appendLine(moved, { authorUuid, parentId: upper })
    f.doc.blocks.push({ ...winner, line: null, deletedLength: 4 })
    expect(f.view()).toEqual(['blue'])
    f.apply({ ...draw('red', 'a2'), paint: { before: f.items('blue')[0]!, rank: 0 } })
    expect(f.view()).toEqual(['red', 'blue'])
    f.apply(order('red', 'a3', 2), { ...draw('green', 'a4'), layer: layerIdToRef(f.doc, upper) })
    expect(f.view()).toEqual(['blue', 'red', 'green'])
    expect(f.line(f.items('green')[0]!).leftId).toEqual(crdtId(winner.itemId.part1, winner.itemId.part2 + 3))
})

test('ordering a projection still rejects unsupported repeated text fields', () => {
    const f = fixture()
    f.apply(draw('blue', 'a1'))
    createRootText(f.doc)
    f.doc.blocks.push({ ...f.doc.rootTextBlock!, extraData: Uint8Array.of(99) })
    expect(() => f.apply(order('blue', 'a2', 2))).toThrow('Unsupported repeated native text fields')
})

function layeredHistory() {
    const f = fixture()
    f.apply(draw('blue', 'a1'))
    const origin = f.line(f.pen())
    const sample = origin.line!
    tombstoneItem(origin)
    origin.deletedLength = 3
    const upper = f.doc.createLayer('Upper', { authorUuid: peer })
    const previous = f.doc.appendLine(sample, { authorUuid })
    const moved = { ...sample, moveId: origin.itemId }
    const older = f.doc.appendLine(moved, { authorUuid: peer, parentId: upper })
    const winner = f.doc.appendLine(moved, { authorUuid, parentId: upper })
    return { f, previous, upper, older, winner }
}

test('a fresh projection follows its layer frontier without disturbing historical moves in another layer', () => {
    const { f, previous, upper, older, winner } = layeredHistory()
    const before = f.doc.serialize()
    const op = draw('green', 'a2', 2, ['one', 'two'])
    f.apply({ ...op, paint: { before: null, rank: 0 } })
    const [first, last] = f.items('green').map(f.line)
    expect(f.doc.blocks.slice(-5)).toEqual([previous, first, last, older, winner])
    expect(first!.leftId).toEqual(previous.itemId)
    expect(last!.leftId).toEqual(first!.itemId)
    for (const item of [first!, last!]) expect(item.rightId).toEqual(crdtId(0, 0))
    expect(f.view()).toEqual(['blue', 'pen', 'green/one', 'green/two', 'pen'])
    expect(f.doc.appendFrontier(previous.parentId)).toEqual(last!.itemId)
    expect(f.doc.appendFrontier(upper)).toEqual(winner.itemId)
    const ids = [...f.doc.tree().walk()].map(([id]) => crdtIdKey(id))
    expect(ids).toContain(crdtIdKey(winner.itemId))
    expect(ids).not.toContain(crdtIdKey(older.itemId))
    const at = f.doc.blocks.length - 4
    expect(writeBlocks([...f.doc.blocks.slice(0, at), ...f.doc.blocks.slice(at + 2)])).toEqual(before)
})

function groupedHistory() {
    const { f, previous, upper, winner } = layeredHistory()
    const child = f.doc.createLayer('Nested', { authorUuid: peer })
    const edge = f.doc.blocks.find(b => b.type === 'sceneGroupItem' && b.nodeId && crdtIdEquals(b.nodeId, child))
    const tree = f.doc.blocks.find(b => b.type === 'sceneTree' && crdtIdEquals(b.treeId, child))
    if (edge?.type !== 'sceneGroupItem' || tree?.type !== 'sceneTree') throw Error('Missing group')
    tree.parentId = edge.parentId = upper
    edge.leftId = winner.itemId
    f.doc.blocks.splice(f.doc.blocks.indexOf(edge), 1)
    f.doc.blocks.push(edge, {
        ...edge, nodeId: null, deletedLength: 1, itemId: f.doc.nextId(peer), leftId: edge.itemId,
    })
    f.doc.appendLine(previous.line!, { authorUuid: peer, parentId: child })
    return { f, previous, upper, child, edge }
}

test('fresh ink crosses only other layers’ group records, preserving their full scene and origins', () => {
    const { f, previous, upper, child } = groupedHistory()
    const full = RmDocument.parse(f.doc.serialize()), overlay = structuredClone(f.overlay)
    const op = draw('green', 'a2', 2, ['one', 'two'])
    // Resolve from the index alone to keep the ordinary physical file tail.
    applyOps(full, overlay, [op], { authorUuid })
    f.apply({ ...op, paint: { before: null, rank: 0 } })
    const at = f.doc.blocks.indexOf(previous) + 1
    const added = f.doc.blocks.slice(at, at + 2)
    expect(added).toEqual(f.items('green').map(f.line))
    expect(writeBlocks([...f.doc.blocks.slice(0, at), ...f.doc.blocks.slice(at + 2), ...added])).toEqual(full.serialize())
    expect(f.overlay).toEqual(overlay)
    const reopened = RmDocument.parse(f.doc.serialize())
    const actual = reopened.tree(), expected = full.tree()
    for (const id of [previous.parentId, upper, child]) {
        expect(actual.get(id)!.children.orderedIds()).toEqual(expected.get(id)!.children.orderedIds())
        expect(reopened.appendFrontier(id)).toEqual(full.appendFrontier(id))
    }
    expect([...actual.walk()].map(([id]) => id)).toEqual([...expected.walk()].map(([id]) => id))
})

for (const obstacle of ['version', 'header', 'value', 'missing parent', 'own membership', 'same layer']) {
    test('a group prevents physical relocation with ' + obstacle, () => {
        const { f, previous, edge } = groupedHistory()
        if (obstacle === 'version') edge.version = { min: 1, current: 2 }
        if (obstacle === 'header') edge.headerExtension = Uint8Array.of(8)
        if (obstacle === 'value') edge.extraValueData = Uint8Array.of(8)
        if (obstacle === 'missing parent') edge.parentId = crdtId(1, 999)
        if (obstacle === 'own membership') edge.nodeId = previous.parentId
        if (obstacle === 'same layer') {
            edge.parentId = previous.parentId
            edge.leftId = previous.itemId
        }
        const old = f.doc.blocks.slice()
        f.apply({ ...draw('green', 'a2'), paint: { before: null, rank: 0 } })
        expect(f.doc.blocks).toEqual([...old, f.line(f.items('green')[0]!)])
    })
}

for (const obstacle of ['opaque record', 'extended line', 'future line', 'scene text', 'image', 'moved frontier', 'erased frontier']) {
    test('a fresh projection stays at file end with ' + obstacle, () => {
        const { f, upper, older, previous } = layeredHistory()
        if (obstacle === 'opaque record') f.doc.blocks.push({
            type: 'raw', blockType: 201, version: { min: 0, current: 1 },
            data: Uint8Array.of(44), extraData: new Uint8Array(), parseError: null,
        })
        if (obstacle === 'extended line') older.extraValueData = Uint8Array.of(5)
        if (obstacle === 'future line') older.version.current = 9
        if (obstacle === 'scene text') f.doc.blocks.push({
            ...older, type: 'sceneTombstoneItem', __wireType: 6, version: { min: 0, current: 1 },
            itemId: f.doc.nextId(authorUuid), deletedLength: 1,
        })
        if (obstacle === 'image') f.apply({
            type: 'insert-image', layer: layerIdToRef(f.doc, upper), assetUuid: peer, filename: peer + '.png',
            vertices: [0, 0, 0, 0, 10, 0, 1, 0, 10, 10, 1, 1, 0, 10, 0, 1],
        })
        if (obstacle === 'moved frontier') previous.line!.moveId = older.line!.moveId
        if (obstacle === 'erased frontier') tombstoneItem(previous)
        const old = f.doc.blocks.slice()
        f.apply({ ...draw('green', 'a2'), paint: { before: null, rank: 0 } })
        expect(f.doc.blocks).toEqual([...old, f.line(f.items('green')[0]!)])
    })
}

import { expect, test } from 'bun:test'
import { Schema } from 'effect'
import { crdtId, crdtIdEquals, DataStream, END_MARKER, PenColor, RmDocument, TagType } from '../../../packages/rm-format/src/index'
import { applyOps } from '../../../packages/sync-engine/src/apply-ops'
import { RefResolver } from '../../../packages/sync-engine/src/refs'
import type { OverlayDocument } from '../../../packages/sync-engine/src/types'
import { changes, edits, ops } from '../src/ink'
import { render, scene } from '../src/scene'

const authorUuid = 'aaaaaaaa-1111-2222-3333-444444444444'
const parse = Schema.decodeUnknownSync(ops, { onExcessProperty: 'error' })
const move = (id: string, dx: number, dy = 0) => ({ type: 'move', ids: [id], dx, dy } as const)
const erase = (id: string) => ({ type: 'erase', ids: [id] } as const)
function page(doc: RmDocument, overlay: OverlayDocument = { shapes: [] }) {
    return { doc, overlay, template: undefined, source: undefined }
}

function save(bytes: Uint8Array, operations: typeof ops.Type) {
    const data = page(RmDocument.parse(bytes))
    const batch = edits(scene(data), operations)
    const result = applyOps(data.doc, data.overlay, batch, { authorUuid })
    const saved = data.doc.serialize()
    const read = page(RmDocument.parse(saved))
    return { ...changes(read.doc, batch, result), batch, bytes: saved, view: scene(read), doc: read.doc }
}

function sheet(count = 2) {
    const data = page(RmDocument.empty(authorUuid))
    const layer = scene(data).layers[0]!.id
    const sample = { x: 1, y: 3, width: 65535, speed: 0, direction: 5, pressure: 70 }
    const raw = { type: 'raw', layer, strokes: [{ brush: 'fineliner', color: 'blue', thicknessScale: 2,
        startingLength: 0.25, points: [sample, { ...sample, x: 2, width: 3, pressure: 255 }] }] } as const
    const batch = edits(scene(data), [raw])
    applyOps(data.doc, data.overlay, batch, { authorUuid })
    const first = data.doc.blocks.find(b => b.type === 'sceneLineItem')!
    data.doc.appendLines(Array(count - 1).fill(first.line!), { authorUuid })
    const view = scene(data)
    const id = view.strokes[0]!.id
    return { data, layer, raw, first, id, view }
}

test('one private run matches separate native moves and keeps only the original tombstone', async () => {
    const fixture = await Bun.file(new URL('../../../fixtures/ferrari-poc-append-history.rm', import.meta.url)).bytes()
    const source = RmDocument.parse(fixture)
    const input = scene(page(source))
    const sample = input.strokes.find(s => s.ref?.clock === 47)!
    // The original layer has compact erasures and concurrent gaps. Reuse
    // its real samples on a newly saved, directly linked native layer.
    expect(() => edits(input, [move(sample.id, 1), move(sample.id, 1)])).toThrow()
    const parentId = source.createLayer('Draft', { authorUuid })
    const [, target] = source.appendLines([sample.line, sample.line, sample.line], { authorUuid, parentId })
    const bytes = source.serialize()
    const original = RmDocument.parse(bytes)
    const before = scene(page(original))
    const mark = before.strokes.find(s => s.ref?.clock === target!.itemId.part2)!
    const id = mark.id
    const steps = [move(id, 0.25, -2), move(id, 0.5, 3), move(id, 1, 0.5)]
    expect(() => edits(before, [...steps, move(sample.id, 1)])).toThrow()
    let saved: Uint8Array = bytes, current = id
    for (const step of steps) {
        const next = save(saved, [move(current, step.dx, step.dy)])
        current = next.moved[current]!
        saved = next.bytes
    }
    const separate = RmDocument.parse(saved)
    const combined = save(bytes, steps)
    const direct = save(bytes, [move(id, 1.75, 1.5)])
    expect(combined.batch).toHaveLength(1)
    expect(combined.moved).toEqual(direct.moved)
    expect(combined.bytes).toEqual(direct.bytes)
    expect(combined.doc.blocks).toHaveLength(original.blocks.length + 1)
    expect(separate.blocks).toHaveLength(original.blocks.length + steps.length)
    expect(combined.bytes.length).toBeLessThan(saved.length)
    const line = combined.view.strokes.find(s => s.id === combined.moved[id])!
    const baseline = scene(page(separate)).strokes.find(s => s.id === current)!
    expect(line.line.points).toEqual(baseline.line.points)
    expect(line.line.moveId).toEqual(new RefResolver(original).toId(mark.ref!))
    expect(line.line.timestamp).toEqual(new RefResolver(combined.doc).toId(line.ref!)!)
    expect(combined.view.strokes.map(s => s.id === line.id ? id : s.id)).toEqual(before.strokes.map(s => s.id))
    expect(combined.doc.findLineItem(line.line.moveId!)?.deletedLength).toBe(1)
    expect(save(bytes, [move(id, 1), move(id, -1)]).bytes).toEqual(bytes)
})

test('cancellation keeps the original identity but a final erase must delete it', () => {
    const { data, id, view, first } = sheet()
    const bytes = data.doc.serialize()
    const steps = [move(id, 0.5, -1), move(id, -0.5, 1)]
    const noChange = save(bytes, steps)
    expect(noChange.batch).toEqual([])
    expect(noChange.moved).toEqual({})
    expect(noChange.bytes).toEqual(bytes)
    for (const run of [[steps[0]!, erase(id)], [...steps, erase(id)]]) {
        const deleted = save(bytes, run)
        expect(deleted.batch).toEqual([{ type: 'remove-ink', items: [view.strokes[0]!.ref!] }])
        expect(deleted.bytes).toEqual(save(bytes, [erase(id)]).bytes)
        expect(deleted.moved).toEqual({})
        expect(deleted.doc.findLineItem(first.itemId)).toMatchObject({ deletedLength: 1, line: null })
        expect(deleted.view.strokes).toEqual(view.strokes.slice(1))
    }
})

test('each step must be legal and a single translation must reproduce every Float32 coordinate', () => {
    const { data, id, first, view } = sheet()
    const bad = (steps: typeof ops.Type) => expect(() => edits(view, steps)).toThrow()
    bad([move(id, 0), move(id, 1)])
    bad([move(id, 1), move(id, 0), erase(id)])
    bad([move(id, 100000), move(id, -100000)])
    bad([move(id, 99998), move(id, 1), erase(id)])
    bad([move(id, 1), move(id, Number.NaN)])
    bad([move(id, -100001), move(id, 1)])
    // The second step is in bounds after the first one but invalid on its own.
    bad([move(id, -3), move(id, 100000)])
    // Only the last sample loses a bit. A comparison of the first point
    // or just the net displacement would incorrectly approve these moves.
    first.line!.points[1]!.x = Math.fround(0.1)
    bad([move(id, 1), move(id, -1)])
    bad([move(id, 1), move(id, -0.999)])
    first.line!.points[1]!.x = -0
    const packed = RmDocument.parse(data.doc.serialize())
    const signed = scene(page(packed))
    expect(Object.is(signed.strokes[0]!.line.points[1]!.x, -0)).toBe(true)
    expect(() => edits(signed, [move(id, 1), move(id, -1)])).toThrow()
})

test('a repeated move cannot partially apply beside a visibility change with missing layer metadata', () => {
    const { data, id } = sheet()
    const parent = data.doc.createLayer('Other', { authorUuid })
    const index = data.doc.blocks.findIndex(b => b.type === 'treeNode' && crdtIdEquals(b.nodeId, parent))
    expect(index).toBeGreaterThan(-1)
    const good = data.doc.serialize()
    data.doc.blocks.splice(index, 1)
    const bytes = data.doc.serialize()
    const view = scene(page(RmDocument.parse(bytes)))
    const other = view.layers[1]!
    expect(other.visible).toBe(true)
    expect(view.strokes[0]!.line.points[0]!.x).toBe(1)
    const step = move(id, 1)
    const hide = { type: 'visibility', layer: other.id, visible: false } as const
    expect(() => {
        const saved = save(bytes, [step, step, hide])
        return { x: saved.view.strokes[0]!.line.points[0]!.x, visible: saved.view.layers[1]!.visible }
    }).toThrow()
    for (const end of [step, move(id, -1), erase(id)]) {
        expect(() => edits(view, [hide, step, end])).toThrow()
        expect(() => edits(view, [step, end, hide])).toThrow()
    }
    // A normal mixed edit with distinct targets remains supported.
    const saved = save(good, [step, hide])
    expect(saved.view.strokes[0]!.line.points[0]!.x).toBe(2)
    expect(saved.view.layers[1]!.visible).toBe(false)
})

test('only an entire single-stroke batch may repeat, even when canvas expansion hides a command', () => {
    const { view, id, layer, raw } = sheet()
    const other = view.strokes[1]!.id
    const step = move(id, 1)
    const pair = [step, step]
    const add = { op: 'add', kind: 'box', layer, id: 'a', at: { x: 0, y: 100 }, w: 100, h: 100 }
    const hide = { type: 'visibility', layer, visible: false }
    for (const invalid of [
        [{ ...step, ids: [id, id] }], [step, { ...step, ids: [id, id] }],
        [step, { ...step, ids: [other, id] }], [{ ...step, ids: [id, other] }, step],
        [erase(id), step], [step, erase(id), step], [step, erase(id), erase(id)],
        [step, move(other, 1), step], [step, raw, ...pair], [...pair, raw, ...pair],
        [...pair, raw], [raw, ...pair], [...pair, add], [add, ...pair],
        [...pair, move(other, 1)], [move(other, 1), ...pair], [...pair, erase(other)],
        [...pair, raw, move(other, 2), erase(other)], [step, erase(id), erase(other)],
        [{ type: 'add_layer', name: 'Next' }, ...pair], [...pair, { type: 'add_layer', name: 'Next' }],
        [add, step, { op: 'rename', target: 'a', text: 'Later' }, step],
        [...pair, hide], [hide, step, move(id, -1)], [...pair, { ...raw, layer: 'missing' }],
        [raw, move('$new', 1), move('$new', 1)], [move('1:1', 1), move('1:1', 1)],
        [step, { ...step, ids: [id + '0'] }], [step, { ...step, layer }], Array(33).fill(step),
    ]) expect(() => edits(view, parse(invalid))).toThrow()
    expect(edits(view, [step, raw, erase(other)]).map(op => op.type))
        .toEqual(['transform-ink', 'paste-ink', 'remove-ink'])
})

test('the original move and drawing budgets still apply before folding', () => {
    const { view, id, raw } = sheet(257)
    const other = view.strokes.slice(1).map(s => s.id)
    const step = move(id, 1)
    expect(edits(view, Array(32).fill(step))).toHaveLength(1)
    expect(() => edits(view, Array(33).fill(step))).toThrow('32')
    expect(() => edits(view, [step, { type: 'erase', ids: other }])).toThrow('256')
    expect(edits(view, [step, { type: 'erase', ids: other.slice(1) }])).toHaveLength(2)
    const full = { ...raw, strokes: Array(128).fill(raw.strokes[0]) }
    expect(() => edits(view, [full, step, raw])).toThrow('128')
})

test('no folding on linked, projected, hidden, tagged or ambiguous native items', () => {
    const { data, id, view, first } = sheet()
    const ref = view.strokes[0]!.ref!
    const pair = [move(id, 1), move(id, 2)]
    const reject = () => expect(() => edits(scene(data), pair)).toThrow()
    const record = { shapeId: 'shape:owner', props: {}, state: 'live' as const, x: 0, y: 0,
        rotation: 0, version: { actor: 'a', ts: 1 }, renderRevision: '1', rendered: [] }
    data.overlay.shapes = [{ ...record, kind: 'arrow', inkTargets: [{ shapeId: 'target', item: ref }] }]
    reject()
    data.overlay.shapes = [{ ...record, kind: 'group', inkChildren: [{ shapeId: 'child', item: ref, index: 'a' }] }]
    reject()
    data.overlay.shapes = [{ ...record, kind: 'line', rendered: [{ partKey: 'line', items: [ref], contentHash: '1' }] }]
    reject()
    data.overlay.shapes = []
    first.headerExtension = new Uint8Array([1])
    reject()
    delete first.headerExtension
    first.line!.moveId = crdtId(1, 99)
    reject()
    first.line!.moveId = null
    const linked = data.doc.blocks.filter(b => b.type === 'sceneLineItem')[1]!
    linked.line!.moveId = first.itemId
    reject()
    linked.line!.moveId = null
    const tag = new DataStream()
    tag.writeTag(8, TagType.Byte4)
    tag.writeUint32(0xffaa5500)
    first.line!.color = PenColor.HIGHLIGHT
    first.extraValueData = tag.getBytes()
    expect(edits(scene(data), pair.slice(0, 1))).toHaveLength(1)
    reject()
    first.extraValueData = new Uint8Array()
    first.line!.color = PenColor.BLUE
    data.doc.setLayerVisible(first.parentId, false, { authorUuid })
    reject()
    data.doc.setLayerVisible(first.parentId, true, { authorUuid })
    data.doc.blocks.push({ ...first })
    reject()
})

test('a repeated move requires an unambiguous layer with its own visibility and no anchor', () => {
    const { data, id, first } = sheet()
    const pair = [move(id, 1), move(id, -1)]
    const reject = () => expect(() => edits(scene(data), pair)).toThrow()
    const group = data.doc.blocks.find(b => b.type === 'sceneGroupItem')!
    const layer = data.doc.blocks.filter(b => b.type === 'treeNode').find(b => b.nodeId.part2 === first.parentId.part2)!
    data.doc.blocks.splice(data.doc.blocks.indexOf(layer), 1)
    reject()
    data.doc.blocks.push(layer)
    layer.anchorId = { timestamp: first.itemId, value: crdtId(1, 12) }
    reject()
    layer.anchorId = null
    // A second parent can display this same layer inside a group.
    data.doc.blocks.push({ ...group, parentId: crdtId(1, 85), itemId: crdtId(1, 86) })
    reject()
    data.doc.blocks.pop()
    expect(edits(scene(data), pair)).toEqual([])
    data.doc.blocks.push({ ...group, parentId: crdtId(1, 85), nodeId: crdtId(1, 87), itemId: first.itemId })
    reject()
})

test('a folded move binds the real writer replacement after prior clock reservations', () => {
    const { data, id, view } = sheet(3)
    const [, second, third] = view.strokes
    const steps = [move(id, 1), move(id, 2)]
    const batch = edits(view, steps)
    expect(batch.map(op => op.type)).toEqual(['transform-ink'])
    const preview = RmDocument.parse(data.doc.serialize())
    const assumed = changes(preview, batch, applyOps(preview, { shapes: [] }, batch, { authorUuid }))
    expect(() => edits(view, [...steps, move(assumed.moved[id]!, 1)])).toThrow()
    const result = applyOps(data.doc, data.overlay, batch, { authorUuid, clockFloor: 4000 })
    const saved = RmDocument.parse(data.doc.serialize())
    const actual = changes(saved, batch, result)
    const live = scene(page(saved)).strokes
    expect(actual.moved).not.toEqual(assumed.moved)
    expect(Object.keys(actual.moved)).toEqual([id])
    expect(live.map(s => s.id)).toEqual([actual.moved[id]!, second!.id, third!.id])
    expect(live.map(s => s.line.points[0]!.x)).toEqual([4, 1, 1])
    expect(live.every(s => s.editable)).toBe(true)
})

test('concurrent appends cannot prove stable paint order for a folded move or cancellation', () => {
    const { data, first } = sheet()
    const p = { x: 30, y: 30, width: 80, speed: 0, direction: 5, pressure: 70 }
    first.line!.points = [p, { ...p, x: 45, y: 60 }]
    const second = data.doc.blocks.filter(b => b.type === 'sceneLineItem')[1]!
    second.line = { ...first.line!, color: PenColor.BLACK, timestamp: second.itemId }
    const red = data.doc.appendLine({ ...first.line!, color: PenColor.RED },
        { authorUuid: 'ffffffff-2222-3333-4444-555555555555' })
    red.itemId = crdtId(red.itemId.part1, first.itemId.part2)
    red.leftId = END_MARKER
    red.line!.timestamp = red.itemId
    const bytes = data.doc.serialize()
    const view = scene(page(RmDocument.parse(bytes)))
    expect(view.strokes.map(s => s.line.color)).toEqual([PenColor.BLUE, PenColor.BLACK, PenColor.RED])
    const black = view.strokes[1]!.id, other = view.strokes[2]!.id
    const viewport = { x: 0, y: 0, width: 80, height: 80, scale: 1 }
    for (const dx of [1, -1]) {
        // A direct net displacement loses the effect of the intermediate placement.
        const moved = save(bytes, [move(black, 1)])
        const again = save(moved.bytes, [move(moved.moved[black]!, dx)])
        const separate = save(again.bytes, [move(other, 2)])
        const net = save(bytes, dx > 0 ? [move(black, 2), move(other, 2)] : [move(other, 2)])
        expect(render(page(separate.doc), viewport).png).not.toBe(render(page(net.doc), viewport).png)
        expect(() => edits(view, [move(black, 1), move(black, dx), move(other, 2)])).toThrow()
        expect(() => edits(view, [move(black, 1), move(black, dx)])).toThrow()
    }
})

test('a tiny lost delta cannot manufacture a cancellation or replacement', () => {
    const { id, first, view } = sheet()
    first.line!.points[0]!.x = 30
    const tiny = 2 ** -55
    for (const steps of [[1, tiny, -1], [1, tiny, -1, -tiny], [tiny, 1, -1]]) {
        expect(() => edits(view, steps.map(dx => move(id, dx)))).toThrow()
        expect(() => edits(view, steps.map(dy => move(id, 0, dy)))).toThrow()
    }
})

test('folded moves still require enough native clocks before erase or cancellation', () => {
    const { id, data, first } = sheet(1)
    first.line!.timestamp = crdtId(1, 2 ** 48 - 3)
    const exhausted = data.doc.serialize()
    expect(() => save(exhausted, [move(id, 1)])).toThrow('Page clock exhausted')
    for (const end of [erase(id), move(id, -1), move(id, 1)]) {
        expect(() => save(exhausted, [move(id, 1), end])).toThrow()
    }
    first.line!.timestamp = crdtId(1, 2 ** 48 - 4)
    const oneRemaining = data.doc.serialize()
    expect(() => save(oneRemaining, [move(id, 1)])).not.toThrow()
    expect(save(oneRemaining, [move(id, 1), erase(id)]).view.strokes).toEqual([])
    expect(() => save(oneRemaining, [move(id, 1), move(id, -1)])).toThrow()
})

test('a later writer clock reservation cannot make private moves feasible by dropping them', () => {
    const { id, data, view } = sheet()
    const cases: [typeof ops.Type, number][] = [
        [[move(id, 1), erase(id)], 1],
        [[move(id, 1), move(id, -1)], 2],
        [[move(id, 1), move(id, 1)], 2],
        [[move(id, 1), move(id, 1), erase(id)], 2],
    ]
    for (const [run, clocks] of cases) {
        const doc = data.doc.forkForInkEdits()
        const batch = edits(view, run)
        const clockFloor = 2 ** 48 - 2 - clocks
        expect(() => applyOps(data.doc.forkForInkEdits(), data.overlay, batch,
            { authorUuid, clockFloor: clockFloor - 1 })).not.toThrow()
        expect(() => applyOps(doc, data.overlay, batch, { authorUuid, clockFloor })).toThrow('Page clock exhausted')
        expect(doc.serialize()).toEqual(data.doc.serialize())
    }
})

test('a stale detached reference cannot claim the writer’s next replacement', () => {
    const { data, id } = sheet()
    const item = { authorUuid, clock: data.doc.maxClock() + 1 }
    const steps = [move(id, 1), move(id, 2)]
    const clean = edits(scene(data), steps)
    const base = { shapeId: 'shape:stale', props: {}, state: 'detached' as const, x: 0, y: 0,
        rotation: 0, version: { actor: 'a', ts: 1 }, renderRevision: '1', rendered: [] }
    for (const shape of [
        { ...base, kind: 'arrow' as const, inkTargets: [{ shapeId: 'target', item }] },
        { ...base, kind: 'group' as const, inkChildren: [{ shapeId: 'child', item, index: 'a' }] },
        { ...base, kind: 'line' as const, rendered: [{ partKey: 'line', items: [item], contentHash: '1' }] },
    ]) {
        const view = scene({ ...data, overlay: { shapes: [shape] } })
        expect(view.strokes[0]!.editable).toBe(true)
        expect(() => edits(view, steps)).toThrow()
        expect(() => applyOps(data.doc.forkForInkEdits(), view.overlay, clean, { authorUuid })).toThrow()
    }
})

test('a duplicate placement on a neighbor also breaks the proof of order', () => {
    const { data, view } = sheet(3)
    const group = data.doc.blocks.find(b => b.type === 'sceneGroupItem')!
    const line = data.doc.blocks.filter(b => b.type === 'sceneLineItem')[2]!
    const middle = view.strokes[1]!.id
    data.doc.blocks.push({ ...group, parentId: crdtId(1, 85), nodeId: crdtId(1, 87), itemId: line.itemId })
    expect(() => edits(scene(data), [move(middle, 1), move(middle, -1)])).toThrow()
})

test('a zero-clock line breaks the placement chain for every stroke after reopening', () => {
    const { data } = sheet(3)
    const [, black, red] = data.doc.blocks.filter(b => b.type === 'sceneLineItem')
    black!.line!.color = PenColor.BLACK
    red!.line!.color = PenColor.RED
    black!.itemId = black!.line!.timestamp = red!.leftId = crdtId(1, 0)
    const bytes = data.doc.serialize()
    const before = scene(page(RmDocument.parse(bytes)))
    expect(before.strokes.map(s => s.line.color)).toEqual([PenColor.BLUE, PenColor.BLACK, PenColor.RED])
    const id = before.strokes[1]!.id
    const moved = save(bytes, [move(id, 1)])
    const again = save(moved.bytes, [move(moved.moved[id]!, -1)])
    expect(again.view.strokes.map(s => s.line.color)).toEqual([PenColor.BLUE, PenColor.RED, PenColor.BLACK])
    for (const stroke of before.strokes) {
        const step = move(stroke.id, 1)
        expect(() => edits(before, [step, move(stroke.id, -1)])).toThrow()
        expect(() => edits(before, [step, step])).toThrow()
    }
})

test('a malformed neighbor clock, move origin or unbound author cannot prove a placement', () => {
    const { data, id } = sheet()
    const neighbor = data.doc.blocks.filter(b => b.type === 'sceneLineItem')[1]!
    const pair = [move(id, 1), move(id, 1)]
    const reject = () => expect(() => edits(scene(page(RmDocument.parse(data.doc.serialize()))), pair)).toThrow()
    const original = neighbor.itemId
    for (const bad of [crdtId(1, 0), crdtId(0, 2 ** 48 - 2), crdtId(99, 23)]) {
        neighbor.itemId = bad
        reject()
        neighbor.itemId = original
        neighbor.line!.timestamp = bad
        reject()
        neighbor.line!.timestamp = original
        neighbor.line!.moveId = bad
        reject()
        neighbor.line!.moveId = null
    }
    neighbor.line!.moveId = END_MARKER
    reject()
})

test('native move winners and their original ID remain ineligible for repeated edits', () => {
    const { data, first } = sheet(3)
    const [, older, winner] = data.doc.blocks.filter(b => b.type === 'sceneLineItem')
    older!.line!.moveId = winner!.line!.moveId = first.itemId
    const view = scene(page(RmDocument.parse(data.doc.serialize())))
    expect(view.strokes.map(s => s.ref?.clock)).toEqual([first.itemId.part2, winner!.itemId.part2])
    for (const { id } of view.strokes) expect(() => edits(view, [move(id, 1), move(id, -1)])).toThrow()
})

test('a zero-clock layer or root membership cannot anchor repeated moves', () => {
    const { data, first, id } = sheet()
    const membership = data.doc.blocks.find(b => b.type === 'sceneGroupItem')!
    const node = data.doc.blocks.find(b => b.type === 'treeNode' && crdtIdEquals(b.nodeId, first.parentId))
    if (node?.type !== 'treeNode') throw Error('Missing layer')
    const reject = () => expect(() => edits(scene(page(RmDocument.parse(data.doc.serialize()))),
        [move(id, 1), move(id, 1)])).toThrow()
    const original = membership.itemId
    membership.itemId = crdtId(1, 0)
    reject()
    membership.itemId = original
    node.nodeId = membership.nodeId = crdtId(1, 0)
    for (const block of data.doc.blocks) if (block.type === 'sceneLineItem') block.parentId = node.nodeId
    reject()
})

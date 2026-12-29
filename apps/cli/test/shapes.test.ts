import { expect, test } from 'bun:test'
import { Schema } from 'effect'
import { RmDocument } from '../../../packages/rm-format/src/index'
import { applyOps } from '../../../packages/sync-engine/src/apply-ops'
import type { OverlayDocument } from '../../../packages/sync-engine/src/types'
import { edits, ops } from '../src/ink'
import { scene } from '../src/scene'

const authorUuid = crypto.randomUUID()
function sheet() {
    const overlay: OverlayDocument = { shapes: [] }
    const doc = RmDocument.empty(authorUuid)
    const page = { doc, overlay, template: undefined, source: undefined }
    const read = () => scene({ ...page, doc: RmDocument.parse(doc.serialize()) })
    function write(...items: unknown[]) {
        const input = Schema.decodeUnknownSync(ops)(items, { onExcessProperty: 'error' })
        applyOps(doc, overlay, edits(read(), input), { authorUuid })
        return read()
    }
    return { doc, overlay, write, read }
}

const path = [[0, 0], [120, 70], [180, 90]]
const examples = [
    { kind: 'geo', geo: 'ellipse', w: 300, h: 200, text: 'Start', fill: 'solid', font: 'mono' },
    { kind: 'text', text: 'hello', font: 'sans' }, { kind: 'note', text: 'plan', font: 'serif' },
    { kind: 'line', points: path }, { kind: 'arrow', points: path.slice(0, 2), text: 'here' },
    { kind: 'draw', points: path }, { kind: 'highlight', points: path },
]
for (const item of examples) test('editable ' + item.kind + ' projects, updates in place and retires only its own marks', () => {
    const { write, overlay } = sheet()
    const view = write({ type: 'add_layer', name: 'diagram' },
        { type: 'create_shape', layer: '$new', x: 15, y: 20, ...item },
        { type: 'draw', layer: '$new', brush: 'marker', thicknessScale: 2, color: 'black', pressure: 1, tiltX: 0, tiltY: 0, strokes: [{ points: path }] })
    const shape = view.shapes[0]!
    const shapeId = shape.shapeId
    expect(shape.editable).toBe(true)
    expect(shape.strokeIds.length).toBeGreaterThan(0)
    expect(shape.layer).toEqual(view.layers.find(l => l.name === 'diagram')!.id)
    const mark = view.strokes.find(s => s.editable)!
    expect(mark).toBeDefined()
    expect(() => write({ type: 'erase', ids: shape.strokeIds })).toThrow()
    const changed = write({ type: 'update_shape', shapeId, x: 60, rotation: 0.5, color: 'blue' })
    expect(changed.shapes).toHaveLength(1)
    expect(changed.shapes[0]).toMatchObject({ shapeId, layer: shape.layer, fields: { color: 'blue' } })
    expect(changed.shapes[0]!.x).toBeCloseTo(60)
    expect(changed.shapes[0]!.bounds).not.toEqual(shape.bounds)
    expect(changed.strokes.every(s => s.layer === shape.layer)).toBe(true)
    const removed = write({ type: 'delete_shape', shapeId })
    expect(removed.strokes).toEqual([mark])
    expect(removed.shapes).toHaveLength(0)
    expect(overlay.tombstones?.[shapeId]).toBeDefined()
})

test('older props, bound shapes, hidden, shared and detached projections stay protected', () => {
    const { write, read, overlay } = sheet()
    const layer = read().layers[0]!.id
    const view = write({ type: 'create_shape', layer, kind: 'geo', x: 30, y: 40 })
    const { shapeId } = view.shapes[0]!
    const remove = { type: 'delete_shape', shapeId }
    expect(() => write(remove, remove)).toThrow()
    expect(() => write({ type: 'update_shape', shapeId, points: path })).toThrow()
    expect(() => write({ type: 'update_shape', shapeId, w: 9999 })).toThrow()
    write({ type: 'visibility', layer, visible: false })
    expect(() => write(remove)).toThrow()
    write({ type: 'visibility', layer, visible: true })
    const original = overlay.shapes[0]!
    expect(() => write({ type: 'update_shape', shapeId, x: 100000 })).toThrow()
    const wrongHash = structuredClone(original)
    wrongHash.rendered[0]!.contentHash = 'stale'
    const old = { ...original }
    delete old.coordinateSpace
    delete old.propsVersion
    delete old.poseVersion
    for (const bad of [old, wrongHash, { ...original, renderRevision: 'stale' }, { ...original, opacity: 0 },
        { ...original, props: {} }, { ...original, state: 'detached' as const }]) {
        overlay.shapes[0] = bad
        expect(() => write(remove)).toThrow()
    }
    overlay.shapes[0] = original
    overlay.shapes.push({ ...original, shapeId: 'shape:other' })
    expect(() => write(remove)).toThrow()
    overlay.shapes[1] = { ...original, kind: 'arrow', shapeId: 'shape:other', rendered: [],
        props: { weftArrowLinks: [{ toId: shapeId }] } }
    expect(() => write(remove)).toThrow()
})

test('groups and native arrow targets protect their members without hiding unrelated ink', () => {
    const { write, read, overlay } = sheet()
    const layer = read().layers[0]!.id
    const view = write({ type: 'create_shape', layer, kind: 'geo', x: 0, y: 0 },
        { type: 'draw', layer, brush: 'fineliner', thicknessScale: 1, color: 'black', pressure: 1,
            strokes: [{ points: path }, { points: path }, { points: path }] })
    const [a, b, c] = view.strokes.filter(s => s.editable)
    const original = overlay.shapes[0]!
    const group = 'shape:group'
    const topLevel = { ...original }
    original.parentId = group
    overlay.shapes.push({ ...topLevel, shapeId: group, kind: 'group', props: {}, rendered: [],
        inkChildren: [{ shapeId: 'shape:child', item: a!.ref!, index: 'a1' }] })
    overlay.shapes.push({ ...topLevel, shapeId: 'shape:arrow', kind: 'arrow', props: {}, rendered: [],
        inkTargets: [{ shapeId: 'shape:target', item: b!.ref! }] })
    expect(read().shapes.every(shape => !shape.editable)).toBe(true)
    expect(read().strokes.filter(s => s.editable).map(s => s.id)).toEqual([c!.id])
    expect(() => write({ type: 'move', ids: [a!.id], dx: 1, dy: 0 })).toThrow()
    expect(() => write({ type: 'erase', ids: [b!.id] })).toThrow()
    expect(() => write({ type: 'delete_shape', shapeId: original.shapeId })).toThrow()
})

test('a missing bundled glyph cannot silently become a replacement box in native ink', () => {
    const { write, read } = sheet()
    const layer = read().layers[0]!.id
    expect(() => write({ type: 'create_shape', layer, kind: 'text', x: 0, y: 0,
        text: 'Study \u{1f9ea}', font: 'mono' })).toThrow('complete shape')
    expect(read().strokes).toEqual([])
})

test('a changed native starting length prevents overwriting a shape projection', () => {
    const { doc, write, read } = sheet()
    const layer = read().layers[0]!.id
    const view = write({ type: 'create_shape', layer, kind: 'line', points: path, x: 0, y: 0 })
    const line = doc.blocks.find(b => b.type === 'sceneLineItem')!
    line.line!.startingLength = 1
    expect(read().shapes[0]!.editable).toBe(false)
    expect(() => write({ type: 'delete_shape', shapeId: view.shapes[0]!.shapeId })).toThrow()
})

test('a stale projection cannot claim an unrelated live mark even on the same layer', () => {
    const { write, read, overlay } = sheet()
    const layer = read().layers[0]!.id
    const view = write({ type: 'create_shape', layer, kind: 'line', points: path, x: 0, y: 0 },
        { type: 'draw', layer, brush: 'marker', thicknessScale: 2, color: 'black', pressure: 1, tiltX: 0, tiltY: 0, strokes: [{ points: path }] })
    const mark = view.strokes.find(s => s.editable)!
    const shape = overlay.shapes[0]!
    shape.rendered[0]!.items[0] = mark.ref!
    expect(read().shapes[0]!.editable).toBe(false)
    expect(() => write({ type: 'delete_shape', shapeId: shape.shapeId })).toThrow()
    expect(read().strokes.find(s => s.id === mark.id)?.line).toEqual(mark.line)
})

test('dotted paths and subpixel or hash-colliding translations round-trip on the correct native lines', () => {
    const { write, read } = sheet()
    const layer = read().layers[0]!.id
    const view = write({ type: 'create_shape', layer, kind: 'line', points: [[0, 0], [100, 200]], x: 10, y: 20 },
        { type: 'create_shape', layer, kind: 'geo', x: 10, y: 20, dash: 'dotted' })
    expect(view.shapes.map(s => s.editable)).toEqual([true, true])
    const shapeId = view.shapes[0]!.shapeId
    for (const x of [6563.6, 6563.61]) {
        const shape = write({ type: 'update_shape', shapeId, x }).shapes.find(s => s.shapeId === shapeId)!
        expect(shape.editable).toBe(true)
        expect(shape.bounds?.left).toBeCloseTo(x, 3)
    }
})

const card = { op: 'add', kind: 'box', id: 'a', text: 'Draft', w: 240, h: 120, at: { x: 10, y: 30 } }

const removeA = { op: 'remove', targets: ['a'] }
const label = { op: 'label', id: 'caption', target: { point: card.at }, text: 'Draft' }
const compile = (view: ReturnType<typeof scene>, ...items: unknown[]) =>
    edits(view, Schema.decodeUnknownSync(ops)(items, { onExcessProperty: 'error' }), 'revision')

test('cancel private canvas drafts by alias or creation slot without issuing any edits', () => {
    const { doc, read, write, overlay } = sheet()
    const original = write(card)
    const before = doc.serialize()
    const saved = structuredClone(overlay)
    const items = [card,
        { op: 'place', subject: 'a', at: { x: 85, y: 44 }, color: 'blue' },
        { op: 'resize', target: 'a', anchor: 'center', w: 100, h: 88 },
        label, { op: 'rename', target: 'caption', text: 'Hello' },
        { op: 'path', points: [card.at, { x: 100, y: 55 }] },
        { op: 'remove', targets: ['a', { created: 1 }, { created: 'last' }] }]
    expect(compile(original, ...items)).toEqual([])
    expect(compile(original, card, removeA)).toEqual([])
    expect(compile(original, { op: 'duplicate', subject: original.shapes[0]!.shapeId, at: card.at },
        { op: 'remove', targets: [{ created: 0 }] })).toEqual([])
    write(...items)
    expect(doc.serialize()).toEqual(before)
    expect(overlay).toEqual(saved)
    expect(read().strokes).toEqual(original.strokes)
})

test('a mixed remove retires only the previously saved identity', () => {
    const { write, overlay } = sheet()
    const saved = write(card).shapes[0]!.shapeId
    const remove = { op: 'remove', targets: ['caption', saved] }
    const view = write(label, remove)
    expect(view.shapes).toEqual([])
    expect(view.strokes).toEqual([])
    expect(Object.keys(overlay.tombstones!)).toEqual([saved])
    expect(() => write(label, remove)).toThrow('editable')
})

test('cancellation preserves creation slots and projection seeds after native strokes and folded edits', () => {
    const { read, doc, overlay } = sheet()
    const view = read()
    const layer = view.layers[0]!.id
    const draw = { type: 'draw', layer, brush: 'fineliner', pressure: 1, thicknessScale: 2, color: 'blue',
        strokes: [{ points: path }, { points: path }] }
    const cloud = { ...card, id: 'b', kind: 'shape', geo: 'cloud', dash: 'draw' }
    const direct = { type: 'create_shape', layer, kind: 'note', x: 30, y: 100, text: 'Saved' }
    const patches = [
        { op: 'place', subject: 'b', at: { x: 33, y: 22 }, text: 'Changed', color: 'red' },
        { op: 'rename', target: { created: 1 }, text: 'Final' },
        { op: 'restyle', targets: ['b'], color: 'blue', size: 's' },
        { op: 'resize', target: 'b', w: 150, h: 90 },
    ]
    const full = compile(view, card, draw, cloud, label, direct, ...patches)
    const batch = compile(view, card, removeA, draw, cloud, label, direct,
        { op: 'remove', targets: [{ created: 'last' }] }, ...patches)
    const projected = (edits: typeof batch) => edits.map(op => op.type === 'upsert-shape'
        ? { id: op.shape.shapeId, parts: op.parts, props: op.shape.props, x: op.shape.x, y: op.shape.y } : op)
    expect(projected(batch)).toEqual(projected([full[1]!, full[2]!, full[3]!, full[5]!]))
    expect(batch.map(op => op.type)).toEqual(['paste-ink', 'paste-ink', 'upsert-shape', 'upsert-shape'])
    applyOps(doc, overlay, batch, { authorUuid })
    const changed = read()
    expect(changed.strokes.slice(0, 2).every(stroke => stroke.editable)).toBe(true)
    expect(changed.shapes).toMatchObject([
        { x: 33, y: 22, fields: { text: 'Final', color: 'blue', size: 's', w: 150, h: 90 } },
        { fields: { text: 'Saved' } },
    ])
    expect(overlay.tombstones).toBeUndefined()
})

test('cancellation keeps new layers and pasted pen samples, and does not consume native clocks', () => {
    const { read, write, doc, overlay } = sheet()
    const baseline = RmDocument.parse(doc.serialize())
    const layer = '$new'
    const add = { type: 'add_layer', name: 'Pen' }
    const points = [
        { x: 5, y: 8, width: 12, speed: 20, direction: 10, pressure: 170 },
        { x: 9, y: 17, width: 15, speed: 23, direction: 14, pressure: 169 },
    ]
    const raw = { type: 'raw', layer, strokes: [{ brush: 'fineliner', color: 'blue', thicknessScale: 1, startingLength: 0, points }] }
    const kept = compile(read(), add, raw)
    applyOps(baseline, { shapes: [] }, kept, { authorUuid })
    const arrow = { op: 'connect', layer, from: label.target, to: { point: { x: 30, y: 85 } } }
    const result = write(add, { ...card, layer }, arrow, raw, { op: 'remove', targets: ['a', { created: 'last' }] })
    expect(result.strokes).toMatchObject([{ layer: result.layers.find(l => l.name === 'Pen')!.id, editable: true, line: { points } }])
    expect(overlay).toEqual({ shapes: [] })
    expect(doc.serialize()).toEqual(baseline.serialize())
    expect(doc.maxClock()).toBe(baseline.maxClock())
})

test('removed draft references stay dead and dependencies cannot be canceled', () => {
    const { read, write } = sheet()
    const view = write(card)
    const saved = view.shapes[0]!.shapeId
    const b = { ...card, id: 'b' }
    const copy = { op: 'duplicate', subject: { created: 0 }, at: card.at }
    const relative = { target: 'a', relation: 'below' }
    for (const batch of [
        [card, removeA, card], [card, removeA, removeA], [card, removeA, copy],
        [card, removeA, { op: 'place', subject: 'a', at: card.at }],
        [card, removeA, b, { op: 'rename', target: { created: 0 }, text: 'Wrong' }],
        [b, card, removeA, { op: 'remove', targets: [{ created: 'last' }] }],
        [card, { op: 'remove', targets: ['a', { created: 0 }] }],
        [card, copy, removeA],
        [card, copy, { op: 'remove', targets: [{ created: 'last' }, 'a'] }],
        [card, removeA, { op: 'add', kind: 'box', w: 50, h: 60, ...relative }],
        [card, { op: 'add', kind: 'box', w: 50, h: 60, ...relative }, removeA],
        [card, { op: 'place', subject: saved, ...relative }, removeA],
        [card, { type: 'delete_shape', shapeId: 'a' }, removeA],
        [card, removeA, { type: 'update_shape', shapeId: 'a', x: 44 }],
        [card, removeA, { type: 'delete_shape', shapeId: 'shape:unknown' }],
        [card, removeA, { type: 'delete_shape', shapeId: saved }, { op: 'remove', targets: [saved] }],
        [card, removeA, { op: 'rename', target: saved, text: 'New' }, { op: 'remove', targets: [saved] }],
        [{ type: 'create_shape', layer: view.layers[0]!.id, kind: 'geo', x: 0, y: 0 },
            { op: 'remove', targets: [{ created: 0 }] }],
    ]) expect(() => write(...batch)).toThrow()
    expect(read().strokes).toEqual(view.strokes)
})

test('canceled creations still validate the entire batch before applying anything', () => {
    const { read, write, overlay } = sheet()
    const view = read()
    const layer = view.layers[0]!.id
    const invalid = { op: 'path', id: 'a', points: [card.at, card.at] }
    for (const [batch, message] of [
        [[{ ...card, layer: 'missing' }, removeA], 'visible editable layer'],
        [[{ ...card, layer: '$new' }, removeA, { type: 'add_layer', name: 'Late' }], 'visible editable layer'],
        [[card, removeA, { type: 'visibility', layer, visible: false }], 'visibility separately'],
        [[{ ...card, at: { x: 99999, y: 30 } }, removeA], 'coordinate range'],
        [[{ ...card, kind: 'label' }, removeA], 'Unsupported text field'],
        [[{ ...card, text: 'Study \u{1f9ea}', font: 'mono' }, removeA], 'complete shape'],
        [[invalid, removeA], 'distinct successive'],
        [[card, removeA, invalid], 'unique'],
    ] as const) expect(() => write(label, ...batch)).toThrow(message)
    expect(() => compile({ ...view, ambiguous: true }, card, removeA)).toThrow('duplicate')
    const candidate = compile(view, card)[0]!
    if (candidate.type !== 'upsert-shape') throw Error('Expected shape')
    overlay.tombstones = { [candidate.shape.shapeId]: candidate.shape.version }
    expect(() => compile(read(), card, removeA)).toThrow('already in use')
    expect(read().strokes).toEqual([])
})

test('private drafts cannot shadow existing identities or dangling group and arrow references', () => {
    const { read, write, overlay } = sheet()
    const view = write(label)
    const op = compile(view, card)[0]!
    if (op.type !== 'upsert-shape') throw Error('Expected shape')
    const shapeId = op.shape.shapeId
    const existing = overlay.shapes[0]!
    const item = existing.rendered[0]!.items[0]!
    for (const reserved of [
        { shapeId }, { parentId: shapeId },
        { kind: 'arrow' as const, props: { weftArrowLinks: [{ toId: shapeId }] } },
        { kind: 'arrow' as const, inkTargets: [{ shapeId, item }] },
        { kind: 'group' as const, inkChildren: [{ shapeId, item, index: 'a1' }] },
    ]) {
        overlay.shapes[0] = { ...existing, ...reserved }
        expect(() => compile(read(), card, removeA)).toThrow('already in use')
    }
    overlay.shapes[0] = { ...existing, shapeId: 'a' }
    expect(() => compile(read(), card, removeA)).toThrow('unique')
})

test('canceled projections share the original sample limit with surviving shapes', () => {
    const { read } = sheet()
    const view = read()
    const text = { op: 'add', kind: 'label', at: card.at, text: 'W'.repeat(512), font: 'mono' }
    const drafts = Array(20).fill(text)
    expect(compile(view, text)).toHaveLength(1)
    expect(() => compile(view, ...drafts, { op: 'remove', targets: drafts.slice(1).map((_, i) => ({ created: i })) }))
        .toThrow('Too many projected samples')
})

test('tldraw commands resolve aliases, place relatively, and collapse changes before projection', () => {
    const { write } = sheet()
    const initial = write(card,
        { op: 'add', kind: 'ellipse', id: 'b', w: 180, h: 80, target: 'a', relation: 'right_of', gap: 40 },
        { op: 'rename', target: { created: 'last' }, text: 'End' },
        { op: 'restyle', targets: [{ created: 0 }, 'b'], color: 'blue' },
        { op: 'duplicate', subject: 'a', id: 'c', at: { x: 10, y: 300 }, text: 'Copy' },
        { op: 'place', subject: 'a', text: 'Start', at: { x: 0, y: 10 } },
        { op: 'resize', target: 'a', w: 200, h: 80, anchor: 'center' })
    expect(initial.shapes).toHaveLength(3)
    const [a, b, c] = initial.shapes
    expect(a!.y).toBeCloseTo(30)
    expect(a).toMatchObject({ x: 20, editable: true, fields: { geo: 'rectangle', text: 'Start', color: 'blue', w: 200, h: 80 } })
    expect(b).toMatchObject({ x: 290, y: 50, editable: true, fields: { geo: 'ellipse', text: 'End', color: 'blue' } })
    expect(c).toMatchObject({ x: 10, y: 300, editable: true, fields: { text: 'Copy', color: 'blue' } })
    const changed = write({ op: 'place', subject: a!.shapeId, relation: 'below', target: b!.shapeId, gap: 20, align: 'end' },
        { op: 'rename', target: a!.shapeId, text: 'New' },
        { op: 'duplicate', subject: a!.shapeId, at: { x: 30, y: 600 } },
        { op: 'remove', targets: [b!.shapeId, c!.shapeId] })
    expect(changed.shapes).toHaveLength(2)
    expect(changed.shapes[0]).toMatchObject({ shapeId: a!.shapeId, x: 270, y: 150, fields: { text: 'New' } })
    expect(changed.shapes[1]!.x).toBeCloseTo(30)
    expect(changed.shapes[1]).toMatchObject({ y: 600, fields: { text: 'New' } })
    expect(changed.strokes.every(s => s.shapeId && !s.editable)).toBe(true)
})

test('canvas page points become local object coordinates and share a layer with native ink', () => {
    const { write } = sheet()
    const layer = '$new'
    const view = write({ type: 'add_layer', name: 'Chart' },
        { op: 'add', layer, kind: 'shape', geo: 'diamond', at: { x: 80, y: 80 }, w: 120, h: 120 },
        { op: 'label', layer, target: { point: { x: 0, y: 400 } }, text: 'Draft' },
        { op: 'path', layer, points: [{ x: -20, y: 10 }, { x: 0, y: 30 }, { x: 50, y: 80 }] },
        { op: 'connect', layer, from: { point: { x: 30, y: 60 } }, to: { point: { x: 30, y: 200 } }, text: 'Go' },
        { type: 'draw', layer, brush: 'fineliner', pressure: 1, thicknessScale: 2, color: 'blue', strokes: [{ points: path }] })
    expect(view.shapes.map(s => s.kind)).toEqual(['geo', 'text', 'line', 'arrow'])
    expect(view.shapes.every(s => s.editable && s.layer === view.layers.find(l => l.name === 'Chart')!.id)).toBe(true)
    expect(view.shapes[2]).toMatchObject({ x: -20, y: 10, fields: { points: [[0, 0], [20, 20], [70, 70]] } })
    expect(view.shapes[3]!.x).toBeCloseTo(30)
    expect(view.shapes[3]!.y).toBeCloseTo(60)
    expect(view.shapes[3]).toMatchObject({ fields: { points: [[0, 0], [0, 140]], text: 'Go' } })
    expect(view.strokes.filter(s => s.editable)).toHaveLength(1)
    expect(() => write(card)).toThrow('destination layer')
})

test('copying a saved path preserves its ordered vertices and rejects lossy copies', () => {
    const { write, overlay } = sheet()
    const line = write({ op: 'path', points: [{ x: 0, y: 0 }, { x: 20, y: 30 }, { x: 200, y: 100 }] }).shapes[0]!
    const copy = { op: 'duplicate', subject: line.shapeId, at: { x: 180, y: 10 } }
    const result = write(copy).shapes[1]!
    expect(result.shapeId).not.toBe(line.shapeId)
    expect(result.fields).toEqual(line.fields)
    overlay.shapes[0]!.opacity = 0.5
    expect(() => write(copy)).toThrow('styling')
    expect(() => write(copy, { op: 'remove', targets: [{ created: 0 }] })).toThrow('styling')
    const before = structuredClone(overlay)
    write(card, removeA)
    expect(overlay).toEqual(before)
})

test('unsupported canvas commands cannot silently change a different object or partly save', () => {
    const { write, read, overlay } = sheet()
    const { shapeId } = write(card).shapes[0]!
    const before = read().strokes
    for (const batch of [
        [card, card],
        [card, { op: 'remove', targets: ['a', 'missing'] }],
        [{ op: 'remove', targets: [shapeId, shapeId] }],
        [{ op: 'rename', target: { created: 'last' }, text: 'No object' }],
        [{ op: 'remove', targets: [shapeId] }, { op: 'rename', target: shapeId, text: 'After' }],
        [{ type: 'delete_shape', shapeId }, { op: 'rename', target: shapeId, text: 'Mixed' }],
        [{ op: 'connect', from: shapeId, to: { point: { x: 0, y: 50 } } }],
        [{ op: 'path', points: [{ x: 0, y: 0 }, { x: 8000, y: 0 }] }],
        [{ ...card, relation: 'above', target: shapeId }],
        [{ op: 'place', subject: shapeId, target: shapeId }],
        [{ op: 'resize', target: shapeId, anchor: 'center' }],
        [{ op: 'restyle', targets: [shapeId] }],
        [{ op: 'add', kind: 'box', id: 'unfinished' }],
        [{ op: 'add', kind: 'label', at: card.at, text: 'A', w: 100, h: 100 }],
    ]) expect(() => write(...batch)).toThrow()
    expect(read().strokes).toEqual(before)
    overlay.shapes[0]!.state = 'detached'
    expect(() => write({ op: 'remove', targets: [shapeId] })).toThrow('editable')
})

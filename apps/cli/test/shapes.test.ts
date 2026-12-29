import { expect, test } from 'bun:test'
import { Schema } from 'effect'
import { GeoShapeUtil, Mat, toRichText } from 'tldraw'
import { RM_SCALE } from '../../../packages/rm-ink/src/pen'
import { projectionRevision } from '../../web/src/lib/tldraw/shape-projection'
import { RmDocument } from '../../../packages/rm-format/src/index'
import { applyOps } from '../../../packages/sync-engine/src/apply-ops'
import type { OverlayDocument } from '../../../packages/sync-engine/src/types'
import { edits, ops } from '../src/ink'
import { scene } from '../src/scene'
import { projectObject } from '../src/project'
import { shapeDetails } from '../src/shapes'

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

test('plain editing accepts normalized defaults but cannot discard direction, lists or checks', () => {
    const { write, read, overlay } = sheet()
    const layer = read().layers[0]!.id
    write({ type: 'create_shape', kind: 'text', x: 0, y: 0, layer, text: 'ABC' })
    const original = overlay.shapes[0]!
    const rich = (node: object) => ({ ...original, props: {
        ...original.props as object, richText: { type: 'doc', content: [node] },
    } })
    const p = { type: 'paragraph', content: [{ type: 'text', text: 'ABC' }] }
    const plain = shapeDetails(original)
    expect(plain).toMatchObject({ text: 'ABC' })
    expect(shapeDetails(rich({ ...p, attrs: { dir: 'auto', deviceStyle: null, deviceIndent: null } }))).toEqual(plain)
    for (const node of [
        { ...p, attrs: { dir: 'rtl' } }, { ...p, attrs: { dir: 'ltr' } },
        { type: 'orderedList', attrs: { start: 3 }, content: [{ type: 'listItem', content: [p] }] },
        { type: 'taskList', content: [{ type: 'taskItem', attrs: { checked: true }, content: [p] }] },
    ]) {
        overlay.shapes[0] = rich(node)
        expect(shapeDetails(overlay.shapes[0]!)).toBeUndefined()
        expect(read().shapes[0]!.editable).toBe(false)
        expect(() => write({ type: 'update_shape', shapeId: original.shapeId, text: 'XYZ' })).toThrow()
        expect(overlay.shapes[0]).toEqual(rich(node))
    }
})

test('headless writes reject partial or missing glyphs without touching an existing projection', () => {
    const { doc, overlay, read, write } = sheet()
    const layer = read().layers[0]!.id
    const create = { type: 'create_shape', kind: 'geo', geo: 'rectangle', text: 'ABC', layer, x: 0, y: 0, w: 150, h: 120 }
    const before = write(create)
    const shapeId = before.shapes[0]!.shapeId
    const bytes = doc.serialize()
    const original = structuredClone(overlay)
    expect(original.shapes[0]!.rendered.filter(p => p.partKey.startsWith('label:'))).toHaveLength(3)
    for (const [w, h] of [[8, 8], [20, 20], [72, 50]]) {
        expect(() => write({ ...create, w, h })).toThrow(/clipped/)
        expect(() => write({ type: 'update_shape', shapeId, w, h })).toThrow(/clipped/)
    }
    for (const ch of ['\t', '\r', '\r\n', '\u200b', '\u2060', '\u00ad', '\u202a', '\u2028']) {
        const text = 'A' + ch + 'B'
        expect(() => write({ type: 'create_shape', layer, x: 0, y: 0, kind: 'text', text })).toThrow(/browser/)
        expect(() => write({ type: 'update_shape', shapeId, text })).toThrow(/browser/)
    }
    expect(doc.serialize()).toEqual(bytes)
    expect(overlay).toEqual(original)
    expect(read().shapes).toEqual(before.shapes)
    write({ type: 'update_shape', shapeId, text: 'A B\nC' })
    expect(overlay.shapes[0]!.rendered.filter(p => p.partKey.startsWith('label:')).map(p => p.partKey))
        .toEqual(['label:glyph:0', 'label:glyph:2', 'label:glyph:4'])
})

test('plain labels paint canonical equivalents identically with original erase offsets', () => {
    const render = (text: string) => {
        const { write, read, overlay } = sheet()
        const layer = read().layers[0]!.id
        const scene = write({ type: 'create_shape', kind: 'geo', geo: 'rectangle', text, w: 240, h: 150,
            dash: 'solid', x: 0, y: 0, layer })
        expect(scene.shapes[0]).toMatchObject({ editable: true, fields: { text } })
        return overlay.shapes[0]!.rendered.filter(p => p.partKey.startsWith('label:'))
    }
    const reference = render('ÅKéZ')
    const variants = render('ÅKe\u0301Z')
    expect(reference.map(p => p.contentHash)).toEqual(variants.map(p => p.contentHash))
    expect(variants.map(p => [p.partKey, p.sourceLength ?? 1])).toEqual([
        ['label:glyph:0', 1], ['label:glyph:1', 1], ['label:glyph:2', 2], ['label:glyph:4', 1],
    ])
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

test('only exact custom color payloads allow editing a projected shape', () => {
    const { doc, write, read } = sheet()
    const layer = read().layers[0]!.id
    const view = write({ type: 'create_shape', kind: 'line', layer, x: 20, y: 30, points: path, color: 'orange' })
    const shapeId = view.shapes[0]!.shapeId
    const block = doc.blocks.find(b => b.type === 'sceneLineItem')!
    const original = block.extraValueData
    expect([...original]).toEqual([0x84, 1, 0x19, 0x69, 0xe1, 255])
    expect(view.shapes[0]!.editable).toBe(true)
    expect(view.strokes.every(s => !s.editable)).toBe(true)
    for (const bytes of [[], [0x84, 1], [...original, 0], [0xa4, 1, ...original.slice(2)],
        [0x84, 1, 0x19, 0x69, 0xe1, 254], [0x84, 1, 0x19, 0x68, 0xe1, 255]]) {
        block.extraValueData = Uint8Array.from(bytes)
        const saved = doc.serialize()
        expect(read().shapes[0]!.editable).toBe(false)
        expect(() => write({ type: 'update_shape', shapeId, color: 'red' })).toThrow()
        expect(() => write({ type: 'delete_shape', shapeId })).toThrow()
        expect(doc.serialize()).toEqual(saved)
    }
    block.extraValueData = original
    block.line!.thicknessScale++
    expect(read().shapes[0]!.editable).toBe(false)
    block.line!.thicknessScale--
    expect(write({ type: 'update_shape', shapeId, color: 'red' }).shapes[0]!.editable).toBe(true)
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
})

test('unsupported canvas commands cannot silently change a different object or partly save', () => {
    const { write, read, overlay } = sheet()
    const { shapeId } = write(card).shapes[0]!
    const before = read().strokes
    for (const batch of [
        [card, card],
        [card, { op: 'remove', targets: ['a'] }],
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

test('browser subpixel moves preserve CLI editing across both sides of a native rounding boundary', () => {
    const { read, write, overlay, doc } = sheet()
    const layer = read().layers[0]!.id
    const view = write({ type: 'create_shape', layer, kind: 'line', color: 'orange', x: 0, y: 0, points: [[0, 0], [80, 80]] })
    const first = view.strokes[0]!.id
    for (const x of [0.001, 0.004]) {
        const old = overlay.shapes[0]!
        const projected = projectObject({ id: old.shapeId, type: 'line', x, y: 0, rotation: 0, props: old.props as object })
        expect(projected.renderRevision).not.toBe(old.renderRevision)
        const shape = { ...old, x, renderRevision: projected.renderRevision, version: { actor: authorUuid, ts: old.version.ts + 1 } }
        applyOps(doc, overlay, [{ type: 'upsert-shape', shape, parts: projected.parts }], { authorUuid })
        const updated = read()
        expect(updated.strokes[0]!.id === first).toBe(x === 0.001)
        expect(updated.strokes[0]!.line.points[0]!.x).toBe(Math.fround(x === 0.001 ? 0 : 0.01))
        expect(updated.shapes[0]!.editable).toBe(true)
    }
})

test('one or several dense patterns cannot strand detached marks beyond the editor capacity', () => {
    const { read, write, doc } = sheet()
    const layer = read().layers[0]!.id
    const pattern = (edge: number) => ({ type: 'create_shape', layer, kind: 'geo', fill: 'pattern',
        dash: 'solid', x: 0, y: 0, w: edge, h: edge })
    const before = doc.serialize()
    expect(() => write(pattern(1320))).toThrow(/Too many native marks/)
    expect(() => write(pattern(960), pattern(960))).toThrow(/Too many native marks/)
    expect(doc.serialize()).toEqual(before)
}, 90000)

test('pre-grid rectangular fills require exact old samples and stay editable across a fresh read', () => {
    for (const [w, h] of [[8, 80], [11, 70], [85, 8], [85, 80]] as const) {
        const { read, write, overlay, doc } = sheet()
        const layer = read().layers[0]!.id
        write({ type: 'create_shape', kind: 'geo', geo: 'rectangle', fill: 'fill', dash: 'solid', color: 'blue',
            layer, w, h, x: 0, y: 0 })
        const old = overlay.shapes[0]!
        const { shapeId, x, y, rotation } = old
        const props = old.props as object
        const legacy = projectionRevision('geo', Mat.Translate(x, y), props, undefined, true)
        const changed = w === 85 && h === 80
        expect(old.renderRevision !== legacy).toBe(changed)
        const projected = projectObject({ type: 'geo', id: shapeId, props, x, y, rotation }, legacy)
        expect(projected.renderRevision).toBe(legacy)
        const shape = { ...old, renderRevision: legacy, version: { actor: authorUuid, ts: old.version.ts + 1 } }
        applyOps(doc, overlay, [{ type: 'upsert-shape', shape, parts: projected.parts }], { authorUuid })
        expect(read().shapes[0]!.editable).toBe(true)
        const current = overlay.shapes[0]!
        current.renderRevision = changed ? old.renderRevision : 'broken'
        expect(read().shapes[0]!.editable).toBe(false)
        current.renderRevision = legacy
        const edit = write({ type: 'update_shape', shapeId, color: 'red' })
        expect(edit.shapes[0]!.editable).toBe(true)
        expect(write({ type: 'delete_shape', shapeId }).strokes).toHaveLength(0)
    }
})

test('an accepted solid with separate edge passes survives a fresh read and compacts on edit', () => {
    for (const text of ['', 'Bio']) {
        const { read, write, overlay, doc } = sheet()
        const layer = read().layers[0]!.id
        write({ type: 'create_shape', kind: 'geo', geo: 'diamond', fill: 'fill', dash: 'solid',
            color: 'blue', layer, w: 200, h: 200, x: 0, y: 0, text })
        const current = overlay.shapes[0]!
        const { shapeId, x, y, rotation } = current
        const props = current.props as object
        const legacy = projectionRevision('geo', Mat.Translate(x, y), props, undefined, 'separate')
        expect(legacy).not.toBe(current.renderRevision)
        const projected = projectObject({ type: 'geo', id: shapeId, props, x, y, rotation }, legacy)
        const shape = { ...current, renderRevision: legacy, version: { actor: authorUuid, ts: current.version.ts + 1 } }
        applyOps(doc, overlay, [{ type: 'upsert-shape', shape, parts: projected.parts }], { authorUuid })
        const old = read().shapes[0]!
        expect(old.editable).toBe(true)
        expect(old.strokeIds.length).toBe(166 + (text ? 4 : 0))
        expect(read().shapes[0]!.strokeIds).toEqual(old.strokeIds)
        overlay.shapes[0]!.renderRevision = current.renderRevision
        expect(read().shapes[0]!.editable).toBe(false)
        overlay.shapes[0]!.renderRevision = legacy
        // Native coordinates are immutable. A position edit uses fresh
        // compact lines at the requested offset, including for an old page.
        const moved = write({ type: 'update_shape', shapeId, x: 10 }).shapes[0]!
        expect(old.x).toBe(0)
        expect(moved.x).toBeCloseTo(10, 4)
        expect(moved.bounds!.left).toBeCloseTo(old.bounds!.left + 10, 2)
        expect(moved.strokeIds).toHaveLength(text ? 7 : 3)
        expect(moved.strokeIds.every(id => !old.strokeIds.includes(id))).toBe(true)
        expect(read().shapes[0]!.strokeIds).toEqual(moved.strokeIds)
        const result = write({ type: 'update_shape', shapeId, color: 'red' })
        expect(result.shapes[0]!.editable).toBe(true)
        expect(result.shapes[0]!.strokeIds.length).toBeLessThan(10)
        expect(read().shapes[0]!.strokeIds).toEqual(result.shapes[0]!.strokeIds)
        expect(write({ type: 'delete_shape', shapeId }).strokes).toHaveLength(0)
    }
})

function browserPattern(text: string) {
    const fixture = sheet()
    const { doc, overlay } = fixture
    const shapeId = 'shape:room'
    const props = { ...GeoShapeUtil.prototype.getDefaultProps(), w: 80, h: 80, dash: 'none',
        color: 'blue', fill: 'pattern', richText: toRichText(text) }
    const pose = { x: -415, y: 22, rotation: 0 }
    const original = projectObject({ type: 'geo', id: shapeId, props, ...pose })
    const shape = { shapeId, kind: 'geo' as const, props, ...pose, version: { ts: 1, actor: authorUuid },
        coordinateSpace: 'page' as const, renderRevision: original.renderRevision }
    applyOps(doc, overlay, [{ type: 'upsert-shape', parts: original.parts, shape }], { authorUuid })
    return { ...fixture, shapeId, pose }
}

test('a borderless browser pattern near the page limit keeps its label and remains CLI editable', () => {
    const { overlay, read, write, shapeId, pose } = browserPattern('I')
    expect(read().shapes[0]!.editable).toBe(true)
    const resize = (w: number, h: number) =>
        write({ type: 'update_shape', shapeId, w: w / RM_SCALE, h: h / RM_SCALE }).shapes[0]!
    const fitted = resize(833, 840)
    expect(fitted.strokeIds.length).toBeGreaterThan(32_761)
    expect(fitted.editable).toBe(true)
    const saved = overlay.shapes[0]!
    expect(saved.renderRevision).toBe(projectionRevision('geo', Mat.Translate(pose.x, pose.y),
        saved.props as object, undefined, 'stripes'))
    expect(read().shapes[0]!.fields?.text).toBe('I')
    const smaller = resize(43.5, 88)
    expect(smaller.editable).toBe(true)
    expect(smaller.fields?.text).toBe('I')
    expect(overlay.shapes[0]!.renderRevision).toBe(projectionRevision('geo', Mat.Translate(pose.x, pose.y),
        overlay.shapes[0]!.props as object))
}, 90_000)

test('optional pattern ends respect CLI point and coordinate limits in either edit order', () => {
    const { read, shapeId, doc } = browserPattern('')
    const view = read()
    const layer = view.layers[0]!.id
    const resize = { type: 'update_shape', shapeId, w: 617 / RM_SCALE, h: 840 / RM_SCALE }
    const labels = (n: number) => [100, 300, 500].map(y => ({ type: 'create_shape', kind: 'text', layer,
        text: 'B'.repeat(n), font: 'sans', size: 'm', x: 10, y }))
    const plan = (...items: unknown[]) => edits(view, Schema.decodeUnknownSync(ops)(items))
    const before = doc.serialize()
    for (const items of [[resize, ...labels(426)], [...labels(426), resize]]) {
        const batch = plan(...items)
        const marks = batch.flatMap(op => op.type === 'upsert-shape' ? op.parts.flatMap(p => p.strokes) : [])
        expect(marks.reduce((n, s) => n + s.points.length, 0)).toBe(149_512)
    }
    expect(() => plan(resize, ...labels(430))).toThrow(/Too many projected samples/)
    const [edge] = plan({ ...resize, x: 99032.78277777779 })
    if (edge?.type !== 'upsert-shape') throw Error('Lost pattern')
    expect(edge.parts.flatMap(p => p.strokes)).toHaveLength(24_256)
    expect(() => plan({ ...resize, x: 99034 })).toThrow(/coordinate range/)
    expect(doc.serialize()).toEqual(before)
}, 90_000)

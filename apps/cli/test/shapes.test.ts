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
    return { overlay, write, read }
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

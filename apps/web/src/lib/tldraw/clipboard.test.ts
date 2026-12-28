import { expect, test } from 'bun:test'
import {
    createBindingId, createShapeId, createTLStore, DrawShapeUtil, ImageShapeUtil, PageRecordType,
    type IndexKey, type TLArrowBinding, type TLContent, type TLShape,
} from 'tldraw'
import { clipboardDrawing } from './clipboard'
import { canCut } from './controller'

const store = createTLStore()
const page = PageRecordType.createId()
const base = {
    typeName: 'shape' as const, parentId: page, index: 'a1' as IndexKey,
    x: 0, y: 0, rotation: 0, isLocked: false, opacity: 1, meta: {},
}
const image: TLShape = { ...base, id: createShapeId(), type: 'image', props: ImageShapeUtil.prototype.getDefaultProps() }

function drawing(...shapes: TLShape[]): TLContent {
    return {
        shapes, rootShapeIds: shapes.filter(s => s.parentId === page).map(s => s.id),
        schema: store.schema.serialize(), assets: [], bindings: [],
    }
}

test('older tldraw properties migrate before shape validation without writing to the editor', () => {
    const old = structuredClone(drawing(image))
    if (old.schema.schemaVersion !== 2) throw Error('Expected a versioned schema')
    old.schema.sequences['com.tldraw.shape.image'] = 3
    for (const key of ['flipX', 'flipY', 'altText']) Reflect.deleteProperty(old.shapes[0]!.props, key)
    const result = clipboardDrawing(store, old)
    expect(result.shapes).toEqual([image])
    expect(result.schema).toEqual(store.schema.serialize())
    expect(store.has(image.id)).toBe(false)
})

test('duplicate IDs, missing roots, invalid parents and cycles cannot reach the live store', () => {
    const group: TLShape = { ...base, id: createShapeId(), type: 'group', props: {} }
    const child = { ...group, id: createShapeId(), parentId: group.id }
    const other = { ...group, id: createShapeId() }
    const clip = drawing(group)
    for (const bad of [
        drawing(group, group), { ...clip, rootShapeIds: [] }, { ...clip, rootShapeIds: [other.id] },
        { ...clip, rootShapeIds: [group.id, group.id] }, drawing(other, child),
        drawing(other, { ...group, parentId: child.id }, child),
    ]) expect(() => clipboardDrawing(store, bad)).toThrow()
    expect(store.has(group.id)).toBe(false)
})

test('cut cannot remove a stroke that paste would leave unfinished', () => {
    const draw: TLShape = { ...base, id: createShapeId(), type: 'draw', props: DrawShapeUtil.prototype.getDefaultProps() }
    expect(canCut(drawing(draw))).toBe(false)
    expect(canCut(drawing({ ...draw, props: { ...draw.props, isComplete: true } }))).toBe(true)
})

test('a pasted arrow needs both endpoint records', () => {
    const binding: TLArrowBinding = {
        id: createBindingId(), typeName: 'binding', type: 'arrow', meta: {}, fromId: createShapeId(), toId: image.id,
        props: { terminal: 'end', isPrecise: false, isExact: false, normalizedAnchor: { x: 0.5, y: 0.5 }, snap: 'none' },
    }
    expect(() => clipboardDrawing(store, { ...drawing(image), bindings: [binding] })).toThrow('Invalid arrow binding')
})

test('image opacity includes every parent even when a sibling populated the parent cache first', () => {
    const root: TLShape = { ...base, id: createShapeId(), type: 'group', props: {} }
    const inner = { ...root, id: createShapeId(), parentId: root.id }
    const leaf = { ...image, parentId: inner.id }
    const sibling = { ...inner, id: createShapeId(), parentId: inner.id }
    const ordered = [root, inner, sibling, leaf]
    for (const shapes of [ordered, ordered.slice().reverse(), [sibling, root, leaf, inner]]) {
        const content = drawing(...shapes)
        expect(clipboardDrawing(store, content).shapes).toHaveLength(4)
        for (const step of [root, inner, leaf]) for (const opacity of [0, 0.25, 0.99]) {
            const changed = shapes.map(s => s.id === step.id ? { ...s, opacity } : s)
            expect(() => clipboardDrawing(store, drawing(...changed))).toThrow('100% opacity')
        }
        // A different group can be translucent without affecting the image.
        expect(clipboardDrawing(store, drawing(...shapes.map(s => s === sibling ? { ...s, opacity: 0 } : s))).shapes).toHaveLength(4)
    }
    expect(store.has(leaf.id)).toBe(false)
})

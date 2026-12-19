import { expect, test } from 'bun:test'
import { DefaultFillStyle, Mat, b64Vecs, defaultGeoTypeDefinitions, type TLGeoShape } from 'tldraw'
import { RmDocument } from '@weft/rm-format'
import { RM_SCALE } from '@weft/rm-ink'
import { itemRefKey, RefResolver, type LocalOp, type OverlayDocument } from '@weft/sync-engine'
import { applyOps } from '../../../../../packages/sync-engine/src/apply-ops'
import { StudioController } from './controller'

const authorUuid = 'c8050a7c-9999-4999-a999-000000000001'
const vertices = [{ x: 0, y: 0 }, { x: 200, y: 0 }, { x: 200, y: 150 }, { x: 0, y: 150 }]

function project(type: string, props: object, geometry: unknown, transform = Mat.Translate(0, 0)) {
    const overlay = { shapes: [] }
    const controller = Object.assign(Object.create(StudioController.prototype), {
        editor: {
            getShapePageTransform: () => transform,
            getShapeGeometry: () => geometry,
            getBindingsFromShape: () => [],
        },
        overlayLayers: new Map(), session: { currentOverlay: overlay },
    })
    const shape = { id: 'shape:demo', type, parentId: 'page:p', x: 0, y: 0, rotation: 0, props }
    const op: LocalOp = controller.projectShape(shape, undefined, undefined, { ts: 1, actor: authorUuid })
    if (op.type !== 'upsert-shape') throw Error('Missing shape')
    const doc = RmDocument.empty(authorUuid)
    applyOps(doc, overlay, [op], { authorUuid })
    return [...RmDocument.parse(doc.serialize()).tree().walk()].flatMap(([, item]) => item.kind === 'line' ? [item.points] : [])
}

test('every geometry includes native interior ink independent of outline style', () => {
    for (const [geo, def] of Object.entries(defaultGeoTypeDefinitions)) {
        for (const dash of ['draw', 'solid', 'dotted', 'dashed']) {
            const props = { geo, dash, fill: 'solid', scale: 1, size: 'm', growY: 0, w: 200, h: 150, color: 'red' }
            const geometry = def.getPath(200, 150, { id: 'shape:demo', props } as TLGeoShape, 3.5).toGeometry()
            const lines = project('geo', props, geometry)
            expect(lines.some(line => line.some((p, i) => {
                const q = line[i + 1]
                return q && p.y === q.y && p.y * RM_SCALE > 55 && p.y * RM_SCALE < 95 &&
                    Math.min(p.x, q.x) * RM_SCALE < 100 && Math.max(p.x, q.x) * RM_SCALE > 100
            })), geo + ' / ' + dash).toBe(true)
        }
    }
})

test('only closed freehand paths, sticky notes and closed arrowheads get fill ink', () => {
    const path = b64Vecs.encodePoints(vertices.map(p => ({ ...p, z: 0.5 })))
    const draw = { size: 'm', dash: 'solid', isComplete: true, segments: [{ type: 'free', path }] }
    const line = { vertices: vertices.slice(0, 2) }
    expect(project('note', {}, { vertices, isClosed: true }).length).toBeGreaterThan(1)
    for (const fill of DefaultFillStyle.values) {
        expect(project('draw', { ...draw, fill, isClosed: false }, null)).toHaveLength(1)
        expect(project('draw', { ...draw, fill, isClosed: true }, null).length > 1).toBe(fill !== 'none')
        const unlined = project('draw', { ...draw, fill, isClosed: true, dash: 'none' }, null)
        expect(unlined).toHaveLength(project('draw', { ...draw, fill, isClosed: true }, null).length - 1)
        expect(project('arrow', { fill, arrowheadEnd: 'arrow' }, line)).toHaveLength(2)
        for (const arrowheadEnd of ['triangle', 'dot', 'square', 'diamond', 'inverted']) {
            expect(project('arrow', { fill, arrowheadEnd }, line).length > 2).toBe(fill !== 'none')
        }
    }
})

test('a borderless rectangle exports only its fill strokes', () => {
    for (const fill of DefaultFillStyle.values) {
        const props = { geo: 'rectangle', dash: 'none', fill, scale: 1, size: 'm', w: 200, h: 150, growY: 0 }
        const shape = { id: 'shape:demo', props } as TLGeoShape
        const geometry = defaultGeoTypeDefinitions.rectangle.getPath(200, 150, shape).toGeometry()
        const lines = project('geo', props, geometry)
        expect(lines.length > 0).toBe(fill !== 'none')
        expect(lines.every(line => line.every(p => p.y > 0 && p.y * RM_SCALE < 150))).toBe(true)
    }
})

test('the sync guide’s 40 × 24 rectangle becomes eight diagonals and one outline in the .rm file', () => {
    const props = { geo: 'rectangle', dash: 'solid', fill: 'pattern', scale: 1, size: 'm', w: 40, h: 24, growY: 0 }
    const shape = { id: 'shape:demo', props } as TLGeoShape
    const geometry = defaultGeoTypeDefinitions.rectangle.getPath(40, 24, shape).toGeometry()
    const lines = project('geo', props, geometry)
    expect(lines).toHaveLength(9)
    const diagonals = lines.filter(line => line.every(p =>
        Math.abs(p.x + p.y - line[0]!.x - line[0]!.y) * RM_SCALE < 0.02))
    expect(diagonals).toHaveLength(8)
    expect(project('geo', { ...props, dash: 'none' }, geometry)).toEqual(diagonals)
})

test('pattern fill stays clipped, evenly spaced and diagonal in the rotated shape', () => {
    const transform = Mat.Translate(320, 90).rotate(Math.PI / 3)
    const inverse = Mat.Inverse(transform)
    // The writer rounds each endpoint coordinate to 0.01 native units.
    const tolerance = 0.02 * RM_SCALE
    for (const scale of [1, 1.5]) {
        const props = { geo: 'rectangle', dash: 'none', fill: 'pattern', scale, size: 'm', w: 200, h: 150, growY: 0 }
        const lines = project('geo', props, { vertices, isClosed: true }, transform)
        const offsets = lines.map(line => {
            const local = line.map(p => Mat.applyToPoint(inverse, { x: p.x * RM_SCALE, y: p.y * RM_SCALE }))
            const offset = local[0]!.x + local[0]!.y
            expect(local.every(p => p.x > 0 && p.x < 200 && p.y > 0 && p.y < 150)).toBe(true)
            // No connector from the end of one diagonal to the next.
            expect(local.every(p => Math.abs(p.x + p.y - offset) < tolerance)).toBe(true)
            return offset
        }).sort((a, b) => a - b)
        expect(offsets.length).toBeGreaterThan(25)
        expect(offsets.every((value, i) => !i || Math.abs(value - offsets[i - 1]! - 8 * scale) < tolerance)).toBe(true)
    }
})

test('an unpainted rectangle keeps its stored slot through native replay and deletion', () => {
    const doc = RmDocument.empty(authorUuid)
    const overlay: OverlayDocument = { shapes: [] }
    const version = { ts: 1, actor: authorUuid }
    const rectangle = (name: string, index: string, dash: string) => ({
        id: 'shape:' + name, type: 'geo', parentId: 'page:p', x: 0, y: 0, rotation: 0, index,
        props: { geo: 'rectangle', dash, fill: 'none', scale: 1, size: 'm', w: 200, h: 150, growY: 0 },
    })
    const empty = rectangle('empty', 'a1', 'none')
    const box = rectangle('box', 'a2', 'solid')
    const loose = { id: 'shape:pen', type: 'draw', parentId: 'page:p', index: 'a0' }
    let shapes = [loose, empty, box]
    let writes = 0
    const controller = Object.assign(Object.create(StudioController.prototype), {
        editor: {
            getShapePageTransform: () => Mat.Translate(0, 0),
            getShapeGeometry: () => ({ vertices, isClosed: true }),
            getCurrentPageShapes: () => shapes,
            run: (fn: () => void) => fn(),
            updateShapes(updates: { id: string; index: string }[]) {
                writes++
                shapes = shapes.map(s => ({ ...s, ...updates.find(u => u.id === s.id) }))
            },
        },
        pending: new Map(), overlayLayers: new Map(), session: { currentOverlay: overlay },
    })
    const ops = [empty, box].map(s => controller.projectShape(s, version, undefined, version))
    applyOps(doc, overlay, ops, { authorUuid })
    expect(overlay.shapes.find(s => s.shapeId === empty.id)!.rendered).toEqual([])
    const line = doc.blocks.find(b => b.type === 'sceneLineItem')!.line!
    const pen = doc.appendLine(line, { authorUuid })
    const resolver = new RefResolver(doc)
    controller.inkShapes = new Map([[itemRefKey(resolver.toRef(pen.itemId)!), loose.id]])
    const saved = doc.serialize()
    const replay = (expected: string[]) => {
        const json = JSON.stringify(overlay)
        controller.session = { document: RmDocument.parse(doc.serialize()), currentOverlay: JSON.parse(json) }
        controller.applyBrowserOrder()
        const stack = () => shapes.slice().sort((a, b) => a.index < b.index ? -1 : 1).map(s => s.id)
        expect(stack()).toEqual(expected)
        writes = 0
        controller.applyBrowserOrder()
        expect(writes).toBe(0)
        expect(stack()).toEqual(expected)
        expect(controller.session.document.serialize()).toEqual(saved)
        expect(JSON.stringify(controller.session.currentOverlay)).toBe(json)
    }
    replay([empty.id, box.id, loose.id])
    applyOps(doc, overlay, [{ type: 'remove-shape', shapeId: empty.id, version: { ...version, ts: 2 } }], { authorUuid })
    shapes = shapes.filter(s => s.id !== empty.id)
    replay([box.id, loose.id])
})

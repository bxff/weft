import { expect, test } from 'bun:test'
import { createTLStore, GeoShapeUtil, DefaultFillStyle, Mat, b64Vecs, defaultGeoTypeDefinitions, type TLGeoShape } from 'tldraw'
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
    const note = project('note', {}, { vertices, isClosed: true })
    expect(note).toHaveLength(1)
    expect(note[0]!.some(p => p.y * RM_SCALE > 140)).toBe(true)
    expect(note[0]!.every(p => p.x > 0 && p.x * RM_SCALE < 200)).toBe(true)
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

test('the sync guide’s 40 × 24 rectangle has one paper base, 15 three-dash tiles and one outline', () => {
    const props = { geo: 'rectangle', dash: 'solid', fill: 'pattern', scale: 1, size: 'm', w: 40, h: 24, growY: 0 }
    const shape = { id: 'shape:demo', props } as TLGeoShape
    const geometry = defaultGeoTypeDefinitions.rectangle.getPath(40, 24, shape).toGeometry()
    const lines = project('geo', props, geometry)
    expect(lines).toHaveLength(47)
    expect(lines[0]!.length).toBeGreaterThan(20)
    expect(lines.at(-1)!.some(p => p.x === 0)).toBe(true)
    const tiles = new Set<string>()
    for (const line of lines.slice(1, -1)) {
        expect(line).toHaveLength(2)
        const a = line[0]!, b = line[1]!
        const x = a.x * RM_SCALE, y = a.y * RM_SCALE
        const i = Math.floor(x / 8), j = Math.floor(y / 8)
        const k = Math.round(((x - 8 * i) * 1.5 - 1) / 4)
        expect(k >= 0 && k <= 2).toBe(true)
        expect(x).toBeCloseTo(i * 8 + (1 + 4 * k) * 2 / 3)
        expect(y).toBeCloseTo(j * 8 + (3 + 4 * k) * 2 / 3)
        expect(b.x * RM_SCALE).toBeCloseTo(i * 8 + (3 + 4 * k) * 2 / 3)
        expect(b.y * RM_SCALE).toBeCloseTo(j * 8 + (1 + 4 * k) * 2 / 3)
        tiles.add([i, j, k].join())
    }
    expect(tiles.size).toBe(45)
    expect(project('geo', { ...props, dash: 'none' }, geometry)).toEqual(lines.slice(0, -1))
})

test('pattern stays clipped to a scaled, rotated shape and maintains the local tile phase', () => {
    const transform = Mat.Translate(320, 90).rotate(Math.PI / 3)
    const inverse = Mat.Inverse(transform)
    const tolerance = 0.02 * RM_SCALE
    for (const scale of [1, 1.5]) {
        const props = { geo: 'rectangle', dash: 'none', fill: 'pattern', scale, size: 'm', w: 200, h: 150, growY: 0 }
        const [base, ...lines] = project('geo', props, { vertices, isClosed: true }, transform)
        expect(base!.length).toBeGreaterThan(90)
        expect(lines.length).toBeGreaterThan(550)
        const rows = new Set<number>()
        const full = lines.filter(line => line[0]!.width === Math.round(1.25 * scale * 4 / RM_SCALE))
        expect(full).toHaveLength(scale === 1 ? 1400 : 634)
        expect(lines.length - full.length).toBe(scale === 1 ? 25 : 0)
        for (const line of full) {
            const local = line.map(p => Mat.applyToPoint(inverse, { x: p.x * RM_SCALE, y: p.y * RM_SCALE }))
            const offset = local[0]!.x + local[0]!.y
            const row = Math.round(offset / scale * 3 / 8)
            expect(Math.abs(offset - row * scale * 8 / 3)).toBeLessThan(tolerance)
            rows.add(row)
            const radius = line[0]!.width * RM_SCALE / 8 - tolerance
            expect(local.every(p => p.x >= radius && p.x <= 200 - radius && p.y >= radius && p.y <= 150 - radius)).toBe(true)
            expect(local.every(p => Math.abs(p.x + p.y - offset) < tolerance)).toBe(true)
            expect(local[1]!.x - local[0]!.x).toBeLessThan(4 * scale / 3 + tolerance)
        }
        expect(rows.size).toBeGreaterThan(80)
        // The bottom edge includes the tips of one more row of
        // capsules at scale 1. They have a thinner nib and multiple passes.
        const tips = lines.slice(full.length)
        expect(lines.slice(0, full.length)).toEqual(full)
        const tileColumns = new Set<number>()
        for (const line of tips) {
            expect(line).toHaveLength(6)
            const radius = line[0]!.width * RM_SCALE / 8
            const local = line.map(p => Mat.applyToPoint(inverse, { x: p.x * RM_SCALE, y: p.y * RM_SCALE }))
            const column = Math.floor(local[0]!.x / 8)
            tileColumns.add(column)
            for (const p of local) {
                expect(p.x - column * 8).toBeWithin(0, 8)
                expect(p.y).toBeGreaterThan(148)
                expect(p.y + radius).toBeLessThanOrEqual(150)
            }
        }
        expect(tileColumns.size).toBe(tips.length)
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

test('a rejected fill keeps the entire batch until the user corrects it, including order and the latest pose', async () => {
    const store = createTLStore()
    const make = (i: number, h: number) => ({
        id: 'shape:card' + i, index: 'a' + i, type: 'geo', typeName: 'shape', parentId: 'page:main',
        x: 0, y: 0, rotation: 0, opacity: 1, isLocked: false, meta: {},
        props: { ...GeoShapeUtil.prototype.getDefaultProps(), w: 40, h, fill: 'fill', dash: 'solid' },
    }) as TLGeoShape
    const first = make(1, 40), second = make(2, 15000)
    store.put([first, second])
    const editor = {
        store, getShape: (id: TLGeoShape['id']) => store.get(id),
        getCurrentPageShapesSorted: () => [first, second], getEditingShapeId: () => null,
        getShapePageTransform: (s: TLGeoShape) => Mat.Translate(s.x, s.y),
        getShapeGeometry: (shape: TLGeoShape) => defaultGeoTypeDefinitions.rectangle
            .getPath(shape.props.w, shape.props.h, shape).toGeometry(),
    }
    const version = { actor: authorUuid, ts: 1 }
    const doc = RmDocument.empty(authorUuid), overlay: OverlayDocument = { shapes: [] }
    const pending = new Map([first, second].map(s => [s.id, { kind: 'overlay', projection: 'content', version }]))
    const orderedInk = new Set([first.id])
    const errors: string[] = [], status: boolean[] = []
    let saves = 0
    const controller = Object.assign(Object.create(StudioController.prototype), {
        editor, session: { document: doc, currentOverlay: overlay }, pending, orderedInk,
        opts: { notebook: { pendingShapes: (v: boolean) => status.push(v), status: (v: { error: string }) => errors.push(v.error) } },
        overlayLayers: new Map(), textCommands: [], pendingCommands: new Set(),
        capturePaintOrder: () => false, applyDeferredOpacity: () => {}, rebuildSceneWhenIdle: () => {},
        applyLocal: async (ops: LocalOp[]) => { saves++; applyOps(doc, overlay, ops, { authorUuid }) },
    })
    await expect(controller.flush()).rejects.toThrow(/too complex/)
    expect(controller.hasUnsavedEdits).toBe(true)
    expect(pending.size).toBe(2)
    expect(orderedInk.has(first.id)).toBe(true)
    expect(saves).toBe(0)
    expect(status).toEqual([])
    expect(errors[0]).toMatch(/unsaved.*Reduce/)
    store.put([{ ...first, x: 24 }, make(2, 40)])
    await controller.flush()
    expect(saves).toBe(1)
    expect(controller.hasUnsavedEdits).toBe(false)
    expect(status).toEqual([false])
    expect(overlay.shapes.map(s => [s.shapeId, s.x])).toEqual([[first.id, 24], [second.id, 0]])
    expect([...RmDocument.parse(doc.serialize()).tree().walk()].length).toBeGreaterThanOrEqual(4)
    await controller.flush()
    expect(saves).toBe(1)
    store.dispose()
})

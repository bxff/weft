import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { ArrowShapeUtil, Mat, PageRecordType, b64Vecs, createShapeId, createTLStore, type IndexKey, type TLArrowShape } from 'tldraw'
import { RmDocument, crdtId, tombstoneItem } from '@weft/rm-format'
import { polylineToPoints } from '@weft/rm-ink/pure'
import { OfflineSession, RefResolver, itemRefKey, layerIdToRef, layerKey, type LocalOp, type OverlayDocument, type PageJournal } from '@weft/sync-engine'
import { applyOps } from '../../../../../packages/sync-engine/src/apply-ops'
import { isPageOverlay } from '../../../../../packages/sync-engine/src/types'
import { StudioController } from './controller'
import { clipboardImage } from './clipboard'

test('matching a pair of accepted strokes stops after both, but a rebased shape or tombstone still wins', async () => {
    const authorUuid = 'c8050a7c-9999-4999-a999-000000000001'
    const path = b64Vecs.encodePoints([{ x: 1, y: 1, z: 0.5 }, { x: 8, y: 8, z: 0.5 }])
    const shapes = ['shape:a', 'shape:b'].map((id, index) => ({
        id, type: 'draw', parentId: 'page:one', x: index * 10, y: 0, rotation: 0, index: 'a' + index, meta: {},
        props: { size: 'm', fill: 'none', dash: 'solid', isComplete: true, segments: [{ type: 'free', path }] },
    }))
    for (const peer of ['none', 'reparent', 'erase']) {
        const doc = RmDocument.empty(authorUuid)
        const layer = layerIdToRef(doc, doc.defaultLayerId()!)
        let reads = 0, reconciled = 0
        const journal: PageJournal = {
            revision: '1', authorUuid, doc, overlay: { shapes: [] },
            async commit(parent, ops) {
                expect(parent).toBe('1')
                const saved = RmDocument.parse(doc.serialize())
                const overlay: OverlayDocument = { shapes: [] }
                const result = applyOps(saved, overlay, ops, { authorUuid })
                expect(overlay.shapes.map(s => s.shapeId)).toEqual(shapes.map(s => s.id))
                for (let i = 0; i < 100; ++i) overlay.shapes.push({
                    shapeId: 'shape:tail' + i, kind: 'group', x: 0, y: 0, rotation: 0, props: {},
                    state: 'live', rendered: [], renderRevision: '', version: { ts: 1, actor: 'peer' },
                })
                const second = overlay.shapes[1]!
                const version = { ts: second.version.ts, actor: 'z-peer' }
                if (peer === 'reparent') Object.assign(second, { parentId: 'shape:tail0', version })
                if (peer === 'erase') applyOps(saved, overlay,
                    [{ type: 'remove-shape', shapeId: second.shapeId, version }], { authorUuid })
                expect(isPageOverlay(overlay)).toBe(true)
                expect(isPageOverlay({ shapes: [...overlay.shapes, overlay.shapes[0]] })).toBe(false)
                // Count only the pass after the actual journal result replaces the input view.
                for (const row of overlay.shapes) {
                    const id = row.shapeId
                    Object.defineProperty(row, 'shapeId', { get() { reads++; return id } })
                }
                return { revision: '2', doc: saved, overlay, ...result }
            },
        }
        const controller = Object.assign(Object.create(StudioController.prototype), {
            session: new OfflineSession(journal, () => {}), opts: { clientId: 'local', notebook: { journal } },
            editor: {
                getShape: (id: string) => shapes.find(s => s.id === id),
                getShapePageTransform: (s: typeof shapes[number]) => Mat.Translate(s.x, s.y),
                getCurrentPageShapesSorted: () => shapes,
                store: { _flushHistory() {} }, inputs: { getIsPointing: () => false },
            },
            activeLayer: layer, pending: new Map(), heldInputs: new Set(), issuedShapeVersions: new Map(),
            projectedShapeIds: new Set(), orderedInk: new Set(), overlayLayers: new Map(), reconcileToSessionState: () => { reconciled++ },
        })
        for (const { id } of shapes) controller.editOverlay(id).projection = 'content'
        await controller.flush()
        expect(reconciled).toBe(peer === 'none' ? 0 : 1)
        expect([...controller.overlayLayers]).toEqual(peer === 'none' ? shapes.map(s => [s.id, layer]) : [])
        expect(reads).toBeLessThanOrEqual(peer === 'erase' ? 101 : 2)
    }
})

test.each(['live', 'erased'])('clipboard image binding and order share one accepted Mako scene (%s)', async state => {
    const erased = state === 'erased'
    const doc = RmDocument.parse(readFileSync(new URL('../../../../../fixtures/mako-p1.rm', import.meta.url)))
    const authorUuid = 'c8050a7c-9999-4999-a999-000000000001'
    const file = readFileSync(new URL('../../../../../fixtures/test-photo.png', import.meta.url))
    const pasted = clipboardImage(file, 'image/png', 'data:image/png;base64,' + file.toString('base64'), 58, 96)
    const { asset, assetUuid } = pasted
    const refs = new RefResolver(doc)
    const pen = (clock: number, index: string) => ({
        id: 'shape:' + clock, type: 'draw', parentId: 'page:one', index,
        key: itemRefKey(refs.toRef(crdtId(1, clock))!),
    })
    // The SDK places the image between two children of one anchored group.
    // Native order must put it before the whole group, unless it was erased.
    const a = pen(19585, 'a1'), b = pen(19586, 'a3')
    const photo = { id: 'shape:photo', type: 'image', parentId: 'page:one', index: 'a2', x: 0, y: 0, rotation: 0,
        meta: {}, props: { assetId: asset.id, w: 50, h: 60, flipX: false, flipY: false } }
    const shapes = [a, photo, b]
    let builds = 0
    const journal: PageJournal = {
        revision: '1', authorUuid, doc, overlay: { shapes: [] },
        async commit(_, ops) {
            const saved = RmDocument.parse(doc.serialize())
            const overlay = { shapes: [] }
            const result = applyOps(saved, overlay, ops, { authorUuid })
            const info = saved.blocks.find(block => block.type === 'sceneImageInfo')!
            const entry = info.images.find(row => row.uuid === assetUuid)!
            entry.filename = { timestamp: saved.nextId('c8050a7c-9999-4999-a999-000000000002'), value: 'accepted.png' }
            if (erased) {
                const image = saved.blocks.findLast(block => block.type === 'sceneImageItem')!
                const removed = { ...image }
                tombstoneItem(removed)
                saved.blocks.push(removed)
            }
            const accepted = RmDocument.parse(saved.serialize())
            const tree = accepted.tree.bind(accepted)
            accepted.tree = () => { builds++; return tree() }
            return { revision: '2', doc: accepted, overlay, ...result }
        },
    }
    const controller = Object.assign(Object.create(StudioController.prototype), {
        session: new OfflineSession(journal, () => {}), opts: { notebook: { journal } },
        pending: new Map([[photo.id, { kind: 'image' }]]), heldInputs: new Set(), orderedInk: new Set(), erased: new Map(),
        inkShapes: new Map([[a.key, a.id], [b.key, b.id]]), inkShapeOff: new Map(), anchors: new WeakMap(), inkImageSources: new Map(),
        clipboardImages: new WeakMap([[asset, { ...pasted, layer: null }]]),
        editor: {
            getShape: (id: string) => shapes.find(s => s.id === id), getShapePageTransform: () => Mat.Translate(0, 0),
            getAsset: (id: string) => id === asset.id ? asset : undefined,
            getCurrentPageShapesSorted: () => shapes, getCurrentPageShapes: () => shapes,
            store: { _flushHistory() {}, mergeRemoteChanges: (fn: () => void) => fn() },
            run: (fn: () => void) => fn(), inputs: { getIsPointing: () => false },
            updateShapes: (rows: { id: string; index: string }[]) => {
                for (const row of rows) shapes.find(s => s.id === row.id)!.index = row.index
            },
        },
    })
    await controller.flush()
    expect([...controller.inkImageSources.values()].map(image => image.filename)).toEqual(erased ? [] : ['accepted.png'])
    expect(shapes.toSorted((l, r) => l.index < r.index ? -1 : 1).map(s => s.id))
        .toEqual(erased ? [a.id, photo.id, b.id] : [photo.id, a.id, b.id])
    expect(builds).toBe(1)
    controller.applyBrowserOrder()
    expect(builds).toBe(2)
})

function layeredCanvas() {
    const authorUuid = 'c8050a7c-9999-4999-a999-000000000001'
    const doc = RmDocument.empty(authorUuid), overlay: OverlayDocument = { shapes: [] }
    const lower = layerIdToRef(doc, doc.defaultLayerId()!)
    const upper = layerIdToRef(doc, doc.createLayer('Upper', { authorUuid }))
    const version = { ts: 1, actor: 'local' }
    const points = polylineToPoints([{ x: 1, y: 2 }, { x: 3, y: 4 }], { width: 3 })
    const mark = (id: string, index: string): Extract<LocalOp, { type: 'upsert-shape' }> => ({
        type: 'upsert-shape', parts: [{ partKey: 'whole', strokes: [{ points, color: 'black' }] }],
        shape: { shapeId: id, kind: 'geo', x: 0, y: 0, rotation: 0, props: {}, browserIndex: index,
            renderRevision: id, version },
    })
    const page = 'page:one'
    const older = { id: 'shape:old', type: 'geo', index: 'a1', parentId: page }
    const leaf = { id: 'shape:new', type: 'geo', index: 'a2', parentId: page }
    const shapes = [older, leaf]
    applyOps(doc, overlay, [{ ...mark(older.id, older.index), layer: upper }], { authorUuid })
    let walks = 0
    const controller = Object.assign(Object.create(StudioController.prototype), {
        session: { document: doc, currentOverlay: overlay }, pending: new Map(), inkShapes: new Map(),
        layerOrder: { layers: new Map([[layerKey(lower), 0], [layerKey(upper), 1]]), ink: new Map() },
        overlayLayers: new Map([[older.id, upper]]), hasHiddenLayers: false,
        editor: {
            getCurrentPageId: () => page,
            getSortedChildIdsForParent: (id: string) => shapes.filter(s => s.parentId === id).map(s => s.id),
            getCurrentPageShapesSorted: () => { walks++; return shapes },
            getCurrentPageShapes: () => shapes, run: (fn: () => void) => fn(),
            updateShapes: (rows: { id: string; index: string }[]) => {
                for (const row of rows) shapes.find(s => s.id === row.id)!.index = row.index
            },
        },
    })
    return { controller, doc, overlay, older, leaf, shapes, lower, upper, authorUuid, walks: () => walks,
        op: mark(leaf.id, leaf.index), item: overlay.shapes[0]!.rendered[0]!.items[0]! }
}

test.each(['default', 'explicit', 'upper'])('terminal ink uses the accepted layer order without a pre-save scene walk (%s)', target => {
    const { controller, doc, overlay, authorUuid, shapes, leaf, older, op, walks, lower, upper } = layeredCanvas()
    if (target !== 'upper') {
        shapes.reverse()
        op.shape.browserIndex = leaf.index = 'a0'
    }
    if (target !== 'default') op.layer = target === 'upper' ? upper : lower
    const regular = structuredClone(op)
    expect(controller.capturePaintOrder([op], new Map(), [], new Set())).toBeTrue()
    expect(walks()).toBe(0)
    // Include an unrelated, absent opacity target to force ordinary batch resolution.
    const batch: LocalOp[] = [regular, {
        type: 'set-opacity', shapeId: 'shape:missing', opacity: 0.5, version: op.shape.version,
    }]
    controller.capturePaintOrder(batch, new Map(), [], new Set())
    expect(walks()).toBe(1)
    const full = RmDocument.parse(doc.serialize()), expected = structuredClone(overlay)
    applyOps(full, expected, batch, { authorUuid })
    applyOps(doc, overlay, [op], { authorUuid })
    expect(doc.serialize()).toEqual(full.serialize())
    expect(overlay).toEqual(expected)
    controller.session.document = RmDocument.parse(doc.serialize())
    controller.applyBrowserOrder()
    expect(older.index).toBe('a1')
    expect(leaf.index).toBe(op.shape.browserIndex!)
    expect(shapes.toSorted((a, b) => a.index < b.index ? -1 : 1).map(s => s.id))
        .toEqual(target === 'upper' ? [older.id, leaf.id] : [leaf.id, older.id])
})

test('a same-layer successor, nested child or pending native reorder still resolves the full stack', () => {
    for (const nested of [false, true]) {
        const { controller, shapes, op, upper, leaf, older, walks, item } = layeredCanvas()
        op.layer = upper
        if (nested) older.parentId = leaf.id
        else older.index = 'a3'
        shapes.reverse()
        controller.capturePaintOrder([op], new Map(), [], new Set())
        expect(walks()).toBe(1)
        expect(op.paint?.before).toEqual(item)
    }
    const { controller, older, overlay, op, item, walks } = layeredCanvas()
    controller.inkShapes.set(itemRefKey(item), older.id)
    overlay.shapes = []
    const ops: LocalOp[] = [op]
    controller.capturePaintOrder(ops, new Map(), [], new Set([older.id]))
    expect(walks()).toBe(1)
    expect(ops[1]).toMatchObject({ type: 'set-ink-index', item })
})

test('terminal placement cannot redirect a layer whose author is unknown', () => {
    const { controller, doc, authorUuid, overlay, op, walks } = layeredCanvas()
    op.layer = { authorUuid: 'c8050a7c-9999-4999-a999-000000000002', clock: 77 }
    expect(controller.capturePaintOrder([op], new Map(), [], new Set())).toBeTrue()
    expect(walks()).toBe(0)
    expect(() => applyOps(doc, overlay, [op], { authorUuid })).toThrow('missing or ambiguous author')
})

test('the highest native arrow endpoint wins in either binding order, unless explicitly placed below it', () => {
    const doc = RmDocument.parse(readFileSync(new URL('../../../../../fixtures/mako-p1.rm', import.meta.url)))
    const refs = new RefResolver(doc)
    const parentId = 'page:one'
    const ink = [317, 19585, 19586].map((clock, i) => ({
        id: 'shape:' + clock, type: 'draw', parentId, index: ['a1', 'a2', 'a4'][i]!, meta: { rmBrush: 'pen' },
        item: refs.toRef(crdtId(1, clock))!,
    }))
    const capture = (bindings: number[], index = 'a3') => {
        const arrow = { id: 'shape:arrow', type: 'arrow', parentId, index, meta: {} }
        const controller = Object.assign(Object.create(StudioController.prototype), {
            session: { document: doc, currentOverlay: { shapes: [] } },
            inkShapes: new Map(ink.map(s => [itemRefKey(s.item), s.id])),
            editor: {
                getShape: (id: string) => ink.find(s => s.id === id),
                getBindingsFromShape: () => bindings.map(clock => ({ toId: 'shape:' + clock })),
                getCurrentPageShapesSorted: () => [...ink, arrow].sort((a, b) => a.index < b.index ? -1 : 1),
            },
        })
        const op: LocalOp = { type: 'set-browser-index', shapeId: arrow.id, index, version: { ts: 1, actor: 'local' } }
        controller.capturePaintOrder([op], new Map(), [], new Set())
        return [op.paint?.above?.clock, op.paint?.before?.clock]
    }
    expect(capture([317, 19585])).toEqual([19585, 19586])
    expect(capture([19585, 317])).toEqual([19585, 19586])
    expect(capture([317, 19585], 'a1V')).toEqual([undefined, 19585])
    expect(capture([])).toEqual([undefined, 19586])
})

test('an index-only SDK follow-up cannot undo native order, while real edits reach the store', () => {
    const store = createTLStore()
    const key = (value: string) => value as IndexKey
    const page = PageRecordType.create({ name: 'Test', index: key('a1') })
    const arrow: TLArrowShape = {
        typeName: 'shape', type: 'arrow', parentId: page.id, id: createShapeId(), index: key('a2'),
        x: 0, y: 0, rotation: 0, opacity: 1, isLocked: false, meta: {}, props: ArrowShapeUtil.prototype.getDefaultProps(),
    }
    store.put([page, arrow])
    const controller = Object.assign(Object.create(StudioController.prototype), {
        editor: { store, sideEffects: store.sideEffects }, remoteDepth: 0,
    })
    const stop = controller.guardNativeMarks()
    let attempts = 0, edits = 0
    store.sideEffects.registerAfterChangeHandler('shape', (_, after, source) => {
        if (source === 'remote') {
            attempts++
            store.put([{ ...after, index: key('a1'), ...(attempts > 1 && { x: 3 }) }])
        } else edits++
    })
    try {
        controller.remote(() => store.put([{ ...arrow, index: key('a5') }]))
        expect([attempts, edits, store.get(arrow.id)!.index]).toEqual([1, 0, key('a5')])
        store.put([{ ...arrow, index: key('a3') }])
        expect([edits, store.get(arrow.id)!.index]).toEqual([1, key('a3')])
        controller.remote(() => store.put([{ ...arrow, index: key('a8') }]))
        expect([attempts, edits, store.get(arrow.id)!.x]).toEqual([2, 2, 3])
    } finally { stop(); store.dispose() }
})

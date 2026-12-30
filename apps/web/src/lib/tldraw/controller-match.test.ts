import { expect, test } from 'bun:test'
import { Mat, b64Vecs } from 'tldraw'
import { RmDocument } from '@weft/rm-format'
import { OfflineSession, layerIdToRef, type OverlayDocument, type PageJournal } from '@weft/sync-engine'
import { applyOps } from '../../../../../packages/sync-engine/src/apply-ops'
import { isPageOverlay } from '../../../../../packages/sync-engine/src/types'
import { StudioController } from './controller'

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
            activeLayer: layer, pending: new Map(), issuedShapeVersions: new Map(), projectedShapeIds: new Set(),
            orderedInk: new Set(), overlayLayers: new Map(), reconcileToSessionState: () => { reconciled++ },
        })
        for (const { id } of shapes) controller.editOverlay(id).projection = 'content'
        await controller.flush()
        expect(reconciled).toBe(peer === 'none' ? 0 : 1)
        expect([...controller.overlayLayers]).toEqual(peer === 'none' ? shapes.map(s => [s.id, layer]) : [])
        expect(reads).toBeLessThanOrEqual(peer === 'erase' ? 101 : 2)
    }
})

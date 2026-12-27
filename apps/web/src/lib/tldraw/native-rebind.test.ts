import { expect, test } from 'bun:test'
import { Mat, TextShapeUtil, toRichText } from 'tldraw'
import type { OverlayShape } from '@weft/sync-engine'
import { StudioController } from './controller'

test('a native label change updates the visible text once and replay preserves its derived index', () => {
    const record: OverlayShape = {
        shapeId: 'shape:label', kind: 'text', props: { richText: toRichText('abc') },
        x: 3, y: 4, rotation: 0, renderRevision: '', state: 'live', rendered: [],
        version: { ts: 5, actor: 'browser' }, browserIndex: 'a1',
    }
    type Row = { id: string; x: number; y: number; rotation: number; index: string; props: unknown; meta: { detached: boolean } }
    const defaults = TextShapeUtil.prototype.getDefaultProps()
    const rows = new Map<string, Row>()
    let writes = 0
    const save = (changes: Row[]) => {
        writes += changes.length
        for (const row of changes) rows.set(row.id, structuredClone(row))
    }
    const pose = ({ x, y, rotation }: Row) => Mat.Translate(x, y).rotate(rotation)
    const controller = Object.assign(Object.create(StudioController.prototype), {
        editor: {
            getCurrentPageId: () => 'page:sheet', getShape: (id: string) => rows.get(id),
            getShapeLocalTransform: pose, getShapePageTransform: pose,
            getShapeUtil: () => TextShapeUtil.prototype,
            createShapes: save, store: { put: save },
            updateShapes: () => { throw Error('Remote text ran local resizing hooks') },
        },
        session: { currentOverlay: { shapes: [record] } }, pending: new Map(), inkShapes: new Map(),
        canvasHistory: { stamps: () => [] }, canRenderOverlayShape: () => true,
        renderInkItems() {}, applyLayerVisibility() {}, applyBrowserOrder() {},
    })
    const show = () => controller.renderSceneShapes(new Set(), new Set())
    const replay = () => {
        const previousIndex = rows.get(record.shapeId)?.index
        writes = 0
        show()
        expect(writes).toBe(1)
        const row = rows.get(record.shapeId)!
        expect(row.index).toBe(previousIndex ?? record.browserIndex!)
        expect(row.props).toEqual({ ...defaults, ...(record.props as object) })
        expect(row.x).toBe(record.x)
        expect(row.meta.detached).toBe(record.state === 'detached')
        row.index = 'a0V'
        writes = 0
        show()
        expect(writes).toBe(0)
        expect(rows.get(record.shapeId)!.index).toBe('a0V')
    }
    replay()
    record.props = { richText: toRichText('abc'), textAlign: 'middle' }
    replay()
    record.props = { richText: toRichText('abc') }
    replay()
    expect(rows.get(record.shapeId)!.props).toMatchObject({ textAlign: 'start' })
    record.props = { richText: toRichText('ab') }
    replay()
    record.x += 14
    replay()
    record.state = 'detached'
    replay()
})

test('detached ink refresh waits for a successful save and consumes each request once', () => {
    const calls: string[] = []
    const controller = Object.assign(Object.create(StudioController.prototype), {
        session: { pendingCount: 1 }, detachedErasePending: true,
        editor: { store: { _flushHistory: () => calls.push('drain') } },
        reconcileToSessionState: () => calls.push('refresh'),
    })
    controller.refreshDetachedErase()
    expect(calls).toEqual([])
    controller.session.pendingCount = 0
    controller.refreshDetachedErase()
    controller.refreshDetachedErase()
    expect(calls).toEqual(['drain', 'refresh'])
})

test('a later layer or text save refreshes detached labels before preview', async () => {
    for (const via of ['layer', 'text', 'preview']) {
        const accepted = { richText: toRichText('ab') }
        const row = { id: 'shape:label', meta: { detached: true }, props: { richText: toRichText('abc') } }
        const session = {
            pendingCount: via === 'preview' ? 0 : 1,
            apply: (_: unknown, paint: () => void) => { session.pendingCount = 0; paint() },
            applyStableLocalBatch: () => { session.pendingCount = 0; return Promise.resolve({ saved: {} }) },
        }
        let refreshed = 0
        const controller = Object.assign(Object.create(StudioController.prototype), {
            session, pendingCommands: new Set(), retryPhotos: new Map(), opts: { notebook: {} }, detachedErasePending: true,
            saveFailure: via === 'preview' ? null : Symbol(),
            editor: { store: { _flushHistory() {} }, getShape: () => row },
            applyLayerVisibility() {},
            reconcileToSessionState() { refreshed++; row.props = accepted },
            detachedSource: () => undefined,
        })
        if (via === 'layer') await controller.createLayer('test')
        if (via === 'text') await controller.saveText({ richText: toRichText('ab') })
        if (via === 'preview') await controller.previewReattachment(row.id)
        expect(refreshed).toBe(1)
        expect(row.props).toBe(accepted)
        expect(controller.detachedErasePending).toBe(false)
        expect(controller.saveFailure).toBeNull()
    }
})

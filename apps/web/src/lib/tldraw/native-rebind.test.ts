import { expect, test } from 'bun:test'
import { createShapeId, Mat, TextShapeUtil, toRichText, type Editor, type TLArrowShape, type TLShapeId } from 'tldraw'
import type { OverlayShape } from '@weft/sync-engine'
import { arrowRecordProps, restoreArrowLinks, unpackArrowProps } from './arrow-persistence'
import { StudioController } from './controller'

test('an unbound end retains only its untouched link to a detached target', () => {
    const link = { toId: createShapeId('box'), props: { terminal: 'start', normalizedAnchor: { x: 0.5, y: 0.5 },
        isPrecise: false, isExact: false, snap: 'none' } } as const
    const props = { start: { x: 4, y: 5 }, end: { x: 120, y: 5 } }
    const prior: OverlayShape = {
        shapeId: 'shape:arrow', kind: 'arrow', props: { ...props, weftArrowLinks: [link] },
        x: 1, y: 2, rotation: 0, renderRevision: '', state: 'live', rendered: [],
        version: { ts: 1, actor: 'browser' },
    }
    const links = (start = props.start, x = 1, detached = true, rotation = prior.rotation) => {
        const editor = {
            getBindingsFromShape: () => [],
            getShapePageTransform: () => Mat.Translate(x, 2).rotate(rotation),
            getShape: (id: string) => id === link.toId ? { meta: { detached } } : undefined,
        } as unknown as Editor
        const arrow = { type: 'arrow', props: { ...props, start, end: { x: 160, y: 0 } } } as TLArrowShape
        return unpackArrowProps(arrowRecordProps(editor, arrow, prior)).links
    }
    expect(links()).toEqual([link])
    expect(links({ x: 16, y: 5 })).toEqual([])
    expect(links(props.start, 35)).toEqual([])
    expect(links(props.start, 1, false)).toEqual([])
    prior.rotation = 1.5 * Math.PI
    expect(links()).toEqual([link])
    expect(links(props.start, 1, true, 0)).toEqual([])
})

test('a detached arrow never binds to a photo that reused the old editor ID', () => {
    const arrow = createShapeId('arrow'), old = createShapeId('photo'), actual = createShapeId('reopened')
    const props = { weftArrowLinks: [{ toId: old, props: {
        terminal: 'end', normalizedAnchor: { x: 0.25, y: 0.5 }, isPrecise: true, isExact: true, snap: 'edge',
    } }] }
    const created: TLShapeId[] = []
    const editor = {
        getShape: (id: TLShapeId) => id === arrow ? { id, type: 'arrow', meta: { detached: true } }
            : { id, type: 'image', meta: { rmBrush: 'rm-image' } },
        getCurrentPageShapeIds: () => new Set([old, actual, arrow]),
        getBindingsFromShape: () => [], canBindShapes: () => true,
        createBinding: ({ toId }: { toId: TLShapeId }) => created.push(toId),
    } as unknown as Editor
    restoreArrowLinks(editor, arrow, props, new Map([[old, undefined]]))
    expect(created).toEqual([])
    restoreArrowLinks(editor, arrow, props, new Map([[old, actual]]))
    expect(created).toEqual([actual])
})

test('pending paint order allows an endpoint to return, but pending arrow edits take precedence', () => {
    const arrow = createShapeId('arrow'), box = createShapeId('box')
    const props = { weftArrowLinks: [{ toId: box, props: {
        terminal: 'start', normalizedAnchor: { x: 0.5, y: 0.5 }, isPrecise: false, isExact: false, snap: 'none',
    } }] }
    const pending = new Map()
    const created: TLShapeId[] = []
    const controller = Object.assign(Object.create(StudioController.prototype), {
        session: { currentOverlay: { shapes: [{ shapeId: arrow, kind: 'arrow', props }] } },
        pending,
        editor: {
            getShape: (id: TLShapeId) => ({ id, type: id === arrow ? 'arrow' : 'geo', meta: {} }),
            getCurrentPageShapeIds: () => new Set([arrow, box]),
            getBindingsFromShape: () => [], canBindShapes: () => true,
            createBinding: ({ toId }: { toId: TLShapeId }) => created.push(toId),
        },
    })
    for (const edit of [{ kind: 'delete' }, ...['content', 'deferred', 'drawing'].map(projection => ({ kind: 'overlay', projection }))]) {
        pending.set(arrow, edit)
        controller.restoreOverlayArrowLinks()
        expect(created).toEqual([])
    }
    const order = { kind: 'overlay', projection: 'metadata', index: 'a2' }
    pending.set(arrow, order)
    controller.restoreOverlayArrowLinks()
    expect(created).toEqual([box])
    expect(pending.get(arrow)).toBe(order)
})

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
            session, pendingCommands: new Set(), opts: { notebook: {} }, detachedErasePending: true,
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

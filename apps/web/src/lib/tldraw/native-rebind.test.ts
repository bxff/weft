import { expect, test } from 'bun:test'
import { createShapeId, Mat, TextShapeUtil, toRichText, type TLPageId } from 'tldraw'
import { itemRefKey, RefResolver, type OverlayShape } from '@weft/sync-engine'
import { crdtIdKey, END_MARKER, Pen, PenColor, RmDocument, type Line } from '@weft/rm-format'
import { RM_SCALE } from '@weft/rm-ink'
import { pdfHighlightRecord } from './PdfHighlightShapeUtil'
import { StudioController } from './controller'
import { addInkGroup } from '../../../../../fixtures/text-group'

test('a nested visibility register masks descendants without hiding siblings or changing the saved ink', () => {
    const authorUuid = '88d9ec19-979a-4d44-8056-bfd889d42f93'
    const doc = RmDocument.empty(authorUuid)
    const holder = addInkGroup(doc, authorUuid)
    const child = addInkGroup(doc, authorUuid, holder.nodeId)
    const resolver = new RefResolver(doc)
    const inkShapes = new Map<string, string>()
    for (const [id, parentId] of [['parent', holder.nodeId], ['child', child.nodeId], ['sibling', doc.defaultLayerId()!]] as const) {
        const item = doc.appendLine({
            kind: 'line', tool: Pen.MARKER_2, color: PenColor.BLACK, thicknessScale: 1, startingLength: 0,
            timestamp: END_MARKER, moveId: null,
            points: [0, 10].map(x => ({ x, y: 0, speed: 60, width: 40, direction: 0, pressure: 120 })),
        }, { authorUuid, parentId })
        inkShapes.set(itemRefKey(resolver.toRef(item.itemId)!), id)
    }
    let hidden = new Set<string>()
    const controller = Object.assign(Object.create(StudioController.prototype), {
        session: { document: doc, currentOverlay: { shapes: [] } }, inkShapes, inkLineSources: inkShapes,
        detachedInk: new Set(), detachedShapes: new Set(), overlayLayers: new Map(),
        setHiddenShapes: (masked: Set<string>) => { hidden = masked },
    })
    const check = (...ids: string[]) => {
        const bytes = doc.serialize()
        controller.session.document = RmDocument.parse(bytes)
        controller.applyLayerVisibility()
        expect(hidden).toEqual(new Set(ids))
        expect(controller.session.document.serialize()).toEqual(bytes)
    }
    check()
    doc.setLayerVisible(child.nodeId, false, { authorUuid })
    check('child')
    doc.setLayerVisible(holder.nodeId, false, { authorUuid })
    check('parent', 'child')
    doc.setLayerVisible(child.nodeId, true, { authorUuid })
    check('parent', 'child')
    doc.blocks.push({ ...holder })
    doc.setLayerVisible(holder.nodeId, true, { authorUuid })
    check()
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

test('only a sequence of saved translations can reuse a pending stroke bitmap', () => {
    const authorUuid = '88d9ec19-979a-4d44-8056-bfd889d42f93'
    const document = RmDocument.empty(authorUuid)
    const first: Line = {
        kind: 'line', tool: Pen.MARKER_2, color: PenColor.BLACK, thicknessScale: 1, startingLength: 0,
        timestamp: END_MARKER, moveId: null,
        points: [0, 10].map(x => ({ x, y: 0, speed: 60, width: 40, direction: 0, pressure: 120 })),
    }
    let block = document.appendLine(first, { authorUuid })
    const target = () => new RefResolver(document).toRef(block.itemId)!
    const key = itemRefKey(target())
    const shape = { id: 'shape:ink', type: 'draw', parentId: 'page:sheet', opacity: 1,
        x: 0, y: 0, props: { scale: 1, scaleX: 1, scaleY: 1 }, meta: {} }
    const controller = Object.assign(Object.create(StudioController.prototype), {
        session: { document, nativeTarget: target }, editor: { getCurrentPageShapesSorted: () => [shape] },
        inkShapes: new Map([[key, shape.id]]), inkLineSources: new Map([[key, first]]),
        nativePlacements: new WeakMap(), dragSources: new WeakMap(), inkImageSources: new Map(),
        inkShapeOff: new Map([[key, { dx: 0, dy: 0, x: 0, y: 0 }]]), nativeColors: () => new Map(), isLayerHidden: () => false,
    })
    function save(edit?: (next: Line) => void) {
        const ref = target()
        const translation = { x: 1 / 3, y: 0 }
        const points = block.line!.points.map(p => ({ ...p, x: Math.fround(p.x + translation.x) }))
        const next = { ...block.line!, points, moveId: block.itemId }
        edit?.(next)
        block = document.appendLine(next, { authorUuid })
        shape.x = points[0]!.x * RM_SCALE
        controller.rebindTransformedInk([{ ref, translation, points }], new Map([[shape.id, controller.inkBinding(shape)]]))
        const stroke = controller.paperProInkScene().strokes[0]
        expect(stroke.line.points[0].x).toBe(points[0]!.x)
        return stroke.source
    }
    expect(save()).toBe(first)
    expect(save()).toBe(first)
    expect(save(line => line.points[1]!.pressure++)).toBe(block.line)
    expect(save(line => line.points[1]!.x++)).toBe(block.line)
    expect(save(line => line.color = PenColor.RED)).toBe(block.line)
    expect(save(line => line.startingLength++)).toBe(block.line)
})

test('a saved eraser follows text offsets and stays out of the editable shape bindings', () => {
    const authorUuid = '88d9ec19-979a-4d44-8056-bfd889d42f93'
    const doc = RmDocument.empty(authorUuid)
    const parentId = addInkGroup(doc, authorUuid).nodeId
    const line: Line = {
        kind: 'line', tool: Pen.FINELINER_2, color: PenColor.BLUE, thicknessScale: 2, startingLength: 0,
        timestamp: END_MARKER, moveId: null,
        points: [10, 70].map(x => ({ x, y: 50, speed: 0, width: 40, direction: 0, pressure: 128 })),
    }
    const mark = doc.appendLine(line, { authorUuid, parentId })
    const erase = doc.appendLine({ ...line, tool: Pen.ERASER, color: PenColor.BLACK }, { authorUuid, parentId })
    const key = itemRefKey(new RefResolver(doc).toRef(mark.itemId)!)
    const shape = { id: 'shape:ink', type: 'draw', parentId: 'page:sheet', opacity: 1,
        x: 0, y: 0, props: { scale: 1, scaleX: 1, scaleY: 1 }, meta: { weftAnchorY: 12 } }
    const text = { id: 'shape:device-text', type: 'device-text', opacity: 1, props: { richText: toRichText('abc') }, meta: {} }
    const controller = Object.assign(Object.create(StudioController.prototype), {
        session: { document: doc }, editor: {
            getCurrentPageShapesSorted: () => [text, shape],
            getRenderingShapes: () => [{ id: text.id, index: 1 }, { id: shape.id, index: 2 }],
        },
        inkShapes: new Map([[key, shape.id]]), inkLineSources: new Map([[key, mark.line]]),
        inkShapeOff: new Map([[key, { dx: 0, dy: 0, x: 0, y: 0 }]]),
        nativePlacements: new WeakMap(), dragSources: new WeakMap(), isLayerHidden: () => false,
        anchorOffsetByItem: () => new Map([[crdtIdKey(erase.itemId), { dx: 0, dy: shape.meta.weftAnchorY }]]),
    })
    const initial = controller.paperProInkScene()
    expect(initial.foreground).toEqual({ rgb: 255, zIndex: 2 })
    const [ink, mask] = initial.strokes
    expect(mask.layer).toBe(crdtIdKey(parentId))
    expect(mask.layer).toBe(ink.layer)
    expect(mask.line.points[0].y).toBe(62)
    expect(controller.paperProInkScene(true).strokes[1].line).toBe(mask.line)
    shape.meta.weftAnchorY += 20
    shape.x = RM_SCALE * 200
    const moved = controller.paperProInkScene(true)
    expect(moved.textZIndex).toBe(1)
    expect(moved.strokes[1].line.points[0]).toMatchObject({ x: 10, y: 82 })
    expect(moved.strokes[1].layerBounds.right).toBeGreaterThan(270)
    expect(mask.layerBounds.right).toBeLessThan(100)
    expect(controller.inkShapes.size).toBe(1)
    // An outline or checker overlay has no editable SDK shape either,
    // but it does not take an erase snapshot or restore a lower layer.
    for (const tool of [Pen.ERASER_AREA, Pen.ZOOM, Pen.SELECTION, Pen.MASKED_ERASER]) {
        erase.line!.tool = tool
        controller.session.document = RmDocument.parse(doc.serialize())
        const overlay = controller.paperProInkScene(true)
        expect(overlay.strokes).toHaveLength(2)
        expect(overlay.strokes[1].line.tool).toBe(tool)
        expect(overlay.strokes[1].line.points[0].y).toBe(82)
        expect(overlay.strokes[1].layerBounds).toBeUndefined()
        expect(controller.inkShapes.size).toBe(1)
    }
    doc.tombstone(erase.itemId)
    controller.session.document = RmDocument.parse(doc.serialize())
    expect(controller.paperProInkScene().strokes).toHaveLength(1)
})

test('a PDF keeps its native highlights in the erase snapshot while SDK overlays stay editable', () => {
    const authorUuid = '88d9ec19-979a-4d44-8056-bfd889d42f93'
    const doc = RmDocument.empty(authorUuid)
    const parentId = addInkGroup(doc, authorUuid).nodeId
    const line: Line = {
        kind: 'line', tool: Pen.MARKER_2, color: PenColor.WHITE, thicknessScale: 2, startingLength: 0,
        timestamp: END_MARKER, moveId: null,
        points: [10, 70].map(x => ({ x, y: 50, speed: 0, width: 40, direction: 0, pressure: 128 })),
    }
    const mark = doc.appendLine(line, { authorUuid, parentId })
    const stub = doc.appendLine(line, { authorUuid, parentId })
    const { line: _removed, ...base } = stub
    const glyph = { kind: 'glyphRange' as const, start: 0, length: 1, text: 'x', color: PenColor.GREEN,
        rectangles: [{ x: 12, y: 32, w: 20, h: 16 }] }
    doc.blocks[doc.blocks.indexOf(stub)] = { ...base, type: 'sceneGlyphItem', glyph }
    doc.appendLine({ ...line, tool: Pen.ERASER, color: PenColor.BLACK }, { authorUuid, parentId })
    const initial = doc.serialize()
    const resolver = new RefResolver(doc)
    const key = itemRefKey(resolver.toRef(mark.itemId)!)
    const highlightKey = itemRefKey(resolver.toRef(stub.itemId)!)
    const shape = { id: 'shape:ink', type: 'draw', parentId: 'page:sheet', opacity: 1,
        x: 0, y: 0, props: { scale: 1, scaleX: 1, scaleY: 1 }, meta: {} }
    const highlight = { ...pdfHighlightRecord(createShapeId('highlight'), glyph, undefined, { dx: 3, dy: 4 }, 'page:sheet' as TLPageId)!,
        opacity: 1, rotation: 0 }
    const overlay = { id: 'shape:sdk', type: 'geo', opacity: 1, meta: {} }
    const shapes = [shape, highlight, overlay]
    const controller = Object.assign(Object.create(StudioController.prototype), {
        session: { document: doc }, editor: { getCurrentPageShapesSorted: () => shapes },
        inkShapes: new Map([[key, shape.id], [highlightKey, highlight.id]]), inkLineSources: new Map([[key, mark.line]]),
        inkShapeOff: new Map([[key, { dx: 0, dy: 0, x: 0, y: 0 }]]),
        nativePlacements: new WeakMap(), dragSources: new WeakMap(), isLayerHidden: () => false,
        anchorOffsetByItem: () => new Map(),
    })
    const { strokes, highlights } = controller.paperProInkScene(false, true)
    expect(strokes.map((s: { line: Line }) => s.line.tool)).toEqual([Pen.MARKER_2, Pen.ERASER])
    expect(highlights).toEqual([{ before: 1, fill: highlight.props.fill, layer: strokes[0].layer,
        layerBounds: strokes[0].layerBounds, rectangles: [{ x: 15, y: 36, w: 20, h: 16 }] }])
    expect(strokes[1].layer).toBe(crdtIdKey(parentId))
    shapes.splice(1, 2, overlay, highlight)
    expect(controller.paperProInkScene(false, true)).toBeUndefined()
    expect(doc.serialize()).toEqual(initial)
})

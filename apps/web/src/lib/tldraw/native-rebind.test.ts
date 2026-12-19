import { expect, test } from 'bun:test'
import { Mat, toRichText } from 'tldraw'
import type { OverlayShape } from '@weft/sync-engine'
import { StudioController } from './controller'

test('a native label change updates the visible text once and replay preserves its derived index', () => {
    const record: OverlayShape = {
        shapeId: 'shape:label', kind: 'text', props: { richText: toRichText('abc') },
        x: 3, y: 4, rotation: 0, renderRevision: '', state: 'live', rendered: [],
        version: { ts: 5, actor: 'browser' }, browserIndex: 'a1',
    }
    type Row = { id: string; x: number; y: number; rotation: number; index: string; props: unknown; meta: { detached: boolean } }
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
            createShapes: save, updateShapes: save,
        },
        session: { currentOverlay: { shapes: [record] } }, pending: new Map(), inkShapes: new Map(),
        canvasHistory: { stamps: () => [] }, canRenderOverlayShape: () => true,
        renderInkItems() {}, applyLayerVisibility() {}, applyBrowserOrder() {},
    })
    const show = () => controller.renderSceneShapes(new Set(), new Set())
    const replay = () => {
        writes = 0
        show()
        expect(writes).toBe(1)
        const row = rows.get(record.shapeId)!
        expect(row.props).toEqual(record.props)
        expect(row.x).toBe(record.x)
        expect(row.meta.detached).toBe(record.state === 'detached')
        row.index = 'a0V'
        writes = 0
        show()
        expect(writes).toBe(0)
        expect(rows.get(record.shapeId)!.index).toBe('a0V')
    }
    replay()
    record.props = { richText: toRichText('ab') }
    replay()
    record.x += 14
    replay()
    record.state = 'detached'
    replay()
})

import { expect, test } from 'bun:test'
import { OfflineSession, type PageJournal } from '../src/offline-session'
import { applyOps, layerIdToRef } from '../src/apply-ops'
import { RmDocument, crdtIdKey } from '@weft/rm-format'
import { polylineToPoints } from '@weft/rm-ink/pure'

const AUTHOR = 'c8050a7c-0000-4000-a000-000000000001'

test('create layer -> draw on it -> visibility toggle, all round-tripped', async () => {
    const journal: PageJournal = {
        revision: '0', authorUuid: AUTHOR, doc: RmDocument.empty(AUTHOR), overlay: { shapes: [] },
        async commit(parent, ops) {
            const doc = RmDocument.parse(this.doc.serialize())
            const overlay = structuredClone(this.overlay)
            applyOps(doc, overlay, ops, { authorUuid: AUTHOR })
            this.doc = RmDocument.parse(doc.serialize())
            this.overlay = overlay
            return { revision: String(Number(parent) + 1), doc: this.doc, overlay }
        },
    }
    const session = new OfflineSession(journal, () => {})

    await session.apply([{ type: 'create-layer', label: 'Sketch' }])
    let doc = journal.doc
    const layers = doc.layers()
    expect(layers).toHaveLength(2)
    expect(layers[1]!.label).toBe('Sketch')

    // draw on the NEW layer via its stable ref
    const ref = layerIdToRef(doc, layers[1]!.nodeId)
    expect(ref.authorUuid).toBe(AUTHOR.toLowerCase())
    await session.apply([
        {
            type: 'upsert-shape',
            shape: {
                shapeId: 'shape:S1',
                kind: 'draw-native',
                props: {},
                x: 0,
                y: 0,
                rotation: 0,
                renderRevision: 'r1',
                version: { ts: 1, actor: 'test' },
            },
            parts: [
                {
                    partKey: 'stroke:0',
                    strokes: [
                        {
                            points: polylineToPoints(
                                [
                                    { x: 0, y: 0 },
                                    { x: 50, y: 50 },
                                ],
                                { width: 40 },
                            ),
                            color: 'black',
                        },
                    ],
                },
            ],
            layer: ref,
        },
    ])
    doc = journal.doc
    const target = doc.layers()[1]!.nodeId
    const lines = doc.blocks.flatMap(b => b.type === 'sceneLineItem' && !b.deletedLength ? [b] : [])
    expect(lines).toHaveLength(1)
    expect(crdtIdKey(lines[0]!.parentId)).toBe(crdtIdKey(target))

    // visibility flip persists
    await session.apply([{ type: 'set-layer-visible', layer: ref, visible: false }])
    doc = journal.doc
    expect(doc.layers()[1]!.visible).toBe(false)
    await session.disposeAndDrainLocalWrites()
})

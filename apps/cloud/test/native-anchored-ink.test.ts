import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ANCHOR_TEXT_END, crdtId, createRootText, END_MARKER, insertText, Pen, PenColor, RmDocument, writeBlocks } from '@weft/rm-format'
import { polylineToPoints } from '@weft/rm-ink/pure'
import { encodeOp, encodeSnapshot, idToOpRef } from '@weft/sync-engine'
import { startCloud } from '../src/server'
import { mergeNativeEdits, mergeNativePages } from '../../../packages/rm-format/src/native-page-merge'

const tablet = '8b605240-a52d-4a72-bbd8-f6b5057e221c'
const web = '908e2540-e957-43ac-8224-864268d80f0b'
const user = 'notebook-owner', docId = 'notebook', pageId = 'page'
const layer = crdtId(0, 11), lineTimestamp = crdtId(0, 1)
const empty = new Uint8Array()
const nativeId = (clock: number) => crdtId(1, clock)
const sibling = nativeId(50), siblingLink = nativeId(51)
const hash = (bytes: Uint8Array) => new Bun.CryptoHasher('sha256').update(bytes).digest('hex')

function draw(doc: RmDocument, x: number, author: string) {
    return doc.appendLine({
        kind: 'line', tool: Pen.BALLPOINT_2, color: PenColor.BLACK,
        thicknessScale: 2, startingLength: 0, timestamp: lineTimestamp, moveId: null,
        points: polylineToPoints([{ x, y: 2 }, { x: x + 5, y: 12 }], { width: 8 }),
    }, { authorUuid: author })
}

function branchFrom(base: Uint8Array, followUp: boolean): Uint8Array {
    const doc = RmDocument.parse(base)
    const group = nativeId(100)
    if (!followUp) {
        doc.blocks.push({
            type: 'sceneTree', version: { min: 1, current: 1 }, extraData: empty,
            treeId: group, parentId: layer, nodeId: END_MARKER, isUpdate: true,
        }, {
            type: 'treeNode', version: { min: 1, current: 2 }, extraData: empty, nodeId: group,
            label: { timestamp: END_MARKER, value: '' }, visible: { timestamp: END_MARKER, value: true },
            anchorId: { timestamp: nativeId(106), value: ANCHOR_TEXT_END },
            anchorType: { timestamp: nativeId(103), value: 2 },
            anchorThreshold: { timestamp: nativeId(104), value: 35.75 },
            anchorOriginX: { timestamp: nativeId(107), value: -118.75 },
        }, {
            type: 'sceneGroupItem', version: { min: 1, current: 1 }, extraData: empty, extraValueData: empty,
            nodeId: group, parentId: layer, itemId: nativeId(101), leftId: siblingLink,
            rightId: END_MARKER, deletedLength: 0,
        })
    } else {
        const anchor = doc.blocks.find(block => block.type === 'treeNode' && block.anchorId)
        if (anchor?.type !== 'treeNode') throw new Error('Missing fixture anchor')
        anchor.anchorId = { ...anchor.anchorId!, timestamp: nativeId(109) }
        anchor.anchorOriginX = { ...anchor.anchorOriginX!, timestamp: nativeId(110) }
    }
    const line = draw(doc, followUp ? 40 : 30, tablet)
    line.itemId = nativeId(followUp ? 111 : 108)
    line.leftId = followUp ? nativeId(108) : END_MARKER
    line.parentId = group
    line.version = { min: 2, current: 2 }
    line.line!.timestamp = lineTimestamp
    return doc.serialize()
}

function seedNotebook(): RmDocument {
    const seed = RmDocument.empty(tablet)
    createRootText(seed)
    insertText(seed, null, 'Retained native text', { authorUuid: tablet })
    draw(seed, 10, tablet)
    seed.blocks.push({
        type: 'sceneTree', version: { min: 1, current: 1 }, extraData: empty, treeId: sibling,
        nodeId: END_MARKER, parentId: layer, isUpdate: true,
    }, {
        type: 'treeNode', version: { min: 1, current: 2 }, extraData: empty, nodeId: sibling,
        label: { timestamp: END_MARKER, value: '' }, visible: { timestamp: END_MARKER, value: true },
        anchorId: null, anchorType: null, anchorThreshold: null, anchorOriginX: null,
    }, {
        type: 'sceneGroupItem', version: { min: 1, current: 1 }, extraData: empty, extraValueData: empty,
        itemId: siblingLink, nodeId: sibling, parentId: layer, leftId: END_MARKER, rightId: END_MARKER, deletedLength: 0,
    })
    return seed
}

test.each([false, true])('a browser edit keeps anchored tablet ink and text (follow-up %s)', followUp => {
    const seed = seedNotebook().serialize()
    const base = followUp ? branchFrom(seed, false) : seed
    const anchored = branchFrom(base, followUp)
    const browser = RmDocument.parse(base)
    draw(browser, 20, web)
    const ink = browser.serialize()
    for (const [edit, head] of [[ink, anchored], [anchored, ink]] as const) {
        const merged = mergeNativeEdits(base, edit, head)
        if (!merged.ok) throw Error(merged.reason)
        expect(mergeNativeEdits(base, edit, merged.bytes)).toEqual(merged)
        const result = RmDocument.parse(merged.bytes)
        const live = result.blocks.filter(b => b.type === 'sceneLineItem')
        expect(live.map(block => block.line!.points[0]!.x).sort()).toEqual(followUp ? [10, 20, 30, 40] : [10, 20, 30])
        const added = live.find(block => block.itemId.part2 === (followUp ? 111 : 108))!
        expect(added.parentId).toEqual(nativeId(100))
        expect(added.line!.timestamp).toEqual(lineTimestamp)
        expect(result.blocks.find(block => block.type === 'treeNode' && block.anchorId)).toMatchObject({
            anchorId: { timestamp: nativeId(followUp ? 109 : 106), value: ANCHOR_TEXT_END },
            anchorOriginX: { timestamp: nativeId(followUp ? 110 : 107), value: -118.75 },
        })
        expect(writeBlocks([result.rootTextBlock!])).toEqual(writeBlocks([browser.rootTextBlock!]))
    }
})

test('a new anchor must point into the text and belong to the stated layer', () => {
    const base = seedNotebook().serialize()
    const browser = RmDocument.parse(base)
    draw(browser, 20, web)
    const check = (native: RmDocument) => {
        const bytes = native.serialize(), ink = browser.serialize()
        expect(mergeNativeEdits(base, bytes, ink).ok).toBe(false)
        expect(mergeNativeEdits(base, ink, bytes).ok).toBe(false)
    }
    const native = RmDocument.parse(branchFrom(base, false))
    expect(mergeNativePages(base, native.serialize(), browser.serialize()).ok).toBe(false)
    const anchor = native.blocks.find(b => b.type === 'treeNode' && b.anchorId)
    const tree = native.blocks.find(b => b.type === 'sceneTree' && b.treeId.part2 === 100)
    if (anchor?.type !== 'treeNode' || !anchor.anchorId || tree?.type !== 'sceneTree') throw Error('Missing anchor')
    const valid = anchor.anchorId
    anchor.anchorId = { ...valid, value: nativeId(555) }
    check(native)
    anchor.anchorId = valid
    tree.parentId = sibling
    check(native)
    tree.parentId = layer
    const link = native.blocks.find(b => b.type === 'sceneGroupItem' && b.itemId.part2 === 101)!
    if (link.type !== 'sceneGroupItem') throw Error('Missing link')
    link.leftId = nativeId(557)
    check(native)
    native.blocks.splice(native.blocks.indexOf(link), 1)
    check(native)
})

test.each([false, true])('a stale browser erase follows verified native ink after anchoring (erase first: %s)', async (eraseFirst) => {
    const directory = mkdtempSync(join(tmpdir(), 'weft-native-move-'))
    const options = { db: join(directory, 'relay.db'), port: 0 }
    let relay = startCloud(options)
    try {
        const seed = seedNotebook()
        const rectangle = draw(seed, 60, web)
        const source = idToOpRef(seed, rectangle.itemId)
        relay.store.putSnapshot(user, docId, pageId, encodeSnapshot(seed.serialize(), { shapes: [] }))
        relay.store.appendOps(user, docId, pageId, [encodeOp({
            op: 'upsert-object', id: 'rectangle', objType: 'draw-native', props: {},
            transform: { x: 0, y: 0, rotation: 0 }, version: { ts: 1, actor: web },
            rendered: [{ partKey: 'whole', contentHash: 'rectangle', items: [{ authorUuid: web, clock: source.clock }] }],
        })], web)
        const base = relay.store.reconstructDevicePage(user, docId, pageId)
        const branch = RmDocument.parse(branchFrom(base.bytes, false))
        const original = branch.findLineItem(rectangle.itemId)!
        branch.blocks.push({
            ...original, itemId: nativeId(115), parentId: nativeId(100), leftId: nativeId(108),
            line: { ...original.line!, moveId: original.itemId,
                points: original.line!.points.map(point => ({ ...point, x: point.x + 118.75, y: point.y - 270 })) },
        })
        original.deletedLength = 1
        original.line = null
        const token = relay.store.mintDeviceToken(user, 'editor')
        const replica = relay.store.mintDeviceToken(user, 'stock')
        const browser = relay.store.mintApiKey(user, 'browser').key
        const documents = () => `http://127.0.0.1:${relay.port}/api/documents`
        const api = (action: string) => `${documents()}/${docId}/pages/${pageId}/${action}`
        expect((await fetch(documents(), { method: 'HEAD', headers: { 'x-device-token': token, 'x-weft-replica-token': replica } }))
            .headers.get('x-weft-replica-verified')).toBe('1')
        const erase = () => fetch(api('ops'), { method: 'POST',
            headers: { 'x-api-key': browser, 'content-type': 'application/json' },
            body: JSON.stringify({ author: web, ops: [
                encodeOp({ op: 'tombstone', id: source }),
                encodeOp({ op: 'delete-object', id: 'rectangle', version: { ts: Date.now() + 1000, actor: web } }),
            ].map(bytes => Buffer.from(bytes).toString('base64')) }),
        })
        if (eraseFirst) expect((await erase()).status).toBe(200)
        const accepted = await fetch(api('rm-with-history'), {
            method: 'PUT', body: Buffer.from(branch.serialize()), headers: {
                'x-device-token': token, 'x-base-revision': base.revision, 'x-weft-native-base-sha256': hash(base.bytes),
            },
        })
        expect(accepted.status).toBe(200)
        expect((await accepted.json()).merged).toBe(eraseFirst)
        if (!eraseFirst) {
            const overlay = relay.store.overlayAtHead(user, docId, pageId)
            expect(overlay.shapes[0]).toMatchObject({ state: 'detached', rendered: [{ items: [{ authorUuid: tablet, clock: 115 }] }] })
            const native = relay.store.reconstructDevicePage(user, docId, pageId).bytes
            const imported = RmDocument.parse(native)
            imported.findLineItem(nativeId(115))!.line!.color = PenColor.GREEN
            relay.store.putSnapshot(user, docId, pageId, encodeSnapshot(imported.serialize(), overlay))
            expect((await erase()).status).toBe(422) // an imported line cannot inherit the verified identity
            const changedAnchor = RmDocument.parse(native)
            const anchor = changedAnchor.blocks.find(block => block.type === 'treeNode' && block.anchorOriginX)
            if (anchor?.type !== 'treeNode' || !anchor.anchorOriginX) throw Error('Missing fixture anchor')
            anchor.anchorOriginX = { ...anchor.anchorOriginX, value: anchor.anchorOriginX.value + 20 }
            relay.store.putSnapshot(user, docId, pageId, encodeSnapshot(changedAnchor.serialize(), overlay))
            expect((await erase()).status).toBe(422)
            relay.store.putSnapshot(user, docId, pageId, encodeSnapshot(native, overlay))
            relay.store.compact(user, docId, pageId, { keepAll: false })
            relay.stop()
            relay = startCloud(options)
            expect((await erase()).status).toBe(200)
        }
        const saved = RmDocument.parse(relay.store.reconstructDevicePage(user, docId, pageId).bytes)
        expect(saved.blocks.flatMap(block => block.type === 'sceneLineItem' && block.line ? [block.line.points[0]!.x] : [])
            .sort((a, b) => a - b)).toEqual([10, 30])
        expect(writeBlocks([saved.rootTextBlock!])).toEqual(writeBlocks([seed.rootTextBlock!]))
        expect(relay.store.overlayAtHead(user, docId, pageId).shapes).toEqual([])
    } finally {
        relay.stop()
        rmSync(directory, { force: true, recursive: true })
    }
})

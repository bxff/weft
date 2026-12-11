import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ANCHOR_TEXT_END, crdtId, createRootText, END_MARKER, insertText, Pen, PenColor, RmDocument, writeBlocks } from '@weft/rm-format'
import { polylineToPoints } from '@weft/rm-ink/pure'
import { decodeOp, decodeSnapshot, encodeOp, encodeSnapshot, HttpTransport, idToOpRef, reconstructRm } from '@weft/sync-engine'
import { startCloud } from '../src/server'
import { stagedAnchoredInkCheckpoint } from '../src/native-anchored-ink'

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
        anchor.anchorId!.timestamp = nativeId(109)
        anchor.anchorOriginX!.timestamp = nativeId(110)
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

test.each([false, true])('a staged anchor edit preserves a concurrent page and survives relay restart (follow-up: %s)', async (followUp) => {
    const directory = mkdtempSync(join(tmpdir(), 'weft-native-anchor-'))
    const options = { db: join(directory, 'relay.db'), experimentalNativeBranch: true, nativeTextConvergence: true, port: 0 }
    let relay = startCloud(options)
    try {
        const seed = seedNotebook()
        const initial = seed.serialize()
        const baseBytes = followUp ? branchFrom(initial, false) : initial
        let store = relay.store
        store.putSnapshot(user, docId, pageId, encodeSnapshot(baseBytes, { shapes: [] }))
        const base = store.reconstructDevicePage(user, docId, pageId)
        const branch = branchFrom(base.bytes, followUp)
        const next = RmDocument.parse(base.bytes)
        draw(next, 20, web)
        const textClock = next.rootTextBlock!.textItems[0]!.itemId.part2
        const logicalClock = textClock + 500
        const aliases = { [`${tablet}@${textClock}`]: `${tablet}@${logicalClock}` }
        const currentSnapshot = store.putSnapshot(user, docId, pageId,
            encodeSnapshot(next.serialize(), { shapes: [] }), false, undefined,
            { textLineage: { [`${tablet}:${textClock}`]: { clock: logicalClock } } })
        expect(store.guardedTextAliases(user, docId, pageId, currentSnapshot)).toEqual(aliases)
        const erased = { author: tablet, clock: 400 }
        store.appendOps(user, docId, pageId, [
            encodeOp({ op: 'tombstone', id: erased }),
            encodeOp({ op: 'upsert-object', id: 'concurrent', objType: 'draw-native', props: {},
                rendered: [], transform: { x: 0, y: 0, rotation: 0 }, version: { ts: 1, actor: web } }),
        ], web)
        const current = store.reconstructDevicePage(user, docId, pageId, true)
        const currentOverlay = store.overlayAtHead(user, docId, pageId)
        expect(currentOverlay.shapes.map(shape => shape.shapeId)).toEqual(['concurrent'])
        const token = store.mintDeviceToken(user, 'tablet')
        const endpoint = () => `http://127.0.0.1:${relay.port}/api/documents/${docId}/pages/${pageId}/native-branch-v2`
        const probe = await fetch(endpoint(), { headers: { 'x-device-token': token } })
        expect(probe.status).toBe(200)
        const authority = probe.headers.get('x-weft-snapshot-authority')!
        expect(authority).toBeTruthy()
        expect(new Uint8Array(await probe.arrayBuffer())).toEqual(current.bytes)
        const send = (bytes = branch) => fetch(endpoint(), {
            method: 'PUT', body: Buffer.from(bytes), headers: {
                'x-device-token': token, 'x-base-revision': base.revision,
                'x-weft-native-base-sha256': hash(base.bytes), 'if-match': `"${current.revision}"`,
                'x-weft-snapshot-authority': authority,
            },
        })
        const changedAnchor = RmDocument.parse(branch)
        for (const block of changedAnchor.blocks) {
            if (block.type === 'treeNode' && block.anchorId) block.anchorId.value = layer
        }
        expect((await send(changedAnchor.serialize())).status).toBe(422)
        const changedAnchorType = RmDocument.parse(branch)
        for (const block of changedAnchorType.blocks) {
            if (block.type === 'treeNode' && block.anchorType) block.anchorType.value = 1
        }
        expect((await send(changedAnchorType.serialize())).status).toBe(422)
        const wrongOrigin = RmDocument.parse(branch)
        wrongOrigin.blocks.filter(block => block.type === 'sceneLineItem').at(-1)!.leftId = nativeId(99)
        expect((await send(wrongOrigin.serialize())).status).toBe(422)
        const resurrected = RmDocument.parse(branch)
        resurrected.blocks.filter(block => block.type === 'sceneLineItem').at(-1)!.itemId = nativeId(erased.clock)
        expect((await send(resurrected.serialize())).status).toBe(422)
        const changes = store.changesSince(user, 0)
        expect(store.reconstructDevicePage(user, docId, pageId, true)).toEqual(current)
        const usage = store.usageBytes(user, 'created')
        store.setUserQuota(user, 'created', usage + 1)
        expect((await send()).status).toBe(507)
        expect(store.usageBytes(user, 'created')).toBe(usage)
        expect(store.reconstructDevicePage(user, docId, pageId, true)).toEqual(current)
        expect(store.changesSince(user, 0)).toEqual(changes)
        store.setUserQuota(user, 'created', 0)

        const accepted = await send()
        expect(accepted.status).toBe(200)
        const merged = store.reconstructDevicePage(user, docId, pageId, true)
        const receipt = await accepted.json()
        expect(receipt).toEqual({ revision: merged.revision, merged: true, branchSha256: hash(branch), authority })
        expect(merged.revision.split('+')[0]).toBe(current.revision.split('+')[0])
        expect(merged.revision).not.toBe(current.revision)
        expect(merged.unmatchedErases).toEqual([erased])
        expect(store.overlayAtHead(user, docId, pageId)).toEqual(currentOverlay)
        const mergedSnapshot = Number(merged.revision.split('+')[1])
        expect(mergedSnapshot).toBeGreaterThan(currentSnapshot)
        expect(store.guardedTextAliases(user, docId, pageId, mergedSnapshot)).toEqual(aliases)
        const result = RmDocument.parse(merged.bytes)
        const lines = result.blocks.filter(block => block.type === 'sceneLineItem')
        expect(lines.map(line => line.line!.points[0]!.x).sort((a, b) => a - b))
            .toEqual(followUp ? [10, 20, 30, 40] : [10, 20, 30])
        const added = lines.find(block => block.itemId.part1 === 1 && block.itemId.part2 === (followUp ? 111 : 108))!
        expect(added.parentId).toEqual(nativeId(100))
        expect(added.line!.timestamp).toEqual(lineTimestamp)
        expect(result.blocks.find(block => block.type === 'treeNode' && block.anchorId)).toMatchObject({
            anchorId: { timestamp: nativeId(followUp ? 109 : 106), value: ANCHOR_TEXT_END },
            anchorOriginX: { timestamp: nativeId(followUp ? 110 : 107), value: -118.75 },
        })
        expect(writeBlocks([result.rootTextBlock!])).toEqual(writeBlocks([seed.rootTextBlock!]))
        const finalChanges = store.changesSince(user, 0)
        expect(finalChanges.length).toBe(changes.length + 1)
        expect(finalChanges.at(-1)).toMatchObject({ doc: docId, page: pageId, revision: merged.revision })
        relay.stop()
        relay = startCloud(options)
        store = relay.store
        const repeated = await send()
        expect(repeated.status).toBe(200)
        expect(await repeated.json()).toEqual(receipt)
        expect(store.reconstructDevicePage(user, docId, pageId, true)).toEqual(merged)
        expect(store.guardedTextAliases(user, docId, pageId, mergedSnapshot)).toEqual(aliases)
        expect(store.changesSince(user, 0)).toEqual(finalChanges)
    } finally {
        relay.stop()
        rmSync(directory, { recursive: true, force: true })
    }
})

test('a staged anchor edit cannot checkpoint past an unknown live operation', async () => {
    const authority = crypto.randomUUID()
    const relay = startCloud({ db: ':memory:', experimentalNativeBranch: true, guardedSaveEpoch: authority, port: 0 })
    try {
        const store = relay.store
        store.putSnapshot(user, docId, pageId, encodeSnapshot(seedNotebook().serialize(), { shapes: [] }))
        const base = store.reconstructDevicePage(user, docId, pageId)
        const branch = branchFrom(base.bytes, false)
        store.appendOps(user, docId, pageId, [Buffer.from('{"op":"future-page-shift","x":12}')], web)
        const current = store.reconstructDevicePage(user, docId, pageId)
        const changes = store.changesSince(user, 0)
        const token = store.mintDeviceToken(user, 'tablet')
        const response = await fetch(`http://127.0.0.1:${relay.port}/api/documents/${docId}/pages/${pageId}/native-branch-v2`, {
            method: 'PUT', body: Buffer.from(branch), headers: {
                'x-device-token': token, 'x-base-revision': base.revision,
                'x-weft-native-base-sha256': hash(base.bytes), 'if-match': `"${current.revision}"`,
                'x-weft-snapshot-authority': authority,
            },
        })
        expect(response.status).toBe(422)
        expect(await response.json()).toEqual({ error: 'unsupported-native-branch' })
        expect(store.reconstructDevicePage(user, docId, pageId)).toEqual(current)
        expect(store.changesSince(user, 0)).toEqual(changes)
    } finally {
        relay.stop()
    }
})

test('a browser notification hydrates the exact native checkpoint followed by its outstanding erase', async () => {
    const previousDevUser = process.env.CLOUD_DEV_USER
    process.env.CLOUD_DEV_USER = '1'
    const relay = startCloud({ db: ':memory:', port: 0 })
    const browser = new HttpTransport({ baseUrl: `http://127.0.0.1:${relay.port}`, getAuthToken: () => `dev:${user}` })
    try {
        const { store } = relay
        const doc = seedNotebook()
        store.putSnapshot(user, docId, pageId, encodeSnapshot(doc.serialize(), { shapes: [] }))
        const newStroke = draw(doc, 70, web)
        const target = idToOpRef(doc, newStroke.itemId)
        store.appendOps(user, docId, pageId, [encodeOp({ op: 'tombstone', id: target })], web)
        const head = store.reconstructDevicePage(user, docId, pageId, true)
        expect(head.unmatchedErases).toEqual([target])
        const output = Buffer.from(doc.serialize())
        const token = store.mintDeviceToken(user, 'editor')
        const connected = Promise.withResolvers<void>()
        const notified = Promise.withResolvers<string>()
        browser.subscribe(event => {
            if (event.type === 'page.changed' && event.doc === docId && event.page === pageId) notified.resolve(event.revision)
        }, connected.resolve)
        await connected.promise
        const send = () => fetch(`http://127.0.0.1:${relay.port}/api/documents/${docId}/pages/${pageId}/rm-editor-result`, {
            method: 'PUT', body: Buffer.concat([output, output]), headers: {
                connection: 'close', 'x-device-token': token, 'x-weft-stock-capture-id': hash(output),
                'x-base-revision': head.revision, 'x-weft-native-base-sha256': hash(head.bytes),
                'x-weft-native-input-sha256': hash(output), 'x-weft-native-input-length': String(output.length),
                'x-weft-native-input-base-sha256': hash(head.bytes), 'x-weft-native-input-base-revision': head.revision,
            },
        })
        const response = await send()
        expect(response.status).toBe(200)
        const accepted = await response.json()
        const after = store.reconstructDevicePage(user, docId, pageId, true)
        expect(await notified.promise).toBe(after.revision)
        expect(response.headers.get('x-weft-editor-output-sha256')).toBe(hash(output))
        expect(accepted).toMatchObject({ merged: true, nativeSha256: hash(after.bytes), revision: after.revision })
        expect(after.unmatchedErases).toEqual([])
        const checkpoint = await browser.getSnapshot(docId, pageId)
        const native = decodeSnapshot(checkpoint!.bytes).rm
        expect(hash(native)).toBe(hash(output))
        const operations = await browser.opsSince(docId, pageId, checkpoint!.opSeq, checkpoint!.seq)
        expect(operations.map(row => decodeOp(row.op))).toEqual([{ op: 'tombstone', id: target }])
        expect(hash(reconstructRm(native, operations.map(row => decodeOp(row.op)), web))).toBe(hash(after.bytes))
        expect(RmDocument.parse(after.bytes).findLineItem(newStroke.itemId)?.line).toBeNull()
        const retry = await send()
        expect(await retry.json()).toEqual(accepted)
        expect(retry.headers.get('x-weft-editor-output-sha256')).toBe(hash(output))
        expect(store.reconstructDevicePage(user, docId, pageId, true)).toEqual(after)
    } finally {
        browser.close()
        relay.stop()
        if (previousDevUser === undefined) delete process.env.CLOUD_DEV_USER
        else process.env.CLOUD_DEV_USER = previousDevUser
    }
})

test.each([0, 2])('a staged anchor edit requires one unambiguous root text on its source (found %s)', (count) => {
    const head = seedNotebook()
    const base = RmDocument.parse(head.serialize())
    if (count === 0) base.blocks.splice(base.blocks.indexOf(base.rootTextBlock!), 1)
    else base.blocks.push(structuredClone(base.rootTextBlock!))
    const bytes = base.serialize()
    const branch = branchFrom(bytes, false)
    expect(stagedAnchoredInkCheckpoint(bytes, branch, head.serialize(), [])).toBeNull()
})

test.each(['editor', 'erase-first', 'native-result'])('a stale browser erase follows verified native ink after anchoring (%s)', async (mode) => {
    const eraseFirst = mode === 'erase-first'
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
        const bytes = Buffer.from(branch.serialize())
        const exact = mode === 'native-result'
        const accepted = await fetch(api(exact ? 'rm-editor-result' : 'rm-with-history'), {
            method: 'PUT', body: exact ? Buffer.concat([bytes, bytes]) : bytes, headers: {
                ...(exact && {
                    'x-weft-stock-capture-id': hash(bytes), 'x-weft-native-input-sha256': hash(bytes),
                    'x-weft-native-input-base-sha256': hash(base.bytes), 'x-weft-native-input-base-revision': base.revision,
                    'x-weft-native-input-length': String(bytes.length),
                }),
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
            anchor.anchorOriginX.value += 20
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

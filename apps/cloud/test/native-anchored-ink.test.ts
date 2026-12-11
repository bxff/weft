import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ANCHOR_TEXT_END, crdtId, createRootText, END_MARKER, insertText, Pen, PenColor, RmDocument, writeBlocks } from '@weft/rm-format'
import { polylineToPoints } from '@weft/rm-ink/pure'
import { encodeOp, encodeSnapshot, lineBlockToAddOp } from '@weft/sync-engine'
import { startCloud } from '../src/server'
import { stagedNativeInkCheckpoint } from '../src/native-anchored-ink'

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

test('overlapping native saves preserve concurrent browser ink and never replay erased strokes', async () => {
    const authority = crypto.randomUUID()
    const relay = startCloud({ db: ':memory:', experimentalNativeBranch: true, pairedSync: true, guardedSaveEpoch: authority, port: 0 })
    try {
        const key = [user, docId, pageId] as const
        const { store } = relay
        store.putDocuments(user, JSON.stringify({
            documents: [{ id: docId, type: 'notebook', name: 'Notebook', parent: '', pages: [{ id: pageId }] }],
        }))
        const seed = RmDocument.empty(tablet)
        seed.resolveAuthor(web)
        draw(seed, 10, tablet)
        store.putSnapshot(...key, encodeSnapshot(seed.serialize(), { shapes: [] }))
        const base = store.reconstructDevicePage(...key)

        const incoming = RmDocument.parse(base.bytes)
        const native = draw(incoming, 30, tablet)
        native.line!.timestamp = lineTimestamp
        native.version = { min: 2, current: 2 }
        const authors = incoming.blocks.find(block => block.type === 'authorIds')!
        const info = incoming.blocks.find(block => block.type === 'pageInfo')!
        authors.authors = new Map([...authors.authors].reverse())
        info.loadsCount++
        const branch = incoming.serialize()
        for (const x of [40, 50]) {
            const stroke = draw(incoming, x, tablet)
            stroke.version = { min: 2, current: 2 }
            stroke.line!.timestamp = lineTimestamp
        }
        const burst = incoming.serialize()

        const browser = RmDocument.parse(base.bytes)
        const concurrent = draw(browser, 20, web)
        store.appendOps(...key, [encodeOp(lineBlockToAddOp(browser, concurrent))], web)
        const head = store.reconstructDevicePage(...key)
        const token = store.mintDeviceToken(user, 'tablet')
        const endpoint = `http://127.0.0.1:${relay.port}/api/documents/${docId}/pages/${pageId}/native-branch-v3`
        const send = (bytes: Uint8Array, parents = 'root', revision = head.revision) => fetch(endpoint, {
            method: 'PUT', body: Buffer.from(bytes), headers: {
                'x-device-token': token, 'x-base-revision': base.revision,
                'x-weft-native-base-sha256': hash(base.bytes), 'if-match': `"${revision}"`,
                'x-weft-snapshot-authority': authority, 'x-weft-native-parents': parents,
            },
        })
        const changedAuthors = RmDocument.parse(branch)
        const rebound = changedAuthors.blocks.find(block => block.type === 'authorIds')!
        rebound.authors.set(native.itemId.part1, crypto.randomUUID())
        expect((await send(changedAuthors.serialize())).status).toBe(422)
        const changedPage = RmDocument.parse(branch)
        changedPage.blocks.find(block => block.type === 'pageInfo')!.loadsCount = 0
        expect((await send(changedPage.serialize())).status).toBe(422)
        expect(store.reconstructDevicePage(...key)).toEqual(head)
        const excluded = crypto.randomUUID()
        store.setSyncExclusions(user, [excluded])
        expect((await send(branch, excluded)).status).toBe(403)
        expect(store.reconstructDevicePage(...key)).toEqual(head)
        const response = await send(branch)
        expect(response.status).toBe(200)
        expect(await response.json()).toMatchObject({ merged: true, branchSha256: hash(branch), authority })

        const merged = RmDocument.parse(store.reconstructDevicePage(...key).bytes)
        const added = merged.blocks.find(block =>
            block.type === 'sceneLineItem' && block.line?.points[0]?.x === 30)
        expect(added).toEqual(native)
        expect(writeBlocks(merged.blocks.filter(block => block !== added))).toEqual(head.bytes)

        const first = store.reconstructDevicePage(...key)
        const differentStroke = RmDocument.parse(burst)
        const collision = differentStroke.blocks.find(block =>
            block.type === 'sceneLineItem' && block.line?.points[0]?.x === 30)
        if (collision?.type !== 'sceneLineItem') throw new Error('Missing fixture stroke')
        collision.line!.points[0]!.x = 99
        expect((await send(differentStroke.serialize(), 'root', first.revision)).status).toBe(422)
        expect(store.reconstructDevicePage(...key)).toEqual(first)

        expect((await send(burst, 'root', first.revision)).status).toBe(200)
        const accepted = store.reconstructDevicePage(...key)
        const withBurst = RmDocument.parse(accepted.bytes)
        expect(withBurst.blocks.flatMap(block =>
            block.type === 'sceneLineItem' && block.line ? [block.line.points[0]!.x] : []).sort((a, b) => a - b))
            .toEqual([10, 20, 30, 40, 50])
        const changes = store.changesSince(user, 0)
        for (const saved of [branch, burst]) {
            const overlap = await send(saved, 'root', accepted.revision)
            expect(overlap.status).toBe(200)
            expect(await overlap.json()).toMatchObject({ revision: accepted.revision, branchSha256: hash(saved) })
        }
        expect(store.changesSince(user, 0)).toEqual(changes)
        expect(store.reconstructDevicePage(...key)).toEqual(accepted)

        expect(withBurst.tombstone(native.itemId)).toBe(true)
        store.putSnapshot(...key, encodeSnapshot(withBurst.serialize(), { shapes: [] }))
        const erased = store.reconstructDevicePage(...key)
        expect((await send(burst, 'root', erased.revision)).status).toBe(422)
        expect(store.reconstructDevicePage(...key)).toEqual(erased)
    } finally {
        relay.stop()
        relay.store.close()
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

test.each([0, 2])('a staged anchor edit requires one unambiguous root text on its source (found %s)', (count) => {
    const head = seedNotebook()
    const base = RmDocument.parse(head.serialize())
    if (count === 0) base.blocks.splice(base.blocks.indexOf(base.rootTextBlock!), 1)
    else base.blocks.push(structuredClone(base.rootTextBlock!))
    const bytes = base.serialize()
    const branch = branchFrom(bytes, false)
    expect(stagedNativeInkCheckpoint(bytes, branch, head.serialize(), [])).toBeNull()
})

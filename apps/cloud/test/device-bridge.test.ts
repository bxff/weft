/**
 * #45 step 5b (wired): the cloud's server-side device bridge. Web clients write
 * ops; the codec-dumb daemon reads/writes whole .rm. The cloud reconstructs .rm
 * from the op log for the daemon's GET and diffs the daemon's PUT back into ops.
 */

import { expect, spyOn, test } from 'bun:test'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startCloud } from '../src/server'
import { CloudStore, OPS_PAGE_LIMIT, COMPACT_EVERY_N_OPS, SNAPSHOT_KEEP } from '../src/store'
import { BlockType, RmDocument, Pen, PenColor, TaggedBlockReader, TaggedBlockWriter, crdtId, createRootText, insertText, linearizeRootText, lww, uuidToBytesLE, writeBlocks } from '@weft/rm-format'
import { polylineToPoints, type Xy } from '@weft/rm-ink/pure'
import { applyOps, decodeSnapshot, encodeOp, encodeSnapshot, HttpTransport, SceneEraseAuthorConflict, type Op, type OverlayDocument } from '@weft/sync-engine'

/** Frame a raw .rm as an op-mode snapshot container (rm + empty overlay). */
function encodeSnapshotFixture(rm: Uint8Array): Uint8Array {
    return encodeSnapshot(rm, { shapes: [] })
}

const U = 'u'
const D = 'doc1'
const P = 'page1'
const WEB_AUTHOR = 'aaaaaaaa-0000-4000-a000-000000000001'
const TABLET_AUTHOR = 'f73f497f-0000-4000-a000-000000000000'

function freshStore(): CloudStore {
    return new CloudStore(join(mkdtempSync(join(tmpdir(), 'weft-bridge-')), 't.db'))
}

async function observeNativeBranch(port: number, token: string) {
    const url = `http://127.0.0.1:${port}/api/documents/${D}/pages/${P}/native-branch-v2`
    const response = await fetch(url, { headers: { 'x-device-token': token } })
    expect(response.status).toBe(200)
    const authority = response.headers.get('x-weft-snapshot-authority')
    expect(authority).toBeString()
    await response.arrayBuffer()
    return { url, authority: authority! }
}

function liveLines(rm: Uint8Array): number {
    return (RmDocument.parse(rm).blocks as unknown as { type: string; deletedLength: number }[]).filter(
        (b) => b.type === 'sceneLineItem' && b.deletedLength === 0,
    ).length
}

/** Produce a web stroke's ops against an evolving doc (real client path). */
function webStroke(doc: RmDocument, overlay: OverlayDocument, shapeId: string, line: Xy[]): Op[] {
    const { deltas } = applyOps(
        doc,
        overlay,
        [
            {
                type: 'upsert-shape',
                shape: {
                    shapeId,
                    kind: 'draw-native',
                    props: {},
                    x: 0,
                    y: 0,
                    rotation: 0,
                    renderRevision: shapeId,
                    version: { ts: 1, actor: 'test' },
                },
                parts: [{ partKey: 'p0', strokes: [{ points: polylineToPoints(line, { width: 40 }), color: 'black' }] }],
            },
        ],
        { authorUuid: WEB_AUTHOR },
    )
    return deltas
}

function tabletDraw(rm: Uint8Array, line: Xy[], author = TABLET_AUTHOR): Uint8Array {
    const doc = RmDocument.parse(rm)
    doc.appendLine(
        {
            kind: 'line',
            tool: Pen.BALLPOINT_2,
            color: PenColor.BLACK,
            thicknessScale: 2,
            startingLength: 0,
            timestamp: { part1: 0, part2: 1 },
            moveId: null,
            points: polylineToPoints(line, { width: 8 }),
        },
        { authorUuid: author },
    )
    doc.normalizeLayout()
    return doc.serialize()
}

test('a stock observation can add ink to concurrent browser and editor work but cannot replace their basis', async () => {
    const relay = startCloud({ port: 0 })
    const store = relay.store
    const token = store.mintDeviceToken(U, 'stock replica')
    const draw = (x: number) => [{ x, y: 5 }, { x: x + 2, y: 30 }]
    const blank = RmDocument.empty(TABLET_AUTHOR).serialize()
    try {
        store.putSnapshot(U, D, P, encodeSnapshotFixture(tabletDraw(blank, draw(10))))
        const base = store.reconstructDevicePage(U, D, P)
        const web = webStroke(RmDocument.parse(base.bytes), { shapes: [] }, 'shape:browser', draw(20))
        store.appendOps(U, D, P, web.map(encodeOp), 'web')
        store.applyDevicePut(U, D, P, tabletDraw(base.bytes, draw(30)), base.revision)
        const send = (body: Uint8Array, page = P, basis = base) => fetch(`http://127.0.0.1:${relay.port}/api/documents/${D}/pages/${page}/rm-observed`, {
            method: 'PUT',
            headers: {
                'x-device-token': token, 'x-base-revision': basis.revision,
                'x-weft-native-base-sha256': new Bun.CryptoHasher('sha256').update(basis.bytes).digest('hex'),
            },
            body: Buffer.from(body),
        })
        const stock = tabletDraw(base.bytes, draw(40), '20000000-0000-4000-a000-000000000001')
        const appended = await send(stock)
        expect(appended.status).toBe(200)
        expect(await appended.json()).toMatchObject({ merged: true })
        const union = store.reconstructDevicePage(U, D, P)
        expect(liveLines(union.bytes)).toBe(4)
        const refused = await send(blank)
        expect(refused.status).toBe(422)
        expect(store.reconstructDevicePage(U, D, P)).toEqual(union)
        const recoveryId = refused.headers.get('x-weft-snapshot-recovery-id')
        expect(recoveryId).toBeString()
        const draft = store.readLegacySnapshotRecovery(U, recoveryId!)!
        expect(Buffer.from(decodeSnapshot(draft.bytes).rm)).toEqual(Buffer.from(blank))
        expect((await send(blank)).headers.get('x-weft-snapshot-recovery-id')).toBe(recoveryId)
        const legacy = `${P}-legacy`
        store.putPage(U, D, legacy, '', base.bytes, 'test')
        const legacyBasis = store.getPage(U, D, legacy)!
        expect((await send(blank, legacy, legacyBasis)).status).toBe(422)
        expect(store.getPage(U, D, legacy)).toEqual(legacyBasis)
    } finally {
        relay.stop()
    }
})

test('browser, tablet and stock strokes converge in every delivery order', () => {
    const store = freshStore()
    const token = store.mintDeviceToken(U, 'stock')
    const initial = RmDocument.empty(TABLET_AUTHOR).serialize()
    const line = (x: number) => [{ x, y: 0 }, { x, y: 20 }]
    const web = webStroke(RmDocument.parse(initial), { shapes: [] }, 'shape:web', line(10)).map(encodeOp)
    const tablet = tabletDraw(initial, line(20))
    const stock = tabletDraw(initial, line(30), '20000000-0000-4000-a000-000000000001')
    const sha = new Bun.CryptoHasher('sha256').update(initial).digest('hex')
    for (const order of ['wts', 'wst', 'tws', 'tsw', 'swt', 'stw']) {
        store.putSnapshot(U, D, order, encodeSnapshotFixture(initial))
        const { revision } = store.reconstructDevicePage(U, D, order)
        for (const source of order) {
            if (source === 'w') store.appendOps(U, D, order, web, 'web')
            if (source === 't') store.applyDevicePut(U, D, order, tablet, revision, 'tablet', undefined, true, { baseSha256: sha })
            if (source === 's') store.applyDevicePut(U, D, order, stock, revision, 'stock', undefined, true, {
                stockMerge: 'scene', historyToken: token, baseSha256: sha, observedAssets: [], captureId: 'a'.repeat(64),
            })
        }
        const { bytes } = store.reconstructDevicePage(U, D, order)
        const starts = RmDocument.parse(bytes).blocks.flatMap(b => b.type === 'sceneLineItem' && b.line && !b.deletedLength
            ? [b.line.points[0]!.x] : []).sort((a, b) => a - b)
        expect(starts).toEqual([10, 20, 30])
    }
})

test('editor native publication uses exact head CAS and immutable receipts across competing uploads and restores', async () => {
    const relay = startCloud({ port: 0 })
    const { store } = relay
    const a = store.mintDeviceToken(U, 'editor A')
    const b = store.mintDeviceToken(U, 'editor B')
    const sha = (bytes: Uint8Array) => new Bun.CryptoHasher('sha256').update(bytes).digest('hex')
    const point = (x: number) => [{ x, y: 5 }, { x, y: 30 }]
    const blank = RmDocument.empty(TABLET_AUTHOR).serialize()
    const url = `http://127.0.0.1:${relay.port}/api/documents/${D}/pages/${P}/rm-editor-result`
    try {
        store.putSnapshot(U, D, P, encodeSnapshotFixture(blank))
        const web = webStroke(RmDocument.parse(blank), { shapes: [] }, 'shape:retained', point(9))
        store.appendOps(U, D, P, web.map(encodeOp), 'web')
        const overlay = store.overlayAtHead(U, D, P)
        expect(overlay.shapes.map(shape => shape.shapeId)).toEqual(['shape:retained'])
        const baseline = store.reconstructDevicePage(U, D, P)
        const get = await fetch(url, { headers: { connection: 'close', 'x-device-token': a } })
        expect(get.status).toBe(200)
        expect(get.headers.get('x-weft-editor-native-result')).toBe('1')
        expect(get.headers.get('x-rm-revision')).toBe(baseline.revision)
        expect(get.headers.get('x-weft-native-sha256')).toBe(sha(baseline.bytes))
        expect(new Uint8Array(await get.arrayBuffer())).toEqual(new Uint8Array(baseline.bytes))
        const send = (
            token: string, capture: string, input: Uint8Array, output: Uint8Array,
            head = baseline, inputSha = sha(input), basis = baseline,
        ) => fetch(url, {
            method: 'PUT',
            headers: { connection: 'close', 'x-device-token': token, 'x-weft-stock-capture-id': capture,
                'x-base-revision': head.revision, 'x-weft-native-base-sha256': sha(head.bytes),
                'x-weft-native-input-base-revision': basis.revision,
                'x-weft-native-input-base-sha256': sha(basis.bytes),
                'x-weft-native-input-sha256': inputSha, 'x-weft-native-input-length': String(input.length) },
            body: Buffer.concat([input, output]),
        })
        const readReceipt = (token: string, capture: string, input: Uint8Array) => fetch(url, {
            headers: { connection: 'close', 'x-device-token': token, 'x-weft-stock-capture-id': capture,
                'x-weft-native-input-base-revision': baseline.revision,
                'x-weft-native-input-base-sha256': sha(baseline.bytes), 'x-weft-native-input-sha256': sha(input) },
        })
        const first = tabletDraw(baseline.bytes, point(1))
        const secondAuthor = '20000000-0000-4000-a000-000000000001'
        const second = tabletDraw(baseline.bytes, point(2), secondAuthor)
        const capture = 'a'.repeat(64)
        const beforeReceipt = await readReceipt(a, capture, first)
        expect(beforeReceipt.headers.get('x-weft-editor-result-replayed')).toBeNull()
        expect(beforeReceipt.headers.get('x-rm-revision')).toBe(baseline.revision)
        await beforeReceipt.body?.cancel()
        const badInput = await send(a, capture, first, first, baseline, sha(second))
        expect(badInput.status).toBe(422)
        expect(store.reconstructDevicePage(U, D, P)).toEqual(baseline)
        const wrongHeadDigest = await send(a, capture, first, first, { ...baseline, bytes: first })
        expect(wrongHeadDigest.status).toBe(412)
        const changeFeed = store.changesSince(U, 0)
        store.setUserQuota(U, 'created', store.usageBytes(U, 'created') + 1)
        expect((await send(a, capture, first, first)).status).toBe(507)
        expect(store.reconstructDevicePage(U, D, P)).toEqual(baseline)
        expect(store.changesSince(U, 0)).toEqual(changeFeed)
        store.setUserQuota(U, 'created', 0)
        const initial = await send(a, capture, first, first)
        expect(initial.status).toBe(200)
        expect(initial.headers.get('x-weft-native-sha256')).toBe(sha(first))
        const receipt = await initial.json()
        const firstHead = store.reconstructDevicePage(U, D, P)
        expect(receipt).toMatchObject({ revision: firstHead.revision, nativeSha256: sha(first) })
        expect(sha(firstHead.bytes)).toBe(sha(first))
        expect(store.overlayAtHead(U, D, P)).toEqual(overlay)

        const stale = await send(b, capture, second, second)
        expect(stale.status).toBe(412)
        expect(await stale.json()).toEqual({ reason: 'head-changed', currentRevision: firstHead.revision, nativeSha256: sha(first) })
        const accepted = await send(b, capture, second, second, firstHead)
        expect(accepted.status).toBe(200)
        const secondHead = store.reconstructDevicePage(U, D, P)
        expect(sha(secondHead.bytes)).toBe(sha(second))
        expect(store.overlayAtHead(U, D, P)).toEqual(overlay)
        const drafts = store.listLegacySnapshotRecovery(U, Number.MAX_SAFE_INTEGER, D, P).drafts
        const retained = drafts.map(({ id }) => decodeSnapshot(store.readLegacySnapshotRecovery(U, id)!.bytes))
        expect(retained.map(draft => sha(draft.rm))).toContain(sha(first))
        expect(retained.map(draft => sha(draft.rm))).toContain(sha(second))
        const recomputed = await send(a, capture, first, second, secondHead)
        expect(recomputed.headers.get('x-weft-editor-result-replayed')).toBe('1')
        expect(recomputed.headers.get('x-weft-native-sha256')).toBe(sha(first))
        expect(await recomputed.json()).toEqual(receipt)
        expect((await send(a, capture, second, second)).status).toBe(422)
        const chosenReceipt = await accepted.json()
        expect(chosenReceipt).toMatchObject({ nativeSha256: sha(second), merged: false, observedAssets: [] })
        expect(await (await send(b, capture, second, first, firstHead)).json()).toEqual(chosenReceipt)
        expect(store.listLegacySnapshotRecovery(U, Number.MAX_SAFE_INTEGER, D, P).drafts).toEqual(drafts)
        const firstCursor = Number(firstHead.revision.match(/^ops:(\d+)/)![1])
        for (let i = 0; i <= SNAPSHOT_KEEP; i++) {
            store.putSnapshot(U, D, P, encodeSnapshot(secondHead.bytes, overlay))
        }
        expect(sha(store.stateAt(U, D, P, firstCursor).rm)).toBe(sha(first))

        store.putSnapshot(U, D, P, encodeSnapshotFixture(blank), true)
        const restored = store.reconstructDevicePage(U, D, P)
        expect(await (await send(a, capture, first, first)).json()).toEqual(receipt)
        const late = tabletDraw(baseline.bytes, point(77))
        const didNotWin = tabletDraw(late, point(78), secondAuthor)
        const lateCapture = 'b'.repeat(64)
        expect((await send(a, lateCapture, late, didNotWin, restored, sha(late),
            { ...baseline, bytes: late })).status).toBe(422)
        const preserved = await send(a, lateCapture, late, didNotWin, restored)
        expect(preserved.status).toBe(200)
        expect(preserved.headers.get('x-weft-editor-result-retained-after-restore')).toBe('1')
        expect(preserved.headers.get('x-weft-editor-output-sha256')).toBe(sha(didNotWin))
        const preservedAck = await preserved.json()
        expect(preservedAck).toMatchObject({ revision: restored.revision, nativeSha256: sha(restored.bytes), merged: true })
        const recovered = store.listLegacySnapshotRecovery(U, Number.MAX_SAFE_INTEGER, D, P).drafts.map(({ id }) =>
            sha(decodeSnapshot(store.readLegacySnapshotRecovery(U, id)!.bytes).rm))
        expect(recovered).toContain(sha(late))
        expect(recovered).toContain(sha(restored.bytes))
        expect(recovered).not.toContain(sha(didNotWin))
        const preservedAgain = await readReceipt(a, lateCapture, late)
        expect(preservedAgain.headers.get('x-weft-editor-result-retained-after-restore')).toBe('1')
        expect(preservedAgain.headers.get('x-weft-editor-result-replayed')).toBe('1')
        expect(await preservedAgain.json()).toEqual(preservedAck)
        const replay = await readReceipt(a, capture, first)
        expect(replay.headers.get('x-weft-editor-result-replayed')).toBe('1')
        expect(replay.headers.get('x-weft-stock-capture-id')).toBe(capture)
        expect(replay.headers.get('x-weft-native-sha256')).toBe(sha(first))
        expect(await replay.json()).toEqual(receipt)
        expect((await readReceipt(a, capture, second)).status).toBe(422)
        const unowned = await readReceipt(store.mintDeviceToken(U, 'another editor'), capture, first)
        expect(unowned.headers.get('x-weft-editor-result-replayed')).toBeNull()
        expect(unowned.headers.get('x-rm-revision')).toBe(restored.revision)
        await unowned.body?.cancel()
        for (const route of ['rm-scene', 'rm-observed']) {
            const fallback = await fetch(url.replace('rm-editor-result', route), {
                method: 'PUT',
                headers: { connection: 'close', 'x-device-token': a, 'x-base-revision': baseline.revision,
                    'x-weft-native-base-sha256': sha(baseline.bytes),
                    [route === 'rm-scene' ? 'x-weft-stock-capture-id' : 'x-weft-editor-capture-id']: capture },
                body: Buffer.from(first),
            })
            expect(fallback.status).toBe(200)
            expect(await fallback.json()).toMatchObject({ revision: restored.revision, nativeSha256: sha(restored.bytes) })
        }
        expect(store.reconstructDevicePage(U, D, P)).toEqual(restored)
        const next = tabletDraw(restored.bytes, point(89))
        expect((await send(a, 'c'.repeat(64), next, next, restored, sha(next), restored)).status).toBe(200)
        expect(sha(store.reconstructDevicePage(U, D, P).bytes)).toBe(sha(next))
    } finally {
        relay.stop()
    }
})

test('editor native checkpoints retain first-use and conflicting same-name image bytes', async () => {
    const relay = startCloud({ port: 0 })
    const { store } = relay
    const token = store.mintDeviceToken(U, 'editor images')
    const sha = (bytes: Uint8Array) => new Bun.CryptoHasher('sha256').update(bytes).digest('hex')
    const blank = RmDocument.empty(TABLET_AUTHOR).serialize()
    const imageId = 'bbbbbbbb-0000-4000-a000-000000000002'
    const name = imageId + '.png'
    const firstAsset = Uint8Array.of(1, 2, 3)
    const secondAsset = Uint8Array.of(4, 5, 6)
    const doc = RmDocument.parse(blank)
    doc.blocks.push({
        type: 'sceneImageInfo', extraData: new Uint8Array(), version: { min: 1, current: 1 },
        images: [{ uuid: imageId, filename: lww(crdtId(1, 11), name), flags: lww(crdtId(1, 12), Uint8Array.of(17, 0)) }],
    })
    doc.appendImage({
        kind: 'image', uuid: lww(crdtId(1, 12), uuidToBytesLE(imageId)), timestamp: crdtId(0, 0),
        vertices: [0, 0, 0, 0, 10, 0, 1, 0, 10, 10, 1, 1], indices: [0, 1, 2], filename: null,
    }, { authorUuid: TABLET_AUTHOR })
    const first = doc.serialize()
    const second = tabletDraw(first, [{ x: 20, y: 5 }, { x: 20, y: 30 }])
    const url = `http://127.0.0.1:${relay.port}/api/documents/${D}/pages/${P}/rm-editor-result`
    try {
        store.putSnapshot(U, D, P, encodeSnapshotFixture(blank))
        const baseline = store.reconstructDevicePage(U, D, P)
        const send = (captureId: string, head: typeof baseline, input: Uint8Array, output: Uint8Array, asset: Uint8Array,
            headAssetProof: Record<string, string>, outputAssetProof: Record<string, string>, predecessors?: Record<string, string>, direct = false) => {
            const pageId = crypto.randomUUID()
            const bundle = {
                version: 1,
                notebook: { id: crypto.randomUUID(), type: 'notebook', name: 'Frozen page', parent: '', pages: [{ id: pageId, template: 'Blank' }] },
                pages: [{ id: pageId, overlay: { shapes: [] }, nativeBase64: Buffer.from(input).toString('base64'), nativeSha256: sha(input),
                    assets: [
                        { name, sha256: sha(asset), base64: Buffer.from(asset).toString('base64') },
                        { name: 'removed.png', sha256: sha(asset), base64: Buffer.from(asset).toString('base64') },
                    ] }],
            }
            return fetch(url, {
                method: 'PUT',
                headers: { connection: 'close', 'x-device-token': token, 'x-weft-stock-capture-id': captureId,
                    'x-base-revision': head.revision, 'x-weft-native-base-sha256': sha(head.bytes),
                    'x-weft-native-input-base-revision': direct ? head.revision : baseline.revision,
                    'x-weft-native-input-base-sha256': sha(direct ? head.bytes : baseline.bytes),
                    ...(direct && { 'x-weft-editor-direct-save': '1' }),
                    'x-weft-native-input-sha256': sha(input), 'x-weft-native-input-length': String(input.length),
                    'x-weft-native-output-length': String(output.length),
                    'x-weft-editor-head-assets': JSON.stringify(headAssetProof),
                    'x-weft-editor-output-asset-digests': JSON.stringify({ ...outputAssetProof, 'removed.png': sha(asset) }),
                    ...(predecessors && { 'x-weft-editor-asset-predecessors': JSON.stringify(predecessors) }),
                    'x-weft-stock-asset-digests': JSON.stringify({ [name]: sha(asset) }) },
                body: Buffer.concat([input, output, Buffer.from(JSON.stringify(bundle))]),
            })
        }
        const absent = await send('a'.repeat(64), baseline, first, first, firstAsset, {}, { [name]: sha(firstAsset) })
        expect(absent.status).toBe(200)
        expect(sha(store.getAsset(U, D, P, name)!)).toBe(sha(firstAsset))
        const firstHead = store.reconstructDevicePage(U, D, P)
        const read = await fetch(url, { headers: { connection: 'close', 'x-device-token': token } })
        expect(JSON.parse(read.headers.get('x-weft-editor-head-assets')!)).toEqual({ [name]: sha(firstAsset) })
        await read.body?.cancel()
        const replacing = await send('b'.repeat(64), firstHead, second, second, secondAsset,
            { [name]: sha(firstAsset) }, { [name]: sha(secondAsset) })
        expect(replacing.status).toBe(422)
        const staleAssetProof = await send('b'.repeat(64), firstHead, second, first, secondAsset,
            { [name]: sha(secondAsset) }, { [name]: sha(firstAsset) })
        expect(staleAssetProof.status).toBe(422)
        const choseHead = await send('b'.repeat(64), firstHead, second, first, secondAsset,
            { [name]: sha(firstAsset) }, { [name]: sha(firstAsset) })
        expect(choseHead.status).toBe(200)
        expect(await choseHead.json()).toMatchObject({ nativeSha256: sha(first), merged: true, observedAssets: [name] })
        expect(store.reconstructDevicePage(U, D, P)).toEqual(firstHead)
        expect(sha(store.getAsset(U, D, P, name)!)).toBe(sha(firstAsset))
        const drafts = store.listLegacySnapshotRecovery(U, Number.MAX_SAFE_INTEGER, D, P).drafts
        const retained = drafts.filter(draft => draft.reason === 'stock-notebook').map(draft =>
            JSON.parse(Buffer.from(store.readLegacySnapshotRecovery(U, draft.id)!.bytes).toString()).pages[0])
        expect(retained).toEqual(expect.arrayContaining([
            expect.objectContaining({ nativeSha256: sha(first), assets: [{ name, sha256: sha(firstAsset), base64: 'AQID' }] }),
            expect.objectContaining({ nativeSha256: sha(second), assets: [{ name, sha256: sha(secondAsset), base64: 'BAUG' }] }),
        ]))
        const replaced = await send('c'.repeat(64), firstHead, first, first, secondAsset,
            { [name]: sha(firstAsset) }, { [name]: sha(secondAsset) }, { [name]: sha(firstAsset) })
        expect(replaced.status).toBe(200)
        expect(sha(store.getAsset(U, D, P, name)!)).toBe(sha(secondAsset))
        const after = store.reconstructDevicePage(U, D, P)
        expect(after.revision).not.toBe(firstHead.revision)
        expect(after.bytes).toEqual(firstHead.bytes)
        const versions = store.listLegacySnapshotRecovery(U, Number.MAX_SAFE_INTEGER, D, P).drafts
            .filter(draft => draft.reason === 'stock-notebook').map(draft =>
                JSON.parse(Buffer.from(store.readLegacySnapshotRecovery(U, draft.id)!.bytes).toString()).pages[0])
        expect(versions).toEqual(expect.arrayContaining([firstAsset, secondAsset].map(image =>
            expect.objectContaining({ nativeSha256: sha(first), assets: [
                { name, sha256: sha(image), base64: Buffer.from(image).toString('base64') },
            ] }))))
        const draftCount = store.listLegacySnapshotRecovery(U, Number.MAX_SAFE_INTEGER, D, P).drafts.length
        const unchangedImage = { [name]: sha(secondAsset) }
        const direct = await send('d'.repeat(64), after, second, second, secondAsset, unchangedImage, unchangedImage, undefined, true)
        expect(direct.status).toBe(200)
        expect((await direct.json()).merged).toBe(false)
        expect(store.listLegacySnapshotRecovery(U, Number.MAX_SAFE_INTEGER, D, P).drafts.length).toBe(draftCount)
        expect(store.getAsset(U, D, P, 'removed.png')).toBeNull()
        expect(store.reconstructDevicePage(U, D, P).bytes).toEqual(second)
        expect(sha(store.getAsset(U, D, P, name)!)).toBe(sha(secondAsset))


    } finally {
        relay.stop()
    }
})

test('a delayed stock sibling joins independent edits and a lost ACK cannot replay it after a restore', async () => {
    const relay = startCloud({ port: 0 })
    const { store } = relay
    const token = store.mintDeviceToken(U, 'stock')
    const blank = RmDocument.empty(TABLET_AUTHOR).serialize()
    const point = (x: number) => [{ x, y: 5 }, { x, y: 30 }]
    try {
        store.putSnapshot(U, D, P, encodeSnapshotFixture(tabletDraw(blank, point(1))))
        const base = store.reconstructDevicePage(U, D, P)
        const web = webStroke(RmDocument.parse(base.bytes), { shapes: [] }, 'shape:web', point(2))
        store.appendOps(U, D, P, web.map(encodeOp), 'web')
        store.applyDevicePut(U, D, P, tabletDraw(base.bytes, point(3)), base.revision)
        const send = (bytes: Uint8Array, capture: string, page = P) => fetch(
            `http://127.0.0.1:${relay.port}/api/documents/${D}/pages/${page}/rm-scene`, {
                method: 'PUT',
                headers: { connection: 'close', 'x-device-token': token, 'x-base-revision': base.revision,
                    'x-weft-native-base-sha256': new Bun.CryptoHasher('sha256').update(base.bytes).digest('hex'),
                    'x-weft-stock-capture-id': capture },
                body: Buffer.from(bytes),
            })
        const capture = 'a'.repeat(64)
        const stock = tabletDraw(blank, point(4), '20000000-0000-4000-a000-000000000001')
        const prior = store.reconstructDevicePage(U, D, P)
        const feed = store.changesSince(U, 0)
        store.setUserQuota(U, 'created', store.usageBytes(U, 'created') + 1)
        const full = await send(stock, capture)
        expect(full.status).toBe(507)
        await full.body?.cancel()
        expect(store.reconstructDevicePage(U, D, P)).toEqual(prior)
        expect(store.changesSince(U, 0)).toEqual(feed)
        store.setUserQuota(U, 'created', 0)
        const accepted = await send(stock, capture)
        expect(accepted.status).toBe(200)
        expect(accepted.headers.get('x-weft-stock-capture-id')).toBe(capture)
        expect(liveLines(store.reconstructDevicePage(U, D, P).bytes)).toBe(4)
        store.putSnapshot(U, D, P, encodeSnapshotFixture(base.bytes), true)
        const restored = store.reconstructDevicePage(U, D, P)
        expect((await send(stock, capture)).status).toBe(200)
        expect(store.reconstructDevicePage(U, D, P)).toEqual(restored)
        expect((await send(stock, 'b'.repeat(64))).status).toBe(422)
        expect(store.reconstructDevicePage(U, D, P)).toEqual(restored)
        expect((await send(blank, capture)).status).toBe(422)
        expect((await send(stock, capture, 'unknown')).status).toBe(422)
        expect(store.getPage(U, D, 'unknown')).toBeNull()
    } finally {
        relay.stop()
    }
})

test('a stock scene can publish only the exact captured image and an accepted receipt never republishes it', async () => {
    const relay = startCloud({ port: 0 })
    const { store } = relay
    const token = store.mintDeviceToken(U, 'stock with image')
    const capture = '1'.repeat(64)
    const imageId = 'bbbbbbbb-0000-4000-a000-000000000002'
    const filename = imageId + '.png'
    const photo = Uint8Array.of(1, 2, 3)
    const other = Uint8Array.of(4, 5, 6)
    const sha = (bytes: Uint8Array) => new Bun.CryptoHasher('sha256').update(bytes).digest('hex')
    const blank = RmDocument.empty(TABLET_AUTHOR).serialize()
    try {
        const page = RmDocument.parse(blank)
        page.blocks.push({
            type: 'sceneImageInfo', extraData: new Uint8Array(), version: { min: 1, current: 1 },
            images: [{ uuid: imageId, filename: lww(crdtId(1, 11), filename), flags: lww(crdtId(1, 12), Uint8Array.of(17, 0)) }],
        })
        page.appendImage({
            kind: 'image', uuid: lww(crdtId(1, 12), uuidToBytesLE(imageId)), timestamp: crdtId(0, 0),
            vertices: [0, 0, 0, 0, 10, 0, 1, 0, 10, 10, 1, 1], indices: [0, 1, 2], filename: null,
        }, { authorUuid: TABLET_AUTHOR })
        store.putSnapshot(U, D, P, encodeSnapshotFixture(page.serialize()))
        const base = store.reconstructDevicePage(U, D, P)
        const body = Buffer.from(tabletDraw(base.bytes, [{ x: 10, y: 5 }, { x: 15, y: 30 }]))
        const send = (digests?: string, route = 'rm-scene', pageId = P, basis = base.revision) => fetch(`http://127.0.0.1:${relay.port}/api/documents/${D}/pages/${pageId}/${route}`, {
            method: 'PUT', body,
            headers: { connection: 'close', 'x-device-token': token, 'x-base-revision': basis,
                'x-weft-native-base-sha256': sha(base.bytes), 'x-weft-native-scene-merge': '1',
                ...(route === 'rm-scene' && { 'x-weft-stock-capture-id': capture }),
                ...(digests !== undefined && { 'x-weft-stock-asset-digests': digests }),
            },
        })
        const claim = JSON.stringify({ [filename]: sha(photo) })
        // Missing, same-name but different, and missing/malformed proof all
        // retain the branch and expose the image obligation.
        const missing = await send(claim)
        expect(missing.status).toBe(422)
        expect(await missing.json()).toMatchObject({ recoveryAssets: [filename] })
        store.putAsset(U, D, P, filename, other)
        const mismatched = await send(claim)
        expect(mismatched.status).toBe(422)
        expect(await mismatched.json()).toMatchObject({ recoveryAssets: [filename] })
        const canonical = await send(claim, 'rm-observed')
        expect(canonical.status).toBe(422)
        expect(await canonical.json()).toMatchObject({ recoveryAssets: [filename] })
        store.putAsset(U, D, P, filename, photo)
        for (const malformed of [undefined, '[]', '{"bad name.png":"wrong"}', JSON.stringify({ [filename]: 'z'.repeat(64) })]) {
            const response = await send(malformed)
            expect(response.status).toBe(422)
            await response.body?.cancel()
        }
        expect(store.reconstructDevicePage(U, D, P)).toEqual(base)

        const accepted = await send(claim)
        expect(accepted.status).toBe(200)
        expect(accepted.headers.get('x-weft-stock-capture-id')).toBe(capture)
        expect(await accepted.json()).toMatchObject({ observedAssets: [filename] })
        const merged = store.reconstructDevicePage(U, D, P)
        expect(merged.revision).not.toBe(base.revision)
        expect(RmDocument.parse(merged.bytes).blocks.some(block => block.type === 'sceneImageItem')).toBe(true)
        expect(liveLines(merged.bytes)).toBe(1)

        // After an authorized image replacement, an identical replay still
        // acknowledges exactly once. A changed proof cannot claim its receipt.
        store.putAsset(U, D, P, filename, other)
        const replayed = await send(claim)
        expect(replayed.status).toBe(200)
        expect(await replayed.json()).toMatchObject({ revision: merged.revision })
        const changed = await send(JSON.stringify({ [filename]: sha(other) }))
        expect(changed.status).toBe(422)
        expect(store.reconstructDevicePage(U, D, P)).toEqual(merged)
        expect(store.getAsset(U, D, P, filename)).toEqual(other)

        const firstPage = 'first-rm'
        store.putAsset(U, D, firstPage, filename, other)
        const orphanCollision = await send(claim, 'rm-observed', firstPage, '')
        expect(orphanCollision.status).toBe(422)
        expect(await orphanCollision.json()).toMatchObject({ currentRevision: '', recoveryAssets: [filename] })
        expect(store.getPage(U, D, firstPage)).toBeNull()
    } finally {
        relay.stop()
    }
})

test.each([true, false])('a stock image bundle atomically fills only a new placement (sidecar: %s)', async sidecar => {
    const relay = startCloud({ port: 0 })
    const { store } = relay
    const doc = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'
    const page = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb'
    const oldPage = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbc'
    const copy = 'cccccccc-cccc-4ccc-cccc-cccccccccccc'
    const uuid = 'eeeeeeee-eeee-4eee-eeee-eeeeeeeeeeee'
    const file = `${uuid}.png`
    const photo = Uint8Array.of(1, 2, 3)
    const token = store.mintDeviceToken(U, 'stock image bundle')
    const sha = (bytes: Uint8Array) => new Bun.CryptoHasher('sha256').update(bytes).digest('hex')
    const send = (pageId: string, basis: { revision: string; bytes: Uint8Array }, bytes: Uint8Array, pixels = photo) =>
        fetch(`http://127.0.0.1:${relay.port}/api/documents/${doc}/pages/${pageId}/rm-scene-bundle`, {
            method: 'PUT', headers: {
                connection: 'close', 'x-device-token': token, 'content-type': 'application/json',
                'x-base-revision': basis.revision, 'x-weft-native-base-sha256': sha(basis.bytes),
                ...(sidecar && { 'x-weft-stock-capture-id': 'a'.repeat(64) }),
            },
            body: JSON.stringify({
                sourceDoc: doc, sourcePage: pageId, baseRevision: basis.revision, version: 1,
                notebook: { id: copy, type: 'notebook', name: 'Recovery', parent: '', pages: [{ id: pageId }] },
                pages: [{ id: pageId, overlay: { shapes: [] }, nativeBase64: Buffer.from(bytes).toString('base64'),
                    nativeSha256: sha(bytes),
                    assets: [{ name: file, sha256: sha(pixels), base64: Buffer.from(pixels).toString('base64') }] }],
            }),
        })
    try {
        store.putSnapshot(U, doc, page, encodeSnapshotFixture(RmDocument.empty(TABLET_AUTHOR).serialize()))
        const basis = store.reconstructDevicePage(U, doc, page)
        store.putThumbnail(U, doc, page, Uint8Array.of(9))
        const branch = RmDocument.parse(basis.bytes)
        const timestamp = crdtId(branch.resolveAuthor(TABLET_AUTHOR), branch.maxClock() + 1)
        branch.blocks.push({
            type: 'sceneImageInfo', version: { min: 3, current: 3 }, extraData: new Uint8Array(),
            images: [{ uuid, filename: lww(timestamp, file), flags: lww(timestamp, Uint8Array.of(17, 0)) }],
        })
        branch.appendImage({
            kind: 'image', uuid: lww(timestamp, uuidToBytesLE(uuid)), timestamp, filename: null,
            vertices: [0, 300, 0, 0, 200, 300, 1, 0, 200, 600, 1, 1, 0, 600, 0, 1],
            indices: [0, 1, 2, 2, 3, 0],
        }, { authorUuid: TABLET_AUTHOR })
        const captured = branch.serialize()
        const badBasis = { ...basis, bytes: Uint8Array.of(1) }
        const bad = await send(page, badBasis, captured)
        expect(bad.status).toBe(422)
        await bad.body?.cancel()
        expect(store.getAsset(U, doc, page, file)).toBeNull()
        expect(store.reconstructDevicePage(U, doc, page)).toEqual(basis)

        store.putSnapshot(U, doc, oldPage, encodeSnapshotFixture(captured))
        const existing = store.reconstructDevicePage(U, doc, oldPage)
        const oldPlacement = await send(oldPage, existing, captured)
        expect(oldPlacement.status).toBe(422)
        await oldPlacement.body?.cancel()
        expect(store.getAsset(U, doc, oldPage, file)).toBeNull()
        expect(store.reconstructDevicePage(U, doc, oldPage)).toEqual(existing)

        const quotaFailure = new Error('quota refused combined page and image')
        expect(() => store.applyDevicePut(U, doc, page, captured, basis.revision, 'test',
            (before, after) => {
                expect(after).toBeGreaterThan(before)
                expect(store.getAsset(U, doc, page, file)).toEqual(photo)
                throw quotaFailure
            }, true, {
                baseSha256: sha(basis.bytes), historyToken: token, stockMerge: 'scene',
                observedAssets: [file], assetDigests: new Map([[file, sha(photo)]]),
                bundleAssets: [{ name: file, bytes: photo }],
            })).toThrow(quotaFailure)
        expect(store.getAsset(U, doc, page, file)).toBeNull()
        expect(store.reconstructDevicePage(U, doc, page)).toEqual(basis)
        expect(store.getThumbnail(U, doc, page)?.bytes).toEqual(Uint8Array.of(9))

        const saved = await send(page, basis, captured)
        expect(saved.status).toBe(200)
        expect(await saved.json()).toMatchObject({ observedAssets: [file] })
        const committed = store.reconstructDevicePage(U, doc, page)
        expect(committed.revision).not.toBe(basis.revision)
        expect(store.getAsset(U, doc, page, file)).toEqual(photo)
        expect(store.getThumbnail(U, doc, page)).toBeNull()
        expect([...RmDocument.parse(committed.bytes).tree().walk()].some(([, item]) =>
            item.kind === 'image' && item.filename === file)).toBe(true)

        const retry = await send(page, basis, captured)
        expect(retry.status).toBe(200)
        expect(await retry.json()).toMatchObject({ revision: committed.revision })
        const replacement = await send(page, basis, captured, Uint8Array.of(4))
        expect(replacement.status).toBe(422)
        await replacement.body?.cancel()
        expect(store.reconstructDevicePage(U, doc, page)).toEqual(committed)
        expect(store.getAsset(U, doc, page, file)).toEqual(photo)
    } finally {
        relay.stop()
    }
})

test.each([
    ['native', false], ['browser', false], ['native', true], ['browser', true],
] as const)('a save cannot acknowledge different ink under an undone stroke ID (%s, duplicate=%s)', async (publisher, duplicate) => {
    const relay = startCloud({ port: 0 })
    const store = relay.store
    const token = store.mintDeviceToken(U, 'test tablet')
    const blank = RmDocument.empty(TABLET_AUTHOR).serialize()
    const original = tabletDraw(blank, [{ x: 10, y: 10 }, { x: 12, y: 90 }])
    const changed = tabletDraw(blank, [{ x: 91, y: 10 }, { x: 92, y: 90 }])
    const line = (bytes: Uint8Array) => RmDocument.parse(bytes).blocks.find(block => block.type === 'sceneLineItem')
    expect(line(changed)?.itemId).toEqual(line(original)?.itemId)
    expect(line(changed)?.line?.points[0]?.x).toBe(91)
    try {
        store.putSnapshot(U, D, P, encodeSnapshotFixture(original))
        const base = store.reconstructDevicePage(U, D, P)
        store.applyDevicePut(U, D, P, blank, base.revision)
        const afterUndo = store.reconstructDevicePage(U, D, P)
        const changes = store.changesSince(U, 0)
        expect(liveLines(afterUndo.bytes)).toBe(0)

        const route = publisher === 'browser' ? 'snapshot' : 'rm'
        const incoming = RmDocument.parse(changed)
        if (duplicate) incoming.blocks.push(line(original)!)
        const outgoing = incoming.serialize()
        const body = publisher === 'browser' ? encodeSnapshotFixture(outgoing) : outgoing
        const response = await fetch(`http://127.0.0.1:${relay.port}/api/documents/${D}/pages/${P}/${route}`, {
            method: 'PUT',
            headers: { 'x-device-token': token, 'x-base-revision': base.revision, connection: 'close' },
            body: body as unknown as BodyInit,
        })
        expect(response.status).toBe(422)
        expect(await response.json()).toMatchObject(publisher === 'browser'
            ? { error: 'ambiguous-tablet-ink' }
            : { reason: 'ambiguous-tablet-ink', currentRevision: afterUndo.revision })
        expect(store.reconstructDevicePage(U, D, P)).toEqual(afterUndo)
        expect(store.changesSince(U, 0)).toEqual(changes)
    } finally {
        relay.stop()
    }
})

test('a page with ops is op-mode; a legacy page is not', () => {
    const s = freshStore()
    expect(s.isOpModePage(U, D, P)).toBe(false)
    s.appendOps(U, D, P, [encodeOp({ op: 'delete-object', id: 'x', version: { ts: 1, actor: 'web' } })], 'web')
    expect(s.isOpModePage(U, D, P)).toBe(true)
})

test('reconstructDevicePage materializes the .rm the daemon should push', () => {
    const s = freshStore()
    const doc = RmDocument.empty(WEB_AUTHOR)
    const overlay: OverlayDocument = { shapes: [] }
    const ops = [
        ...webStroke(doc, overlay, 'shape:a', [
            { x: 10, y: 10 },
            { x: 90, y: 90 },
        ]),
        ...webStroke(doc, overlay, 'shape:b', [
            { x: 20, y: 20 },
            { x: 80, y: 80 },
        ]),
    ]
    s.appendOps(U, D, P, ops.map(encodeOp), 'web')
    const recon = s.reconstructDevicePage(U, D, P)
    expect(liveLines(recon.bytes)).toBe(2)
    expect(recon.revision).toMatch(/^ops:\d+\+\d+$/)
})

test('applyDevicePut diffs xochitl\'s merged .rm back into ops (new tablet ink)', () => {
    const s = freshStore()
    const doc = RmDocument.empty(WEB_AUTHOR)
    const ops = webStroke(doc, { shapes: [] }, 'shape:a', [
        { x: 10, y: 10 },
        { x: 90, y: 90 },
    ])
    s.appendOps(U, D, P, ops.map(encodeOp), 'web')

    // daemon pulls the reconstructed file, xochitl merges + the user draws
    const pulled = s.reconstructDevicePage(U, D, P).bytes
    const merged = tabletDraw(pulled, [
        { x: 0, y: 0 },
        { x: 30, y: 30 },
    ])
    const before = s.latestOpSeq(U, D, P)
    const result = s.applyDevicePut(U, D, P, merged)
    expect(result.changed).toBe(true)
    expect(s.latestOpSeq(U, D, P)).toBeGreaterThan(before) // the tablet stroke became an op

    // the reconstructed page now has both strokes (1 web + 1 tablet)
    expect(liveLines(s.reconstructDevicePage(U, D, P).bytes)).toBe(2)
})

test('full round-trip converges a second web peer (store level)', () => {
    const s = freshStore()
    const doc = RmDocument.empty(WEB_AUTHOR)
    const webOps = webStroke(doc, { shapes: [] }, 'shape:a', [
        { x: 10, y: 10 },
        { x: 90, y: 90 },
    ])
    s.appendOps(U, D, P, webOps.map(encodeOp), 'web')
    const pulled = s.reconstructDevicePage(U, D, P).bytes
    const merged = tabletDraw(pulled, [
        { x: 0, y: 0 },
        { x: 30, y: 30 },
    ])
    s.applyDevicePut(U, D, P, merged)

    // a second web peer replaying the whole op log sees both strokes
    const peerRm = s.reconstructDevicePage(U, D, P).bytes
    expect(liveLines(peerRm)).toBe(2)
})

test('staged native publication is disabled by default while ordinary tablet sync still works', async () => {
    const relay = startCloud({ port: 0 })
    const store = relay.store
    try {
        const empty = RmDocument.empty(TABLET_AUTHOR).serialize()
        const original = tabletDraw(empty, [{ x: 10, y: 10 }, { x: 20, y: 20 }])
        store.putSnapshot(U, D, P, encodeSnapshotFixture(original))
        const before = store.reconstructDevicePage(U, D, P)
        const changes = store.changesSince(U, 0)
        const branch = tabletDraw(before.bytes, [{ x: 30, y: 30 }, { x: 40, y: 40 }])
        const pageUrl = `http://127.0.0.1:${relay.port}/api/documents/${D}/pages/${P}`
        const device = { 'x-device-token': store.mintDeviceToken(U, 'test tablet'), 'x-base-revision': before.revision }
        expect(store.tabletSetupState(U)).toBe('waiting')
        const disabled = await fetch(pageUrl + '/native-branch', {
            method: 'PUT',
            headers: {
                ...device,
                'if-match': `"${before.revision}"`,
                'x-weft-native-base-sha256': new Bun.CryptoHasher('sha256').update(before.bytes).digest('hex'),
            },
            body: branch as unknown as BodyInit,
        })
        expect(disabled.status).toBe(403)
        expect(await disabled.json()).toEqual({ error: 'native-branch-disabled' })
        for (const response of [
            await fetch(pageUrl + '/native-branch-v2', { headers: device }),
            await fetch(pageUrl + '/native-branch-v2', { method: 'PUT', headers: device, body: Buffer.from(branch) }),
        ]) {
            expect(response.status).toBe(403)
            expect(await response.json()).toEqual({ error: 'native-branch-disabled' })
        }
        expect(store.tabletSetupState(U)).toBe('waiting')
        expect(store.reconstructDevicePage(U, D, P)).toEqual(before)
        expect(store.changesSince(U, 0)).toEqual(changes)

        const synced = await fetch(pageUrl + '/rm', {
            method: 'PUT', headers: device, body: branch as unknown as BodyInit,
        })
        expect(synced.status).toBe(200)
        const after = store.reconstructDevicePage(U, D, P)
        expect(await synced.json()).toEqual({ revision: after.revision, merged: false })
        expect(liveLines(after.bytes)).toBe(2)
        expect(store.changesSince(U, 0)).toHaveLength(changes.length + 1)
        expect(store.tabletSetupState(U)).toBe('contacted')
    } finally {
        relay.stop()
    }
})

test('a separately staged ink branch merges from its pinned base, never the live head', async () => {
    const relay = startCloud({ experimentalNativeBranch: true, port: 0 })
    const store = relay.store
    const token = store.mintDeviceToken(U, 'test tablet')
    const hash = (bytes: Uint8Array) => new Bun.CryptoHasher('sha256').update(bytes).digest('hex')
    const draw = (start: number) => [{ x: start, y: 2 }, { x: start + 5, y: 12 }]
    try {
        const empty = RmDocument.empty(TABLET_AUTHOR).serialize()
        store.putSnapshot(U, D, P, encodeSnapshotFixture(tabletDraw(empty, draw(10))))
        const base = store.reconstructDevicePage(U, D, P)
        const browser = RmDocument.parse(tabletDraw(base.bytes, draw(20), WEB_AUTHOR))
        const concurrentLayer = browser.createLayer('Concurrent layer', { authorUuid: WEB_AUTHOR })
        const browserLine = browser.blocks.filter(block => block.type === 'sceneLineItem').at(-1)!
        browserLine.parentId = concurrentLayer
        browserLine.leftId = crdtId(0, 0)
        store.putSnapshot(U, D, P, encodeSnapshotFixture(browser.serialize()))
        const current = store.reconstructDevicePage(U, D, P)
        const { url, authority } = await observeNativeBranch(relay.port, token)
        const native = tabletDraw(base.bytes, draw(30))
        const headers = {
            'x-device-token': token,
            'x-base-revision': base.revision,
            'x-weft-native-base-sha256': hash(base.bytes),
            'if-match': `"${current.revision}"`,
            'x-weft-snapshot-authority': authority,
        }
        const publish = (options = {}, bytes = native) => fetch(url, {
            method: 'PUT',
            headers: { ...headers, ...options },
            body: bytes as unknown as BodyInit,
        })
        const changes = store.changesSince(U, 0)
        const wrongBase = await publish({ 'x-base-revision': current.revision })
        expect(wrongBase.status).toBe(422)
        expect(await wrongBase.json()).toEqual({ error: 'native-base-unproven' })
        expect((await publish({ 'x-base-revision': 'ops:999999+0' }, current.bytes)).status).toBe(422)
        const syntheticEmpty = RmDocument.empty('c10d0000-0000-4000-a000-000000000001').serialize()
        const fabricated = await publish({ 'x-base-revision': 'ops:0+0',
            'x-weft-native-base-sha256': hash(syntheticEmpty) }, tabletDraw(syntheticEmpty, draw(40)))
        expect(fabricated.status).toBe(422)
        expect(await fabricated.json()).toEqual({ error: 'native-base-unproven' })
        expect((await publish({ 'if-match': `"${base.revision}"` })).status).toBe(412)
        const text = RmDocument.parse(native)
        createRootText(text)
        insertText(text, null, 'edited away from relay', { authorUuid: TABLET_AUTHOR })
        const unsupported = await publish({}, text.serialize())
        expect(unsupported.status).toBe(422)
        expect(await unsupported.json()).toEqual({ error: 'unsupported-native-branch' })
        const unrelated = await publish({}, tabletDraw(empty, draw(30)))
        expect(unrelated.status).toBe(422)
        expect(await unrelated.json()).toEqual({ error: 'unsupported-native-branch' })
        const unsafeInk = RmDocument.parse(native)
        const [originalInk, addedInk] = unsafeInk.blocks.filter(block => block.type === 'sceneLineItem')
        addedInk!.line!.moveId = originalInk!.itemId
        expect((await publish({}, unsafeInk.serialize())).status).toBe(422)
        addedInk!.line!.moveId = null
        addedInk!.rightId = originalInk!.itemId
        expect((await publish({}, unsafeInk.serialize())).status).toBe(422)
        expect(store.reconstructDevicePage(U, D, P)).toEqual(current)
        expect(store.changesSince(U, 0)).toEqual(changes)

        const accepted = await publish()
        expect(accepted.status).toBe(200)
        const merged = store.reconstructDevicePage(U, D, P)
        const receipt = await accepted.json()
        expect(receipt).toEqual({ revision: merged.revision, merged: true, branchSha256: hash(native), authority })
        const after = RmDocument.parse(merged.bytes)
        const starts = after.blocks.flatMap(block =>
            block.type === 'sceneLineItem' && block.line && block.deletedLength === 0
                ? [block.line.points[0]?.x]
                : [],
        )
        expect(starts.sort()).toEqual([10, 20, 30])
        expect(after.layers().find(layer => layer.label === 'Concurrent layer')?.nodeId).toEqual(concurrentLayer)
        expect(after.blocks.find(block => block.type === 'sceneLineItem'
            && block.line?.points[0]?.x === 20)).toMatchObject({ parentId: concurrentLayer })
        const settledFeed = store.changesSince(U, 0)
        const used = store.usageBytes(U, 'created')
        // An exact historical reply uses no retained quota.
        store.setUserQuota(U, 'created', used + 1)
        const repeated = await publish()
        expect(repeated.status).toBe(200)
        expect(await repeated.json()).toEqual(receipt)
        expect(store.reconstructDevicePage(U, D, P)).toEqual(merged)
        expect(store.usageBytes(U, 'created')).toBe(used)

        // Even an empty append would retain a new receipt, so refuse it
        // atomically if the receipt alone would exceed the retained quota.
        const noOp = () => publish({
            'x-base-revision': merged.revision,
            'x-weft-native-base-sha256': hash(merged.bytes),
            'if-match': `"${merged.revision}"`,
        }, merged.bytes)
        const blocked = await noOp()
        expect(blocked.status).toBe(507)
        expect(await blocked.json()).toMatchObject({ reason: 'quota' })
        expect(store.usageBytes(U, 'created')).toBe(used)
        store.setUserQuota(U, 'created', 0)
        const noOpAccepted = await noOp()
        expect(noOpAccepted.status).toBe(200)
        expect(await noOpAccepted.json()).toEqual({
            revision: merged.revision, merged: false, branchSha256: hash(merged.bytes), authority,
        })
        expect(store.usageBytes(U, 'created')).toBeGreaterThan(used)
        expect(store.changesSince(U, 0)).toEqual(settledFeed)
    } finally {
        relay.stop()
    }
})

test('staged ink cannot reuse an item ID deleted from the relay head', async () => {
    const relay = startCloud({ experimentalNativeBranch: true, port: 0, db: ':memory:' })
    const store = relay.store
    try {
        const empty = RmDocument.empty(TABLET_AUTHOR).serialize()
        const original = tabletDraw(empty, [{ x: 10, y: 10 }, { x: 20, y: 20 }])
        store.putSnapshot(U, D, P, encodeSnapshotFixture(original))
        const base = store.reconstructDevicePage(U, D, P)
        store.putSnapshot(U, D, P, encodeSnapshotFixture(empty))
        const current = store.reconstructDevicePage(U, D, P)
        const changes = store.changesSince(U, 0)

        const staged = RmDocument.parse(base.bytes)
        const baseLine = staged.blocks.find(block => block.type === 'sceneLineItem')!
        const reused = structuredClone(baseLine)
        reused.line!.points = reused.line!.points.map(point => ({ ...point, x: point.x + 100 }))
        staged.blocks.push(reused)

        const token = store.mintDeviceToken(U, 'test tablet')
        const { url, authority } = await observeNativeBranch(relay.port, token)
        const reply = await fetch(url, {
            method: 'PUT',
            headers: {
                'x-device-token': token,
                'x-base-revision': base.revision,
                'x-weft-native-base-sha256': new Bun.CryptoHasher('sha256').update(base.bytes).digest('hex'),
                'if-match': `"${current.revision}"`,
                'x-weft-snapshot-authority': authority,
            },
            body: staged.serialize() as unknown as BodyInit,
        })
        expect(reply.status).toBe(422)
        expect(await reply.json()).toEqual({ error: 'unsupported-native-branch' })
        expect(store.reconstructDevicePage(U, D, P)).toEqual(current)
        expect(store.changesSince(U, 0)).toEqual(changes)
    } finally {
        relay.stop()
    }
})

test('a staged native ink append preserves an untouched text value', async () => {
    const relay = startCloud({ experimentalNativeBranch: true, port: 0, db: ':memory:' })
    try {
        const draw = (start: number) => [{ x: start, y: 2 }, { x: start + 5, y: 12 }]
        const doc = RmDocument.parse(tabletDraw(RmDocument.empty(TABLET_AUTHOR).serialize(), draw(10)))
        createRootText(doc)
        insertText(doc, null, '\uFEFFNotebook', { authorUuid: TABLET_AUTHOR })
        const seed = doc.serialize()
        const marker = Buffer.from([0xef, 0xbb, 0xbf])
        expect(Buffer.from(seed).includes(marker)).toBe(true)
        relay.store.putSnapshot(U, D, P, encodeSnapshotFixture(seed))
        const base = relay.store.reconstructDevicePage(U, D, P)
        const token = relay.store.mintDeviceToken(U, 'synthetic test tablet')
        const staged = tabletDraw(base.bytes, draw(30))
        const { url, authority } = await observeNativeBranch(relay.port, token)
        const reply = await fetch(url, {
            method: 'PUT',
            headers: {
                'x-device-token': token,
                'x-base-revision': base.revision,
                'x-weft-native-base-sha256': new Bun.CryptoHasher('sha256').update(base.bytes).digest('hex'),
                'if-match': `"${base.revision}"`,
                'x-weft-snapshot-authority': authority,
            },
            body: Buffer.from(staged),
        })
        expect(reply.status).toBe(200)
        const after = relay.store.reconstructDevicePage(U, D, P).bytes
        expect(liveLines(after)).toBe(2)
        expect(Buffer.from(after).includes(marker)).toBe(true)
        expect(writeBlocks([RmDocument.parse(after).rootTextBlock!])).toEqual(
            writeBlocks([RmDocument.parse(base.bytes).rootTextBlock!]),
        )
    } finally {
        relay.stop()
    }
})

test('a tablet glyph PUT is incomplete -> publishes a snapshot', () => {
    const s = freshStore()
    const doc = RmDocument.empty(WEB_AUTHOR)
    const ops = webStroke(doc, { shapes: [] }, 'shape:a', [
        { x: 1, y: 1 },
        { x: 9, y: 9 },
    ])
    s.appendOps(U, D, P, ops.map(encodeOp), 'web')
    expect(s.latestSnapshot(U, D, P)).toBeNull()

    // tablet introduces a glyph (typed text) the line diff can't represent
    const pulled = s.reconstructDevicePage(U, D, P).bytes
    const tdoc = RmDocument.parse(pulled)
    const author = tdoc.resolveAuthor(TABLET_AUTHOR)
    tdoc.blocks.push({
        type: 'sceneGlyphItem',
        version: { min: 0, current: 0 },
        extraData: new Uint8Array(0),
        extraValueData: new Uint8Array(0),
        parentId: tdoc.defaultLayerId()!,
        itemId: { part1: author, part2: tdoc.maxClock(author) + 1 },
        leftId: { part1: 0, part2: 0 },
        rightId: { part1: 0, part2: 0 },
        deletedLength: 0,
        glyph: { kind: 'glyph', start: 0, length: 1, color: 0, rectangles: [] },
    } as never)
    const result = s.applyDevicePut(U, D, P, tdoc.serialize())
    expect(result.changed).toBe(true)
    // a snapshot was published so peers re-bootstrap (glyph can't ride the diff)
    expect(s.latestSnapshot(U, D, P)).not.toBeNull()
})

test('a device round-trip PRESERVES the web overlay (does not wipe semantic shapes)', () => {
    // ROOT of the weft-cal23 phantom-duplicate/undo/anchor bugs: applyDevicePut
    // used to snapshot with the EMPTY legacy overlays table, wiping every
    // web-authored shape on each tablet save. Any doc with device text is always
    // `!complete`, so its overlay was erased on every round-trip -> the web then
    // rendered raw ink as loose duplicates.
    const s = freshStore()
    const doc = RmDocument.empty(WEB_AUTHOR)
    // a web-drawn shape -> lives in the overlay (an object op in the log)
    const ops = webStroke(doc, { shapes: [] }, 'shape:web1', [
        { x: 1, y: 1 },
        { x: 9, y: 9 },
    ])
    s.appendOps(U, D, P, ops.map(encodeOp), 'web')

    // the tablet round-trips and introduces a glyph (typed text) -> `!complete`,
    // forcing the snapshot-publish path that used to wipe the overlay.
    const pulled = s.reconstructDevicePage(U, D, P).bytes
    const tdoc = RmDocument.parse(pulled)
    const author = tdoc.resolveAuthor(TABLET_AUTHOR)
    tdoc.blocks.push({
        type: 'sceneGlyphItem',
        version: { min: 0, current: 0 },
        extraData: new Uint8Array(0),
        extraValueData: new Uint8Array(0),
        parentId: tdoc.defaultLayerId()!,
        itemId: { part1: author, part2: tdoc.maxClock(author) + 1 },
        leftId: { part1: 0, part2: 0 },
        rightId: { part1: 0, part2: 0 },
        deletedLength: 0,
        glyph: { kind: 'glyph', start: 0, length: 1, color: 0, rectangles: [] },
    } as never)
    s.applyDevicePut(U, D, P, tdoc.serialize())

    // the published snapshot MUST still carry the web shape (was [] before the fix)
    const snap = s.latestSnapshot(U, D, P)!
    const overlay = decodeSnapshot(snap.bytes).overlay
    expect(overlay.shapes.map((sh) => sh.shapeId)).toContain('shape:web1')
})

test('a legacy (blob) page is never treated as op-mode', () => {
    const s = freshStore()
    const rm = RmDocument.empty(WEB_AUTHOR).serialize()
    s.putPage(U, D, P, '', rm, 'web')
    expect(s.isOpModePage(U, D, P)).toBe(false)
    // getPage still returns the blob; reconstruct is not used for it
    expect(s.getPage(U, D, P)!.bytes.length).toBe(rm.length)
})

test('recordOpChange writes a change row the daemon can pull (origin not rmsyncd)', () => {
    const s = freshStore()
    s.appendOps(U, D, P, [encodeOp({ op: 'delete-object', id: 'x', version: { ts: 1, actor: 'web' } })], 'web')
    s.recordOpChange(U, D, P, 'web')
    const changes = s.changesSince(U, 0)
    const mine = changes.find((c) => c.doc === D && c.page === P)
    expect(mine).toBeTruthy()
    expect(mine!.revision).toMatch(/^ops:\d+\+\d+$/)
})

// ----- F5: the daemon<->server bridge cannot diverge or lose an edit --------
// These exercise the STORE path (applyDevicePut / reconstructDevicePage), the
// exact code the cloud HTTP handler calls, so the guarantees hold end to end.

test('F5 bidirectional op-mode round-trip converges (web->tablet->web)', () => {
    const s = freshStore()
    // (a) web ops reach the tablet: append web ink, reconstruct the file the
    // daemon GETs and writes to xochitl.
    const doc = RmDocument.empty(WEB_AUTHOR)
    const webOps = webStroke(doc, { shapes: [] }, 'shape:a', [
        { x: 10, y: 10 },
        { x: 90, y: 90 },
    ])
    s.appendOps(U, D, P, webOps.map(encodeOp), 'web')
    const forTablet = s.reconstructDevicePage(U, D, P)
    expect(liveLines(forTablet.bytes)).toBe(1)
    expect(forTablet.revision).toMatch(/^ops:\d+\+\d+$/)

    // (b) tablet edits reach web: xochitl merges + the user draws; the daemon
    // PUTs; applyDevicePut diffs it into ops appended to the log.
    const merged = tabletDraw(forTablet.bytes, [
        { x: 0, y: 0 },
        { x: 30, y: 30 },
    ])
    const put = s.applyDevicePut(U, D, P, merged)
    expect(put.changed).toBe(true)

    // a web peer replaying the whole op log converges to BOTH strokes.
    const converged = s.reconstructDevicePage(U, D, P).bytes
    expect(liveLines(converged)).toBe(2)
})

test('F5 stale-push-no-false-delete: a daemon PUT missing recent web ops deletes nothing', () => {
    const s = freshStore()
    const doc = RmDocument.empty(WEB_AUTHOR)
    const overlay: OverlayDocument = { shapes: [] }

    // web draws A; the daemon pulls (captures) the reconstructed file.
    const opsA = webStroke(doc, overlay, 'shape:a', [
        { x: 10, y: 10 },
        { x: 90, y: 90 },
    ])
    s.appendOps(U, D, P, opsA.map(encodeOp), 'web')
    const daemonStaleFile = s.reconstructDevicePage(U, D, P).bytes // has only A

    // web draws B *after* that pull; the store's current state now has A + B.
    const opsB = webStroke(doc, overlay, 'shape:b', [
        { x: 20, y: 20 },
        { x: 80, y: 80 },
    ])
    s.appendOps(U, D, P, opsB.map(encodeOp), 'web')
    expect(liveLines(s.reconstructDevicePage(U, D, P).bytes)).toBe(2)

    const seqBefore = s.latestOpSeq(U, D, P)
    // the daemon PUTs its STALE file (missing B). It must NOT tombstone B.
    const put = s.applyDevicePut(U, D, P, daemonStaleFile)
    expect(put.changed).toBe(false) // no ops: no false delete, no re-add
    expect(s.latestOpSeq(U, D, P)).toBe(seqBefore)

    // both strokes still live after the stale push.
    expect(liveLines(s.reconstructDevicePage(U, D, P).bytes)).toBe(2)
})

test('F5 idempotent-repush-zero-ops: re-PUTting the same content appends ZERO ops (no loop)', () => {
    const s = freshStore()
    const doc = RmDocument.empty(WEB_AUTHOR)
    const ops = webStroke(doc, { shapes: [] }, 'shape:a', [
        { x: 1, y: 1 },
        { x: 9, y: 9 },
    ])
    s.appendOps(U, D, P, ops.map(encodeOp), 'web')
    const file = s.reconstructDevicePage(U, D, P).bytes
    const before = s.latestOpSeq(U, D, P)
    for (let i = 0; i < 3; i++) {
        const put = s.applyDevicePut(U, D, P, file)
        expect(put.changed).toBe(false)
    }
    expect(s.latestOpSeq(U, D, P)).toBe(before) // the op log did not grow
})

test('F5 normalize-empty-diff: xochitl re-serializing a real fixture applies as unchanged', () => {
    const s = freshStore()
    const { readFileSync } = require('node:fs') as typeof import('node:fs')
    const { join } = require('node:path') as typeof import('node:path')
    const real = new Uint8Array(
        readFileSync(join(import.meta.dir, '../../../fixtures/ferrari-bridge-real-page.rm')),
    )
    // Bootstrap the page as op-mode by publishing the real file as a snapshot,
    // so reconstructDevicePage returns exactly these bytes (the "current" state
    // the daemon holds). Then the daemon re-saves after a normalize-only rewrite.
    s.appendOps(U, D, P, [encodeOp({ op: 'delete-object', id: '__seed__', version: { ts: 1, actor: 'web' } })], 'web')
    s.putSnapshot(U, D, P, encodeSnapshotFixture(real))

    const doc = RmDocument.parse(real)
    doc.normalizeLayout()
    const rewritten = doc.serialize()

    const before = s.latestOpSeq(U, D, P)
    const put = s.applyDevicePut(U, D, P, rewritten)
    expect(put.changed).toBe(false) // a normalize-only rewrite is not an edit
    expect(s.latestOpSeq(U, D, P)).toBe(before)
})

// ----- tablet TEXT edits must survive the op-mode bridge (regression:
// diffToOps saw no line changes -> complete:true -> no snapshot -> the next
// reconstruction REVERTED the tablet's typing)

import {
  createRootText,
  insertText,
  linearizeRootText,
} from "@weft/rm-format";

test("a tablet TEXT edit on an op-mode page survives reconstruction", () => {
  const s = freshStore();
  const U2 = "text-user";
  // page goes op-mode via a web ink op
  const doc = RmDocument.empty(WEB_AUTHOR);
  const overlay = { shapes: [] } as never;
  const { deltas } = applyOps(
    doc,
    overlay,
    [
      {
        type: "upsert-shape",
        shape: {
          shapeId: "shape:t1",
          kind: "draw-native",
          props: {},
          x: 0,
          y: 0,
          rotation: 0,
          renderRevision: "r1",
          version: { ts: 1, actor: "t" },
        },
        parts: [
          {
            partKey: "p0",
            strokes: [
              {
                points: polylineToPoints(
                  [
                    { x: 10, y: 10 },
                    { x: 90, y: 90 },
                  ],
                  { width: 40 },
                ),
                color: "black",
              },
            ],
          },
        ],
      },
    ],
    { authorUuid: WEB_AUTHOR },
  );
  s.appendOps(U2, D, P, deltas.map(encodeOp), "web");

  // the tablet pulls, the user TYPES on the device, the daemon pushes back
  const pulled = s.reconstructDevicePage(U2, D, P).bytes;
  const tablet = RmDocument.parse(pulled);
  createRootText(tablet);
  insertText(tablet, null, "typed on the device", {
    authorUuid: "f73f497f-0000-4000-a000-000000000000",
  });
  const res = s.applyDevicePut(U2, D, P, tablet.serialize());
  expect(res.changed).toBe(true);

  // the reconstruction (what BOTH the daemon and web bootstrap from) keeps it
  const after = RmDocument.parse(s.reconstructDevicePage(U2, D, P).bytes);
  const text = linearizeRootText(after.tree().rootText!)
    .map((p) => p.spans.map((sp) => sp.text).join(""))
    .join("\n");
  expect(text).toBe("typed on the device");
  // and the web ink is still there
  expect(
    after.blocks.some(
      (b) => b.type === "sceneLineItem" && (b as { deletedLength: number }).deletedLength === 0,
    ),
  ).toBe(true);
});

test("an idempotent tablet re-push after a text edit stays unchanged (no churn)", () => {
  const s = freshStore();
  const U3 = "text-user-2";
  const doc = RmDocument.empty(WEB_AUTHOR);
  createRootText(doc);
  insertText(doc, null, "hello", { authorUuid: WEB_AUTHOR });
  s.applyDevicePut(U3, D, P, doc.serialize());
  const pulled = s.reconstructDevicePage(U3, D, P).bytes;
  const res = s.applyDevicePut(U3, D, P, RmDocument.parse(pulled).serialize());
  expect(res.changed).toBe(false);
});

// ----- concurrency: the merge paths (owner's conflict-resolution sweep)

import { deleteText, rootTextCharPositions, crdtId as mkId } from "@weft/rm-format";
import { encodeSnapshot as encSnap, decodeSnapshot as decSnap } from "@weft/sync-engine";

const TABLET_UUID = "f73f497f-0000-4000-a000-000000000000";
const WEB_UUID = "c8050a7c-9999-4999-a999-000000000001";

function pageText(bytes: Uint8Array): string {
  const d = RmDocument.parse(bytes);
  const rt = d.tree().rootText;
  if (!rt) return "";
  return linearizeRootText(rt)
    .map((p) => p.spans.map((s) => s.text).join(""))
    .join("\n");
}

test("RACE: web ink lands between tablet pull and tablet TEXT push - both survive", () => {
  const s = freshStore();
  const U = "race-user";
  // tablet establishes the page
  const base = RmDocument.empty(TABLET_UUID);
  createRootText(base);
  insertText(base, null, "from tablet", { authorUuid: TABLET_UUID });
  s.applyDevicePut(U, D, P, base.serialize());
  // tablet pulls...
  const pulled = s.reconstructDevicePage(U, D, P).bytes;
  // ...web ink op lands AFTER the pull
  const webDoc = RmDocument.parse(s.reconstructDevicePage(U, D, P).bytes);
  const overlay = { shapes: [] } as never;
  const { deltas } = applyOps(
    webDoc,
    overlay,
    [
      {
        type: "upsert-shape",
        shape: {
          shapeId: "shape:w1", kind: "draw-native", props: {}, x: 0, y: 0,
          rotation: 0, renderRevision: "r1", version: { ts: 1, actor: "w" },
        },
        parts: [
          { partKey: "p0", strokes: [{ points: polylineToPoints([{ x: 5, y: 5 }, { x: 50, y: 50 }], { width: 40 }), color: "black" }] },
        ],
      },
    ],
    { authorUuid: WEB_UUID },
  );
  s.appendOps(U, D, P, deltas.map(encodeOp), "web");
  // tablet pushes its (stale-base) TEXT edit
  const tablet = RmDocument.parse(pulled);
  insertText(tablet, rootTextCharPositions(tablet.tree().rootText!).at(-1)!.id, " typed more", {
    authorUuid: TABLET_UUID,
  });
  s.applyDevicePut(U, D, P, tablet.serialize());
  // BOTH the web stroke and the tablet text survive the reconstruction
  const after = s.reconstructDevicePage(U, D, P).bytes;
  expect(pageText(after)).toBe("from tablet typed more");
  const doc = RmDocument.parse(after);
  expect(
    doc.blocks.filter(
      (b) => b.type === "sceneLineItem" && (b as { deletedLength: number }).deletedLength === 0,
    ).length,
  ).toBe(1);
});

test("CONCURRENT text-text: tablet typing + web snapshot publish UNION", () => {
  const s = freshStore();
  const U = "text-race";
  const base = RmDocument.empty(TABLET_UUID);
  createRootText(base);
  const first = insertText(base, null, "shared", { authorUuid: TABLET_UUID });
  s.applyDevicePut(U, D, P, base.serialize());
  const common = s.reconstructDevicePage(U, D, P).bytes;
  // tablet appends
  const tablet = RmDocument.parse(common);
  insertText(tablet, rootTextCharPositions(tablet.tree().rootText!).at(-1)!.id, " tabletword", {
    authorUuid: TABLET_UUID,
  });
  s.applyDevicePut(U, D, P, tablet.serialize());
  // web (which saw only `common`) publishes a snapshot with ITS edit
  const web = RmDocument.parse(common);
  insertText(web, first, "WEB", { authorUuid: WEB_UUID });
  s.putSnapshotMerged(U, D, P, encSnap(web.serialize(), { shapes: [] } as never));
  const after = pageText(s.reconstructDevicePage(U, D, P).bytes);
  expect(after).toContain("tabletword"); // tablet edit not clobbered
  expect(after).toContain("WEB"); // web edit present
});

test("DELETED-WINS: a web deletion is not resurrected by a stale tablet push", () => {
  const s = freshStore();
  const U = "del-race";
  const base = RmDocument.empty(TABLET_UUID);
  createRootText(base);
  const first = insertText(base, null, "ABCDE", { authorUuid: TABLET_UUID });
  s.applyDevicePut(U, D, P, base.serialize());
  const common = s.reconstructDevicePage(U, D, P).bytes;
  // web deletes 'C' and publishes
  const web = RmDocument.parse(common);
  deleteText(web, [mkId(first.part1, first.part2 + 2)]);
  s.putSnapshotMerged(U, D, P, encSnap(web.serialize(), { shapes: [] } as never));
  // stale tablet push still carries the full 'ABCDE'
  s.applyDevicePut(U, D, P, common);
  expect(pageText(s.reconstructDevicePage(U, D, P).bytes)).toBe("ABDE");
});

// ----- weft-cal15 (live-confirmed 2026-07-07): snapshot-only edits must be
// visible to the daemon. A device-TEXT web edit publishes a snapshot with
// ZERO ops; the old change marker was op-head-only ("ops:N"), so every text
// edit after the first produced a change row identical to the daemon's
// remembered revision — pull_changes deduped them away and the tablet never
// saw web text edits again (changes 668/669 consumed, file untouched).

test("REGRESSION cal15: a snapshot-only edit produces a DISTINCT revision marker", () => {
  const s = freshStore();
  const U = "cal15";
  const base = RmDocument.empty(TABLET_UUID);
  createRootText(base);
  insertText(base, null, "check me", { authorUuid: TABLET_UUID });
  s.applyDevicePut(U, D, P, base.serialize());
  const markerBefore = s.reconstructDevicePage(U, D, P).revision;

  // web text edit: snapshot published, zero ops (the exact cal15 flow)
  const web = RmDocument.parse(s.reconstructDevicePage(U, D, P).bytes);
  insertText(web, rootTextCharPositions(web.tree().rootText!).at(-1)!.id, "a ladljf ad", {
    authorUuid: WEB_UUID,
  });
  s.putSnapshotMerged(U, D, P, encSnap(web.serialize(), { shapes: [] } as never));
  s.recordOpChange(U, D, P, "web");

  expect(s.latestOpSeq(U, D, P)).toBe(0); // truly snapshot-only
  const markerAfter = s.reconstructDevicePage(U, D, P).revision;
  expect(markerAfter).not.toBe(markerBefore); // the daemon can now SEE it
  // and the change row carries the same fresh marker
  const change = s.changesSince(U, 0).findLast((c) => c.doc === D && c.page === P)!;
  expect(change.revision).toBe(markerAfter);
});

test("REGRESSION cal15: consecutive snapshot-only edits each get fresh markers", () => {
  const s = freshStore();
  const U = "cal15-b";
  const base = RmDocument.empty(TABLET_UUID);
  createRootText(base);
  insertText(base, null, "seed", { authorUuid: TABLET_UUID });
  s.applyDevicePut(U, D, P, base.serialize());
  const markers = new Set<string>([s.reconstructDevicePage(U, D, P).revision]);
  for (let i = 0; i < 3; i++) {
    const web = RmDocument.parse(s.reconstructDevicePage(U, D, P).bytes);
    insertText(web, rootTextCharPositions(web.tree().rootText!).at(-1)!.id, ` edit${i}`, {
      authorUuid: WEB_UUID,
    });
    s.putSnapshotMerged(U, D, P, encSnap(web.serialize(), { shapes: [] } as never));
    markers.add(s.reconstructDevicePage(U, D, P).revision);
  }
  expect(markers.size).toBe(4); // every edit distinguishable, none skippable
});

test("pageRevisions reports every page with its current device marker", () => {
  const s = freshStore();
  const U = "revs";
  // an op-mode page
  const base = RmDocument.empty(TABLET_UUID);
  createRootText(base);
  insertText(base, null, "x", { authorUuid: TABLET_UUID });
  s.applyDevicePut(U, D, P, base.serialize());
  // a legacy blob page
  const rm = RmDocument.empty(WEB_UUID).serialize();
  s.putPage(U, "doc2", "pageB", "", rm, "web");
  const revs = s.pageRevisions(U);
  expect(revs[`${D}/${P}`]).toBe(s.reconstructDevicePage(U, D, P).revision);
  expect(revs["doc2/pageB"]).toMatch(/^[0-9a-f]{64}$/); // blob sha
});

// ----- merged flag: the daemon must learn when the server's stored state is
// a SUPERSET of what it pushed (concurrent web edits union-merged in), so it
// pulls the union back instead of diverging until the next foreign change.

test("merged=false for a plain tablet push with nothing concurrent", () => {
  const s = freshStore();
  const U = "m0";
  const base = RmDocument.empty(TABLET_UUID);
  createRootText(base);
  insertText(base, null, "hello", { authorUuid: TABLET_UUID });
  const first = s.applyDevicePut(U, D, P, base.serialize());
  expect(first.merged).toBe(false);
  // pull, edit on tablet, push again: still nothing concurrent
  const pulled = s.reconstructDevicePage(U, D, P).bytes;
  const t = RmDocument.parse(pulled);
  insertText(t, rootTextCharPositions(t.tree().rootText!).at(-1)!.id, " more", {
    authorUuid: TABLET_UUID,
  });
  const second = s.applyDevicePut(U, D, P, t.serialize());
  expect(second.changed).toBe(true);
  expect(second.merged).toBe(false); // no spurious pull -> no file rewrite churn
});

test("merged=true when a concurrent web text edit was union-merged into the push", () => {
  const s = freshStore();
  const U = "m1";
  const base = RmDocument.empty(TABLET_UUID);
  createRootText(base);
  insertText(base, null, "shared", { authorUuid: TABLET_UUID });
  s.applyDevicePut(U, D, P, base.serialize());
  const common = s.reconstructDevicePage(U, D, P).bytes;
  // web edits after the tablet's pull
  const web = RmDocument.parse(common);
  insertText(web, rootTextCharPositions(web.tree().rootText!).at(-1)!.id, " WEB", {
    authorUuid: WEB_UUID,
  });
  s.putSnapshotMerged(U, D, P, encSnap(web.serialize(), { shapes: [] } as never));
  // tablet pushes its own (stale-base) edit
  const t = RmDocument.parse(common);
  insertText(t, rootTextCharPositions(t.tree().rootText!).at(-1)!.id, " TAB", {
    authorUuid: TABLET_UUID,
  });
  const res = s.applyDevicePut(U, D, P, t.serialize());
  expect(res.merged).toBe(true); // server state ⊃ tablet bytes -> pull back
  const text = pageText(s.reconstructDevicePage(U, D, P).bytes);
  expect(text).toContain("WEB");
  expect(text).toContain("TAB");
});

test("merged=true on a STALE push missing web ink the tablet never pulled", () => {
  const s = freshStore();
  const U = "m2";
  const base = RmDocument.empty(TABLET_UUID);
  createRootText(base);
  insertText(base, null, "seed", { authorUuid: TABLET_UUID });
  s.applyDevicePut(U, D, P, base.serialize());
  const stale = s.reconstructDevicePage(U, D, P).bytes; // daemon's old copy
  // web draws AFTER the daemon's pull
  const webDoc = RmDocument.parse(s.reconstructDevicePage(U, D, P).bytes);
  const { deltas } = applyOps(
    webDoc,
    { shapes: [] } as never,
    [
      {
        type: "upsert-shape",
        shape: {
          shapeId: "shape:w2", kind: "draw-native", props: {}, x: 0, y: 0,
          rotation: 0, renderRevision: "r1", version: { ts: 1, actor: "w" },
        },
        parts: [
          { partKey: "p0", strokes: [{ points: polylineToPoints([{ x: 5, y: 5 }, { x: 50, y: 50 }], { width: 40 }), color: "black" }] },
        ],
      },
    ],
    { authorUuid: WEB_UUID },
  );
  s.appendOps(U, D, P, deltas.map(encodeOp), "web");
  // daemon re-pushes its stale file (e.g. an unrelated xochitl re-save)
  const res = s.applyDevicePut(U, D, P, stale);
  expect(res.changed).toBe(false); // no false tombstones (F5 invariant intact)
  expect(res.merged).toBe(true); // but the daemon must pull the web stroke
});

test("merged=false for an idempotent re-push (no reconcile churn)", () => {
  const s = freshStore();
  const U = "m3";
  const base = RmDocument.empty(TABLET_UUID);
  createRootText(base);
  insertText(base, null, "same", { authorUuid: TABLET_UUID });
  s.applyDevicePut(U, D, P, base.serialize());
  const pulled = s.reconstructDevicePage(U, D, P).bytes;
  const res = s.applyDevicePut(U, D, P, RmDocument.parse(pulled).serialize());
  expect(res.changed).toBe(false);
  expect(res.merged).toBe(false);
});

// ----- #89: deletion detection is scoped to the daemon's CAUSAL BASE
// (x-base-revision). The old clock-vector inference ("seen past this clock +
// absent = deleted") falsely tombstones same-author items that arrive out of
// clock order — a second session sharing the author id, or a REVERT
// resurrecting old-clock items. The base-scoped regime only treats absence
// as deletion for items that were live in the exact state the device file
// descends from.

test("#89 late low-clock op from the same author survives a device push", () => {
  const s = freshStore();
  const U = "base-scope-1";
  const doc = RmDocument.empty(WEB_AUTHOR);
  const overlay: OverlayDocument = { shapes: [] };
  const opsA = webStroke(doc, overlay, "shape:early", [
    { x: 1, y: 1 },
    { x: 9, y: 9 },
  ]); // minted FIRST -> lower clocks
  const opsB = webStroke(doc, overlay, "shape:late", [
    { x: 20, y: 20 },
    { x: 80, y: 80 },
  ]); // minted SECOND -> higher clocks
  // the HIGH-clock stroke reaches the relay first (the other session's ops
  // are still buffered offline)
  s.appendOps(U, D, P, opsB.map(encodeOp), "web");
  const pulled = s.reconstructDevicePage(U, D, P); // device pulls: has B only
  // now the LOW-clock stroke arrives late
  s.appendOps(U, D, P, opsA.map(encodeOp), "web");
  expect(liveLines(s.reconstructDevicePage(U, D, P).bytes)).toBe(2);
  // device re-pushes its (unchanged) file, declaring its causal base
  const put = s.applyDevicePut(U, D, P, pulled.bytes, pulled.revision);
  expect(put.changed).toBe(false); // no false tombstone appended
  expect(put.merged).toBe(true); // and the daemon is told to pull the union
  expect(liveLines(s.reconstructDevicePage(U, D, P).bytes)).toBe(2); // A lives
});

test.each(['before checkpoint', 'another page', 'unsafe head', 'unsafe checkpoint'] as const)(
    'an invalid tablet marker (%s) cannot erase peer ink', (kind) => {
        const s = freshStore()
        const blank = RmDocument.empty(TABLET_AUTHOR).serialize()
        const doc = RmDocument.parse(blank)
        const overlay: OverlayDocument = { shapes: [] }
        const edits = webStroke(doc, overlay, 'shape:peer', [{ x: 0, y: 0 }, { x: 20, y: 10 }])
        const { lastSeq } = s.appendOps(U, D, P, edits.map(encodeOp), 'web')
        const snap = s.putSnapshot(U, D, P, encodeSnapshot(doc.serialize(), overlay))
        const foreign = s.appendOps(U, D, 'other', edits.map(encodeOp), 'web').lastSeq
        // Put the foreign sequence inside this page's range, not beyond its head.
        const head = s.appendOps(U, D, P, [encodeOp(edits.at(-1)!)], 'web').lastSeq
        const unsafe = '9007199254740993'
        const markers = {
            'before checkpoint': `ops:${lastSeq - 1}+${snap}`,
            'another page': `ops:${foreign}+${snap}`,
            'unsafe head': `ops:${unsafe}+${snap}`,
            'unsafe checkpoint': `ops:${head}+${unsafe}`,
        }

        const current = s.reconstructDevicePage(U, D, P)
        expect(liveLines(current.bytes)).toBe(1)
        const put = s.applyDevicePut(U, D, P, blank, markers[kind])
        expect(put.changed).toBe(false)
        expect(put.merged).toBe(true)
        expect(s.reconstructDevicePage(U, D, P)).toEqual(current)
    },
)

test('a corrupted historical tablet base cannot erase a newer peer stroke', () => {
    const temp = mkdtempSync(join(tmpdir(), 'weft-tablet-causal-checkpoint-'))
    try {
        const dbFile = join(temp, 'relay.db')
        const store = new CloudStore(dbFile)
        const old = tabletDraw(RmDocument.empty(TABLET_AUTHOR).serialize(), [{ x: 0, y: 0 }, { x: 20, y: 20 }])
        const oldCheckpoint = encodeSnapshotFixture(old)
        store.putSnapshot(U, D, P, oldCheckpoint)
        const tablet = store.reconstructDevicePage(U, D, P)
        const snapshots = join(dbFile + '-files', 'snapshots')
        const oldPath = join(snapshots, readdirSync(snapshots)[0]!)

        // Use a valid container of the same length but a different live item ID.
        const newer = RmDocument.parse(old)
        const stroke = newer.blocks.find(block => block.type === 'sceneLineItem')
        if (!stroke) throw new Error('expected a stroke')
        stroke.itemId = crdtId(stroke.itemId.part1, stroke.itemId.part2 + 1)
        const peerCheckpoint = encodeSnapshotFixture(newer.serialize())
        expect(peerCheckpoint.byteLength).toBe(oldCheckpoint.byteLength)
        store.putSnapshot(U, D, P, peerCheckpoint)
        writeFileSync(oldPath, peerCheckpoint)

        const result = store.applyDevicePut(U, D, P, tablet.bytes, tablet.revision)
        expect(liveLines(store.reconstructDevicePage(U, D, P).bytes)).toBe(2)
        expect(result.merged).toBe(true)
    } finally {
        rmSync(temp, { recursive: true, force: true })
    }
})

test('a tablet undo uses its named checkpoint when a newer checkpoint shares the cursor', () => {
    const s = freshStore()
    const blank = RmDocument.empty(TABLET_AUTHOR).serialize()
    const first = tabletDraw(blank, [{ x: 0, y: 0 }, { x: 10, y: 10 }])
    s.putSnapshot(U, D, P, encodeSnapshotFixture(first))
    const pulled = s.reconstructDevicePage(U, D, P)
    const second = tabletDraw(first, [{ x: 70, y: 80 }, { x: 90, y: 100 }], WEB_AUTHOR)
    s.putSnapshot(U, D, P, encodeSnapshotFixture(second))

    const put = s.applyDevicePut(U, D, P, blank, pulled.revision)
    expect(put.changed).toBe(true)
    expect(put.merged).toBe(true)
    const current = RmDocument.parse(s.reconstructDevicePage(U, D, P).bytes)
    const live = current.blocks.filter((block) => block.type === 'sceneLineItem' && !block.deletedLength)
    expect(live).toHaveLength(1)
    expect(live[0]?.type === 'sceneLineItem' && live[0].line?.points[0]?.x).toBe(70)
})

test("#89 a real device deletion still propagates under the base regime", () => {
  const s = freshStore();
  const U = "base-scope-2";
  const doc = RmDocument.empty(WEB_AUTHOR);
  const overlay: OverlayDocument = { shapes: [] };
  s.appendOps(
    U, D, P,
    [
      ...webStroke(doc, overlay, "shape:a", [{ x: 1, y: 1 }, { x: 9, y: 9 }]),
      ...webStroke(doc, overlay, "shape:b", [{ x: 2, y: 2 }, { x: 8, y: 8 }]),
    ].map(encodeOp),
    "web",
  );
  const pulled = s.reconstructDevicePage(U, D, P); // device has A + B
  // the user erases ONE stroke on the tablet (xochitl removes the block)
  const tdoc = RmDocument.parse(pulled.bytes);
  const lines = tdoc.blocks.filter(
    (b) => b.type === "sceneLineItem" && (b as { deletedLength: number }).deletedLength === 0,
  );
  tdoc.blocks.splice(tdoc.blocks.indexOf(lines[0]!), 1);
  const put = s.applyDevicePut(U, D, P, tdoc.serialize(), pulled.revision);
  expect(put.changed).toBe(true);
  expect(liveLines(s.reconstructDevicePage(U, D, P).bytes)).toBe(1);
});

test("#89 a web RESTORE survives a concurrent device push (revert-undone bug)", () => {
  const s = freshStore();
  const U = "base-scope-3";
  // device establishes ink
  const base = RmDocument.empty(TABLET_UUID);
  createRootText(base);
  insertText(base, null, "seed", { authorUuid: TABLET_UUID });
  s.applyDevicePut(U, D, P, tabletDraw(base.serialize(), [{ x: 0, y: 0 }, { x: 30, y: 30 }]));
  const restorePoint = s.latestSnapshotSeq(U, D, P);
  expect(liveLines(s.reconstructDevicePage(U, D, P).bytes)).toBe(1);
  // web deletes the stroke (tombstone op) ...
  const recon = RmDocument.parse(s.reconstructDevicePage(U, D, P).bytes);
  const line = recon.blocks.find((b) => b.type === "sceneLineItem") as { itemId: { part1: number; part2: number } };
  const author = recon.authorTable().get(line.itemId.part1)!;
  s.appendOps(
    U, D, P,
    [encodeOp({ op: "tombstone", id: { author, clock: line.itemId.part2 } } as never)],
    "web",
  );
  // ... the device pulls the deletion (its base is now the no-stroke state)
  const pulledAfterDelete = s.reconstructDevicePage(U, D, P);
  expect(liveLines(pulledAfterDelete.bytes)).toBe(0);
  // the user RESTORES the pre-delete state on the web
  const restored = s.revertToSnapshot(U, D, P, restorePoint);
  expect(restored).not.toBeNull();
  expect(liveLines(s.reconstructDevicePage(U, D, P).bytes)).toBe(1);
  // concurrent device push (file lacks the stroke; base = post-delete marker):
  // the restored stroke must NOT be tombstoned back to oblivion
  const put = s.applyDevicePut(U, D, P, pulledAfterDelete.bytes, pulledAfterDelete.revision);
  expect(liveLines(s.reconstructDevicePage(U, D, P).bytes)).toBe(1);
  expect(put.merged).toBe(true); // daemon pulls the restored state back
});

test("#89 snapshot path: late low-clock web ink survives a device TEXT push", () => {
  const s = freshStore();
  const U = "base-scope-4";
  const doc = RmDocument.empty(WEB_AUTHOR);
  const overlay: OverlayDocument = { shapes: [] };
  const opsA = webStroke(doc, overlay, "shape:early", [{ x: 1, y: 1 }, { x: 9, y: 9 }]);
  const opsB = webStroke(doc, overlay, "shape:late", [{ x: 20, y: 20 }, { x: 80, y: 80 }]);
  s.appendOps(U, D, P, opsB.map(encodeOp), "web"); // high clock first
  const pulled = s.reconstructDevicePage(U, D, P);
  s.appendOps(U, D, P, opsA.map(encodeOp), "web"); // low clock late
  // device types text -> !complete -> mergeForSnapshot path
  const tdoc = RmDocument.parse(pulled.bytes);
  createRootText(tdoc);
  insertText(tdoc, null, "typed", { authorUuid: TABLET_UUID });
  const saved = tdoc.serialize();
  const result = s.applyDevicePut(U, D, P, saved, pulled.revision);
  expect(result).toMatchObject({ changed: true, merged: true });
  const after = s.reconstructDevicePage(U, D, P).bytes;
  expect(liveLines(after)).toBe(2); // BOTH strokes live in the merged snapshot
  expect(pageText(after)).toBe("typed");
  expect(s.applyDevicePut(U, D, P, saved, pulled.revision)).toEqual({
    changed: false, merged: true, revision: result.revision,
  });
});

test.each([
    ['browser first', false], ['tablet first', false],
    ['browser first', true], ['tablet first', true],
] as const)('fresh browser images and native edits coexist (%s, browser ink: %s)', (order, withBrowserInk) => {
    const store = freshStore()
    const nativeWriter = 'cccccccc-0000-4000-8000-000000000001'
    const initial = tabletDraw(RmDocument.empty(TABLET_AUTHOR).serialize(), [
        { x: 0, y: 0 }, { x: 30, y: 30 },
    ])
    store.putDocuments(U, JSON.stringify({ documents: [{ id: D, name: 'Image merge', type: 'notebook', pages: [{ id: P }] }] }))
    const firstSnapshot = store.putSnapshot(U, D, P, encodeSnapshotFixture(initial))
    const ancestor = store.reconstructDevicePage(U, D, P)

    const browser = RmDocument.parse(withBrowserInk
        ? tabletDraw(ancestor.bytes, [{ x: 100, y: 200 }, { x: 300, y: 400 }], WEB_AUTHOR)
        : ancestor.bytes)
    const browserStroke = withBrowserInk ? browser.blocks.filter((block) => block.type === 'sceneLineItem').at(-1) : undefined
    const publications = [1, 2].map((number) => {
        const assetId = `bbbbbbbb-0000-4000-8000-00000000000${number}`
        const filename = `${assetId}.png`
        const asset = Uint8Array.of(number, 2, 3)
        const assetHash = new Bun.CryptoHasher('sha256').update(asset).digest('hex')
        applyOps(browser, { shapes: [] }, [{
            type: 'insert-image', assetUuid: assetId, filename,
            vertices: [0, 0, 0, 0, 40, 0, 1, 0, 40, 40, 1, 1, 0, 40, 0, 1],
        }], { authorUuid: WEB_AUTHOR })
        const records = browser.blocks.filter((block) => block.type === 'sceneImageItem')
        const placement = records.at(-1)!
        if (records.length === 1 && browserStroke) expect(placement.leftId).toEqual(browserStroke.itemId)
        if (records.length === 2) {
            expect(placement.leftId).toEqual(records[0]!.itemId)
            const first = browser.blocks.indexOf(records[0]!)
            const second = browser.blocks.indexOf(placement)
            // Reverse physical order without changing the portable placement chain.
            ;[browser.blocks[first], browser.blocks[second]] = [placement, records[0]!]
        }
        const packet = encodeSnapshotFixture(browser.serialize())
        store.putAsset(U, D, P, filename, asset)
        const publish = (base: number) =>
            store.putSnapshotOnce(U, D, P, packet, assetId, base, assetHash, true, () => null)
        return { asset, assetId, filename, placement, publish }
    })

    const tablet = RmDocument.parse(tabletDraw(ancestor.bytes, [{ x: 1, y: 2 }, { x: 3, y: 4 }], nativeWriter))
    createRootText(tablet)
    insertText(tablet, null, 'native edit', { authorUuid: nativeWriter })
    const nativeSave = tablet.serialize()
    const applyNative = () => store.applyDevicePut(U, D, P, nativeSave, ancestor.revision)

    let browserBase = firstSnapshot
    if (order === 'tablet first') {
        expect(applyNative()).toMatchObject({ changed: true, merged: false })
        browserBase = store.latestSnapshotSeq(U, D, P)
    }
    const receipts = publications.map(({ publish }) => {
        const base = browserBase
        const accepted = publish(base)
        expect(accepted).toMatchObject({ duplicate: false })
        if (!('seq' in accepted)) throw new Error('image publication was not accepted')
        browserBase = accepted.seq
        return { publish, base, accepted }
    })
    if (order === 'browser first') {
        expect(applyNative()).toMatchObject({ changed: true, merged: true })
    }
    const firstReceipt = store.reconstructDevicePage(U, D, P)
    for (const { publish, base, accepted } of receipts) {
        expect(publish(base)).toEqual({ ...accepted, duplicate: true })
    }
    const nativeRetry = applyNative()
    expect(nativeRetry.merged).toBe(true)
    if (order === 'browser first') {
        expect(nativeRetry).toEqual({ revision: firstReceipt.revision, changed: false, merged: true })
    }
    // In the reverse order, the first native retry can serialize the same
    // portable content with the tablet's local author slots.
    const result = store.reconstructDevicePage(U, D, P)
    const page = RmDocument.parse(result.bytes)
    const placements = page.blocks.filter((block) => block.type === 'sceneImageItem')
    expect(placements).toHaveLength(2)
    const registry = page.blocks.flatMap((block) => block.type === 'sceneImageInfo' ? block.images : [])
    expect(registry).toHaveLength(2)
    const visibleImages = [...page.tree().walk()].flatMap(([, item]) => item.kind === 'image' ? [item.filename] : [])
    expect(visibleImages).toEqual(publications.map(({ filename }) => filename))
    for (const { asset, assetId, filename, placement } of publications) {
        const mergedPlacement = placements.find(({ itemId }) => itemId.part2 === placement.itemId.part2)
        expect(page.authorTable().get(mergedPlacement!.itemId.part1)).toBe(WEB_AUTHOR)
        expect(registry.find(({ uuid }) => uuid === assetId)).toMatchObject({ filename: { value: filename } })
        expect(store.getAsset(U, D, P, filename)).toEqual(asset)
    }
    expect(liveLines(result.bytes)).toBe(withBrowserInk ? 3 : 2)
    expect(pageText(result.bytes)).toBe('native edit')
    expect(applyNative()).toEqual({ revision: result.revision, changed: false, merged: true })
    expect(store.reconstructDevicePage(U, D, P).bytes).toEqual(result.bytes)
})

test.each(['unchanged image', 'changed placement', 'relay replacement', 'opaque scene',
    'opaque author references', 'opaque references after ink replay'])(
    'a concurrent image addition and erase retain both branches safely (%s)',
    async (tabletEdit) => {
        const relay = startCloud({ port: 0 })
        const store = relay.store
        const token = store.mintDeviceToken(U, 'test tablet')
        const oldAsset = 'bbbbbbbb-0000-4000-8000-000000000001'
        const newAsset = 'bbbbbbbb-0000-4000-8000-000000000002'
        const place = (doc: RmDocument, assetUuid: string, authorUuid: string) => {
            applyOps(doc, { shapes: [] }, [{
                type: 'insert-image', assetUuid, filename: `${assetUuid}.png`,
                vertices: [0, 0, 0, 0, 40, 0, 1, 0, 40, 40, 1, 1, 0, 40, 0, 1],
            }], { authorUuid })
        }
        try {
            const base = RmDocument.empty(TABLET_AUTHOR)
            place(base, oldAsset, TABLET_AUTHOR)
            store.putSnapshot(U, D, P, encodeSnapshotFixture(base.serialize()))
            store.putAsset(U, D, P, `${oldAsset}.png`, Uint8Array.of(1))
            const ancestor = store.reconstructDevicePage(U, D, P)
            let browser = RmDocument.parse(ancestor.bytes)
            browser.tombstone(browser.blocks.find((block) => block.type === 'sceneImageItem')!.itemId)
            place(browser, newAsset, WEB_AUTHOR)
            if (tabletEdit === 'relay replacement') place(browser, oldAsset, WEB_AUTHOR)
            if (tabletEdit === 'opaque references after ink replay') {
                browser = RmDocument.parse(tabletDraw(browser.serialize(), [{ x: 8, y: 10 }, { x: 11, y: 13 }], WEB_AUTHOR))
            }
            store.putAsset(U, D, P, `${newAsset}.png`, Uint8Array.of(2))
            const published = store.putSnapshotMerged(U, D, P, encodeSnapshotFixture(browser.serialize()))
            const prior = store.reconstructDevicePage(U, D, P)
            const changes = store.changesSince(U, 0)

            const tablet = RmDocument.parse(tabletDraw(ancestor.bytes, [{ x: 4, y: 5 }, { x: 9, y: 10 }]))
            createRootText(tablet)
            insertText(tablet, null, 'native edit', { authorUuid: TABLET_AUTHOR })
            const placement = tablet.blocks.find((block) => block.type === 'sceneImageItem')!
            if (tabletEdit === 'changed placement') placement.image!.vertices[0] = 8
            if (tabletEdit.startsWith('opaque')) {
                tablet.blocks.push({
                    type: 'raw', blockType: tabletEdit === 'opaque scene' ? BlockType.RootText : 0xff,
                    version: { min: 0, current: 0 }, extraData: new Uint8Array(), data: Uint8Array.of(1), parseError: null,
                })
            }
            const upload = await fetch(`http://127.0.0.1:${relay.port}/api/documents/${D}/pages/${P}/rm`, {
                method: 'PUT', headers: { 'x-device-token': token, 'x-base-revision': ancestor.revision },
                body: tablet.serialize() as unknown as BodyInit,
            })
            if (tabletEdit !== 'unchanged image') {
                expect(upload.status).toBe(422)
                expect(await upload.json()).toEqual({ error: 'unresolved-image-merge' })
                expect(store.latestSnapshotSeq(U, D, P)).toBe(published.seq)
                expect(store.reconstructDevicePage(U, D, P)).toEqual(prior)
                expect(store.changesSince(U, 0)).toEqual(changes)
                return
            }
            expect(upload.status).toBe(200)
            expect(await upload.json()).toMatchObject({ merged: true })
            const merged = RmDocument.parse(store.reconstructDevicePage(U, D, P).bytes)
            const images = [...merged.tree().walk()].flatMap(([, item]) => item.kind === 'image' ? [item.filename] : [])
            expect(images).toEqual([`${newAsset}.png`])
            const removed = merged.blocks.find((block) => block.type === 'sceneImageItem' && block.deletedLength > 0)
            expect(removed).toMatchObject({ itemId: placement.itemId, image: null, deletedLength: 1 })
            const registrations = merged.blocks.flatMap((block) => block.type === 'sceneImageInfo' ? block.images : [])
            expect(registrations.map(({ uuid }) => uuid)).toEqual([oldAsset, newAsset])
            expect(store.getAsset(U, D, P, `${oldAsset}.png`)).toEqual(Uint8Array.of(1))
            expect(liveLines(merged.serialize())).toBe(1)
            expect(pageText(merged.serialize())).toBe('native edit')
        } finally {
            relay.stop()
        }
    },
)

test("H1: a stroke drawn AND erased in one push interval stays dead (no resurrection)", () => {
  const s = freshStore();
  const U = "h1";
  const base = RmDocument.empty(TABLET_UUID);
  createRootText(base);
  insertText(base, null, "seed", { authorUuid: TABLET_UUID });
  s.applyDevicePut(U, D, P, base.serialize());
  const pulled = s.reconstructDevicePage(U, D, P);
  // the user draws a stroke and erases it BEFORE the next push: xochitl
  // keeps the block with deletedLength>0 — new-born dead
  const tdoc = RmDocument.parse(pulled.bytes);
  const blk = tabletDraw(tdoc.serialize(), [{ x: 1, y: 1 }, { x: 9, y: 9 }]);
  const withDead = RmDocument.parse(blk);
  const line = withDead.blocks.find(
    (b) => b.type === "sceneLineItem" && (b as { deletedLength: number }).deletedLength === 0,
  ) as { itemId: { part1: number; part2: number } };
  withDead.tombstone(line.itemId as never);
  const put = s.applyDevicePut(U, D, P, withDead.serialize(), pulled.revision);
  // the cloud must NOT gain the stroke live, and must not tell the daemon
  // to pull anything back (that was the resurrection loop)
  expect(liveLines(s.reconstructDevicePage(U, D, P).bytes)).toBe(0);
  expect(put.merged).toBe(false);
});

// ---- H3/H4 (attack panel): deletion inference REQUIRES the exact base ----

/** xochitl UNDO removes the block outright (no tombstone left behind). */
function tabletUndoFirstStroke(rm: Uint8Array): Uint8Array {
    const doc = RmDocument.parse(rm)
    const idx = (doc.blocks as unknown as { type: string }[]).findIndex(
        (b) => b.type === 'sceneLineItem',
    )
    expect(idx).toBeGreaterThanOrEqual(0)
    ;(doc.blocks as unknown as unknown[]).splice(idx, 1)
    return doc.serialize()
}

function liveLineStarts(rm: Uint8Array): number[] {
    return RmDocument.parse(rm).blocks.flatMap(block =>
        block.type === 'sceneLineItem' && block.deletedLength === 0 && block.line
            ? [block.line.points[0]!.x]
            : [],
    ).sort((a, b) => a - b)
}

test('stale browser snapshots cannot restore duplicate wire copies of undone ink', () => {
    const s = freshStore()
    const blank = RmDocument.empty(TABLET_AUTHOR).serialize()
    const drawn = RmDocument.parse(tabletDraw(blank, [{ x: 10, y: 10 }, { x: 12, y: 90 }]))
    const repeated = drawn.blocks.find(block => block.type === 'sceneLineItem')!
    drawn.blocks.push(structuredClone(repeated))
    s.putSnapshot(U, D, P, encodeSnapshotFixture(drawn.serialize()))
    const base = s.reconstructDevicePage(U, D, P)
    expect(liveLineStarts(base.bytes)).toEqual([10, 10])
    s.applyDevicePut(U, D, P, blank, base.revision)
    expect(liveLineStarts(s.reconstructDevicePage(U, D, P).bytes)).toEqual([])
    const stale = tabletDraw(base.bytes, [{ x: 30, y: 10 }, { x: 32, y: 90 }], WEB_AUTHOR)
    expect(s.putSnapshotMerged(U, D, P, encodeSnapshotFixture(stale), base.revision).merged).toBe(true)
    expect(liveLineStarts(s.reconstructDevicePage(U, D, P).bytes)).toEqual([30])
})

test.each(['unchanged', 'new ink', 'new text'])('stale tablet save respects web revert (%s)', edit => {
    const s = freshStore()
    const blank = RmDocument.empty(TABLET_AUTHOR).serialize()
    const blankSeq = s.putSnapshot(U, D, P, encodeSnapshotFixture(blank))
    const initial = s.reconstructDevicePage(U, D, P)
    const drawn = tabletDraw(initial.bytes, [{ x: 10, y: 10 }, { x: 12, y: 90 }])
    s.applyDevicePut(U, D, P, drawn, initial.revision)
    const oldBase = s.reconstructDevicePage(U, D, P)
    expect(liveLineStarts(oldBase.bytes)).toEqual([10])
    expect(s.revertToSnapshot(U, D, P, blankSeq)).not.toBeNull()
    expect(liveLineStarts(s.reconstructDevicePage(U, D, P).bytes)).toEqual([])

    let stale = oldBase.bytes
    if (edit === 'new ink') stale = tabletDraw(stale, [{ x: 30, y: 10 }, { x: 32, y: 90 }])
    if (edit === 'new text') {
        const doc = RmDocument.parse(stale)
        createRootText(doc)
        insertText(doc, null, 'new text', { authorUuid: TABLET_AUTHOR })
        stale = doc.serialize()
    }
    expect(s.applyDevicePut(U, D, P, stale, oldBase.revision)).toMatchObject({
        changed: edit !== 'unchanged', merged: true,
    })
    const merged = s.reconstructDevicePage(U, D, P)
    const expected = edit === 'new ink' ? [30] : []
    expect(liveLineStarts(merged.bytes)).toEqual(expected)
    if (edit === 'new text') expect(pageText(merged.bytes)).toBe('new text')

    const redo = RmDocument.parse(merged.bytes)
    const removed = RmDocument.parse(oldBase.bytes).blocks.find(block => block.type === 'sceneLineItem')!
    redo.blocks.push(removed)
    s.applyDevicePut(U, D, P, redo.serialize(), merged.revision)
    expect(liveLineStarts(s.reconstructDevicePage(U, D, P).bytes)).toEqual([10, ...expected])
})

test.each([
    'tablet', 'browser', 'sparse browser', 'legacy sparse browser', 'current sparse browser',
    'previously erased sparse browser', 'restore then tablet text',
])('explicit native scene erasure survives %s', publisher => {
    const s = freshStore()
    const blank = RmDocument.empty(TABLET_AUTHOR).serialize()
    const drawn = tabletDraw(blank, [{ x: 10, y: 10 }, { x: 12, y: 90 }])
    const drawnSeq = s.putSnapshot(U, D, P, encodeSnapshotFixture(drawn))
    const base = s.reconstructDevicePage(U, D, P)
    const erased = RmDocument.parse(base.bytes)
    const line = erased.blocks.find(block => block.type === 'sceneLineItem')!
    const { type: _type, line: _value, ...state } = line
    erased.blocks[erased.blocks.indexOf(line)] = { ...state, type: 'sceneTombstoneItem', deletedLength: 1 }
    const wire = erased.serialize()
    expect(s.applyDevicePut(U, D, P, wire, base.revision)).toMatchObject({ changed: true, merged: false })
    const confirmed = s.reconstructDevicePage(U, D, P)
    expect(confirmed.bytes).toEqual(wire)
    expect(RmDocument.parse(confirmed.bytes).blocks.some(block => block.type === 'sceneTombstoneItem')).toBe(true)

    if (publisher === 'restore then tablet text') {
        expect(s.revertToSnapshot(U, D, P, drawnSeq)).not.toBeNull()
        createRootText(erased)
        insertText(erased, null, 'new text', { authorUuid: TABLET_AUTHOR })
        expect(s.applyDevicePut(U, D, P, erased.serialize(), confirmed.revision)).toMatchObject({
            merged: true, changed: true,
        })
        const mixed = s.reconstructDevicePage(U, D, P)
        expect(liveLineStarts(mixed.bytes)).toEqual([10])
        expect(pageText(mixed.bytes)).toBe('new text')
        return
    }

    const sparseBrowser = publisher.endsWith('sparse browser')
    if (publisher === 'browser') {
        expect(s.putSnapshotMerged(U, D, P, encodeSnapshotFixture(drawn), base.revision).merged).toBe(true)
    } else if (sparseBrowser) {
        // The destination's file-local author slot 1 belongs to the web
        // author. A carried erase must still identify the tablet author.
        const sparse = RmDocument.parse(tabletDraw(
            RmDocument.empty(WEB_AUTHOR).serialize(), [{ x: 30, y: 10 }, { x: 32, y: 90 }], WEB_AUTHOR,
        ))
        createRootText(sparse)
        insertText(sparse, null, 'browser text', { authorUuid: WEB_AUTHOR })
        if (publisher === 'previously erased sparse browser') {
            const filler = encodeOp({ op: 'delete-object', id: 'shape:unused', version: { ts: 1, actor: 'web' } })
            s.appendOps(U, D, P, [filler], 'web')
            expect(s.reconstructDevicePage(U, D, P).revision).not.toBe(confirmed.revision)
        }
        const marker = publisher === 'legacy sparse browser' ? undefined
            : publisher === 'sparse browser' ? base.revision : confirmed.revision
        expect(s.putSnapshotMerged(U, D, P, encodeSnapshotFixture(sparse.serialize()), marker).merged).toBe(true)
    }
    const after = s.reconstructDevicePage(U, D, P)
    const attempted = RmDocument.parse(after.bytes)
    // Replacing an explicit erase with an old live block must not revive it.
    const marker = attempted.blocks.find(block => block.type === 'sceneTombstoneItem')!
    expect(marker.itemId.part2).toBe(line.itemId.part2)
    expect(attempted.authorTable().get(marker.itemId.part1)).toBe(TABLET_AUTHOR)
    attempted.blocks[attempted.blocks.indexOf(marker)] = { ...line, itemId: marker.itemId }
    expect(s.applyDevicePut(U, D, P, attempted.serialize(), after.revision).merged).toBe(true)
    const final = s.reconstructDevicePage(U, D, P).bytes
    expect(liveLineStarts(final)).toEqual(sparseBrowser ? [30] : [])
    const decoded = RmDocument.parse(final)
    const authored = decoded.blocks.filter(block => (
        block.type === 'sceneTombstoneItem' || block.type === 'sceneLineItem'
    ) && block.itemId.part2 === marker.itemId.part2
        && decoded.authorTable().get(block.itemId.part1) === TABLET_AUTHOR)
    expect(authored.map(block => block.type)).toEqual(['sceneTombstoneItem'])
    if (sparseBrowser) expect(pageText(final)).toBe('browser text')
})

test.each(['leftId', 'itemId'])('a scene erase with an unresolved %s prevents replacing the checkpoint', field => {
    const s = freshStore()
    const blank = RmDocument.empty(TABLET_AUTHOR).serialize()
    const drawn = tabletDraw(blank, [{ x: 10, y: 10 }, { x: 12, y: 90 }])
    s.putSnapshot(U, D, P, encodeSnapshotFixture(drawn))
    const base = s.reconstructDevicePage(U, D, P)
    const erased = RmDocument.parse(drawn)
    const line = erased.blocks.find(block => block.type === 'sceneLineItem')!
    const { type: _type, line: _value, ...state } = line
    erased.blocks[erased.blocks.indexOf(line)] = {
        ...state, type: 'sceneTombstoneItem', deletedLength: 1, [field]: crdtId(250, 14),
    }
    s.applyDevicePut(U, D, P, erased.serialize(), base.revision)
    const checkpoint = s.reconstructDevicePage(U, D, P)

    expect(() => s.putSnapshotMerged(U, D, P, encodeSnapshotFixture(blank))).toThrow(SceneEraseAuthorConflict)
    expect(s.reconstructDevicePage(U, D, P)).toEqual(checkpoint)
})

test('a native retry cannot append a live copy beside a recorded erase after browser ink', () => {
    const s = freshStore()
    const blank = RmDocument.empty(TABLET_AUTHOR).serialize()
    const drawn = tabletDraw(blank, [{ x: 10, y: 10 }, { x: 12, y: 90 }])
    s.putPage(U, D, P, '', drawn, 'rmsyncd')
    expect(s.seedSnapshotFromBlob(U, D, P)).toBe(true)
    const base = s.reconstructDevicePage(U, D, P)
    const web = tabletDraw(base.bytes, [{ x: 30, y: 10 }, { x: 32, y: 90 }], WEB_AUTHOR)
    s.putSnapshotMerged(U, D, P, encodeSnapshotFixture(web), base.revision)

    const erased = RmDocument.parse(base.bytes)
    const line = erased.blocks.find(block => block.type === 'sceneLineItem')!
    const { type: _type, line: _value, ...state } = line
    erased.blocks[erased.blocks.indexOf(line)] = { ...state, type: 'sceneTombstoneItem', deletedLength: 1 }
    expect(s.applyDevicePut(U, D, P, erased.serialize(), base.revision).merged).toBe(true)

    const head = s.reconstructDevicePage(U, D, P)
    const attempted = RmDocument.parse(head.bytes)
    const sameStroke = (block: (typeof attempted.blocks)[number]) => block.type === 'sceneLineItem'
        && block.itemId.part1 === line.itemId.part1 && block.itemId.part2 === line.itemId.part2
    expect(attempted.blocks.find(sameStroke)).toMatchObject({ deletedLength: 1, line: null })
    attempted.blocks.push(line)
    expect(s.applyDevicePut(U, D, P, attempted.serialize(), base.revision)).toMatchObject({
        changed: false, merged: true, revision: head.revision,
    })
    const final = s.reconstructDevicePage(U, D, P)
    expect(liveLineStarts(final.bytes)).toEqual([30])
    expect(RmDocument.parse(final.bytes).blocks.filter(sameStroke)).toHaveLength(1)
    expect(final).toEqual(head)
})

test.each([
    ['dead line', false], ['scene tombstone', true],
] as const)('a tablet retains both copies when a live stroke conflicts with a confirmed %s erase', async (eraseType, shared) => {
    const relay = startCloud({ port: 0 })
    const store = relay.store
    const token = store.mintDeviceToken(U, 'tablet')
    if (shared) store.mintDeviceToken(U, 'sibling tablet')
    const original = tabletDraw(RmDocument.empty(TABLET_AUTHOR).serialize(), [{ x: 10, y: 4 }, { x: 12, y: 8 }])
    const erased = RmDocument.parse(original)
    const line = erased.blocks.find(block => block.type === 'sceneLineItem')!
    if (eraseType === 'dead line') {
        erased.tombstone(line.itemId)
    } else {
        const { line: _line, ...wire } = line
        erased.blocks[erased.blocks.indexOf(line)] = { ...wire, type: 'sceneTombstoneItem', deletedLength: 1 }
    }
    const copy = RmDocument.parse(original).blocks.find(block => block.type === 'sceneLineItem')!
    const endpoint = `http://127.0.0.1:${relay.port}/api/documents/${D}/pages/${P}/rm`
    const save = (bytes: Uint8Array, base: string) => fetch(endpoint, {
        method: 'PUT',
        headers: { 'connection': 'close', 'x-device-token': token, 'x-base-revision': base },
        body: bytes as unknown as BodyInit,
    })
    try {
        store.putSnapshot(U, D, P, encodeSnapshotFixture(erased.serialize()))
        const erasedBase = store.reconstructDevicePage(U, D, P)
        // Also exercise a stale confirmed base while the relay still has the erase.
        if (shared) {
            const peer = tabletDraw(erasedBase.bytes, [{ x: 30, y: 4 }, { x: 32, y: 8 }], WEB_AUTHOR)
            store.putSnapshot(U, D, P, encodeSnapshotFixture(peer))
        }
        const head = store.reconstructDevicePage(U, D, P)
        const before = store.changesSince(U, 0)
        const unsafe = RmDocument.parse(erasedBase.bytes)
        unsafe.blocks.push({
            ...copy, line: { ...copy.line!, points: copy.line!.points.map((point, i) => i === 0 ? { ...point, x: 91 } : point) },
        })
        const payload = tabletDraw(unsafe.serialize(), [{ x: 50, y: 4 }, { x: 52, y: 8 }])
        const denied = await save(payload, erasedBase.revision)
        expect(denied.status).toBe(422)
        expect(await denied.json()).toMatchObject({ reason: 'ambiguous-tablet-ink', currentRevision: head.revision })
        expect(store.reconstructDevicePage(U, D, P)).toEqual(head)
        expect(store.changesSince(U, 0)).toEqual(before)

        const clean = tabletDraw(erasedBase.bytes, [{ x: 50, y: 4 }, { x: 52, y: 8 }])
        const accepted = await save(clean, erasedBase.revision)
        expect(accepted.status).toBe(200)
        expect(liveLineStarts(store.reconstructDevicePage(U, D, P).bytes)).toEqual(shared ? [30, 50] : [50])
        expect(liveLineStarts(payload)).toEqual([50, 91])
    } finally { relay.stop() }
})

test.each(['confirmed mixed base', 'missing base'] as const)('native erase compatibility keeps independent ink with %s', async basis => {
    const relay = startCloud({ port: 0 })
    const store = relay.store
    const token = store.mintDeviceToken(U, 'tablet')
    const original = tabletDraw(RmDocument.empty(TABLET_AUTHOR).serialize(), [{ x: 10, y: 4 }, { x: 12, y: 8 }])
    const erased = RmDocument.parse(original)
    const copy = RmDocument.parse(original).blocks.find(block => block.type === 'sceneLineItem')!
    erased.tombstone(copy.itemId)
    if (basis === 'confirmed mixed base') erased.blocks.push(copy)
    const endpoint = `http://127.0.0.1:${relay.port}/api/documents/${D}/pages/${P}/rm`
    const save = (bytes: Uint8Array, base: string) => fetch(endpoint, {
        method: 'PUT',
        headers: { 'connection': 'close', 'x-device-token': token, 'x-base-revision': base },
        body: bytes as unknown as BodyInit,
    })
    try {
        store.putSnapshot(U, D, P, encodeSnapshotFixture(erased.serialize()))
        const head = store.reconstructDevicePage(U, D, P)
        const branch = RmDocument.parse(head.bytes)
        if (basis === 'confirmed mixed base') {
            // Place the changed record before the identical copy. Neither
            // opaque bytes nor an unresolved origin can prove carry-through.
            const extra = { ...copy, extraValueData: Uint8Array.of(0x2c, 0x09) }
            const origin = { ...copy, rightId: crdtId(250, copy.rightId.part2) }
            const index = branch.blocks.length - 1
            for (const changed of [extra, origin]) {
                branch.blocks.splice(index, 0, changed)
                const denied = await save(branch.serialize(), head.revision)
                expect(denied.status).toBe(422)
                expect(await denied.json()).toMatchObject({ reason: 'ambiguous-tablet-ink', currentRevision: head.revision })
                expect(store.reconstructDevicePage(U, D, P)).toEqual(head)
                branch.blocks.splice(index, 1)
            }
        } else branch.blocks.push(copy)
        const payload = tabletDraw(branch.serialize(), [{ x: 50, y: 4 }, { x: 52, y: 8 }])
        const confirmed = await save(payload, basis === 'confirmed mixed base' ? head.revision : '')
        expect(confirmed.status).toBe(200)
        const bytes = store.reconstructDevicePage(U, D, P).bytes
        expect(liveLineStarts(bytes)).toContain(50)
        expect(RmDocument.parse(bytes).blocks.some(block => block.type === 'sceneLineItem' && block.deletedLength === 1)).toBe(true)
    } finally { relay.stop() }
})

test.each(['native first', 'browser first', 'undo only'])('snapshot sync preserves tablet undo (%s)', async order => {
    process.env.CLOUD_DEV_USER = '1'
    const relay = startCloud({ port: 0 })
    const client = new HttpTransport({ baseUrl: `http://localhost:${relay.port}`, getAuthToken: () => `dev:${U}` })
    try {
        const drawn = tabletDraw(RmDocument.empty(TABLET_AUTHOR).serialize(), [{ x: 10, y: 10 }, { x: 12, y: 90 }])
        relay.store.putPage(U, D, P, '', drawn, 'rmsyncd')
        expect(relay.store.seedSnapshotFromBlob(U, D, P)).toBe(true)
        const initial = relay.store.reconstructDevicePage(U, D, P)
        const web = order === 'undo only' ? initial.bytes : tabletDraw(
            initial.bytes, [{ x: 30, y: 10 }, { x: 32, y: 90 }], WEB_AUTHOR,
        )
        const undo = () => client.putPage(D, P, initial.revision, tabletUndoFirstStroke(initial.bytes), 'rmsyncd')
        const publish = () => client.putSnapshot(D, P, encodeSnapshotFixture(web), initial.revision)

        if (order === 'browser first') {
            expect((await publish()).merged).toBe(false)
            await undo()
        } else {
            await undo()
            expect((await publish()).merged).toBe(true)
        }
        const current = await client.getPage(D, P)
        const expected = order === 'undo only' ? [] : [30]
        expect(liveLineStarts(current!.bytes)).toEqual(expected)

        // Repeating the stale browser publication must stay converged.
        expect((await publish()).merged).toBe(true)
        const converged = (await client.getPage(D, P))!
        expect(liveLineStarts(converged.bytes)).toEqual(expected)
        const redo = RmDocument.parse(converged.bytes)
        const original = RmDocument.parse(initial.bytes).blocks.find(block => block.type === 'sceneLineItem')!
        // A native redo can reuse the removed item's exact ID at the new base.
        expect(redo.blocks.filter(block => block.type === 'sceneLineItem')).toHaveLength(expected.length)
        redo.blocks.push(original)
        await client.putPage(D, P, converged.revision, redo.serialize(), 'rmsyncd')
        expect(liveLineStarts((await client.getPage(D, P))!.bytes)).toEqual([10, ...expected])
    } finally {
        client.close()
        relay.stop()
    }
})

test('browser absence still keeps ink from the confirmed base and current relay', () => {
    const s = freshStore()
    const drawn = tabletDraw(RmDocument.empty(TABLET_AUTHOR).serialize(), [{ x: 10, y: 10 }, { x: 12, y: 90 }])
    s.putPage(U, D, P, '', drawn, 'rmsyncd')
    expect(s.seedSnapshotFromBlob(U, D, P)).toBe(true)
    const base = s.reconstructDevicePage(U, D, P)
    const native = tabletDraw(base.bytes, [{ x: 30, y: 10 }, { x: 32, y: 90 }])
    s.applyDevicePut(U, D, P, native, base.revision)
    const sparse = tabletDraw(tabletUndoFirstStroke(base.bytes), [{ x: 50, y: 10 }, { x: 52, y: 90 }], WEB_AUTHOR)
    const result = s.putSnapshotMerged(U, D, P, encodeSnapshotFixture(sparse), base.revision)
    expect(result.merged).toBe(true)
    expect(liveLineStarts(s.reconstructDevicePage(U, D, P).bytes)).toEqual([10, 30, 50])
})

test('a concurrent physical undo leaves explicit native erasure in the checkpoint', () => {
    const s = freshStore()
    const drawn = tabletDraw(
        tabletDraw(RmDocument.empty(TABLET_AUTHOR).serialize(), [{ x: 10, y: 10 }, { x: 12, y: 90 }]),
        [{ x: 20, y: 10 }, { x: 22, y: 90 }],
    )
    s.putPage(U, D, P, '', drawn, 'rmsyncd')
    expect(s.seedSnapshotFromBlob(U, D, P)).toBe(true)
    const base = s.reconstructDevicePage(U, D, P)
    const local = RmDocument.parse(tabletUndoFirstStroke(base.bytes))
    const erased = local.blocks.find(block => block.type === 'sceneLineItem')!
    expect(local.tombstone(erased.itemId)).toBe(true)
    const web = tabletDraw(base.bytes, [{ x: 30, y: 10 }, { x: 32, y: 90 }], WEB_AUTHOR)
    s.putSnapshotMerged(U, D, P, encodeSnapshotFixture(web), base.revision)
    expect(s.applyDevicePut(U, D, P, local.serialize(), base.revision).merged).toBe(true)

    const merged = s.reconstructDevicePage(U, D, P)
    expect(liveLineStarts(merged.bytes)).toEqual([30])
    const dead = RmDocument.parse(merged.bytes).blocks
        .filter(block => block.type === 'sceneLineItem' && block.deletedLength > 0)
        .map(block => block.itemId)
    expect(dead).toEqual([erased.itemId])
})

test.each(['absent', 'malformed', 'future', 'foreign checkpoint', 'pruned'])(
    '%s browser base retains legacy snapshot union', marker => {
        const s = freshStore()
        const drawn = tabletDraw(RmDocument.empty(TABLET_AUTHOR).serialize(), [{ x: 10, y: 10 }, { x: 12, y: 90 }])
        s.putPage(U, D, P, '', drawn, 'rmsyncd')
        expect(s.seedSnapshotFromBlob(U, D, P)).toBe(true)
        const base = s.reconstructDevicePage(U, D, P)
        s.applyDevicePut(U, D, P, tabletUndoFirstStroke(base.bytes), base.revision)
        expect(liveLineStarts(s.reconstructDevicePage(U, D, P).bytes)).toEqual([])
        const foreign = s.putSnapshot(U, D, 'other-page', encodeSnapshotFixture(drawn))
        if (marker === 'pruned') {
            const filler = encodeOp({ op: 'delete-object', id: 'shape:unused', version: { ts: 1, actor: 'web' } })
            s.appendOps(U, D, P, [filler], 'web')
            expect(s.compact(U, D, P, { keepAll: false, keepRecentOps: 0 }).opsTruncated).toBeGreaterThan(0)
        }
        const supplied = {
            absent: undefined,
            malformed: 'ops:oops',
            future: base.revision.replace(/^ops:\d+/, 'ops:9007199254740991'),
            'foreign checkpoint': `ops:0+${foreign}`,
            pruned: base.revision,
        }[marker]
        const snapshot = encodeSnapshotFixture(base.bytes)
        if (supplied === undefined) s.putSnapshotMerged(U, D, P, snapshot)
        else s.putSnapshotMerged(U, D, P, snapshot, supplied)
        expect(liveLineStarts(s.reconstructDevicePage(U, D, P).bytes)).toEqual([10])
    },
)

test('native and overlay replay reach operations beyond the poll limit when compaction fails', () => {
    const store = freshStore()
    const doc = RmDocument.empty(WEB_AUTHOR)
    const tail = webStroke(doc, { shapes: [] }, 'shape:tail', [{ x: 1, y: 1 }, { x: 9, y: 9 }])
    const filler = encodeOp({ op: 'delete-object', id: 'shape:old', version: { ts: 1, actor: 'web' } })
    const compact = spyOn(store, 'compact').mockImplementation(() => { throw new Error('checkpoint unavailable') })
    try {
        store.appendOps(U, D, P, [...Array<Uint8Array>(OPS_PAGE_LIMIT).fill(filler), ...tail.map(encodeOp)], 'web')
        expect(compact).toHaveBeenCalled()
        expect(store.latestSnapshot(U, D, P)).toBeNull()
        expect(store.opsSince(U, D, P, 0)).toHaveLength(OPS_PAGE_LIMIT)

        const pulled = store.reconstructDevicePage(U, D, P)
        expect(liveLines(pulled.bytes)).toBe(1)
        expect(store.overlayAtHead(U, D, P).shapes.map((shape) => shape.shapeId)).toEqual(['shape:tail'])

        // A later overlay-only op makes the tablet's base historical.
        store.appendOps(U, D, P, [filler], 'web')
        expect(store.deviceRevision(U, D, P)).not.toBe(pulled.revision)
        store.applyDevicePut(U, D, P, tabletUndoFirstStroke(pulled.bytes), pulled.revision)
        expect(liveLines(store.reconstructDevicePage(U, D, P).bytes)).toBe(0)
    } finally {
        compact.mockRestore()
    }
})

test.each(['marker', 'legacy hash'])('solo tablet Undo and Redo preserve exact file bytes (%s)', (baseKind) => {
    const store = freshStore()
    const drawn = tabletDraw(RmDocument.empty(TABLET_AUTHOR).serialize(), [{ x: 0, y: 0 }, { x: 30, y: 30 }])
    const legacy = store.putPage(U, D, P, '', drawn, 'rmsyncd')
    expect(store.seedSnapshotFromBlob(U, D, P)).toBe(true)
    const undone = tabletUndoFirstStroke(drawn)
    let revision = baseKind === 'legacy hash' ? legacy.revision : store.deviceRevision(U, D, P)
    for (const bytes of [undone, drawn, undone]) {
        const oldBase = revision
        const priorHead = store.latestOpSeq(U, D, P)
        const result = store.applyDevicePut(U, D, P, bytes, oldBase)
        expect(result.changed).toBe(true)
        expect(result.merged).toBe(false)
        const head = store.latestOpSeq(U, D, P)
        expect(head).toBeGreaterThan(priorHead)
        expect(store.stateAt(U, D, P, head).rm).toEqual(bytes)
        expect(store.reconstructDevicePage(U, D, P)).toEqual({ bytes, revision: result.revision })
        expect(store.changesSince(U, 0).at(-1)?.revision).toBe(result.revision)
        expect(store.applyDevicePut(U, D, P, bytes, oldBase)).toEqual({
            changed: false, merged: false, revision: result.revision,
        })
        revision = result.revision
    }
})

test('an acknowledged tablet save preserves valid native wire bytes across overlay-only edits', () => {
    const store = freshStore()
    const initial = RmDocument.empty(TABLET_AUTHOR).serialize()
    store.putPage(U, D, P, '', initial, 'rmsyncd')
    expect(store.seedSnapshotFromBlob(U, D, P)).toBe(true)
    const base = store.deviceRevision(U, D, P)
    const saved = initial.slice()
    const reader = new TaggedBlockReader(saved)
    reader.readHeader()
    let header = reader.readBlockHeader()
    while (header && header.blockType !== BlockType.MigrationInfo) {
        reader.endBlock()
        header = reader.readBlockHeader()
    }
    expect(header?.blockType).toBe(BlockType.MigrationInfo)
    reader.readId(1)
    expect(reader.readBool(2)).toBe(true)
    saved[reader.data.tell() - 1] = 2
    expect(RmDocument.parse(saved).serialize()).toEqual(initial)
    const overlay = encodeOp({ op: 'delete-object', id: 'shape:gone', version: { ts: 1, actor: 'web' } })
    store.appendOps(U, D, P, [overlay], 'web')
    const result = store.applyDevicePut(U, D, P, saved, base)
    expect(result.changed).toBe(true)
    expect(result.merged).toBe(false)
    store.appendOps(U, D, P, [overlay], 'web')
    expect(store.reconstructDevicePage(U, D, P).bytes).toEqual(saved)
    expect(store.applyDevicePut(U, D, P, saved, base)).toEqual({
        changed: false, merged: false, revision: store.deviceRevision(U, D, P),
    })
})

test('a failed tablet-save delivery preserves the checkpoint auto-compaction would prune', () => {
    const store = freshStore()
    const seed = encodeSnapshotFixture(RmDocument.empty(TABLET_AUTHOR).serialize())
    const oldest = store.putSnapshot(U, D, P, seed)
    for (let i = 1; i < SNAPSHOT_KEEP; i++) store.putSnapshot(U, D, P, seed)
    const filler = encodeOp({ op: 'delete-object', id: 'shape:none', version: { ts: 1, actor: 'web' } })
    store.appendOps(U, D, P, Array<Uint8Array>(COMPACT_EVERY_N_OPS - 1).fill(filler), 'web')
    const before = store.reconstructDevicePage(U, D, P)
    const saved = tabletDraw(before.bytes, [{ x: 2, y: 2 }, { x: 4, y: 6 }])
    const compact = spyOn(store, 'compact')
    const notify = spyOn(store, 'recordOpChange').mockImplementationOnce(() => { throw new Error('feed unavailable') })
    try {
        expect(() => store.applyDevicePut(U, D, P, saved, before.revision)).toThrow('feed unavailable')
        expect(compact).toHaveBeenCalledTimes(1)
        expect(store.getSnapshotBytes(U, D, P, oldest)).toEqual(seed)
        expect(store.reconstructDevicePage(U, D, P)).toEqual(before)
        const result = store.applyDevicePut(U, D, P, saved, before.revision)
        expect(store.getSnapshotBytes(U, D, P, oldest)).toBeNull()
        expect(store.changesSince(U, 0).at(-1)?.revision).toBe(result.revision)
    } finally {
        notify.mockRestore()
        compact.mockRestore()
    }
})

test('device undo with a RECONSTRUCTABLE base propagates the deletion (exact path)', () => {
    const s = freshStore()
    const doc = RmDocument.empty(WEB_AUTHOR)
    const overlay: OverlayDocument = { shapes: [] }
    s.appendOps(U, D, P, webStroke(doc, overlay, 'shape:x', [{ x: 1, y: 1 }, { x: 9, y: 9 }]).map(encodeOp), 'web')
    s.appendOps(U, D, P, webStroke(doc, overlay, 'shape:y', [{ x: 20, y: 20 }, { x: 40, y: 40 }]).map(encodeOp), 'web')

    const pulled = s.reconstructDevicePage(U, D, P)
    const undone = tabletUndoFirstStroke(pulled.bytes)
    s.applyDevicePut(U, D, P, undone, pulled.revision)
    expect(liveLines(s.reconstructDevicePage(U, D, P).bytes)).toBe(1) // x gone, y lives
})

test('H3/H4: an UNRECONSTRUCTABLE base never infers deletions (no vector guess)', () => {
    const s = freshStore()
    const doc = RmDocument.empty(WEB_AUTHOR)
    const overlay: OverlayDocument = { shapes: [] }
    s.appendOps(U, D, P, webStroke(doc, overlay, 'shape:x', [{ x: 1, y: 1 }, { x: 9, y: 9 }]).map(encodeOp), 'web')
    s.appendOps(U, D, P, webStroke(doc, overlay, 'shape:y', [{ x: 20, y: 20 }, { x: 40, y: 40 }]).map(encodeOp), 'web')

    // the device pulls, then retention truncates its base's replay range away
    const pulled = s.reconstructDevicePage(U, D, P)
    s.compact(U, D, P, { keepAll: false, keepRecentOps: 0 })

    // stroke x is ABSENT from the device push (an undo), and x.clock is below
    // the device's max-seen clock for the author (y came later) — exactly the
    // shape where the old version-vector fallback would tombstone x. With the
    // base unreconstructable, deletion inference must REFUSE instead: x
    // survives (conservative resurrection beats a false deletion — a web
    // revert restoring x concurrently would otherwise lose it, panel H3/H4).
    const undone = tabletUndoFirstStroke(pulled.bytes)
    s.applyDevicePut(U, D, P, undone, pulled.revision)
    expect(liveLines(s.reconstructDevicePage(U, D, P).bytes)).toBe(2) // x survives, y lives
})

test('TWO TABLETS on one page: interleaved pushes with distinct bases converge', () => {
    const s = freshStore()
    const doc = RmDocument.empty(WEB_AUTHOR)
    s.appendOps(U, D, P, webStroke(doc, { shapes: [] }, 'shape:w', [{ x: 5, y: 5 }, { x: 9, y: 9 }]).map(encodeOp), 'web')

    // both tablets pull the same state, then edit CONCURRENTLY offline
    const pullA = s.reconstructDevicePage(U, D, P)
    const pullB = s.reconstructDevicePage(U, D, P)
    // each real xochitl device stamps its OWN author uuid into its files
    const fileA = tabletDraw(pullA.bytes, [{ x: 20, y: 20 }, { x: 30, y: 30 }])
    const TABLET_B = 'b73f497f-0000-4000-a000-000000000000'
    const fileB = tabletDraw(pullB.bytes, [{ x: 50, y: 50 }, { x: 60, y: 60 }], TABLET_B)

    // A lands first; B lands with its now-stale base — ops commute, no CAS
    const ra = s.applyDevicePut(U, D, P, fileA, pullA.revision, 'rmsyncd-A')
    expect(ra.changed).toBe(true)
    const rb = s.applyDevicePut(U, D, P, fileB, pullB.revision, 'rmsyncd-B')
    expect(rb.changed).toBe(true)

    // web stroke + A's stroke + B's stroke, nothing lost, nothing deleted
    expect(liveLines(s.reconstructDevicePage(U, D, P).bytes)).toBe(3)

    // and B's next pull (the merged union) round-trips cleanly: pushing the
    // union back is an idempotent no-op, not a change storm
    const merged = s.reconstructDevicePage(U, D, P)
    const again = s.applyDevicePut(U, D, P, merged.bytes, merged.revision, 'rmsyncd-B')
    expect(again.changed).toBe(false)
})

test('CLONE COLLISION: same author uuid + same clock, different strokes - both survive', () => {
    const s = freshStore()
    const doc = RmDocument.empty(WEB_AUTHOR)
    s.appendOps(U, D, P, webStroke(doc, { shapes: [] }, 'shape:w', [{ x: 5, y: 5 }, { x: 9, y: 9 }]).map(encodeOp), 'web')

    // two tablets restored from ONE backup: same author uuid, same Lamport
    // counter -> both allocate the SAME clock for their next (different) stroke
    const pullA = s.reconstructDevicePage(U, D, P)
    const pullB = s.reconstructDevicePage(U, D, P)
    const fileA = tabletDraw(pullA.bytes, [{ x: 20, y: 20 }, { x: 30, y: 30 }])
    const fileB = tabletDraw(pullB.bytes, [{ x: 50, y: 50 }, { x: 60, y: 60 }]) // same author!

    const ra = s.applyDevicePut(U, D, P, fileA, pullA.revision, 'rmsyncd-A')
    expect(ra.changed).toBe(true)
    const rb = s.applyDevicePut(U, D, P, fileB, pullB.revision, 'rmsyncd-B')
    // the OLD behavior silently dropped B's stroke: changed=false, merged=false
    expect(rb.changed).toBe(true)
    expect(rb.merged).toBe(true) // B must pull the union to adopt the re-key

    // web + A's stroke + B's re-keyed stroke: nothing lost
    expect(liveLines(s.reconstructDevicePage(U, D, P).bytes)).toBe(3)

    // idempotence after B pulls the union: pushing it back is a no-op
    const merged = s.reconstructDevicePage(U, D, P)
    const again = s.applyDevicePut(U, D, P, merged.bytes, merged.revision, 'rmsyncd-B')
    expect(again.changed).toBe(false)
    expect(again.merged).toBe(false)
})

// Orphaned-ink regression (WEFT-MEASURE-B / weft-cal15 copy 2, 2026-07-12):
// putSnapshotMerged union-merged the INK but took the publisher's OVERLAY
// verbatim, so a client that published a stale/empty overlay wiped every
// semantic shape it lacked while the ink survived — orphaned raw ink with no
// text mapping and no reattach option, made permanent because the snapshot was
// pinned PAST the upsert-object ops so reconstruction never replayed them.
test('putSnapshotMerged: a publisher empty overlay does NOT wipe op-log shapes', () => {
    const s = freshStore()
    const doc = RmDocument.empty(WEB_AUTHOR)
    const overlay: OverlayDocument = { shapes: [] }
    s.appendOps(U, D, P, webStroke(doc, overlay, 'shape:A', [{ x: 0, y: 0 }, { x: 10, y: 10 }]).map(encodeOp), 'web')
    s.appendOps(U, D, P, webStroke(doc, overlay, 'shape:B', [{ x: 20, y: 0 }, { x: 30, y: 10 }]).map(encodeOp), 'web')
    expect(s.overlayAtHead(U, D, P).shapes.length).toBe(2)
    // a client publishes a snapshot whose overlay is EMPTY but carries the ink
    const rm = s.reconstructDevicePage(U, D, P).bytes
    s.putSnapshotMerged(U, D, P, encodeSnapshot(rm, { shapes: [] }))
    // both shapes SURVIVE the publish (they were only absent, not deleted)
    expect(s.overlayAtHead(U, D, P).shapes.map((x) => x.shapeId).sort()).toEqual(['shape:A', 'shape:B'])
})

test('an unchanged merged drawing avoids decoding its ink again', () => {
    const store = freshStore()
    const empty = RmDocument.empty(WEB_AUTHOR)
    store.putSnapshot(U, D, P, encodeSnapshotFixture(empty.serialize()))
    const overlay: OverlayDocument = { shapes: [] }
    webStroke(empty, overlay, 'shape:kept', [{ x: 0, y: 0 }, { x: 10, y: 10 }])
    const drawing = empty.serialize()
    const parse = spyOn(RmDocument, 'parse')
    try {
        const result = store.putSnapshotMerged(U, D, P, encodeSnapshot(drawing, overlay))
        const drawingParses = parse.mock.calls.filter(([bytes]) =>
            Buffer.compare(new Uint8Array(bytes), drawing) === 0)
        expect(drawingParses.length).toBeLessThanOrEqual(2)
        expect(result.merged).toBe(false)
        expect(decodeSnapshot(store.latestSnapshot(U, D, P)!.bytes).rm).toEqual(drawing)
    } finally {
        parse.mockRestore()
    }
})

test('putSnapshotMerged: a real deletion (newer tombstone) still propagates', () => {
    const s = freshStore()
    const doc = RmDocument.empty(WEB_AUTHOR)
    const overlay: OverlayDocument = { shapes: [] }
    s.appendOps(U, D, P, webStroke(doc, overlay, 'shape:A', [{ x: 0, y: 0 }, { x: 10, y: 10 }]).map(encodeOp), 'web')
    s.appendOps(U, D, P, webStroke(doc, overlay, 'shape:B', [{ x: 20, y: 0 }, { x: 30, y: 10 }]).map(encodeOp), 'web')
    const rm = s.reconstructDevicePage(U, D, P).bytes
    // publisher intentionally deletes A (newer tombstone) and keeps B
    const pub: OverlayDocument = {
        shapes: overlay.shapes.filter((x) => x.shapeId === 'shape:B'),
        tombstones: { 'shape:A': { ts: 999, actor: 'web' } },
    }
    s.putSnapshotMerged(U, D, P, encodeSnapshot(rm, pub))
    expect(s.overlayAtHead(U, D, P).shapes.map((x) => x.shapeId)).toEqual(['shape:B'])
})

test('RUNTIME GUARD: an in-place device mutation the diff cannot see falls back to a snapshot (byte-equality enforced)', () => {
    // The line diff keys on item ids: a same-id in-place change (here a
    // recolor) produces ZERO ops with complete=true, so the cloud silently
    // kept the old value and diverged from the device file forever — the
    // same class as the 2026-07-14/16 incidents, for whatever vocabulary
    // gap comes next. The runtime guard verifies the reconstruction against
    // the pushed bytes and demotes to the snapshot path on any mismatch.
    const s = freshStore()
    const base = tabletDraw(RmDocument.empty(TABLET_AUTHOR).serialize(), [
        { x: 1, y: 1 },
        { x: 9, y: 9 },
    ])
    s.applyDevicePut(U, D, P, base)
    const pulled = s.reconstructDevicePage(U, D, P)
    const doc = RmDocument.parse(pulled.bytes)
    const line = doc.blocks.find((b) => b.type === 'sceneLineItem') as unknown as {
        line: { color: number }
    }
    line.line.color = PenColor.RED
    const put = s.applyDevicePut(U, D, P, doc.serialize(), pulled.revision)
    expect(put.changed).toBe(true)
    // the cloud reconstruction is byte-faithful to the device push
    const recon = s.reconstructDevicePage(U, D, P).bytes
    const want = RmDocument.parse(doc.serialize()).serialize()
    expect(Buffer.from(recon).equals(Buffer.from(want))).toBe(true)
    // and the device is not told to pull anything back (no spurious rewrite)
    expect(put.merged).toBe(false)
})

test.each(['browser', 'tablet'] as const)('a racing %s save merges the visible native text record', (lastWriter) => {
    const store = freshStore()
    const scene = RmDocument.empty(TABLET_AUTHOR)
    createRootText(scene, { width: 100 })
    insertText(scene, null, 'Hidden', { authorUuid: TABLET_AUTHOR })
    const earlier = scene.rootTextBlock!
    earlier.extraData = Uint8Array.of(0xca, 0xfe)
    const hiddenBytes = writeBlocks([earlier])
    const visible = RmDocument.empty(TABLET_AUTHOR)
    createRootText(visible, { width: 200 })
    scene.blocks.push(visible.rootTextBlock!)
    const first = insertText(scene, null, 'Visible', { authorUuid: TABLET_AUTHOR })
    const initial = scene.serialize()
    store.putSnapshot(U, D, P, encodeSnapshotFixture(initial))
    const tabletBase = store.reconstructDevicePage(U, D, P).revision
    const tablet = RmDocument.parse(initial)
    const browser = RmDocument.parse(initial)
    insertText(tablet, first, ' tablet', { authorUuid: TABLET_AUTHOR })
    insertText(browser, first, ' browser', { authorUuid: WEB_AUTHOR })
    const publishBrowser = () => store.putSnapshotMerged(U, D, P, encodeSnapshotFixture(browser.serialize()))
    const publishTablet = () => store.applyDevicePut(U, D, P, tablet.serialize(), tabletBase)
    if (lastWriter === 'browser') {
        publishTablet()
        publishBrowser()
    } else {
        publishBrowser()
        publishTablet()
    }
    const saved = RmDocument.parse(store.reconstructDevicePage(U, D, P).bytes)
    const displayed = linearizeRootText(saved.tree().rootText!).flatMap(p => p.spans.map(s => s.text)).join('')
    expect(displayed).toContain('browser')
    expect(displayed).toContain('tablet')
    expect(writeBlocks([saved.blocks.find(block => block.type === 'rootText')!])).toEqual(hiddenBytes)
})

test.each(['browser', 'tablet'] as const)('a stale %s save keeps a newer opaque RootText block recoverable', async publisher => {
    const relay = startCloud({ port: 0, db: ':memory:' })
    try {
        const store = relay.store
        const token = store.mintDeviceToken(U, 'synthetic tablet')
        const original = RmDocument.empty(TABLET_AUTHOR)
        createRootText(original)
        const first = insertText(original, null, 'Before', { authorUuid: TABLET_AUTHOR })
        store.putSnapshot(U, D, P, encodeSnapshotFixture(original.serialize()))
        const base = store.reconstructDevicePage(U, D, P).revision
        const newer = RmDocument.parse(original.serialize())
        newer.blocks.splice(newer.blocks.indexOf(newer.rootTextBlock!), 1, {
            type: 'raw', blockType: BlockType.RootText, version: { min: 99, current: 99 },
            data: Uint8Array.of(17, 21), extraData: new Uint8Array(), parseError: null,
        })
        store.putSnapshot(U, D, P, encodeSnapshotFixture(newer.serialize()))
        const head = store.reconstructDevicePage(U, D, P)
        const changes = store.changesSince(U, 0)
        insertText(original, first, ' local edit', { authorUuid: TABLET_AUTHOR })
        const endpoint = `http://127.0.0.1:${relay.port}/api/documents/${D}/pages/${P}`
        const route = publisher === 'browser' ? '/snapshot' : '/rm'
        const send = (rm: Uint8Array, revision: string) => fetch(endpoint + route, {
            method: 'PUT', headers: { 'x-device-token': token, 'x-base-revision': revision },
            body: Buffer.from(publisher === 'browser' ? encodeSnapshotFixture(rm) : rm),
        })
        const response = await send(original.serialize(), base)
        expect(response.status).toBe(422)
        expect(await response.json()).toEqual({ error: 'unresolved-text-identity' })
        expect(store.reconstructDevicePage(U, D, P)).toEqual(head)
        expect(store.changesSince(U, 0)).toEqual(changes)

        const withPen = tabletDraw(head.bytes, [{ x: 2, y: 3 }, { x: 7, y: 11 }])
        expect((await send(withPen, head.revision)).status).toBe(200)
        const afterPen = store.reconstructDevicePage(U, D, P)
        expect(liveLines(afterPen.bytes)).toBe(1)
        const retained = RmDocument.parse(afterPen.bytes).blocks.find(b => b.type === 'raw' && b.blockType === BlockType.RootText)
        expect(retained?.type === 'raw' && retained.data).toEqual(Uint8Array.of(17, 21))
        if (publisher === 'tablet') {
            // A newer relay pen stroke must not make a conflicting opaque-only edit
            // look like an ordinary stroke-only merge on the native fast path.
            const changed = RmDocument.parse(head.bytes)
            const changedRaw = changed.blocks.find(b => b.type === 'raw' && b.blockType === BlockType.RootText)
            if (changedRaw?.type !== 'raw') throw new Error('Missing native fixture')
            changedRaw.data = Uint8Array.of(17, 22)
            expect((await send(changed.serialize(), head.revision)).status).toBe(422)
            expect(store.reconstructDevicePage(U, D, P)).toEqual(afterPen)
            // Native edits against the exact accepted revision may update even an unfamiliar block.
            const updated = RmDocument.parse(afterPen.bytes)
            const raw = updated.blocks.find(b => b.type === 'raw' && b.blockType === BlockType.RootText)
            if (raw?.type !== 'raw') throw new Error('Missing native fixture')
            raw.data = Uint8Array.of(17, 22)
            expect((await send(updated.serialize(), afterPen.revision)).status).toBe(200)
            const result = RmDocument.parse(store.reconstructDevicePage(U, D, P).bytes)
            expect(result.blocks.find(b => b.type === 'raw' && b.blockType === BlockType.RootText)).toEqual(raw)
        }
    } finally {
        relay.stop()
    }
})

test('a stale native save cannot acknowledge a first opaque text block it did not retain', async () => {
    const relay = startCloud({ port: 0, db: ':memory:' })
    try {
        const store = relay.store
        const token = store.mintDeviceToken(U, 'synthetic tablet')
        const original = RmDocument.empty(TABLET_AUTHOR)
        const bytes = original.serialize()
        store.putSnapshot(U, D, P, encodeSnapshotFixture(bytes))
        const base = store.reconstructDevicePage(U, D, P).revision
        const withPen = tabletDraw(bytes, [{ x: 2, y: 3 }, { x: 7, y: 11 }])
        store.putSnapshot(U, D, P, encodeSnapshotFixture(withPen))
        const head = store.reconstructDevicePage(U, D, P)
        const changes = store.changesSince(U, 0)
        const opaque = {
            type: 'raw' as const, blockType: BlockType.RootText, version: { min: 99, current: 99 },
            data: Uint8Array.of(17, 21), extraData: new Uint8Array(), parseError: null,
        }
        original.blocks.push(opaque)
        const endpoint = `http://127.0.0.1:${relay.port}/api/documents/${D}/pages/${P}/rm`
        const send = (rm: Uint8Array, revision: string) => fetch(endpoint, {
            method: 'PUT', headers: { 'x-device-token': token, 'x-base-revision': revision, connection: 'close' },
            body: Buffer.from(rm),
        })
        const stale = await send(original.serialize(), base)
        expect(stale.status).toBe(422)
        expect(await stale.json()).toEqual({ error: 'unresolved-text-identity' })
        expect(store.reconstructDevicePage(U, D, P)).toEqual(head)
        expect(store.changesSince(U, 0)).toEqual(changes)

        const refreshed = RmDocument.parse(head.bytes)
        refreshed.blocks.push(opaque)
        expect((await send(refreshed.serialize(), head.revision)).status).toBe(200)
        const final = store.reconstructDevicePage(U, D, P)
        expect(liveLines(final.bytes)).toBe(1)
        const retained = RmDocument.parse(final.bytes).blocks.find(block => block.type === 'raw' && block.blockType === BlockType.RootText)
        expect(retained && writeBlocks([retained])).toEqual(writeBlocks([opaque]))
    } finally {
        relay.stop()
        relay.store.db.close()
    }
})

test.each(['browser', 'tablet'] as const)('an ambiguous %s text author cannot replace the accepted drawing', async publisher => {
    const relay = startCloud({ port: 0 })
    const store = relay.store
    const token = store.mintDeviceToken(U, 'test tablet')
    const endpoint = `http://127.0.0.1:${relay.port}/api/documents/${D}/pages/${P}`
    const accepted = RmDocument.empty(TABLET_AUTHOR)
    createRootText(accepted)
    insertText(accepted, null, 'Accepted', { authorUuid: TABLET_AUTHOR })
    const prior = encodeSnapshotFixture(accepted.serialize())
    const seq = store.putSnapshot(U, D, P, prior)
    const head = store.reconstructDevicePage(U, D, P)
    const changes = store.changesSince(U, 0)
    const incoming = RmDocument.empty(WEB_AUTHOR)
    createRootText(incoming)
    insertText(incoming, null, 'Only saved locally', { authorUuid: WEB_AUTHOR })
    incoming.blocks.shift()
    try {
        const response = await fetch(endpoint + (publisher === 'browser' ? '/snapshot' : '/rm'), {
            method: 'PUT',
            headers: {
                'x-device-token': token,
                'x-base-revision': head.revision,
            },
            body: (publisher === 'browser' ? encodeSnapshotFixture(incoming.serialize()) : incoming.serialize()) as unknown as BodyInit,
        })
        expect(response.status).toBe(422)
        expect(await response.json()).toEqual({ error: 'unresolved-text-author' })
        expect(store.latestSnapshotSeq(U, D, P)).toBe(seq)
        expect(store.getSnapshotBytes(U, D, P, seq)).toEqual(prior)
        expect(store.reconstructDevicePage(U, D, P)).toEqual(head)
        expect(store.changesSince(U, 0)).toEqual(changes)
    } finally {
        relay.stop()
    }
})

test.each(['browser', 'tablet'] as const)('a stale %s save adopts the newer native text width', publisher => {
    const store = freshStore()
    const original = RmDocument.empty(TABLET_AUTHOR)
    createRootText(original)
    insertText(original, null, 'Shared text', { authorUuid: TABLET_AUTHOR })
    const withWidth = (clock: number, width: number, mark: number) => {
        const doc = RmDocument.parse(original.serialize())
        const extension = new TaggedBlockWriter()
        extension.subblock(5, () => {
            extension.subblock(1, () => {
                extension.writeId(1, crdtId(1, clock))
                extension.writeFloat(2, width)
                extension.writeByte(3, mark)
            })
        })
        doc.rootTextBlock!.extraData = extension.getBytes()
        return doc.serialize()
    }
    const stale = withWidth(80, 720, 1)
    const initial = store.putSnapshot(U, D, P, encodeSnapshotFixture(stale))
    const tabletBase = store.reconstructDevicePage(U, D, P).revision
    const latest = withWidth(85, 820, 2)
    store.putSnapshot(U, D, P, encodeSnapshotFixture(latest))
    const result = publisher === 'browser'
        ? store.putSnapshotMerged(U, D, P, encodeSnapshotFixture(stale))
        : store.applyDevicePut(U, D, P, stale, tabletBase)
    expect(result.merged).toBe(true)
    const saved = RmDocument.parse(store.reconstructDevicePage(U, D, P).bytes)
    expect(saved.rootTextBlock?.text.width).toBe(820)
    expect(saved.rootTextBlock?.widthData?.register?.timestamp).toEqual(crdtId(1, 85))
    expect(store.getSnapshotBytes(U, D, P, initial)).toEqual(encodeSnapshotFixture(stale))
})

test.each(['fresh base', 'stale base', 'explicit same-layer edit', 'same-value browser write'] as const)(
    'tablet visibility PUT with %s keeps independent browser edits',
    async (scenario) => {
        const relay = startCloud({ port: 0, db: ':memory:' })
        const { store } = relay
        try {
            const token = store.mintDeviceToken(U, 'test tablet')
            const endpoint = `http://127.0.0.1:${relay.port}/api/documents/${D}/pages/${P}`
            const initial = RmDocument.empty(TABLET_AUTHOR)
            const first = initial.layers()[0]!.nodeId
            const second = initial.createLayer('Second layer', { authorUuid: TABLET_AUTHOR })
            const original = initial.serialize()
            const seq = store.putSnapshot(U, D, P, encodeSnapshotFixture(original))
            const ancestor = store.reconstructDevicePage(U, D, P)

            const browser = RmDocument.parse(original)
            expect(browser.setLayerVisible(first, false, { authorUuid: WEB_AUTHOR })).toBe(true)
            const sameValue = scenario === 'same-value browser write'
            if (sameValue) expect(browser.setLayerVisible(first, true, { authorUuid: WEB_AUTHOR })).toBe(true)
            expect(store.putSnapshotMerged(U, D, P, encodeSnapshotFixture(browser.serialize())).merged).toBe(false)
            const latest = store.reconstructDevicePage(U, D, P)
            expect(RmDocument.parse(latest.bytes).layers().map(layer => layer.visible)).toEqual([sameValue, true])

            const base = scenario === 'fresh base' ? latest : ancestor
            const tablet = RmDocument.parse(base.bytes)
            // Both writers independently allocate slot 2 for different UUIDs.
            const localAuthor = 'cccccccc-0000-4000-a000-000000000003'
            expect(tablet.setLayerVisible(second, false, { authorUuid: localAuthor })).toBe(true)
            if (scenario === 'explicit same-layer edit') {
                // A true->false->true tablet gesture is still an edit: its
                // register changed even though the initial value was true.
                expect(tablet.setLayerVisible(first, false, { authorUuid: localAuthor })).toBe(true)
                expect(tablet.setLayerVisible(first, true, { authorUuid: localAuthor })).toBe(true)
            }
            const tabletBytes = tablet.serialize()
            const response = await fetch(endpoint + '/rm', {
                method: 'PUT',
                headers: { 'x-device-token': token, 'x-base-revision': base.revision, connection: 'close' },
                body: tabletBytes as unknown as BodyInit,
            })
            expect(response.status).toBe(200)
            const receipt = await response.json() as { revision: string; merged: boolean }
            const carriesBrowser = scenario === 'stale base' || sameValue
            expect(receipt.merged).toBe(carriesBrowser)

            const saved = store.reconstructDevicePage(U, D, P)
            expect(saved.revision).toBe(receipt.revision)
            const restored = RmDocument.parse(saved.bytes)
            expect(restored.layers().map(layer => layer.visible))
                .toEqual([scenario === 'explicit same-layer edit' || sameValue, false])
            expect(restored.layers().map(layer => layer.label))
                .toEqual(tablet.layers().map(layer => layer.label))
            expect(store.getSnapshotBytes(U, D, P, seq)).toEqual(encodeSnapshotFixture(original))
            if (scenario === 'fresh base') expect(saved.bytes).toEqual(tabletBytes)

            if (carriesBrowser) {
                const register = restored.blocks.find(block => block.type === 'treeNode'
                    && block.nodeId.part1 === first.part1 && block.nodeId.part2 === first.part2)
                expect(register?.type === 'treeNode'
                    && restored.authorTable().get(register.visible.timestamp.part1)).toBe(WEB_AUTHOR)
                const local = restored.blocks.find(block => block.type === 'treeNode'
                    && block.nodeId.part1 === second.part1 && block.nodeId.part2 === second.part2)
                expect(local?.type === 'treeNode'
                    && restored.authorTable().get(local.visible.timestamp.part1)).toBe(localAuthor)

                // Receiving and uploading the merged drawing is idempotent.
                const retry = await fetch(endpoint + '/rm', {
                    method: 'PUT',
                    headers: { 'x-device-token': token, 'x-base-revision': saved.revision, connection: 'close' },
                    body: saved.bytes as unknown as BodyInit,
                })
                expect(await retry.json()).toMatchObject({ revision: saved.revision, merged: false })
                expect(store.reconstructDevicePage(U, D, P)).toEqual(saved)
            }
        } finally {
            relay.stop()
        }
    },
)

test('tablet PUT retains its own visibility register when both writers reach the same value', async () => {
    const relay = startCloud({ port: 0, db: ':memory:' })
    const { store } = relay
    const localAuthor = 'cccccccc-0000-4000-a000-000000000003'
    try {
        for (const visible of [false, true]) {
            const pageId = visible ? P + '-visible' : P
            const native = RmDocument.empty(TABLET_AUTHOR)
            const layer = native.layers()[0]!.nodeId
            const initial = native.serialize()
            store.putSnapshot(U, D, pageId, encodeSnapshotFixture(initial))
            const base = store.reconstructDevicePage(U, D, pageId)
            const edit = (authorUuid: string) => {
                const doc = RmDocument.parse(initial)
                doc.setLayerVisible(layer, false, { authorUuid })
                if (visible) doc.setLayerVisible(layer, true, { authorUuid })
                return doc
            }
            const browser = edit(WEB_AUTHOR)
            store.putSnapshotMerged(U, D, pageId, encodeSnapshotFixture(browser.serialize()))
            const tablet = edit(localAuthor)
            const tabletBytes = tablet.serialize()
            const peerHead = store.reconstructDevicePage(U, D, pageId).revision
            const token = store.mintDeviceToken(U, 'test tablet')
            const response = await fetch(`http://127.0.0.1:${relay.port}/api/documents/${D}/pages/${pageId}/rm`, {
                method: 'PUT',
                headers: { 'x-device-token': token, 'x-base-revision': base.revision, connection: 'close' },
                body: tabletBytes as unknown as BodyInit,
            })
            expect(response.status).toBe(200)
            const receipt = await response.json() as { revision: string; merged: boolean }
            expect(receipt.revision).not.toBe(peerHead)
            expect(receipt.merged).toBe(false)
            const saved = RmDocument.parse(store.reconstructDevicePage(U, D, pageId).bytes)
            const register = saved.blocks.find(block => block.type === 'treeNode'
                && block.nodeId.part1 === layer.part1 && block.nodeId.part2 === layer.part2)
            expect(register?.type === 'treeNode'
                && saved.authorTable().get(register.visible.timestamp.part1)).toBe(localAuthor)
            expect(saved.layers()[0]?.visible).toBe(visible)
        }
    } finally {
        relay.stop()
    }
})

test('a staged native ink append refuses a page whose untouched wire bytes cannot round trip', async () => {
    const relay = startCloud({ experimentalNativeBranch: true, port: 0 })
    try {
        const draw = (start: number) => [{ x: start, y: 2 }, { x: start + 5, y: 12 }]
        const doc = RmDocument.parse(tabletDraw(RmDocument.empty(TABLET_AUTHOR).serialize(), draw(10)))
        createRootText(doc)
        const text = 'opaque staged test text'
        insertText(doc, null, text, { authorUuid: TABLET_AUTHOR })
        const seed = Buffer.from(doc.serialize())
        const offset = seed.indexOf(text)
        expect(offset).toBeGreaterThan(0)
        seed[offset] = 0xff
        relay.store.putSnapshot(U, D, P, encodeSnapshotFixture(seed))
        const before = relay.store.reconstructDevicePage(U, D, P)
        const changes = relay.store.changesSince(U, 0)
        const token = relay.store.mintDeviceToken(U, 'synthetic tablet')
        const { url, authority } = await observeNativeBranch(relay.port, token)
        const response = await fetch(url, {
            method: 'PUT',
            headers: {
                'x-device-token': token,
                'x-base-revision': before.revision,
                'x-weft-native-base-sha256': new Bun.CryptoHasher('sha256').update(before.bytes).digest('hex'),
                'if-match': `"${before.revision}"`,
                'x-weft-snapshot-authority': authority,
            },
            body: Buffer.from(tabletDraw(before.bytes, draw(30))),
        })
        expect(response.status).toBe(422)
        expect(await response.json()).toEqual({ error: 'unsupported-native-branch' })
        expect(relay.store.reconstructDevicePage(U, D, P)).toEqual(before)
        expect(relay.store.changesSince(U, 0)).toEqual(changes)
    } finally {
        relay.stop()
    }
})

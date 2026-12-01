import { expect, test } from 'bun:test'
import { Pen, PenColor, RmDocument, crdtId, linearizeRootText, writeBlocks } from '@weft/rm-format'
import { applyOps, encodeOp, encodeSnapshot } from '@weft/sync-engine'
import { startCloud } from '../src/server'

test('root-text publication retries exactly and cannot overwrite newer native page data', async () => {
    const oldDevUser = process.env.CLOUD_DEV_USER
    process.env.CLOUD_DEV_USER = '1'
    const cloud = startCloud({ port: 0 })
    const userId = 'root-text-publisher'
    const user = { authorization: `Bearer dev:${userId}` }
    const doc = crypto.randomUUID(), page = crypto.randomUUID()
    const basePath = `/api/documents/${doc}/pages/${page}`
    const call = (path: string, init?: RequestInit) => fetch(`http://localhost:${cloud.port}${path}`, init)
    const geometry = [0, 0, 0, 0, 40, 0, 1, 0, 40, 40, 1, 1, 0, 40, 0, 1]
    const publishLegacy = async (native: RmDocument) => {
        const response = await call(`${basePath}/snapshot`, {
            method: 'PUT', headers: user,
            body: encodeSnapshot(native.serialize(), { shapes: [] }),
        })
        expect(response.ok).toBe(true)
        return (await response.json()).seq as number
    }
    try {
        const pairing = await call('/api/pair', {
            method: 'POST', headers: { ...user, 'content-type': 'application/json' },
            body: '{"label":"root text publisher test"}',
        })
        const device = { 'x-device-token': (await pairing.json()).token, 'content-type': 'application/json' }
        const enrolled = await call('/api/documents', { method: 'PUT', headers: device, body: JSON.stringify({
            documents: [{ id: doc, name: 'Notebook', parent: '', type: 'notebook', pages: [{ id: page }] }],
        }) })
        expect(enrolled.ok).toBe(true)

        const initial = await call(`${basePath}/snapshot`, { headers: user })
        const authority = initial.headers.get('x-weft-root-text-authority')!
        expect(initial.status).toBe(204)
        expect(authority).toBeTruthy()
        const browser = crypto.randomUUID()
        const native = RmDocument.empty(browser)
        applyOps(native, { shapes: [] }, [{ type: 'edit-root-text', create: {},
            inserts: [{ afterKey: null, text: 'Saved text' }] }], { authorUuid: browser })
        const textFragment = writeBlocks(native.blocks.filter(block => block.type === 'authorIds' || block.type === 'rootText'))
        const headers = {
            ...user, 'x-weft-snapshot-authority': authority,
            'x-weft-publication-id': crypto.randomUUID(), 'x-weft-publication-base': '0',
            'x-weft-publication-op-base': '0',
        }
        const put = (body = textFragment, requestHeaders = headers) => call(`${basePath}/root-text-once`, {
            method: 'PUT', headers: requestHeaders, body,
        })

        // A first tablet save can arrive after the browser read 204 but
        // before its receipt. A legacy blob has no snapshot or op sequence.
        const legacy = RmDocument.empty(browser)
        legacy.appendLine({
            kind: 'line', tool: Pen.BALLPOINT_2, color: PenColor.BLACK,
            timestamp: crdtId(0, 0), moveId: null, thicknessScale: 1, startingLength: 0,
            points: [1, 2].map(x => ({ x, y: x, speed: 0, direction: 0, width: 2, pressure: 255 })),
        }, { authorUuid: browser })
        const tabletBytes = legacy.serialize()
        const tablet = await call(`${basePath}/rm`, { method: 'PUT', headers: device, body: tabletBytes })
        expect(tablet.status).toBe(200)
        const originalHead = cloud.store.reconstructDevicePage(userId, doc, page)
        const originalUsage = cloud.store.usageBytes(userId, 'created')
        const staleEmpty = await put()
        expect(staleEmpty.status).toBe(409)
        expect(await staleEmpty.json()).toMatchObject({ code: 'uncommitted' })
        expect(cloud.store.reconstructDevicePage(userId, doc, page)).toEqual(originalHead)
        expect(cloud.store.latestSnapshot(userId, doc, page)).toBeNull()
        const preserved = await call(`${basePath}/rm`, { headers: user })
        expect(new Uint8Array(await preserved.arrayBuffer())).toEqual(tabletBytes)
        expect(cloud.store.usageBytes(userId, 'created')).toBe(originalUsage)
        expect((await call(`${basePath}/snapshot`, { headers: user })).status).toBe(200)

        const peer = crypto.randomUUID()
        const shared = RmDocument.empty(peer)
        const asset = crypto.randomUUID()
        applyOps(shared, { shapes: [] }, [
            { type: 'create-layer', label: 'Peer layer' },
            { type: 'insert-image', filename: `${asset}.png`, assetUuid: asset, vertices: geometry },
        ], { authorUuid: peer })
        const peerSeq = await publishLegacy(shared)
        const pageContents = () => RmDocument.parse(cloud.store.reconstructDevicePage(userId, doc, page).bytes)
        const staleSnapshot = await put()
        expect(staleSnapshot.status).toBe(409)
        expect((await staleSnapshot.json()).code).toBe('uncommitted')

        const rebased = pageContents()
        applyOps(rebased, { shapes: [] }, [{ type: 'edit-root-text', create: {},
            inserts: [{ afterKey: null, text: 'Saved text' }] }], { authorUuid: browser })
        const rebasedFragment = writeBlocks(rebased.blocks.filter(block => block.type === 'authorIds' || block.type === 'rootText'))
        const afterSnapshot = { ...headers, 'x-weft-publication-base': String(peerSeq) }
        expect((await put(rebased.serialize(), afterSnapshot)).status).toBe(409)
        const { lastSeq: opHead } = cloud.store.appendOps(userId, doc, page, [
            encodeOp({ op: 'tombstone', id: { author: null, clock: 900 } }),
        ], peer)
        const staleInkHead = await put(rebasedFragment, afterSnapshot)
        expect(staleInkHead.status).toBe(409)
        expect((await staleInkHead.json()).code).toBe('uncommitted')
        const freshHeaders = { ...afterSnapshot, 'x-weft-publication-op-base': String(opHead) }
        const send = (headers = freshHeaders) => put(rebasedFragment, headers)
        cloud.store.setUserQuota(userId, 'created', cloud.store.usageBytes(userId, 'created'))
        const refused = await send()
        expect(refused.status).toBe(507)
        expect(refused.headers.get('x-weft-publication-status')).toBe('uncommitted-admission')
        expect(pageContents().rootTextBlock).toBeNull()
        cloud.store.setUserQuota(userId, 'created', null)
        const accepted = await send()
        expect(accepted.status).toBe(200)
        // The request was accepted but the client lost its acknowledgement.
        await accepted.body?.cancel()
        const textSeq = Number((await call(`${basePath}/snapshot`, { headers: user })).headers.get('x-snapshot-seq'))
        expect(textSeq).toBeGreaterThan(peerSeq)

        const newer = pageContents()
        const secondAsset = crypto.randomUUID()
        applyOps(newer, { shapes: [] }, [
            { type: 'create-layer', label: 'Later layer' },
            { type: 'insert-image', filename: `${secondAsset}.png`, assetUuid: secondAsset, vertices: geometry },
        ], { authorUuid: peer })
        const laterSeq = await publishLegacy(newer)
        const replay = await send()
        expect(replay.status).toBe(200)
        expect(await replay.json()).toMatchObject({ seq: textSeq })
        expect((await call(`${basePath}/snapshot`, { headers: user })).headers.get('x-snapshot-seq')).toBe(String(laterSeq))

        const stored = pageContents()
        expect(stored.rootTextBlock!.textItems).toEqual(rebased.rootTextBlock!.textItems)
        expect(stored.layers().map(layer => layer.label)).toEqual(expect.arrayContaining(['Peer layer', 'Later layer']))
        expect(stored.blocks.filter(block => block.type === 'sceneImageItem' && block.deletedLength === 0)).toHaveLength(2)
        expect(linearizeRootText(stored.rootTextBlock!.text).flatMap(p => p.spans.map(span => span.text)).join('')).toBe('Saved text')
        expect((await send({ ...freshHeaders, 'x-weft-snapshot-authority': crypto.randomUUID() })).status).toBe(200)
        expect((await send({
            ...freshHeaders, 'x-weft-snapshot-authority': crypto.randomUUID(), 'x-weft-publication-id': crypto.randomUUID(),
        })).status).toBe(409)

        cloud.store.revertTo(userId, doc, page, 0)
        const newId = { ...freshHeaders, 'x-weft-publication-id': crypto.randomUUID() }
        const afterRevert = await send(newId)
        expect(afterRevert.status).toBe(409)
        expect((await afterRevert.json()).code).toBe('uncommitted')
    } finally {
        cloud.stop()
        if (oldDevUser === undefined) delete process.env.CLOUD_DEV_USER
        else process.env.CLOUD_DEV_USER = oldDevUser
    }
})

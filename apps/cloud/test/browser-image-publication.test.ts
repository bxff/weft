import { expect, test } from 'bun:test'
import { cpSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RmDocument } from '@weft/rm-format'
import { applyOps, encodeSnapshot, type OverlayDocument } from '@weft/sync-engine'
import { startCloud } from '../src/server'
import { SNAPSHOT_KEEP } from '../src/store'

test('scoped exact snapshot retry never duplicates, survives pruning safely, and refuses replacement relay history', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'weft-exact-snapshot-'))
    const db = join(dir, 'data.sqlite')
    const old = process.env.CLOUD_DEV_USER
    const oldCapacity = process.env.WEFT_CAPACITY_BYTES
    process.env.CLOUD_DEV_USER = '1'
    process.env.WEFT_CAPACITY_BYTES = '1000000'
    let cloud = startCloud({ port: 0, db })
    const doc = crypto.randomUUID(), page = crypto.randomUUID()
    const user = { authorization: 'Bearer dev:image-publisher' }
    const basePath = `/api/documents/${doc}/pages/${page}`
    const endpoint = `${basePath}/snapshot`
    const call = (path: string, init?: RequestInit) => fetch(`http://localhost:${cloud.port}${path}`, init)
    const createPacket = async (id: string) => {
        const authorUuid = crypto.randomUUID()
        const filename = `${id}.png`
        const original = new Uint8Array([1, 2, 3])
        const assetHash = new Bun.CryptoHasher('sha256').update(original).digest('hex')
        const headers = { ...user, 'x-weft-snapshot-authority': (await before()).headers.get('x-weft-snapshot-authority')!,
            'x-weft-publication-asset-sha256': assetHash }
        const uploaded = await call(`${basePath}/placement-assets/${filename}`, { method: 'PUT', headers, body: original })
        expect(uploaded.ok).toBe(true)
        expect(uploaded.headers.get('etag')).toBe(`"${assetHash}"`)
        const native = RmDocument.empty(authorUuid)
        const overlay: OverlayDocument = { shapes: [] }
        applyOps(native, overlay, [{ type: 'insert-image', assetUuid: id, filename,
            vertices: [0, 0, 0, 0, 40, 0, 1, 0, 40, 40, 1, 1, 0, 40, 0, 1] }], { authorUuid })
        return { packet: encodeSnapshot(native.serialize(), overlay), assetHash }
    }
    const before = async () => call(endpoint, { headers: user })
    try {
        const pairing = await call('/api/pair', {
            method: 'POST', headers: { ...user, 'content-type': 'application/json' }, body: '{"label":"snapshot test"}',
        })
        expect(pairing.ok).toBe(true)
        const device = { 'x-device-token': (await pairing.json()).token, 'content-type': 'application/json' }
        const enrolled = await call('/api/documents', { method: 'PUT', headers: device, body: JSON.stringify({
            documents: [{ id: doc, name: 'scope', parent: '', type: 'notebook', pages: [{ id: page }] }],
        }) })
        expect(enrolled.ok).toBe(true)
        const initial = await before()
        const archive = cloud.store.backup(join(dir, 'archive'))
        const epoch = initial.headers.get('x-weft-snapshot-authority')!
        expect(epoch).toBeTruthy()
        const probeName = `${crypto.randomUUID()}.png`
        const probeAsset = `${basePath}/placement-assets/${probeName}`
        const probeBytes = new Uint8Array([12, 34, 56])
        const probeHash = new Bun.CryptoHasher('sha256').update(probeBytes).digest('hex')
        const probeHeaders = { ...user, 'x-weft-snapshot-authority': epoch, 'x-weft-publication-asset-sha256': probeHash }
        const probe = (headers = probeHeaders, body = probeBytes) => call(probeAsset, { method: 'PUT', headers, body })
        expect((await probe({ ...probeHeaders, 'x-weft-snapshot-authority': crypto.randomUUID() })).status).toBe(409)
        expect((await probe({ ...probeHeaders, authorization: 'Bearer dev:different-account' })).status).toBe(409)
        expect((await probe(probeHeaders, new Uint8Array([13]))).status).toBe(409)
        expect((await call(`${basePath}/assets/${probeName}`, { headers: user })).status).toBe(404)
        expect((await probe()).status).toBe(200)
        cloud.store.setUserQuota('image-publisher', 'created', cloud.store.usageBytes('image-publisher', 'created'))
        expect((await probe()).status).toBe(200)
        const competingBytes = new Uint8Array([1])
        const otherHash = new Bun.CryptoHasher('sha256').update(competingBytes).digest('hex')
        expect((await probe({ ...probeHeaders, 'x-weft-publication-asset-sha256': otherHash }, competingBytes)).status).toBe(409)
        expect(new Uint8Array(await (await call(`${basePath}/assets/${probeName}`, { headers: user })).arrayBuffer())).toEqual(probeBytes)
        cloud.store.setUserQuota('image-publisher', 'created', null)
        const id = crypto.randomUUID()
        const { packet, assetHash } = await createPacket(id)
        const exact = {
            ...user, 'x-weft-snapshot-authority': epoch, 'x-weft-publication-id': id,
            'x-weft-publication-base': initial.headers.get('x-snapshot-seq') ?? '0',
            'x-weft-publication-asset-sha256': assetHash,
        }
        const put = (headers = exact, body = packet) => call(`${endpoint}-once`, { method: 'PUT', headers, body })
        const wrongHash = await put({ ...exact, 'x-weft-publication-asset-sha256': '0'.repeat(64) })
        expect(wrongHash.status).toBe(409)
        expect((await before()).status).toBe(204)
        const userId = 'image-publisher'
        cloud.store.setUserQuota(userId, 'created', cloud.store.usageBytes(userId, 'created'))
        const atQuota = await put()
        expect(atQuota.status).toBe(507)
        expect(atQuota.headers.get('x-weft-publication-status')).toBe('uncommitted-admission')
        cloud.store.setUserQuota(userId, 'created', cloud.store.usageBytes(userId, 'created') + packet.length)
        const accepted = await put()
        expect(accepted.status).toBe(200)
        const acceptedJson = await accepted.json()
        // The first write consumed the remaining quota. Its exact retry is
        // a receipt lookup, not another write admission or storage charge.
        expect(await (await put()).json()).toEqual(acceptedJson)
        cloud.store.setUserQuota(userId, 'created', null)
        expect((await before()).headers.get('x-snapshot-seq')).toBe(String(acceptedJson.seq))
        const otherBytes = encodeSnapshot(RmDocument.empty(crypto.randomUUID()).serialize(), { shapes: [], tombstones: { 'shape:a': { ts: 1, actor: 'b' } } })
        expect((await put(exact, otherBytes)).status).toBe(409)
        expect((await put({ ...exact, authorization: 'Bearer dev:different-account' })).status).toBe(409)
        const freshStale = await put({ ...exact, 'x-weft-publication-id': crypto.randomUUID() })
        expect(freshStale.status).toBe(409)
        expect((await freshStale.json()).code).toBe('uncommitted')
        for (let index = 0; index <= SNAPSHOT_KEEP; index++) {
            const previous = await before()
            const id = crypto.randomUUID()
            const nextPacket = await createPacket(id)
            const next = await put({ ...exact, 'x-weft-publication-id': id,
                'x-weft-publication-asset-sha256': nextPacket.assetHash,
                'x-weft-publication-base': previous.headers.get('x-snapshot-seq')! }, nextPacket.packet)
            expect(next.ok).toBe(true)
        }
        const head = (await before()).headers.get('x-snapshot-seq')
        const expired = await put()
        expect(expired.status).toBe(409)
        expect((await expired.json()).code).toBe('unknown')
        expect((await before()).headers.get('x-snapshot-seq')).toBe(head)

        const stage = async (base: string) => {
            const id = crypto.randomUUID()
            const { packet, assetHash } = await createPacket(id)
            return () => put({ ...exact, 'x-weft-publication-id': id,
                'x-weft-publication-asset-sha256': assetHash, 'x-weft-publication-base': base }, packet)
        }
        const replay = await stage(head!)
        const initialReply = await replay()
        expect(initialReply.status).toBe(200)
        const receipt = await initialReply.json()
        const fresh = await stage(String(receipt.seq))
        expect((await call('/api/documents/load/pages/fill/rm', {
            method: 'PUT', headers: { authorization: 'Bearer dev:another-user' }, body: new Uint8Array(900_000).fill(7),
        })).status).toBe(200)

        const duplicate = await replay()
        expect(duplicate.status).toBe(200)
        expect(await duplicate.json()).toEqual(receipt)
        const denied = await fresh()
        expect(denied.status).toBe(507)
        expect(denied.headers.get('x-weft-publication-status')).toBe('uncommitted-admission')
        expect(await denied.json()).toMatchObject({ reason: 'capacity' })
        expect((await before()).headers.get('x-snapshot-seq')).toBe(String(receipt.seq))
        cloud.stop()
        cloud = startCloud({ port: 0, db })
        expect((await before()).headers.get('x-weft-snapshot-authority')).not.toBe(epoch)
        expect((await probe()).status).toBe(409)
        expect((await put({ ...exact, 'x-weft-publication-base': String(receipt.seq) })).status).toBe(409)
        expect((await before()).headers.get('x-snapshot-seq')).toBe(String(receipt.seq))

        // Restore the backup from before the accepted packet. The base
        // again matches, which would be dangerous without new authority.
        cloud.stop()
        const restoredDb = join(dir, 'restore.sqlite')
        cpSync(join(archive, 'weft.db'), restoredDb)
        cpSync(join(archive, 'files'), `${restoredDb}-files`, { recursive: true })
        cloud = startCloud({ port: 0, db: restoredDb })
        expect((await before()).status).toBe(204)
        expect((await put()).status).toBe(409)
        expect((await before()).status).toBe(204)
    } finally {
        cloud.stop()
        if (old === undefined) delete process.env.CLOUD_DEV_USER
        else process.env.CLOUD_DEV_USER = old
        if (oldCapacity === undefined) delete process.env.WEFT_CAPACITY_BYTES
        else process.env.WEFT_CAPACITY_BYTES = oldCapacity
        rmSync(dir, { force: true, recursive: true })
    }
})

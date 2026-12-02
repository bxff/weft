import { expect, test } from 'bun:test'
import { cpSync, existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pen, PenColor, RmDocument, crdtId } from '@weft/rm-format'
import { applyOps, encodeOp, encodeSnapshot, EngineFailure, HttpTransport, lineBlockToAddOp, MemoryStorage, OfflineSession, type OverlayDocument } from '@weft/sync-engine'
import { Database } from 'bun:sqlite'
import { startCloud, type CloudServer } from '../src/server'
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
        const rawReplace = await call(`${basePath}/assets/${probeName}`, {
            method: 'PUT', headers: device, body: Uint8Array.of(99),
        })
        expect(rawReplace.status).toBe(409)
        expect(await rawReplace.json()).toMatchObject({ reason: 'asset-exists' })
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

test.each(['snapshot parent', 'blob-directory parent'] as const)(
    'a first photo cannot commit when fsync of its %s fails',
    async failure => {
        const dir = mkdtempSync(join(tmpdir(), 'weft-first-photo-fsync-'))
        const db = join(dir, 'relay.sqlite')
        const files = `${db}-files`, snapshots = join(files, 'snapshots')
        const user = 'first-photo', doc = crypto.randomUUID(), page = crypto.randomUUID(), legacy = crypto.randomUUID()
        const id = crypto.randomUUID(), filename = `${id}.png`, authorUuid = crypto.randomUUID()
        const headers = { authorization: `Bearer dev:${user}` }
        const path = `/api/documents/${doc}/pages/${page}/snapshot`
        const original = Uint8Array.of(5, 10, 15)
        const sha256 = new Bun.CryptoHasher('sha256').update(original).digest('hex')
        const overlay: OverlayDocument = { shapes: [] }
        const native = RmDocument.empty(authorUuid)
        applyOps(native, overlay, [{ type: 'insert-image', assetUuid: id, filename,
            vertices: [0, 0, 0, 0, 40, 0, 1, 0, 40, 40, 1, 1, 0, 40, 0, 1] }], { authorUuid })
        const packet = encodeSnapshot(native.serialize(), overlay)
        const old = process.env.CLOUD_DEV_USER
        const raw = (relay: CloudServer) => relay.store as unknown as { db: Database, syncPath(path: string): void }
        process.env.CLOUD_DEV_USER = '1'
        let relay = startCloud({ port: 0, db })
        const observer = new Database(db, { readonly: true })
        const restart = () => { relay.stop(); raw(relay).db.close(); relay = startCloud({ port: 0, db }) }
        const call = (path: string, init?: RequestInit) => fetch(`http://localhost:${relay.port}${path}`, init)
        const head = () => call(path, { headers })
        const authority = (reply: Response) => reply.headers.get('x-weft-snapshot-authority')!
        const put = (epoch: string) => call(`${path}-once`, { method: 'PUT', body: packet, headers: {
            ...headers, 'x-weft-snapshot-authority': epoch, 'x-weft-publication-id': id,
            'x-weft-publication-base': '0', 'x-weft-publication-asset-sha256': sha256,
        } })
        const receipts = () => observer.query('SELECT seq FROM page_snapshots WHERE publication IS NOT NULL').all()
        try {
            relay.store.putDocuments(user, JSON.stringify({ documents: [
                { id: doc, name: 'Photo', type: 'notebook', parent: '', pages: [{ id: page }, { id: legacy }] },
            ] }))
            relay.store.putAsset(user, doc, page, filename, original)
            const before = await head()
            expect(before.status).toBe(204)
            expect(existsSync(snapshots)).toBe(false)
            const oldAuthority = authority(before)
            const sync = raw(relay).syncPath.bind(relay.store)
            const failAt = failure === 'snapshot parent' ? files : dir
            const order: string[] = []
            raw(relay).syncPath = path => {
                order.push(path)
                expect(raw(relay).db.inTransaction).toBe(true)
                expect(raw(relay).db.query('PRAGMA synchronous').values()).toEqual([[2]])
                expect(receipts()).toEqual([])
                if (path === failAt) throw new Error('injected first-image directory flush failure')
                sync(path)
            }
            expect((await put(oldAuthority)).status).toBe(500)
            expect(order.slice(1)).toEqual(failure === 'snapshot parent' ? [snapshots, files] : [snapshots, files, dir])
            expect(readdirSync(snapshots)).toEqual([])
            expect(receipts()).toEqual([])
            expect((await head()).status).toBe(204)

            // Ordinary snapshots use the same barrier without creating a receipt.
            const legacyPath = `/api/documents/${doc}/pages/${legacy}/snapshot`
            const putLegacy = () => call(legacyPath, {
                method: 'PUT', headers, body: encodeSnapshot(RmDocument.empty(authorUuid).serialize(), overlay),
            })
            expect((await putLegacy()).status).toBe(500)
            expect((await call(legacyPath, { headers })).status).toBe(204)
            expect(readdirSync(snapshots)).toEqual([])
            expect(relay.store.changesSince(user, 0)).toEqual([])
            expect(receipts()).toEqual([])
            expect(raw(relay).db.query('PRAGMA synchronous').values()).toEqual([[1]])

            restart()
            const booted = await head()
            expect(booted.status).toBe(204)
            expect(authority(booted)).not.toBe(oldAuthority)
            // The previous epoch cannot replay an unconfirmed packet.
            expect((await put(oldAuthority)).status).toBe(409)
            expect(receipts()).toEqual([])
            // A new authorized attempt uses the exact same ID, predecessor and bytes.
            const accepted = await put(authority(booted))
            expect(accepted.status).toBe(200)
            const receipt = await accepted.json()
            const legacyAccepted = await putLegacy()
            expect(legacyAccepted.status).toBe(200)
            const { seq: legacySeq } = await legacyAccepted.json()
            restart()
            expect((await call(legacyPath, { headers })).headers.get('x-snapshot-seq')).toBe(String(legacySeq))
            expect(receipts()).toEqual([{ seq: receipt.seq }])
            const retried = await put(authority(booted))
            expect(retried.status).toBe(200)
            expect(await retried.json()).toMatchObject({ seq: receipt.seq, merged: receipt.merged })
        } finally {
            observer.close()
            relay.stop()
            raw(relay).db.close()
            if (old === undefined) delete process.env.CLOUD_DEV_USER
            else process.env.CLOUD_DEV_USER = old
            rmSync(dir, { recursive: true, force: true })
        }
    },
)


test('an exact image receipt refuses an empty base after the first tablet save', async () => {
    const old = process.env.CLOUD_DEV_USER
    process.env.CLOUD_DEV_USER = '1'
    const cloud = startCloud({ port: 0 })
    const user = 'late-first-tablet-image'
    const auth = { authorization: `Bearer dev:${user}` }
    const doc = crypto.randomUUID(), page = crypto.randomUUID()
    const api = `http://127.0.0.1:${cloud.port}/api/documents/${doc}/pages/${page}`
    const authorUuid = crypto.randomUUID()
    try {
        cloud.store.putDocuments(user, JSON.stringify({
            documents: [{ id: doc, name: 'Notebook', type: 'notebook', parent: '', pages: [{ id: page }] }],
        }))
        const empty = await fetch(api + '/snapshot', { headers: auth })
        expect(empty.status).toBe(204)
        const native = RmDocument.empty(authorUuid)
        native.appendLine({
            kind: 'line', tool: Pen.BALLPOINT_2, color: PenColor.BLACK, moveId: null,
            startingLength: 0, thicknessScale: 1, timestamp: crdtId(0, 0),
            points: [1, 2].map(x => ({ x, y: x, width: 1, speed: 0, direction: 0, pressure: 255 })),
        }, { authorUuid })
        const tabletBytes = native.serialize()
        const token = cloud.store.mintDeviceToken(user, 'tablet')
        expect((await fetch(api + '/rm', {
            method: 'PUT', headers: { 'x-device-token': token }, body: tabletBytes as unknown as BodyInit,
        })).ok).toBe(true)
        const imageId = crypto.randomUUID()
        const filename = imageId + '.png'
        const pixels = new Uint8Array([1, 2, 3])
        cloud.store.putAsset(user, doc, page, filename, pixels)
        const assetHash = new Bun.CryptoHasher('sha256').update(pixels).digest('hex')
        const packet = (base: RmDocument) => {
            applyOps(base, { shapes: [] }, [{
                type: 'insert-image', assetUuid: imageId, filename,
                vertices: [0, 0, 0, 0, 40, 0, 1, 0, 40, 40, 1, 1, 0, 40, 0, 1],
            }], { authorUuid })
            return encodeSnapshot(base.serialize(), { shapes: [] })
        }
        const send = (seq: string, body: Uint8Array) => fetch(api + '/snapshot-once', {
            method: 'PUT', headers: { ...auth,
                'x-weft-snapshot-authority': empty.headers.get('x-weft-snapshot-authority')!,
                'x-weft-publication-id': imageId, 'x-weft-publication-base': seq,
                'x-weft-publication-asset-sha256': assetHash,
            }, body: body as unknown as BodyInit,
        })
        const stale = await send('0', packet(RmDocument.empty(authorUuid)))
        expect(stale.status).toBe(409)
        expect(await stale.json()).toMatchObject({ code: 'uncommitted' })
        expect(cloud.store.latestSnapshot(user, doc, page)).toBeNull()
        const preserved = await fetch(api + '/rm', { headers: auth })
        expect(new Uint8Array(await preserved.arrayBuffer())).toEqual(tabletBytes)
        const refresh = await fetch(api + '/snapshot', { headers: auth })
        expect(refresh.status).toBe(200)
        expect((await send(refresh.headers.get('x-snapshot-seq')!, packet(native))).status).toBe(200)
        const items = [...RmDocument.parse(cloud.store.reconstructDevicePage(user, doc, page).bytes).tree().walk()]
        const visible = items.flatMap(([, item]) => item.kind === 'image' || item.kind === 'line' ? [item.kind] : [])
        expect(visible.sort()).toEqual(['image', 'line'])
    } finally {
        cloud.stop()
        if (old === undefined) delete process.env.CLOUD_DEV_USER
        else process.env.CLOUD_DEV_USER = old
    }
})

test('a photo cannot publish operations read with another account bearer at the same relay', async () => {
    const previousDevAuth = process.env.CLOUD_DEV_USER
    process.env.CLOUD_DEV_USER = '1'
    const cloud = startCloud({ port: 0 })
    const baseUrl = `http://127.0.0.1:${cloud.port}`
    const owner = 'photo-owner', peer = 'other-photo-owner'
    const doc = crypto.randomUUID(), page = crypto.randomUUID()
    const authorUuid = crypto.randomUUID()
    let readPeer = false
    const transport = new HttpTransport({
        baseUrl,
        getAuthToken: () => `dev:${readPeer ? peer : owner}`,
        scopeForBearer: bearer => bearer,
    })
    transport.subscribe = () => () => {}
    const readOps = transport.opsSince.bind(transport)
    transport.opsSince = async (...args) => {
        readPeer = true
        try { return await readOps(...args) }
        finally { readPeer = false }
    }
    const storage = new MemoryStorage()
    const strict = Object.assign(storage, { setStrict: storage.set.bind(storage), setPairStrict: storage.setPair.bind(storage) })
    const held: string[] = []
    let session: OfflineSession | undefined
    try {
        for (const user of [owner, peer]) cloud.store.putDocuments(user, JSON.stringify({
            documents: [{ id: doc, name: 'Notebook', parent: '', type: 'notebook', pages: [{ id: page }] }],
        }))
        const native = RmDocument.empty(authorUuid)
        const line = native.appendLine({
            kind: 'line', tool: Pen.BALLPOINT_2, color: PenColor.BLACK, moveId: null,
            startingLength: 0, thicknessScale: 1, timestamp: crdtId(0, 0),
            points: [1, 2].map(x => ({ x, y: x, width: 1, speed: 0, direction: 0, pressure: 255 })),
        }, { authorUuid: crypto.randomUUID() })
        cloud.store.appendOps(peer, doc, page, [encodeOp(lineBlockToAddOp(native, line))], peer)
        const snapshot = await fetch(`${baseUrl}/api/documents/${doc}/pages/${page}/snapshot`, {
            headers: { authorization: `Bearer dev:${owner}` },
        })
        expect(snapshot.status).toBe(204)
        const authority = snapshot.headers.get('x-weft-snapshot-authority')!
        expect(authority).toBeTruthy()
        expect(cloud.store.latestSnapshotSeq(peer, doc, page)).toBe(0)
        session = await OfflineSession.open(strict, transport, doc, page, {
            authorUuid, clientId: 'account-photo-check', retryIntervalMs: 100_000,
            imagePublicationScope: () => `dev:${owner}`,
            eraseEvidenceScope: () => `dev:${owner}`,
            onHeldImages: jobs => held.splice(0, held.length, ...jobs.map(job => job.id)),
            onPatch() {},
        })
        await session.reconcile()
        const original = new Uint8Array([1, 2, 3])
        const assetUuid = crypto.randomUUID(), filename = `${assetUuid}.png`
        await session.stageImagePlacement({
            type: 'insert-image', assetUuid, filename,
            vertices: [0, 0, 0, 0, 40, 0, 1, 0, 40, 40, 1, 1, 0, 40, 0, 1],
            placementAuthority: authority, placementAssetHash: new Bun.CryptoHasher('sha256').update(original).digest('hex'),
        }, original)
        for (let attempt = 0; attempt < 4; attempt++) await session.reconcile()
        const accepted = cloud.store.reconstructDevicePage(owner, doc, page)
        const items = [...RmDocument.parse(accepted.bytes).tree().walk()].map(([, item]) => item.kind)
        expect(items.filter(kind => kind === 'line' || kind === 'image')).toEqual([])
        expect(cloud.store.latestSnapshotSeq(owner, doc, page)).toBe(0)
        expect(cloud.store.getAsset(owner, doc, page, filename)).toBeNull()
        expect(held).toEqual([assetUuid])
    } finally {
        session?.dispose()
        transport.close()
        cloud.stop()
        if (previousDevAuth === undefined) delete process.env.CLOUD_DEV_USER
        else process.env.CLOUD_DEV_USER = previousDevAuth
    }
})

test.each(['asset upload', 'reopened snapshot retry'] as const)(
    'photo %s verifies the actual outgoing bearer', async step => {
        const previousDevAuth = process.env.CLOUD_DEV_USER
        process.env.CLOUD_DEV_USER = '1'
        const cloud = startCloud({ port: 0 })
        const baseUrl = `http://127.0.0.1:${cloud.port}`
        const owner = 'saved-photo-owner', peer = 'wrong-photo-owner'
        const doc = crypto.randomUUID(), page = crypto.randomUUID(), authorUuid = crypto.randomUUID()
        const assetUuid = crypto.randomUUID(), filename = `${assetUuid}.png`
        const original = Uint8Array.of(1, 2, 3)
        const prefix = `image-publication-v1/dev:${owner}/${doc}/${page}/`
        const storage = new MemoryStorage()
        const strict = Object.assign(storage, {
            setStrict: storage.set.bind(storage), setPairStrict: storage.setPair.bind(storage),
        })
        let wrongBearer = false, pauseReceipt = step === 'reopened snapshot retry'
        let allowOwner = false, rejectedBearer = 0
        const transport = new HttpTransport({
            baseUrl,
            getAuthToken: () => `dev:${wrongBearer ? peer : owner}`,
            scopeForBearer: bearer => bearer,
        })
        transport.subscribe = () => () => {}
        const putAsset = transport.putPlacementAsset.bind(transport)
        const putReceipt = transport.putImageSnapshot.bind(transport)
        transport.putPlacementAsset = async (...args) => {
            wrongBearer = step === 'asset upload' && !allowOwner
            try { return await putAsset(...args) }
            finally { wrongBearer = false }
        }
        transport.putImageSnapshot = async (...args) => {
            if (pauseReceipt) throw new EngineFailure({ _tag: 'DeviceUnreachable', cause: 'reopen before receipt' })
            wrongBearer = step === 'reopened snapshot retry' && !allowOwner
            try { return await putReceipt(...args) }
            finally { wrongBearer = false }
        }
        const open = () => OfflineSession.open(strict, transport, doc, page, {
            clientId: 'scoped-photo', authorUuid, retryIntervalMs: 100_000,
            imagePublicationScope: () => `dev:${owner}`,
            imagePublicationBearerAllowed: bearer => {
                if (bearer === `dev:${peer}`) rejectedBearer++
                return bearer === `dev:${owner}`
            },
            eraseEvidenceScope: () => `dev:${owner}`,
            onPatch() {},
        })
        let session: OfflineSession | undefined
        try {
            for (const user of [owner, peer]) cloud.store.putDocuments(user, JSON.stringify({
                documents: [{ id: doc, name: 'Notebook', parent: '', type: 'notebook', pages: [{ id: page }] }],
            }))
            const snapshot = await fetch(`${baseUrl}/api/documents/${doc}/pages/${page}/snapshot`, {
                headers: { authorization: `Bearer dev:${owner}` },
            })
            expect(snapshot.status).toBe(204)
            const authority = snapshot.headers.get('x-weft-snapshot-authority')!
            expect(authority).toBeTruthy()
            session = await open()
            await session.reconcile()
            await session.stageImagePlacement({
                type: 'insert-image', assetUuid, filename,
                vertices: [0, 0, 0, 0, 40, 0, 1, 0, 40, 40, 1, 1, 0, 40, 0, 1],
                placementAuthority: authority, placementAssetHash: new Bun.CryptoHasher('sha256').update(original).digest('hex'),
            }, original)
            await session.reconcile()
            if (step === 'reopened snapshot retry') {
                const [key] = await storage.keys(prefix)
                expect((await storage.get(key!))?.[0]).toBe(1)
                // A wrong bearer must still refuse even if that account's
                // page and exact staged asset would allow the guarded write.
                cloud.store.putAsset(peer, doc, page, filename, original)
                session.dispose()
                pauseReceipt = false
                session = await open()
                await session.reconcile()
            } else {
                expect(cloud.store.getAsset(peer, doc, page, filename)).toBeNull()
            }
            expect(rejectedBearer).toBeGreaterThan(0)
            expect(cloud.store.latestSnapshotSeq(peer, doc, page)).toBe(0)
            expect(cloud.store.latestSnapshotSeq(owner, doc, page)).toBe(0)
            expect(await storage.keys(prefix)).toHaveLength(1)

            allowOwner = true
            for (let attempt = 0; attempt < 4; attempt++) await session.reconcile()
            const native = RmDocument.parse(cloud.store.reconstructDevicePage(owner, doc, page).bytes)
            expect([...native.tree().walk()].filter(([, item]) => item.kind === 'image')).toHaveLength(1)
            expect(cloud.store.latestSnapshotSeq(peer, doc, page)).toBe(0)
            expect(await storage.keys(prefix)).toHaveLength(0)
        } finally {
            session?.dispose()
            transport.close()
            cloud.stop()
            if (previousDevAuth === undefined) delete process.env.CLOUD_DEV_USER
            else process.env.CLOUD_DEV_USER = previousDevAuth
        }
    },
)

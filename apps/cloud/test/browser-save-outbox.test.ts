import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crdtId, linearizeRootText, Pen, PenColor, RmDocument } from '@weft/rm-format'
import { diffToOps, encodeOp, encodeSnapshot, EngineFailure, HttpTransport, MemoryStorage, OfflineSession, type ImageIntent, type LocalOp, type StorageEntry } from '@weft/sync-engine'
import { encodeSnapshotBatch, SNAPSHOT_BATCH_CONTENT_TYPE } from '../../../packages/sync-engine/src/snapshot'
import { polylineToPoints } from '@weft/rm-ink/pure'
import { startCloud } from '../src/server'

const DOC = 'save-doc'
const PAGE = 'save-page'
const USER = 'save-tester'
const AUTHOR = 'aaaaaaaa-0000-4000-a000-000000000001'
const PEER = 'bbbbbbbb-0000-4000-a000-000000000002'
const text = 'Saved before departure'

function visible(session: OfflineSession) {
    const root = session.document.tree().rootText
    return root ? linearizeRootText(root).flatMap(paragraph => paragraph.spans.map(span => span.text)).join('') : ''
}

test('a fresh exact snapshot cannot cover an unknown operation that arrived after preparation', async () => {
    const oldDevAuth = process.env.CLOUD_DEV_USER
    process.env.CLOUD_DEV_USER = '1'
    const epoch = crypto.randomUUID()
    const relay = startCloud({ port: 0, db: ':memory:', guardedSaveEpoch: epoch })
    const endpoint = `http://127.0.0.1:${relay.port}/api/documents/${DOC}/pages/${PAGE}/snapshot-batch`
    const native = RmDocument.empty(AUTHOR)
    const packet = (deltas: Uint8Array[] = []) => Buffer.from(encodeSnapshotBatch({
        snapshot: encodeSnapshot(native.serialize(), { shapes: [] }), deltas, author: AUTHOR,
    }))
    const send = (id: string, base: number, body: Buffer) => fetch(endpoint, {
        method: 'POST',
        headers: {
            authorization: `Bearer dev:${USER}`,
            connection: 'close',
            'content-type': SNAPSHOT_BATCH_CONTENT_TYPE,
            'x-weft-save-epoch': epoch,
            'x-snapshot-publication-id': id,
            'x-snapshot-base-seq': String(base),
        },
        body,
    })
    try {
        const initial = relay.store.putSnapshot(USER, DOC, PAGE, encodeSnapshot(native.serialize(), { shapes: [] }))
        const acceptedId = crypto.randomUUID()
        const acceptedBytes = packet()
        const accepted = await send(acceptedId, initial, acceptedBytes)
        expect(accepted.status).toBe(200)
        const saved = await accepted.json() as { seq: number; merged: boolean }
        const editId = crypto.randomUUID()
        native.createLayer('Pending layer', { authorUuid: AUTHOR })
        const prepared = packet([encodeOp({ op: 'tombstone', id: { author: AUTHOR, clock: 42 } })])

        const opaque = new TextEncoder().encode(JSON.stringify({ op: 'future-stroke-change', revision: 2 }))
        const { lastSeq } = relay.store.appendOps(USER, DOC, PAGE, [opaque], PEER)
        const checkpoint = relay.store.latestSnapshot(USER, DOC, PAGE)
        const changes = relay.store.changesSince(USER, 0)
        const rejected = await send(editId, saved.seq, prepared)
        expect(rejected.status).toBe(422)
        expect(await rejected.json()).toEqual({ error: 'unresolved-checkpoint-fold' })
        expect(relay.store.latestSnapshot(USER, DOC, PAGE)).toEqual(checkpoint)
        expect(relay.store.latestOpSeq(USER, DOC, PAGE)).toBe(lastSeq)
        expect(relay.store.opsSince(USER, DOC, PAGE, 0).map(row => row.op)).toEqual([opaque])
        expect(relay.store.changesSince(USER, 0)).toEqual(changes)

        const retry = await send(acceptedId, initial, acceptedBytes)
        expect(retry.status).toBe(200)
        expect(await retry.json()).toEqual(saved)
        expect(relay.store.latestSnapshot(USER, DOC, PAGE)).toEqual(checkpoint)
    } finally {
        relay.stop()
        if (oldDevAuth === undefined) delete process.env.CLOUD_DEV_USER
        else process.env.CLOUD_DEV_USER = oldDevAuth
    }
})

test('a browser retires an accepted native snapshot after the relay pauses new guarded saves', async () => {
    const oldDevAuth = process.env.CLOUD_DEV_USER
    process.env.CLOUD_DEV_USER = '1'
    const dir = mkdtempSync(join(tmpdir(), 'weft-paused-snapshot-'))
    const db = join(dir, 'relay.sqlite')
    const epoch = crypto.randomUUID()
    let relay = startCloud({ port: 0, db, guardedSaveEpoch: epoch })
    const port = relay.port
    const baseUrl = `http://127.0.0.1:${port}`
    const pageUrl = `${baseUrl}/api/documents/${DOC}/pages/${PAGE}`
    const pendingKey = `page/${DOC}/${PAGE}/pending/${AUTHOR}`
    const storage = new MemoryStorage()
    const transport = () => {
        const source = new HttpTransport({ baseUrl, getAuthToken: () => `dev:${USER}` })
        source.subscribe = () => () => {}
        return source
    }
    let source = transport()
    let editor: OfflineSession | undefined
    const open = () => OfflineSession.open(storage, source, DOC, PAGE, {
        authorUuid: AUTHOR, clientId: AUTHOR, guardedSaves: true, onPatch() {}, retryIntervalMs: 100_000,
    })
    const authorization = `Bearer dev:${USER}`
    try {
        relay.store.putSnapshot(USER, DOC, PAGE, encodeSnapshot(RmDocument.empty(AUTHOR).serialize(), { shapes: [] }))
        const send = source.publishBrowserSave.bind(source)
        const attempts: Parameters<HttpTransport['publishBrowserSave']>[2][] = []
        source.publishBrowserSave = async (...args) => {
            const receipt = await send(...args)
            attempts.push(args[2])
            expect(receipt.kind).toBe('snapshot')
            throw new Error('Accepted snapshot reply lost')
        }
        editor = await open()
        await editor.reconcile()
        await editor.apply([{ type: 'edit-root-text', create: {}, inserts: [{ afterKey: null, text }] }])
        await editor.reconcile()
        const first = attempts[0]!
        expect(first).toBeDefined()
        expect(await storage.get(pendingKey)).not.toBeNull()
        const revision = relay.store.reconstructDevicePage(USER, DOC, PAGE)
        const changes = relay.store.changesSince(USER, 0)

        editor.dispose()
        editor = undefined
        source.close()
        relay.stop()
        relay = startCloud({ port, db, guardedSaveEpoch: '' })
        source = transport()
        const health = await fetch(baseUrl + '/api/health')
        expect(await health.json()).not.toHaveProperty('guardedSaveEpoch')
        const snapshot = await fetch(pageUrl + '/snapshot', { headers: { authorization } })
        expect(snapshot.headers.get('x-weft-guarded-save')).toBeNull()
        const pausedAuthority = snapshot.headers.get('x-weft-snapshot-authority')!
        expect(pausedAuthority).not.toBe(epoch)
        await snapshot.arrayBuffer()

        expect(await source.publishBrowserSave(DOC, PAGE, first)).toMatchObject({
            kind: 'snapshot', authority: pausedAuthority,
        })
        const frozen = Buffer.from(first.payload, 'base64')
        const changed = Buffer.concat([frozen, Buffer.from(' ')])
        const rawRequest = (headers: Record<string, string>, body = frozen) => fetch(pageUrl + '/snapshot-batch', {
            method: 'POST',
            headers: {
                authorization, 'content-type': SNAPSHOT_BATCH_CONTENT_TYPE, 'x-weft-save-epoch': epoch,
                'x-snapshot-base-seq': String(first.baseSeq), 'x-snapshot-publication-id': first.id, ...headers,
            },
            body,
        })
        expect((await rawRequest({}, changed)).status).toBe(404)
        expect((await rawRequest({ authorization: 'Bearer dev:unrelated' })).status).toBe(404)
        expect((await rawRequest({ authorization: '' })).status).toBe(401)
        expect((await rawRequest({
            'x-weft-save-epoch': pausedAuthority, 'x-snapshot-publication-id': crypto.randomUUID(),
            'x-snapshot-base-seq': String(relay.store.latestSnapshotSeq(USER, DOC, PAGE)),
        })).status).toBe(404)

        const reopen = source.publishBrowserSave.bind(source)
        const resumed: typeof attempts = []
        source.publishBrowserSave = (...args) => {
            resumed.push(args[2])
            return reopen(...args)
        }
        const read = source.getSnapshot.bind(source)
        source.getSnapshot = (doc, page, since, observe) => read(doc, page, since, (_authority, scope, guarded) => {
            observe?.(epoch, scope, guarded)
        })
        storage.setStrict = async () => { throw new Error('New exact save storage is unavailable') }
        editor = await open()
        await editor.reconcile()
        const mismatchedAttempts = resumed.length
        expect(mismatchedAttempts).toBeGreaterThan(0)
        expect(resumed).toEqual(Array(mismatchedAttempts).fill(first))
        expect(await storage.get(pendingKey)).not.toBeNull()
        expect(editor.pendingCount).toBe(1)
        source.getSnapshot = read
        await editor.reconcile()
        expect(resumed).toEqual(Array(mismatchedAttempts + 1).fill(first))
        expect(await storage.get(pendingKey)).toBeNull()
        expect(editor.pendingCount).toBe(0)
        expect(visible(editor)).toBe(text)
        expect(relay.store.reconstructDevicePage(USER, DOC, PAGE)).toEqual(revision)
        expect(relay.store.changesSince(USER, 0)).toEqual(changes)

        const legacy = RmDocument.parse(revision.bytes)
        legacy.createLayer('Legacy writer while paused', { authorUuid: AUTHOR })
        expect(await source.putSnapshot(DOC, PAGE, encodeSnapshot(legacy.serialize(), { shapes: [] })))
            .toMatchObject({ seq: expect.any(Number) })
        const later = relay.store.reconstructDevicePage(USER, DOC, PAGE)
        const ordinaryLayer = expect.objectContaining({
            type: 'treeNode', label: expect.objectContaining({ value: 'Legacy writer while paused' }),
        })
        expect(RmDocument.parse(later.bytes).blocks).toContainEqual(ordinaryLayer)
        await editor.reconcile()
        expect(editor.document.blocks).toContainEqual(ordinaryLayer)
        expect(editor.pendingCount).toBe(0)

        const startedTail = Promise.withResolvers<void>()
        const resumeTail = Promise.withResolvers<void>()
        const readTail = source.opsSince.bind(source)
        source.opsSince = async (...args) => {
            startedTail.resolve()
            await resumeTail.promise
            return readTail(...args)
        }
        const refreshing = editor.reconcile()
        try {
            await startedTail.promise
            // A clean read can start before a new local edit reaches the queue.
            await editor.apply([{ type: 'create-layer', label: 'Held while paused' }])
        } finally {
            resumeTail.resolve()
            source.opsSince = readTail
        }
        await refreshing
        await editor.reconcile()
        expect(resumed).toHaveLength(mismatchedAttempts + 1)
        expect(editor.pendingCount).toBe(1)
        const held = await storage.get(pendingKey)
        expect(held).not.toBeNull()
        expect(JSON.parse(new TextDecoder().decode(held!))).not.toHaveProperty('publication')
        expect(relay.store.reconstructDevicePage(USER, DOC, PAGE)).toEqual(later)
    } finally {
        editor?.dispose()
        source.close()
        relay.stop()
        rmSync(dir, { recursive: true, force: true })
        if (oldDevAuth === undefined) delete process.env.CLOUD_DEV_USER
        else process.env.CLOUD_DEV_USER = oldDevAuth
    }
})

test.each(['lost general receipt', 'general edit staged while a photo upload was waiting'] as const)(
    'general and photo publications retain independent receipts (%s)', async fault => {
        const oldDevAuth = process.env.CLOUD_DEV_USER
        process.env.CLOUD_DEV_USER = '1'
        const epoch = '01234567-89ab-4cde-8f01-234567890abc'
        const relay = startCloud({ port: 0, db: ':memory:', guardedSaveEpoch: epoch })
        const baseUrl = `http://127.0.0.1:${relay.port}`
        const transport = new HttpTransport({ baseUrl, getAuthToken: () => `dev:${USER}` })
        transport.subscribe = () => () => {}
        const generalDb = new MemoryStorage()
        class PhotoDisk extends MemoryStorage {
            setStrict(key: string, bytes: Uint8Array) { return this.set(key, bytes) }
            setPairStrict(first: StorageEntry, second: StorageEntry) { return this.setPair(first, second) }
        }
        const photos = new PhotoDisk()
        const photo = new Uint8Array([1, 2, 3, 4])
        const assetUuid = crypto.randomUUID()
        const intent: ImageIntent = {
            type: 'insert-image', assetUuid, filename: `${assetUuid}.png`,
            placementAuthority: epoch,
            placementAssetHash: new Bun.CryptoHasher('sha256').update(photo).digest('hex'),
            vertices: [0, 0, 0, 0, 40, 0, 1, 0, 40, 40, 1, 1, 0, 40, 0, 1],
        }
        const options = {
            authorUuid: AUTHOR, clientId: AUTHOR, guardedSaves: true,
            imageStorage: photos, imagePublicationScope: () => 'verified-image-account-and-origin',
            onPatch() {}, retryIntervalMs: 100_000,
        }
        const pendingPath = `page/${DOC}/${PAGE}/pending/`
        const requests: { kind: 'general' | 'asset' | 'photo'; id?: string; bytes?: string }[] = []
        const publishGeneral = transport.publishBrowserSave.bind(transport)
        const putAsset = transport.putPlacementAsset.bind(transport)
        const publishPhoto = transport.putImageSnapshot.bind(transport)
        const assetEntered = Promise.withResolvers<void>()
        const releaseAsset = Promise.withResolvers<void>()
        let lostGeneral = fault === 'lost general receipt'
        let pauseAsset = fault !== 'lost general receipt'
        let losePhoto = true
        transport.publishBrowserSave = async (...args) => {
            const receipt = await publishGeneral(...args)
            requests.push({ kind: 'general', id: args[2].id, bytes: args[2].payload })
            if (lostGeneral) throw new Error('General receipt was lost after acceptance')
            return receipt
        }
        transport.putPlacementAsset = async (...args) => {
            if (pauseAsset) {
                pauseAsset = false
                assetEntered.resolve()
                await releaseAsset.promise
            }
            await putAsset(...args)
            requests.push({ kind: 'asset' })
        }
        transport.putImageSnapshot = async (...args) => {
            expect(await generalDb.keys(pendingPath)).toEqual([])
            const receipt = await publishPhoto(...args)
            requests.push({ kind: 'photo', id: args[3].id, bytes: Buffer.from(args[2]).toString('base64') })
            if (losePhoto) {
                losePhoto = false
                throw new Error('Photo receipt was lost after acceptance')
            }
            return receipt
        }
        let editor: OfflineSession | undefined
        try {
            const token = relay.store.mintDeviceToken(USER, 'loopback tablet')
            const catalogue = await fetch(`${baseUrl}/api/documents`, {
                method: 'PUT',
                headers: { connection: 'close', 'x-device-token': token, 'content-type': 'application/json' },
                body: JSON.stringify({ documents: [{ id: DOC, name: 'Overlap test', parent: '', type: 'notebook', pages: [{ id: PAGE }] }] }),
            })
            expect(catalogue.status).toBe(200)
            await catalogue.json()
            relay.store.putSnapshot(USER, DOC, PAGE, encodeSnapshot(RmDocument.empty(AUTHOR).serialize(), { shapes: [] }))
            editor = await OfflineSession.open(generalDb, transport, DOC, PAGE, options)
            await editor.reconcile()
            expect(editor.imagePlacementAuthority).toBe(epoch)
            const stageText = () => editor!.apply([{ type: 'edit-root-text', create: {}, inserts: [{ afterKey: null, text }] }])
            if (lostGeneral) {
                await stageText()
                await editor.stageImagePlacement(intent, photo)
                await editor.reconcile()
                expect(requests.length).toBeGreaterThan(0)
                expect(requests.every(request => request.kind === 'general')).toBeTrue()
                expect(await generalDb.keys(pendingPath)).toHaveLength(1)
                expect(await generalDb.keys('image-publication-v1/')).toEqual([])
                expect(await photos.keys('image-publication-v1/')).toHaveLength(1)
                await editor.disposeAndDrainLocalWrites()
                lostGeneral = false
                editor = await OfflineSession.open(generalDb, transport, DOC, PAGE, options)
            } else {
                await editor.stageImagePlacement(intent, photo)
                await assetEntered.promise
                await stageText()
                releaseAsset.resolve()
            }
            for (let i = 0; i < 5; i++) await editor.reconcile()
            const general = requests.filter(request => request.kind === 'general')
            const placements = requests.filter(request => request.kind === 'photo')
            if (fault === 'lost general receipt') expect(general.length).toBeGreaterThanOrEqual(2)
            else expect(general).toHaveLength(1)
            expect(general.every(request => request.id === general[0]!.id && request.bytes === general[0]!.bytes)).toBeTrue()
            expect(requests.map(request => request.kind)).toEqual([...general.map(() => 'general'), 'asset', 'photo', 'photo'])
            expect(placements[0]?.id).toBe(assetUuid)
            expect(placements[0]?.id).not.toBe(general[0]?.id)
            expect(placements[0]?.bytes).toBe(placements[1]?.bytes)
            expect(await photos.keys('image-publication-v1/')).toEqual([])
            expect(await photos.keys('image-photo-v1/')).toEqual([])
            expect(await generalDb.keys(pendingPath)).toEqual([])
            expect(editor.pendingCount).toBe(0)
            expect(visible(editor)).toBe(text)
            const native = RmDocument.parse(relay.store.reconstructDevicePage(USER, DOC, PAGE).bytes)
            expect(native.blocks.filter(block => block.type === 'sceneImageItem' && !block.deletedLength)).toHaveLength(1)
            expect(linearizeRootText(native.tree().rootText!).flatMap(paragraph => paragraph.spans.map(span => span.text)).join('')).toBe(text)
        } finally {
            releaseAsset.resolve()
            await editor?.disposeAndDrainLocalWrites()
            transport.close()
            relay.stop()
            if (oldDevAuth === undefined) delete process.env.CLOUD_DEV_USER
            else process.env.CLOUD_DEV_USER = oldDevAuth
        }
    },
)

test.each(['reject', 'accepted-response-lost', 'local-commit-rejected', 'accepted-op-response-lost'] as const)(
    'guarded save retries the same publication through a reopened author (%s)', async (failure) => {
        process.env.CLOUD_DEV_USER = '1'
        const server = startCloud({ port: 0, db: ':memory:', guardedSaveEpoch: '01234567-89ab-4cde-8f01-234567890abc' })
        const key = [USER, DOC, PAGE] as const
        const blank = RmDocument.empty(AUTHOR).serialize()
        server.store.putSnapshot(...key, encodeSnapshot(blank, { shapes: [] }))
        const transport = new HttpTransport({
            baseUrl: `http://localhost:${server.port}`,
            getAuthToken: () => `dev:${USER}`,
        })
        transport.subscribe = () => () => {}
        const attempts: Parameters<HttpTransport['publishBrowserSave']>[2][] = []
        const publish = transport.publishBrowserSave.bind(transport)
        const opsOnly = failure === 'accepted-op-response-lost'
        const expectedText = opsOnly ? '' : text
        let inject = true
        transport.publishBrowserSave = async (doc, page, staged) => {
            attempts.push(staged)
            if (inject && failure === 'reject') throw new Error('upload blocked')
            const receipt = await publish(doc, page, staged)
            if (inject && (failure === 'accepted-response-lost' || opsOnly)) throw new Error('response lost')
            return receipt
        }
        class Disk extends MemoryStorage {
            override async commitSave(...args: Parameters<MemoryStorage['commitSave']>) {
                if (args[0].queue && inject && failure === 'local-commit-rejected') throw new Error('transaction aborted')
                return super.commitSave(...args)
            }
        }
        const storage = new Disk()
        const sessions: OfflineSession[] = []
        const open = async (disk: MemoryStorage, author: string, adopt = false) => {
            const session = await OfflineSession.open(disk, transport, DOC, PAGE, {
                authorUuid: author, clientId: author, guardedSaves: true,
                ...(adopt ? { adoptOrphanAuthor: async (_id, run) => { await run(); return true } } : {}),
                onPatch: () => {}, retryIntervalMs: 100_000,
            })
            sessions.push(session)
            await session.reconcile()
            return session
        }
        try {
            const first = await open(storage, AUTHOR)
            await first.apply([
                ...(opsOnly ? [] : [{ type: 'edit-root-text' as const, create: {}, inserts: [{ afterKey: null, text }] }]),
                {
                    type: 'upsert-shape',
                    shape: {
                        shapeId: 'shape:alongside', kind: 'draw-native', props: {}, x: 0, y: 0, rotation: 0,
                        version: { ts: 1, actor: AUTHOR }, renderRevision: 'alongside',
                    },
                    parts: [],
                },
            ])
            await first.reconcile()
            expect(first.pendingCount).toBe(opsOnly ? 1 : 2)
            expect(attempts.length).toBeGreaterThan(0)
            expect(attempts[0]?.kind).toBe(opsOnly ? 'ops' : 'snapshot')
            const before = server.store.latestOpSeq(...key)
            await first.disposeAndDrainLocalWrites()

            inject = false
            const recovered = await open(storage, PEER, true)
            expect(recovered.pendingCount).toBe(0)
            expect(visible(recovered)).toBe(expectedText)
            expect(attempts.every(staged => staged.id === attempts[0]?.id && staged.payload === attempts[0]?.payload)).toBe(true)
            expect(await storage.keys(`page/${DOC}/${PAGE}/pending/`)).toEqual([])
            expect(server.store.opsSince(...key, 0)).toHaveLength(1)
            if (failure !== 'reject') expect(server.store.latestOpSeq(...key)).toBe(before)
            const fresh = await open(new MemoryStorage(), AUTHOR)
            expect(visible(fresh)).toBe(expectedText)
            expect(fresh.currentOverlay.shapes.map(shape => shape.shapeId)).toEqual(['shape:alongside'])
        } finally {
            for (const session of sessions) await session.disposeAndDrainLocalWrites()
            server.stop()
        }
    },
)

test('a confirmed stale receipt only rebuilds a save after pulling the new head', async () => {
    process.env.CLOUD_DEV_USER = '1'
    const server = startCloud({ port: 0, db: ':memory:', guardedSaveEpoch: '01234567-89ab-4cde-8f01-234567890abc' })
    const key = [USER, DOC, PAGE] as const
    const blank = RmDocument.empty(AUTHOR).serialize()
    server.store.putSnapshot(...key, encodeSnapshot(blank, { shapes: [] }))
    const transport = new HttpTransport({
        baseUrl: `http://localhost:${server.port}`,
        getAuthToken: () => `dev:${USER}`,
    })
    transport.subscribe = () => () => {}
    const publish = transport.publishBrowserSave.bind(transport)
    const attempts: Parameters<HttpTransport['publishBrowserSave']>[2][] = []
    transport.publishBrowserSave = async (doc, page, save) => {
        if (attempts.length === 0) {
            const peer = RmDocument.parse(blank)
            peer.createLayer('Concurrent tablet layer', { authorUuid: PEER })
            server.store.putSnapshot(...key, encodeSnapshot(peer.serialize(), { shapes: [] }))
        }
        attempts.push(save)
        return publish(doc, page, save)
    }
    const session = await OfflineSession.open(new MemoryStorage(), transport, DOC, PAGE, {
        authorUuid: AUTHOR, clientId: AUTHOR, guardedSaves: true, onPatch: () => {}, retryIntervalMs: 100_000,
    })
    try {
        await session.reconcile()
        await session.apply([{ type: 'edit-root-text', create: {}, inserts: [{ afterKey: null, text }] }])
        for (let i = 0; i < 3; i++) await session.reconcile()
        expect(session.pendingCount).toBe(0)
        expect(attempts).toHaveLength(2)
        expect(attempts[1]!.id).not.toBe(attempts[0]!.id)
        expect(attempts[1]!.baseSeq).toBeGreaterThan(attempts[0]!.baseSeq)
        expect(visible(session)).toBe(text)
        expect(JSON.stringify(session.document.blocks)).toContain('Concurrent tablet layer')
    } finally {
        await session.disposeAndDrainLocalWrites()
        server.stop()
    }
})

test.each(['rejection', 'malformed receipt', 'unrelated receipt', 'mismatched receipt ID'] as const)(
    'the actual snapshot HTTP boundary preserves an unconfirmed draft across reopen (%s)', async (fault) => {
        process.env.CLOUD_DEV_USER = '1'
        const server = startCloud({ port: 0, db: ':memory:', guardedSaveEpoch: '01234567-89ab-4cde-8f01-234567890abc' })
        const key = [USER, DOC, PAGE] as const
        const initial = server.store.putSnapshot(...key, encodeSnapshot(RmDocument.empty(AUTHOR).serialize(), { shapes: [] }))
        const requests: { id: string | null; bytes: Uint8Array }[] = []
        let inject = true
        const proxy = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
            const url = new URL(request.url)
            if (url.pathname === '/ws') return new Response(null, { status: 404 })
            const publish = request.method === 'POST' && url.pathname.endsWith('/snapshot-batch')
            const bytes = request.body ? new Uint8Array(await request.arrayBuffer()) : undefined
            if (publish && bytes) requests.push({ id: request.headers.get('x-snapshot-publication-id'), bytes })
            if (publish && inject && fault === 'rejection') {
                return Response.json({ error: 'injected storage rejection' }, { status: 507 })
            }
            if (publish && inject && fault === 'unrelated receipt') {
                return Response.json({ seq: initial, merged: false })
            }
            const headers = new Headers(request.headers)
            headers.set('accept-encoding', 'identity')
            const result = await fetch(`http://127.0.0.1:${server.port}${url.pathname}${url.search}`, {
                method: request.method, headers, ...(bytes && { body: bytes }),
            })
            if (publish && inject && fault === 'malformed receipt') {
                expect(result.status).toBe(200)
                return Response.json({ seq: 'invalid', merged: false }, { headers: result.headers })
            }
            if (publish && inject && fault === 'mismatched receipt ID') {
                expect(result.status).toBe(200)
                const wrongHeaders = new Headers(result.headers)
                wrongHeaders.set('x-snapshot-publication-id', crypto.randomUUID())
                return new Response(result.body, { headers: wrongHeaders })
            }
            return result
        } })
        const transport = new HttpTransport({ baseUrl: `http://127.0.0.1:${proxy.port}`, getAuthToken: () => `dev:${USER}` })
        transport.subscribe = () => () => {}
        const options = { authorUuid: AUTHOR, clientId: AUTHOR, guardedSaves: true, onPatch() {}, retryIntervalMs: 100_000 }
        const storage = new MemoryStorage()
        let writer: OfflineSession | undefined
        let peer: OfflineSession | undefined
        try {
            writer = await OfflineSession.open(storage, transport, DOC, PAGE, options)
            await writer.reconcile()
            await writer.apply([{ type: 'edit-root-text', create: {}, inserts: [{ afterKey: null, text }] }])
            await writer.reconcile()
            expect(writer.pendingCount).toBe(1)
            const beforeResume = server.store.latestSnapshotSeq(...key)
            const alreadyCommitted = fault === 'malformed receipt' || fault === 'mismatched receipt ID'
            expect(beforeResume > initial).toBe(alreadyCommitted)
            await writer.disposeAndDrainLocalWrites()

            inject = false
            writer = await OfflineSession.open(storage, transport, DOC, PAGE, options)
            await writer.reconcile()
            expect(writer.pendingCount).toBe(0)
            expect(requests.length).toBeGreaterThan(1)
            expect(requests[0]?.id).toBeTruthy()
            for (const attempt of requests) expect(attempt).toEqual(requests[0]!)
            const final = server.store.latestSnapshotSeq(...key)
            expect(final).toBe(alreadyCommitted ? beforeResume : initial + 1)
            peer = await OfflineSession.open(new MemoryStorage(), transport, DOC, PAGE, { ...options, authorUuid: PEER })
            await peer.reconcile()
            expect(visible(peer)).toBe(text)
        } finally {
            await writer?.disposeAndDrainLocalWrites()
            await peer?.disposeAndDrainLocalWrites()
            transport.close()
            proxy.stop(true)
            server.stop()
        }
    },
)

function forwardTo(port: number, request: Request, body?: string | ArrayBuffer): Promise<Response> {
    const url = new URL(request.url)
    const headers = new Headers(request.headers)
    headers.set('accept-encoding', 'identity')
    headers.set('connection', 'close')
    return fetch(`http://127.0.0.1:${port}${url.pathname}${url.search}`, {
        method: request.method, headers, ...(body !== undefined && { body }),
    })
}

const saveOptions = { authorUuid: AUTHOR, clientId: AUTHOR, guardedSaves: true, onPatch() {}, retryIntervalMs: 100_000 }

function storedPublication(storage: MemoryStorage) {
    return storage.get(`page/${DOC}/${PAGE}/pending/${AUTHOR}`).then(bytes => bytes &&
        JSON.parse(new TextDecoder().decode(bytes)).publication)
}

test.each(['original tab', 'closed tab', 'closed tab with ordinary work', 'closed tab during a pull'])('reopening %s in ordinary mode preserves an unstaged guarded draft', async (openMode) => {
    const previous = process.env.CLOUD_DEV_USER
    process.env.CLOUD_DEV_USER = '1'
    const authority = crypto.randomUUID()
    const relay = startCloud({ port: 0, db: ':memory:', guardedSaveEpoch: authority })
    const source = new HttpTransport({ baseUrl: `http://127.0.0.1:${relay.port}`, getAuthToken: () => `dev:${USER}` })
    source.subscribe = () => () => {}
    const readSnapshot = source.getSnapshot.bind(source)
    const storage = new MemoryStorage()
    const key = [USER, DOC, PAGE] as const
    const pendingKey = (author: string) => `page/${DOC}/${PAGE}/pending/${author}`
    const authorUuid = openMode === 'original tab' ? AUTHOR : PEER
    const mixed = openMode === 'closed tab with ordinary work'
    const promote = openMode === 'closed tab during a pull'
    const readStarted = Promise.withResolvers<void>()
    const releaseRead = Promise.withResolvers<void>()
    const guardedLayer = 'Layer saved for guarded publication'
    const ordinaryLayer = 'Ordinary layer'
    const layers = () => RmDocument.parse(relay.store.reconstructDevicePage(...key).bytes).layers().map(layer => layer.label)
    let status: string | undefined
    const resume = { ...saveOptions, authorUuid, adoptOrphanAuthor: async (_author: string, adopt: () => Promise<void>) => {
        await adopt()
        return true
    } }
    let editor: OfflineSession | undefined
    try {
        const before = relay.store.putSnapshot(...key, encodeSnapshot(RmDocument.empty(AUTHOR).serialize(), { shapes: [] }))
        editor = await OfflineSession.open(storage, source, DOC, PAGE, saveOptions)
        await editor.reconcile()
        source.getSnapshot = async () => { throw new EngineFailure({ _tag: 'DeviceUnreachable', cause: 'Before preparing save' }) }
        await editor.apply([{ type: 'create-layer', label: guardedLayer }])
        await editor.reconcile()
        const draft = (await storage.get(pendingKey(AUTHOR)))!
        expect(JSON.parse(new TextDecoder().decode(draft))).toEqual({
            version: 1, authority, ops: [{ type: 'create-layer', label: guardedLayer }],
        })
        expect(relay.store.latestSnapshotSeq(...key)).toBe(before)
        await editor.disposeAndDrainLocalWrites()

        if (mixed) await storage.set(pendingKey(PEER), new TextEncoder().encode(JSON.stringify([
            { type: 'create-layer', label: ordinaryLayer },
        ])))
        source.getSnapshot = promote ? async (...args) => {
            readStarted.resolve()
            await releaseRead.promise
            return readSnapshot(...args)
        } : readSnapshot
        editor = await OfflineSession.open(storage, source, DOC, PAGE, {
            ...resume, guardedSaves: false, cachePrimary: !promote, onStatus: state => { status = state.state },
        })
        if (promote) {
            await readStarted.promise
            await editor.promoteToCachePrimary()
            releaseRead.resolve()
        }
        await editor.reconcile()
        if (mixed) await editor.reconcile()
        expect(status).toBe('held')
        expect(layers()).not.toContain(guardedLayer)
        expect(layers().includes(ordinaryLayer)).toBe(mixed)
        expect(relay.store.latestSnapshotSeq(...key)).toBe(before + Number(mixed))
        expect(await storage.get(pendingKey(authorUuid))).toEqual(draft)
        await editor.disposeAndDrainLocalWrites()

        editor = await OfflineSession.open(storage, source, DOC, PAGE, resume)
        await editor.reconcile()
        expect(editor.pendingCount).toBe(0)
        expect(layers().filter(layer => layer === guardedLayer)).toHaveLength(1)
        expect(relay.store.latestSnapshotSeq(...key)).toBe(before + Number(mixed) + 1)
    } finally {
        releaseRead.resolve()
        await editor?.disposeAndDrainLocalWrites()
        source.close()
        relay.stop()
        if (previous === undefined) delete process.env.CLOUD_DEV_USER
        else process.env.CLOUD_DEV_USER = previous
    }
})

test.each([true, false])('an ordinary write can drain before resolving an adopted guarded request (accepted: %s)', async (accepted) => {
    const previous = process.env.CLOUD_DEV_USER
    process.env.CLOUD_DEV_USER = '1'
    const authority = crypto.randomUUID()
    const relay = startCloud({ port: 0, db: ':memory:', guardedSaveEpoch: authority })
    const source = new HttpTransport({ baseUrl: `http://127.0.0.1:${relay.port}`, getAuthToken: () => `dev:${USER}` })
    source.subscribe = () => () => {}
    const send = source.publishBrowserSave.bind(source)
    const storage = new MemoryStorage()
    const key = [USER, DOC, PAGE] as const
    const pendingKey = (author: string) => `page/${DOC}/${PAGE}/pending/${author}`
    const guardedLayer = 'Guarded layer with an unknown result'
    const ordinaryLayer = 'New ordinary layer'
    const ids: string[] = []
    let status: unknown
    let editor: OfflineSession | undefined
    try {
        const before = relay.store.putSnapshot(...key, encodeSnapshot(RmDocument.empty(AUTHOR).serialize(), { shapes: [] }))
        editor = await OfflineSession.open(storage, source, DOC, PAGE, saveOptions)
        await editor.reconcile()
        source.publishBrowserSave = async (...args) => {
            if (accepted) await send(...args)
            ids.push(args[2].id)
            throw new Error('Save result unavailable')
        }
        await editor.apply([{ type: 'create-layer', label: guardedLayer }])
        await editor.reconcile()
        expect(relay.store.latestSnapshotSeq(...key)).toBe(before + Number(accepted))
        expect(await storage.get(pendingKey(AUTHOR))).not.toBeNull()
        await editor.disposeAndDrainLocalWrites()
        const firstAttempts = ids.length

        await storage.set(pendingKey(PEER), new TextEncoder().encode(JSON.stringify([
            { type: 'create-layer', label: ordinaryLayer },
        ])))
        source.publishBrowserSave = (...args) => {
            ids.push(args[2].id)
            return send(...args)
        }
        const peerOptions = { ...saveOptions, authorUuid: PEER,
            adoptOrphanAuthor: async (_author, adopt) => { await adopt(); return true },
            imagePublicationScope: () => 'rollback-fixture-account',
        } satisfies Parameters<typeof OfflineSession.open>[4]
        editor = await OfflineSession.open(storage, source, DOC, PAGE, {
            ...peerOptions, guardedSaves: false, onStatus: update => { status = update },
        })
        await editor.reconcile()
        await editor.reconcile()
        expect(await storage.get(pendingKey(AUTHOR))).toBeNull()
        expect(ids.slice(firstAttempts)).toEqual([ids[0]!])
        expect(new Set(ids).size).toBe(1)
        if (!accepted) {
            expect({ pending: editor.pendingCount, status }).toEqual({ pending: 1, status: { state: 'held', ops: 1 } })
            const raw = (await storage.get(pendingKey(PEER)))!
            expect(JSON.parse(new TextDecoder().decode(raw))).toEqual({
                version: 1, authority, ops: [{ type: 'create-layer', label: guardedLayer }],
            })
            expect(relay.store.latestSnapshotSeq(...key)).toBe(before + 1)
            await editor.disposeAndDrainLocalWrites()
            editor = await OfflineSession.open(storage, source, DOC, PAGE, peerOptions)
            await editor.reconcile()
            expect(new Set(ids).size).toBe(2)
        } else {
            expect(status).toEqual({ state: 'synced' })
        }
        expect(editor.pendingCount).toBe(0)
        expect(await storage.get(pendingKey(PEER))).toBeNull()
        expect(relay.store.latestSnapshotSeq(...key)).toBe(before + 2)
        const layers = RmDocument.parse(relay.store.reconstructDevicePage(...key).bytes).layers().map(layer => layer.label)
        expect(layers.filter(layer => layer === guardedLayer)).toHaveLength(1)
        expect(layers.filter(layer => layer === ordinaryLayer)).toHaveLength(1)
    } finally {
        await editor?.disposeAndDrainLocalWrites()
        source.close()
        relay.stop()
        if (previous === undefined) delete process.env.CLOUD_DEV_USER
        else process.env.CLOUD_DEV_USER = previous
    }
})

test('an ordinary guarded pull cannot mix a snapshot and tail from different relays', async () => {
    const previous = process.env.CLOUD_DEV_USER
    process.env.CLOUD_DEV_USER = '1'
    const first = startCloud({ port: 0, db: ':memory:', guardedSaveEpoch: crypto.randomUUID() })
    const replacement = startCloud({ port: 0, db: ':memory:', guardedSaveEpoch: crypto.randomUUID() })
    const key = [USER, DOC, PAGE] as const
    const blank = RmDocument.empty(AUTHOR).serialize()
    const snapshot = encodeSnapshot(blank, { shapes: [] })
    const drawing = RmDocument.parse(blank)
    drawing.appendLine({
        kind: 'line', color: PenColor.BLACK, tool: Pen.BALLPOINT_1, thicknessScale: 1,
        startingLength: 0, timestamp: crdtId(0, 0), moveId: null,
        points: [{ x: 47, y: 12, width: 8, speed: 0, direction: 0, pressure: 127 }],
    }, { authorUuid: PEER })
    const operations = diffToOps(blank, drawing.serialize()).ops.map(encodeOp)
    const connect = (port: number) => new HttpTransport({
        baseUrl: `http://127.0.0.1:${port}`, getAuthToken: () => `dev:${USER}`,
    })
    const transport = connect(first.port)
    const other = connect(replacement.port)
    transport.subscribe = () => () => {}
    const readOwnTail = transport.opsSince.bind(transport)
    const storage = new MemoryStorage()
    let session: OfflineSession | undefined
    try {
        expect(first.store.putSnapshot(...key, snapshot)).toBe(replacement.store.putSnapshot(...key, snapshot))
        expect(operations).toHaveLength(1)
        replacement.store.appendOps(...key, operations, PEER)
        const status: string[] = []
        session = await OfflineSession.open(storage, transport, DOC, PAGE, {
            ...saveOptions, onStatus: next => status.push(next.state),
        })
        await session.reconcile()
        const checkpoint = () => storage.getPair(`page/${DOC}/${PAGE}/base`, `page/${DOC}/${PAGE}/state`)
        const before = await checkpoint()
        // The snapshot sequence is identical, but the operations come from
        // a different relay process than the one that served the checkpoint.
        transport.opsSince = other.opsSince.bind(other)
        await session.reconcile()
        expect(session.document.blocks.some(block => block.type === 'sceneLineItem')).toBe(false)
        expect(await checkpoint()).toEqual(before)
        expect(status.at(-1)).toBe('offline')

        transport.opsSince = readOwnTail
        first.store.appendOps(...key, operations, PEER)
        await session.reconcile()
        expect(session.document.blocks.some(block => block.type === 'sceneLineItem')).toBe(true)
        expect(status.at(-1)).toBe('synced')
    } finally {
        await session?.dispose()
        transport.close()
        other.close()
        first.stop()
        replacement.stop()
        if (previous === undefined) delete process.env.CLOUD_DEV_USER
        else process.env.CLOUD_DEV_USER = previous
    }
})

test('a matching guarded op receipt must acknowledge the whole immutable operation batch', async () => {
    process.env.CLOUD_DEV_USER = '1'
    const epoch = '01234567-89ab-4cde-8f01-234567890abc'
    const server = startCloud({ port: 0, db: ':memory:', guardedSaveEpoch: epoch })
    const key = [USER, DOC, PAGE] as const
    server.store.putSnapshot(...key, encodeSnapshot(RmDocument.empty(AUTHOR).serialize(), { shapes: [] }))
    server.store.appendOps(...key, [encodeOp({ op: 'delete-object', id: 'prior', version: { ts: 1, actor: 'peer' } })], 'prior')
    let inject = true
    const attempts: { id: string; body: string }[] = []
    const proxy = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
        const path = new URL(request.url).pathname
        if (path === '/ws') return new Response(null, { status: 404 })
        if (!path.endsWith('/ops-batch')) return forwardTo(server.port, request)
        const id = request.headers.get('x-op-batch-id')!
        const body = await request.text()
        attempts.push({ id, body })
        if (inject) return Response.json({ firstSeq: 1, lastSeq: 1 }, { headers: { 'x-op-batch-id': id, 'x-weft-snapshot-authority': epoch } })
        return forwardTo(server.port, request, body)
    } })
    const transport = new HttpTransport({ baseUrl: `http://127.0.0.1:${proxy.port}`, getAuthToken: () => `dev:${USER}` })
    transport.subscribe = () => () => {}
    const storage = new MemoryStorage()
    let writer: OfflineSession | undefined
    try {
        writer = await OfflineSession.open(storage, transport, DOC, PAGE, saveOptions)
        await writer.reconcile()
        const strokes: LocalOp[] = [10, 80].map(x => ({
            type: 'upsert-shape', shape: {
                shapeId: `shape:ink-${x}`, kind: 'draw-native', props: {}, x: 0, y: 0, rotation: 0,
                version: { ts: 1, actor: AUTHOR }, renderRevision: `ink-${x}`,
            },
            parts: [{ partKey: 'stroke', strokes: [{ color: 'black', points: polylineToPoints([{ x, y: 0 }, { x: x + 8, y: 5 }], { width: 10 }) }] }],
        }))
        await writer.apply(strokes)
        await writer.reconcile()
        expect(JSON.parse(attempts[0]!.body).batch.ops).toHaveLength(4)
        expect(writer.pendingCount).toBe(2)
        expect((await storedPublication(storage))?.id).toBe(attempts[0]!.id)
        await writer.disposeAndDrainLocalWrites()
        expect(server.store.latestOpSeq(...key)).toBe(1)

        inject = false
        writer = await OfflineSession.open(storage, transport, DOC, PAGE, saveOptions)
        await writer.reconcile()
        expect(writer.pendingCount).toBe(0)
        expect(attempts.length).toBeGreaterThan(1)
        expect(attempts.every(attempt => attempt.id === attempts[0]!.id && attempt.body === attempts[0]!.body)).toBe(true)
        expect(server.store.opsSince(...key, 0)).toHaveLength(5)
        const accepted = RmDocument.parse(server.store.reconstructDevicePage(...key).bytes)
        expect([...accepted.tree().walk()].filter(([, item]) => item.kind === 'line')).toHaveLength(2)
    } finally {
        await writer?.disposeAndDrainLocalWrites()
        transport.close()
        proxy.stop(true)
        server.stop()
    }
})

test('a matching stale receipt keeps exact pending bytes until its new head is readable in the same authority', async () => {
    process.env.CLOUD_DEV_USER = '1'
    const epoch = '01234567-89ab-4cde-8f01-234567890abc'
    const server = startCloud({ port: 0, db: ':memory:', guardedSaveEpoch: epoch })
    const rear = startCloud({ port: 0, db: ':memory:', guardedSaveEpoch: epoch })
    const restored = startCloud({ port: 0, db: ':memory:', guardedSaveEpoch: crypto.randomUUID() })
    const key = [USER, DOC, PAGE] as const
    const blank = RmDocument.empty(AUTHOR)
    for (const relay of [server, rear, restored]) relay.store.putSnapshot(...key, encodeSnapshot(blank.serialize(), { shapes: [] }))
    const peer = RmDocument.parse(blank.serialize())
    peer.createLayer('Concurrent layer', { authorUuid: PEER })
    const next = encodeSnapshot(peer.serialize(), { shapes: [] })
    restored.store.putSnapshot(...key, next)
    const attempts: { id: string; head: number; body: Uint8Array }[] = []
    let readPort = rear.port
    let tailPort: number | undefined
    let unstampedTail = false
    const proxy = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
        const url = new URL(request.url)
        if (url.pathname === '/ws') return new Response(null, { status: 404 })
        if (url.pathname.endsWith('/ops')) {
            return unstampedTail
                ? Response.json({ ops: [] }, { headers: { 'x-weft-snapshot-authority': epoch } })
                : forwardTo(tailPort ?? readPort, request)
        }
        if (!url.pathname.endsWith('/snapshot-batch')) return forwardTo(readPort, request)
        const body = new Uint8Array(await request.arrayBuffer())
        if (!attempts.length) server.store.putSnapshot(...key, next)
        attempts.push({ id: request.headers.get('x-snapshot-publication-id')!, head: Number(request.headers.get('x-snapshot-base-seq')), body })
        return forwardTo(server.port, request, body.buffer)
    } })
    const transport = new HttpTransport({ baseUrl: `http://127.0.0.1:${proxy.port}`, getAuthToken: () => `dev:${USER}` })
    transport.subscribe = () => () => {}
    const storage = new MemoryStorage()
    let writer: OfflineSession | undefined
    try {
        writer = await OfflineSession.open(storage, transport, DOC, PAGE, saveOptions)
        await writer.reconcile()
        await writer.apply([{ type: 'edit-root-text', create: {}, inserts: [{ afterKey: null, text }] }])
        await writer.reconcile()
        expect(writer.pendingCount).toBe(1)
        const original = await storedPublication(storage)
        expect(original?.id).toBe(attempts[0]!.id)
        expect(original?.baseSeq).toBe(1)
        await writer.disposeAndDrainLocalWrites()

        writer = await OfflineSession.open(storage, transport, DOC, PAGE, saveOptions)
        await writer.reconcile()
        expect(await storedPublication(storage)).toEqual(original)
        readPort = restored.port
        await writer.reconcile()
        expect(await storedPublication(storage)).toEqual(original)

        readPort = server.port
        tailPort = restored.port
        await writer.reconcile()
        expect(await storedPublication(storage)).toEqual(original)
        tailPort = undefined
        unstampedTail = true
        await writer.reconcile()
        expect(await storedPublication(storage)).toEqual(original)
        expect(attempts.length).toBeGreaterThan(1)
        for (const attempt of attempts) expect(attempt).toEqual(attempts[0]!)

        unstampedTail = false
        for (let i = 0; i < 3; i++) await writer.reconcile()
        expect(writer.pendingCount).toBe(0)
        expect(attempts.at(-1)?.head).toBe(2)
        expect(attempts.at(-1)?.id).not.toBe(original?.id)
        expect(visible(writer)).toBe(text)
        expect(writer.document.layers().some(layer => layer.label === 'Concurrent layer')).toBe(true)
    } finally {
        await writer?.disposeAndDrainLocalWrites()
        transport.close()
        proxy.stop(true)
        server.stop()
        rear.stop()
        restored.stop()
    }
})

test('a valid receipt cannot retire the draft against a different relay authority with the same snapshot sequence', async () => {
    process.env.CLOUD_DEV_USER = '1'
    const first = startCloud({ port: 0, db: ':memory:', guardedSaveEpoch: crypto.randomUUID() })
    const replacement = startCloud({ port: 0, db: ':memory:', guardedSaveEpoch: crypto.randomUUID() })
    const key = [USER, DOC, PAGE] as const
    const blank = RmDocument.empty(AUTHOR)
    for (const relay of [first, replacement]) relay.store.putSnapshot(...key, encodeSnapshot(blank.serialize(), { shapes: [] }))
    const peer = RmDocument.parse(blank.serialize())
    peer.createLayer('Only on replacement relay', { authorUuid: PEER })
    replacement.store.putSnapshot(...key, encodeSnapshot(peer.serialize(), { shapes: [] }))
    let port = first.port
    let switched = false
    const attempts: string[] = []
    const proxy = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
        const path = new URL(request.url).pathname
        if (path === '/ws') return new Response(null, { status: 404 })
        if (!path.endsWith('/snapshot-batch')) return forwardTo(port, request)
        attempts.push(request.headers.get('x-snapshot-publication-id')!)
        const result = await forwardTo(port, request, await request.arrayBuffer())
        if (!switched && result.ok) {
            switched = true
            port = replacement.port
        }
        return result
    } })
    const transport = new HttpTransport({ baseUrl: `http://127.0.0.1:${proxy.port}`, getAuthToken: () => `dev:${USER}` })
    transport.subscribe = () => () => {}
    const storage = new MemoryStorage()
    let writer: OfflineSession | undefined
    try {
        writer = await OfflineSession.open(storage, transport, DOC, PAGE, saveOptions)
        await writer.reconcile()
        await writer.apply([{ type: 'edit-root-text', create: {}, inserts: [{ afterKey: null, text }] }])
        await writer.reconcile()
        expect(switched).toBe(true)
        const acceptedSeq = first.store.latestSnapshotSeq(...key)
        expect(replacement.store.latestSnapshotSeq(...key)).toBe(acceptedSeq)
        expect(RmDocument.parse(replacement.store.reconstructDevicePage(...key).bytes).tree().rootText).toBeNull()
        expect(writer.pendingCount).toBe(1)
        expect(visible(writer)).toBe(text)
        const original = await storedPublication(storage)
        expect(original?.id).toBe(attempts[0])
        await writer.disposeAndDrainLocalWrites()

        writer = await OfflineSession.open(storage, transport, DOC, PAGE, saveOptions)
        await writer.reconcile()
        expect(await storedPublication(storage)).toEqual(original)
        port = first.port
        await writer.reconcile()
        expect(writer.pendingCount).toBe(0)
        expect(visible(writer)).toBe(text)
        expect(first.store.latestSnapshotSeq(...key)).toBe(acceptedSeq)
        expect(attempts.every(id => id === original?.id)).toBe(true)
    } finally {
        await writer?.disposeAndDrainLocalWrites()
        transport.close()
        proxy.stop(true)
        first.stop()
        replacement.stop()
    }
})

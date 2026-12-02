import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRootText, insertText, RmDocument } from '@weft/rm-format'
import { encodeSnapshot } from '@weft/sync-engine'
import { startCloud } from '../src/server'

const owner = 'legacy-snapshot-owner'
const peer = 'legacy-snapshot-peer'
const doc = 'notebook'
const page = 'page'
const creator = 'aaaaaaaa-0000-4000-a000-000000000001'
const clone = 'bbbbbbbb-0000-4000-a000-000000000001'
const pageRoute = `/api/documents/${doc}/pages/${page}/snapshot`
const recoveryRoute = '/api/snapshot-recovery'
const overlay = { shapes: [] }

type Relay = ReturnType<typeof startCloud>

function request(relay: Relay, url: string, init: RequestInit = {}, auth = `Bearer dev:${owner}`) {
    const headers = new Headers(init.headers)
    if (auth) headers.set('authorization', auth)
    return relay.fetch(new Request(`http://localhost${url}`, { ...init, headers }))
}

function fork(bytes: Uint8Array, value: string) {
    const document = RmDocument.parse(bytes)
    insertText(document, null, value, { authorUuid: clone })
    return encodeSnapshot(document.serialize(), overlay)
}

function status(relay: Relay) {
    return {
        page: relay.store.reconstructDevicePage(owner, doc, page),
        changes: relay.store.latestChangeSeq(owner),
        ops: relay.store.opsSince(owner, doc, page, 0),
    }
}

function put(relay: Relay, bytes: Uint8Array, baseRevision: string, init: RequestInit = {}) {
    return request(relay, pageRoute, {
        method: 'PUT', body: bytes as unknown as BodyInit,
        headers: { 'x-base-revision': baseRevision }, ...init,
    })
}

async function seed(relay: Relay) {
    const initial = RmDocument.empty(creator)
    createRootText(initial)
    insertText(initial, null, 'Base', { authorUuid: creator })
    relay.store.putSnapshot(owner, doc, page, encodeSnapshot(initial.serialize(), overlay))
    const base = relay.store.reconstructDevicePage(owner, doc, page)
    const accepted = await put(relay, fork(base.bytes, 'Accepted-'), base.revision)
    expect(accepted.status).toBe(200)
    await accepted.arrayBuffer()
    return base
}

function legacyRelay(directory: string, nativeTextConvergence: boolean) {
    return startCloud({ db: join(directory, 'relay.db'), port: 0, nativeTextConvergence, guardedSaveEpoch: '' })
}

function close(relay: Relay) {
    relay.stop()
    relay.store.close()
}

test('a refused legacy write is exact, quota-accounted, and owner-scoped across a relay restart', async () => {
    const previous = process.env.CLOUD_DEV_USER
    process.env.CLOUD_DEV_USER = '1'
    const directory = mkdtempSync(join(tmpdir(), 'weft-refused-text-'))
    let relay = legacyRelay(directory, true)
    try {
        const base = await seed(relay)
        const before = status(relay)
        const refused = fork(base.bytes, 'Refused-')
        const digest = new Bun.CryptoHasher('sha256').update(refused).digest('hex')
        const allowedUsage = relay.store.usageBytes(owner, 'created') + refused.length
        relay.store.setUserQuota(owner, 'created', allowedUsage)

        const response = await put(relay, refused, base.revision)
        expect(response.status).toBe(422)
        const id = response.headers.get('x-weft-snapshot-recovery-id')!
        expect(id).toMatch(/^[a-f0-9-]{36}$/)
        expect(await response.json()).toEqual({ error: 'unresolved-text-identity', recoveryId: id })
        expect(status(relay)).toEqual(before)
        expect(relay.store.usageBytes(owner, 'created')).toBe(allowedUsage)

        const duplicate = await put(relay, refused, base.revision)
        expect(duplicate.status).toBe(422)
        expect(duplicate.headers.get('x-weft-snapshot-recovery-id')).toBe(id)
        expect(relay.store.usageBytes(owner, 'created')).toBe(allowedUsage)
        const full = await put(relay, fork(base.bytes, 'New refused copy-'), base.revision)
        expect(full.status).toBe(507)
        expect(full.headers.get('x-weft-snapshot-recovery-id')).toBeNull()
        expect(status(relay)).toEqual(before)

        close(relay)
        // The archive is independent of new text admission. This particular
        // accepted page never had to allocate a stored relocation sidecar.
        relay = legacyRelay(directory, false)
        const snapshot = await request(relay, pageRoute)
        expect(snapshot.headers.get('x-weft-snapshot-recovery')).toBe('1')
        expect(snapshot.headers.get('x-weft-recoverable-snapshot')).toBeNull()

        const list = await request(relay, `${recoveryRoute}?doc=${doc}&page=${page}`)
        expect(list.headers.get('cache-control')).toBe('private, no-store')
        expect(await list.json()).toMatchObject({
            drafts: [{ id, doc, page, baseRevision: base.revision, sha256: digest,
                reason: 'unresolved-text-identity', size: refused.length }],
            nextBefore: null,
        })
        const download = await request(relay, `${recoveryRoute}/${id}`)
        expect(download.status).toBe(200)
        expect(download.headers.get('etag')).toBe(`"${digest}"`)
        expect(new Uint8Array(await download.arrayBuffer())).toEqual(refused)
        const foreign = `Bearer dev:${peer}`
        expect(await (await request(relay, recoveryRoute, {}, foreign)).json()).toEqual({ drafts: [], nextBefore: null })
        expect((await request(relay, `${recoveryRoute}/${id}`, {}, foreign)).status).toBe(404)
        expect((await request(relay, `${recoveryRoute}/${id}`, {}, '')).status).toBe(401)
        const token = relay.store.mintDeviceToken(owner, 'Owner tablet')
        expect((await request(relay, recoveryRoute, { headers: { 'x-device-token': token } }, '')).status).toBe(403)
        expect(status(relay)).toEqual(before)
        expect(relay.store.usageBytes(owner, 'created')).toBe(allowedUsage)

        relay.store.stageAccountPurge(owner)
        expect(relay.store.readLegacySnapshotRecovery(owner, id)).toBeNull()
        expect(relay.store.usageBytes(owner, 'created')).toBe(0)
        expect((await request(relay, `${recoveryRoute}/${id}`)).status).toBe(410)
    } finally {
        close(relay)
        rmSync(directory, { recursive: true, force: true })
        if (previous === undefined) delete process.env.CLOUD_DEV_USER
        else process.env.CLOUD_DEV_USER = previous
    }
})

test('disabling strict convergence leaves ordinary accepted writes on the existing path', async () => {
    const previous = process.env.CLOUD_DEV_USER
    process.env.CLOUD_DEV_USER = '1'
    const directory = mkdtempSync(join(tmpdir(), 'weft-legacy-text-'))
    const relay = legacyRelay(directory, false)
    try {
        const base = await seed(relay)
        const before = status(relay)
        const accepted = await put(relay, fork(base.bytes, 'Legacy-'), base.revision)
        expect(accepted.status).toBe(200)
        expect(accepted.headers.get('x-weft-snapshot-recovery-id')).toBeNull()
        expect(status(relay).page).not.toEqual(before.page)
        expect(await (await request(relay, recoveryRoute)).json()).toEqual({ drafts: [], nextBefore: null })
    } finally {
        close(relay)
        rmSync(directory, { recursive: true, force: true })
        if (previous === undefined) delete process.env.CLOUD_DEV_USER
        else process.env.CLOUD_DEV_USER = previous
    }
})

test('the owner can page through archive metadata without reading the snapshot bodies', async () => {
    const previous = process.env.CLOUD_DEV_USER
    process.env.CLOUD_DEV_USER = '1'
    const directory = mkdtempSync(join(tmpdir(), 'weft-refused-pagination-'))
    const relay = legacyRelay(directory, true)
    try {
        const base = await seed(relay)
        const ids: string[] = []
        for (let index = 0; index < 51; index++) {
            const response = await put(relay, fork(base.bytes, `Refused ${index}-`), base.revision)
            expect(response.status).toBe(422)
            ids.unshift(response.headers.get('x-weft-snapshot-recovery-id')!)
            await response.arrayBuffer()
        }
        const first = await (await request(relay, recoveryRoute)).json() as {
            drafts: { id: string; size: number; bytes?: unknown }[]; nextBefore: number
        }
        expect(first.drafts.map(draft => draft.id)).toEqual(ids.slice(0, 50))
        expect(first.drafts.some(draft => draft.bytes !== undefined)).toBe(false)
        const remainder = await request(relay, `${recoveryRoute}?before=${first.nextBefore}&doc=${doc}&page=${page}`)
        expect(await remainder.json()).toMatchObject({ drafts: [{ id: ids[50] }], nextBefore: null })
        const empty = await request(relay, `${recoveryRoute}?doc=${doc}&page=unrelated`)
        expect(await empty.json()).toEqual({ drafts: [], nextBefore: null })
        expect((await request(relay, `${recoveryRoute}?doc=${doc}`)).status).toBe(400)
        const selected = first.drafts[0]!
        const route = `${recoveryRoute}/${selected.id}`
        const used = relay.store.usageBytes(owner, 'created')
        const accepted = status(relay)
        expect((await request(relay, route, { method: 'DELETE' }, `Bearer dev:${peer}`)).status).toBe(404)
        expect(relay.store.usageBytes(owner, 'created')).toBe(used)
        expect((await request(relay, route, { method: 'DELETE' })).status).toBe(204)
        expect(relay.store.usageBytes(owner, 'created')).toBe(used - selected.size)
        expect((await request(relay, route)).status).toBe(404)
        expect(status(relay)).toEqual(accepted)
    } finally {
        close(relay)
        rmSync(directory, { recursive: true, force: true })
        if (previous === undefined) delete process.env.CLOUD_DEV_USER
        else process.env.CLOUD_DEV_USER = previous
    }
})

test('a streamed legacy write cannot recreate a recovery draft after account purge', async () => {
    const previous = process.env.CLOUD_DEV_USER
    process.env.CLOUD_DEV_USER = '1'
    const directory = mkdtempSync(join(tmpdir(), 'weft-refused-fence-'))
    const relay = legacyRelay(directory, true)
    try {
        const base = await seed(relay)
        const bytes = fork(base.bytes, 'Arrived late-')
        let controller!: ReadableStreamDefaultController<Uint8Array>
        let read!: () => void
        const reading = new Promise<void>(resolve => { read = resolve })
        const body = new ReadableStream<Uint8Array>({
            start(value) { controller = value; controller.enqueue(bytes.subarray(0, 1)) },
            pull() { read() },
        })
        const response = put(relay, bytes, base.revision, { body })
        await reading
        relay.store.stageAccountPurge(owner)
        controller.enqueue(bytes.subarray(1))
        controller.close()
        expect((await response).status).toBe(410)
        expect(relay.store.listLegacySnapshotRecovery(owner, Number.MAX_SAFE_INTEGER, null, null).drafts).toEqual([])
        expect(relay.store.usageBytes(owner, 'created')).toBe(0)
    } finally {
        close(relay)
        rmSync(directory, { recursive: true, force: true })
        if (previous === undefined) delete process.env.CLOUD_DEV_USER
        else process.env.CLOUD_DEV_USER = previous
    }
})

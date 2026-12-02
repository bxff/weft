import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
    crdtId, crdtIdKey, createRootText, insertText, linearizeRootText, lww, Pen, PenColor,
    RmDocument, rootTextCharPositions, writeBlocks,
} from '@weft/rm-format'
import { encodeSnapshot, type OverlayDocument } from '@weft/sync-engine'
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

test('a stale legacy mixed snapshot cannot replace a native layer after text relocation', async () => {
    const previous = process.env.CLOUD_DEV_USER
    process.env.CLOUD_DEV_USER = '1'
    const directory = mkdtempSync(join(tmpdir(), 'weft-refused-scene-'))
    const relay = legacyRelay(directory, true)
    try {
        const initial = RmDocument.empty(creator)
        createRootText(initial)
        const anchor = insertText(initial, null, 'AZ', { authorUuid: creator })
        const initialContainer = encodeSnapshot(initial.serialize(), overlay)
        relay.store.putSnapshot(owner, doc, page, initialContainer)
        relay.store.putSnapshot(peer, doc, page, initialContainer)
        const peerState = () => ({
            page: relay.store.reconstructDevicePage(peer, doc, page),
            changes: relay.store.changesSince(peer, 0),
            usage: relay.store.usageBytes(peer, 'created'),
        })
        const unrelated = peerState()
        const initialRevision = status(relay).page.revision
        const first = RmDocument.parse(initial.serialize())
        const oldId = insertText(first, anchor, '[WEB]', { authorUuid: clone })
        expect((await put(relay, encodeSnapshot(first.serialize(), overlay), initialRevision)).status).toBe(200)
        const other = RmDocument.parse(initial.serialize())
        insertText(other, anchor, '[NATIVE]', { authorUuid: creator })
        expect(relay.store.applyDevicePut(owner, doc, page, other.serialize(), initialRevision).merged).toBe(true)

        const base = status(relay).page
        const joint = RmDocument.parse(base.bytes)
        const relocated = rootTextCharPositions(joint.tree().rootText!).find(position =>
            !position.deleted && joint.authorTable().get(position.id.part1) === clone)
        expect(relocated).toBeDefined()
        expect(relocated!.id.part2).not.toBe(oldId.part2)
        joint.createLayer('Native layer', { authorUuid: creator })
        relay.store.applyDevicePut(owner, doc, page, joint.serialize(), base.revision)
        const before = status(relay)
        const feed = relay.store.changesSince(owner, 0)
        expect(RmDocument.parse(before.page.bytes).layers().map(layer => layer.label)).toContain('Native layer')

        const authorMixed = (bytes: Uint8Array, documentOverlay: OverlayDocument = overlay) => {
            const draft = RmDocument.parse(bytes)
            draft.createLayer('Browser layer', { authorUuid: clone })
            insertText(draft, null, '[MIXED]', { authorUuid: clone })
            return encodeSnapshot(draft.serialize(), documentOverlay)
        }
        const submitted = authorMixed(base.bytes)
        const rejected = await put(relay, submitted, base.revision)
        expect(rejected.status).toBe(422)
        const id = rejected.headers.get('x-weft-snapshot-recovery-id')!
        expect(id).toMatch(/^[a-f0-9-]{36}$/)
        expect(await rejected.json()).toEqual({ error: 'concurrent-native-scene', recoveryId: id })
        expect(status(relay)).toEqual(before)
        expect(relay.store.changesSince(owner, 0)).toEqual(feed)
        const download = await request(relay, `${recoveryRoute}/${id}`)
        expect(download.status).toBe(200)
        expect(new Uint8Array(await download.arrayBuffer())).toEqual(submitted)
        expect((await request(relay, `${recoveryRoute}/${id}`, {}, `Bearer dev:${peer}`)).status).toBe(404)
        expect(peerState()).toEqual(unrelated)

        const textOnly = await put(relay, fork(base.bytes, '[TEXT]'), base.revision)
        expect(textOnly.status).toBe(200)
        expect(await textOnly.json()).toMatchObject({ merged: true })
        const withText = status(relay).page
        expect(RmDocument.parse(withText.bytes).layers().map(layer => layer.label)).toContain('Native layer')

        const overlayEdit = { shapes: [], tombstones: { 'erased-overlay': { ts: 1, actor: clone } } }
        const overlayOnly = await put(relay, encodeSnapshot(base.bytes, overlayEdit), base.revision)
        expect(overlayOnly.status).toBe(200)
        expect(await overlayOnly.json()).toMatchObject({ merged: true })
        expect(status(relay).page.bytes).toEqual(withText.bytes)
        expect(relay.store.overlayAtHead(owner, doc, page)).toEqual(overlayEdit)

        const latest = status(relay).page
        const current = await put(relay, authorMixed(latest.bytes, overlayEdit), latest.revision)
        expect(current.status).toBe(200)
        expect(await current.json()).toMatchObject({ merged: false })
        const landed = RmDocument.parse(status(relay).page.bytes)
        expect(landed.layers().map(layer => layer.label)).toEqual(['Layer 1', 'Native layer', 'Browser layer'])
        expect(linearizeRootText(landed.tree().rootText!).flatMap(paragraph => paragraph.spans.map(span => span.text)).join(''))
            .toBe('[MIXED][TEXT]A[NATIVE][WEB]Z')
        expect(relay.store.overlayAtHead(owner, doc, page)).toEqual(overlayEdit)
        expect(peerState()).toEqual(unrelated)
    } finally {
        close(relay)
        rmSync(directory, { recursive: true, force: true })
        if (previous === undefined) delete process.env.CLOUD_DEV_USER
        else process.env.CLOUD_DEV_USER = previous
    }
})

test('strict legacy recovery keeps undecodable stale bodies without replacing an untracked page', async () => {
    const previous = process.env.CLOUD_DEV_USER
    process.env.CLOUD_DEV_USER = '1'
    const directory = mkdtempSync(join(tmpdir(), 'weft-refused-opaque-scene-'))
    const relay = legacyRelay(directory, true)
    try {
        const base = await seed(relay)
        const current = status(relay).page
        const tablet = RmDocument.parse(current.bytes)
        tablet.createLayer('Native layer', { authorUuid: creator })
        relay.store.applyDevicePut(owner, doc, page, tablet.serialize(), current.revision)
        const before = status(relay)
        expect(relay.store.guardedTextAliases(owner, doc, page, relay.store.latestSnapshotSeq(owner, doc, page))).toEqual({})

        const opaque = Uint8Array.of(7, 0, 255)
        const response = await put(relay, opaque, base.revision)
        expect(response.status).toBe(422)
        const id = response.headers.get('x-weft-snapshot-recovery-id')!
        expect(await response.json()).toEqual({ error: 'concurrent-native-scene', recoveryId: id })
        expect(status(relay)).toEqual(before)
        const recovered = await request(relay, `${recoveryRoute}/${id}`)
        expect(recovered.status).toBe(200)
        expect(new Uint8Array(await recovered.arrayBuffer())).toEqual(opaque)
    } finally {
        close(relay)
        rmSync(directory, { recursive: true, force: true })
        if (previous === undefined) delete process.env.CLOUD_DEV_USER
        else process.env.CLOUD_DEV_USER = previous
    }
})

test('a stale legacy layer removal cannot move a newer native stroke to another layer', async () => {
    const previous = process.env.CLOUD_DEV_USER
    process.env.CLOUD_DEV_USER = '1'
    const directory = mkdtempSync(join(tmpdir(), 'weft-refused-layer-ink-'))
    const relay = legacyRelay(directory, true)
    try {
        const initial = RmDocument.empty(creator)
        createRootText(initial)
        insertText(initial, null, 'Base', { authorUuid: creator })
        const layer = initial.createLayer('Native sketch', { authorUuid: creator })
        const layerKey = crdtIdKey(layer)
        relay.store.putSnapshot(owner, doc, page, encodeSnapshot(initial.serialize(), overlay))
        const base = status(relay).page
        const tablet = RmDocument.parse(base.bytes)
        tablet.appendLine({
            kind: 'line', tool: Pen.FINELINER_1, color: PenColor.BLACK, thicknessScale: 1,
            startingLength: 0, timestamp: crdtId(0, 0), moveId: null,
            points: [{ x: 10, y: 20, width: 8, speed: 0, direction: 0, pressure: 127 }],
        }, { authorUuid: creator, parentId: layer })
        relay.store.applyDevicePut(owner, doc, page, tablet.serialize(), base.revision)
        const before = status(relay)
        expect(RmDocument.parse(before.page.bytes).blocks.some(block =>
            block.type === 'sceneLineItem' && crdtIdKey(block.parentId) === layerKey)).toBe(true)

        const blocks = initial.blocks.filter(block => {
            if (block.type === 'sceneTree') return crdtIdKey(block.treeId) !== layerKey
            if (block.type === 'treeNode' || block.type === 'sceneGroupItem') {
                return !block.nodeId || crdtIdKey(block.nodeId) !== layerKey
            }
            return true
        })
        const browser = RmDocument.parse(writeBlocks(blocks))
        const info = browser.blocks.find(block => block.type === 'sceneInfo')!
        info.currentLayer = lww(crdtId(layer.part1, browser.maxClock() + 1), browser.layers()[0]!.nodeId)
        insertText(browser, null, 'Browser mix ', { authorUuid: clone })
        const body = encodeSnapshot(browser.serialize(), overlay)
        const response = await put(relay, body, base.revision)
        expect(response.status).toBe(422)
        const id = response.headers.get('x-weft-snapshot-recovery-id')!
        expect(await response.json()).toEqual({ error: 'concurrent-native-scene', recoveryId: id })
        expect(status(relay)).toEqual(before)
        const recovered = await request(relay, `${recoveryRoute}/${id}`)
        expect(recovered.status).toBe(200)
        expect(new Uint8Array(await recovered.arrayBuffer())).toEqual(body)
    } finally {
        close(relay)
        rmSync(directory, { recursive: true, force: true })
        if (previous === undefined) delete process.env.CLOUD_DEV_USER
        else process.env.CLOUD_DEV_USER = previous
    }
})

test.each(['overlay-only', 'text-only', 'malformed operation', 'matching base'] as const)(
    'a strict legacy save cannot pin a checkpoint past an opaque accepted operation (%s)', async mode => {
        const previous = process.env.CLOUD_DEV_USER
        process.env.CLOUD_DEV_USER = '1'
        const directory = mkdtempSync(join(tmpdir(), 'weft-refused-opaque-tail-'))
        const relay = legacyRelay(directory, true)
        try {
            const initial = RmDocument.empty(creator)
            createRootText(initial)
            insertText(initial, null, 'Before', { authorUuid: creator })
            const bytes = initial.serialize()
            relay.store.putSnapshot(owner, doc, page, encodeSnapshot(bytes, overlay))
            const base = relay.store.deviceRevision(owner, doc, page)
            if (mode === 'text-only') {
                const tablet = RmDocument.parse(bytes)
                tablet.createLayer('Native layer', { authorUuid: creator })
                relay.store.applyDevicePut(owner, doc, page, tablet.serialize(), base)
            }
            const operation = mode === 'malformed operation' ? Uint8Array.of(0x7b)
                : new TextEncoder().encode(JSON.stringify({ op: 'future-overlay-change', value: 'accepted peer edit' }))
            relay.store.appendOps(owner, doc, page, [operation], clone)
            const checkpoint = () => relay.store.latestSnapshotReference(owner, doc, page, true)!
            const before = checkpoint()
            const feed = relay.store.changesSince(owner, 0)
            const tail = relay.store.opsSince(owner, doc, page, before.opSeq)
            expect(tail.map(row => row.op)).toEqual([operation])

            const overlayEdit = { shapes: [], tombstones: { 'old-shape': { ts: 1, actor: clone } } }
            const body = mode === 'text-only' ? fork(bytes, '[TEXT]') : encodeSnapshot(bytes, overlayEdit)
            const revision = mode === 'matching base' ? relay.store.deviceRevision(owner, doc, page) : base
            const response = await put(relay, body, revision)
            expect(response.status).toBe(422)
            const id = response.headers.get('x-weft-snapshot-recovery-id')!
            expect(await response.json()).toEqual({ error: 'unresolved-checkpoint-fold', recoveryId: id })
            expect(checkpoint().seq).toBe(before.seq)
            expect(checkpoint().readBytes()).toEqual(before.readBytes())
            expect(relay.store.changesSince(owner, 0)).toEqual(feed)
            expect(relay.store.opsSince(owner, doc, page, checkpoint().opSeq)).toEqual(tail)
            const recovered = await request(relay, `${recoveryRoute}/${id}`)
            expect(recovered.status).toBe(200)
            expect(new Uint8Array(await recovered.arrayBuffer())).toEqual(body)
        } finally {
            close(relay)
            rmSync(directory, { recursive: true, force: true })
            if (previous === undefined) delete process.env.CLOUD_DEV_USER
            else process.env.CLOUD_DEV_USER = previous
        }
    },
)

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

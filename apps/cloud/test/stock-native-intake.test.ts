import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRootText, END_MARKER, insertText, Pen, PenColor, RmDocument } from '@weft/rm-format'
import { decodeSnapshot, encodeSnapshot } from '@weft/sync-engine'
import { startCloud } from '../src/server'

const user = 'stock-intake-owner'
const doc = 'a1111111-1111-4111-a111-111111111111'
const page = 'a2222222-2222-4222-a222-222222222222'
const stock = 'a3333333-3333-4333-a333-333333333333'
const browser = 'a4444444-4444-4444-a444-444444444444'
const initialId = 'a5555555-5555-4555-a555-555555555555'
const unprovenId = 'a6666666-6666-4666-a666-666666666666'
const staleId = 'a7777777-7777-4777-a777-777777777777'
const undoReplayId = 'a8888888-8888-4888-a888-888888888888'
const historicalBeforeId = 'a9999999-9999-4999-a999-999999999999'
const historicalAfterId = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'
const pageKey = [user, doc, page] as const
const route = `/api/documents/${doc}/pages/${page}`
const overlay = { shapes: [] }
const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher('sha256').update(bytes).digest('hex')

function append(bytes: Uint8Array, author: string, x: number) {
    const document = RmDocument.parse(bytes)
    document.appendLine({
        kind: 'line', color: PenColor.BLACK, tool: Pen.BALLPOINT_2, thicknessScale: 1, startingLength: 0,
        timestamp: END_MARKER, moveId: null,
        points: [{ x, y: 10, speed: 0, width: 4, direction: 0, pressure: 128 }],
    }, { authorUuid: author })
    return document.serialize()
}

test('stock intake retains unproven changes and checks prior receipts across a restart', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'weft-stock-intake-'))
    const db = join(directory, 'relay.db')
    const previousDevMode = process.env.CLOUD_DEV_USER
    process.env.CLOUD_DEV_USER = '1'
    let relay = startCloud({ db, port: 0, pairedSync: true })
    const token = relay.store.mintDeviceToken(user, 'stock tablet')
    const peer = 'stock-intake-peer'
    const peerToken = relay.store.mintDeviceToken(peer, 'another tablet')
    const request = (suffix: string, credential: string, body?: Uint8Array, capture?: string, historical = false, parents?: string) =>
        relay.fetch(new Request(`http://localhost${route}${suffix}`, {
            method: body ? 'PUT' : 'GET',
            ...(body && { body: Buffer.from(body) }),
            headers: {
                'x-device-token': credential, ...(capture && { 'x-weft-stock-capture': capture }),
                ...(historical && { 'x-weft-stock-historical': '1' }),
                ...(parents !== undefined && { 'x-weft-stock-parents': parents }),
            },
        }))
    const submit = (id: string, bytes: Uint8Array, historical = false) => request('/stock-native', token, bytes, id, historical)
    const preflight = (id: string, digest: string, credential = token) => relay.fetch(new Request(
        `http://localhost${route}/stock-native`,
        { headers: { 'x-device-token': credential, 'x-weft-stock-capture': id, 'x-weft-stock-sha256': digest } },
    ))
    const recovery = (suffix: string, account = user) => relay.fetch(new Request(
        `http://localhost/api/snapshot-recovery${suffix}`,
        { headers: { authorization: `Bearer dev:${account}` } },
    ))
    try {
        const initial = append(RmDocument.empty(stock).serialize(), stock, 1)
        expect((await request('/stock-native', token)).status).toBe(404)
        expect((await submit(initialId, initial)).status).toBe(404)
        const catalogue = JSON.stringify({
            documents: [{ id: doc, type: 'notebook', name: 'Paired notebook', parent: '', pages: [{ id: page }] }],
        })
        relay.store.putDocuments(user, catalogue)
        expect((await request('/stock-native', peerToken, initial, initialId)).status).toBe(404)
        expect((await request('/stock-native', token)).status).toBe(204)
        expect((await preflight(initialId, sha256(initial))).status).toBe(204)
        expect((await preflight(initialId, 'invalid-digest')).status).toBe(400)
        // The relay still lists this notebook at root when the tablet moves it.
        const folder = crypto.randomUUID()
        const scoped = (parents: string, bytes?: Uint8Array) =>
            request('/stock-native', token, bytes, bytes ? initialId : undefined, false, parents)
        expect((await scoped('invalid')).status).toBe(400)
        expect((await scoped(folder)).headers.get('x-weft-stock-scope')).toBe('parents-v2')
        relay.store.setSyncExclusions(user, [folder])
        expect((await scoped(folder)).status).toBe(403)
        expect((await scoped(folder, initial)).status).toBe(403)
        expect((await scoped('root')).status).toBe(204)
        expect((await submit(initialId, initial)).status).toBe(403)
        relay.store.setSyncExclusions(user, [])
        // The tablet still reports a folder as top-level after a browser move.
        const destination = crypto.randomUUID()
        relay.store.mergeDocuments(user, JSON.stringify({ documents: [folder, destination].map(id =>
            ({ id, type: 'folder', name: id, parent: '', pages: [] })) }), null)
        expect(relay.store.moveLibraryItems(user, [folder], '', destination)).toBe('moved')
        relay.store.setSyncExclusions(user, [destination])
        expect((await scoped(folder)).status).toBe(403)
        expect((await scoped(folder, initial)).status).toBe(403)
        expect((await scoped('root')).status).toBe(204)
        relay.store.setSyncExclusions(user, [])
        const newer = append(initial, stock, 2)
        relay.store.setUserQuota(user, 'created', 1)
        expect((await submit(initialId, initial)).status).toBe(507)
        expect((await submit(historicalBeforeId, newer, true)).status).toBe(507)
        expect((await request('/rm', token)).status).toBe(404)
        const quotaList = await recovery(`?doc=${doc}&page=${page}`)
        expect(await quotaList.json()).toEqual({ drafts: [], nextBefore: null })
        relay.store.setUserQuota(user, 'created', 64 * 1024 * 1024)
        const historicalBefore = await submit(historicalBeforeId, newer, true)
        expect(await historicalBefore.json()).toEqual({ status: 'held', captureId: historicalBeforeId, sha256: sha256(newer) })
        expect((await request('/rm', token)).status).toBe(404)
        const beforeList = await recovery(`?doc=${doc}&page=${page}`)
        const { drafts: beforeDrafts } = await beforeList.json() as { drafts: { id: string }[] }
        expect(beforeDrafts).toHaveLength(1)
        const beforeArchive = await recovery(`/${beforeDrafts[0]!.id}`)
        expect(decodeSnapshot(new Uint8Array(await beforeArchive.arrayBuffer())).rm).toEqual(newer)

        const accepted = await submit(initialId, initial)
        expect(accepted.status).toBe(200)
        expect(await accepted.json()).toEqual({ status: 'accepted', captureId: initialId, sha256: sha256(initial) })
        expect(new Uint8Array(await (await request('/rm', token)).arrayBuffer())).toEqual(initial)

        // An older native render can look like a fresh, lossless addition
        // after stock restores the prior bytes.
        const historicalAfter = await submit(historicalAfterId, newer, true)
        expect(await historicalAfter.json()).toEqual({ status: 'held', captureId: historicalAfterId, sha256: sha256(newer) })
        expect(new Uint8Array(await (await request('/rm', token)).arrayBuffer())).toEqual(initial)
        const reclassified = await submit(historicalAfterId, newer)
        expect(await reclassified.json()).toEqual({ status: 'held', captureId: historicalAfterId, sha256: sha256(newer) })

        const ambiguous = await submit(unprovenId, newer)
        expect(ambiguous.status).toBe(200)
        expect(await ambiguous.json()).toEqual({ status: 'held', captureId: unprovenId, sha256: sha256(newer) })
        expect(new Uint8Array(await (await request('/rm', token)).arrayBuffer())).toEqual(initial)

        const weft = append(initial, browser, 3)
        relay.store.putSnapshot(...pageKey, encodeSnapshot(weft, overlay))
        const stale = append(initial, stock, 4)
        const held = await submit(staleId, stale)
        expect(held.status).toBe(200)
        expect(await held.json()).toEqual({ status: 'held', captureId: staleId, sha256: sha256(stale) })
        expect(new Uint8Array(await (await request('/rm', token)).arrayBuffer())).toEqual(weft)
        const list = await recovery(`?doc=${doc}&page=${page}`)
        const { drafts } = await list.json() as { drafts: { id: string; reason: string; baseRevision: string }[] }
        expect(drafts).toHaveLength(7)
        for (const draft of drafts.filter(draft => draft.baseRevision.startsWith(`stock-native:${staleId}:`))) {
            const archive = await recovery(`/${draft.id}`)
            expect(archive.status).toBe(200)
            expect(decodeSnapshot(new Uint8Array(await archive.arrayBuffer())).rm)
                .toEqual(draft.reason === 'stock-native-branch' ? stale : weft)
            expect((await recovery(`/${draft.id}`, 'stock-intake-peer')).status).toBe(404)
        }

        relay.stop()
        relay.store.close()
        relay = startCloud({ db, port: 0, pairedSync: true })
        const heldReceipt = { status: 'held', captureId: staleId, sha256: sha256(stale) }
        const preflightReceipt = await preflight(staleId, sha256(stale))
        expect(preflightReceipt.status).toBe(200)
        expect(preflightReceipt.headers.get('cache-control')).toBe('private, no-store')
        expect(await preflightReceipt.json()).toEqual(heldReceipt)
        expect((await preflight(staleId, sha256(initial))).status).toBe(409)
        const unknown = await preflight(staleId, sha256(stale), peerToken)
        expect(unknown.status).toBe(404)
        expect(unknown.headers.get('cache-control')).toBe('private, no-store')
        relay.store.putDocuments(peer, catalogue)
        expect((await preflight(staleId, sha256(stale), peerToken)).status).toBe(204)
        const resent = await submit(staleId, stale)
        expect(await resent.json()).toEqual(heldReceipt)
        expect((await submit(staleId, initial)).status).toBe(409)
        const firstReceipt = { status: 'accepted', captureId: initialId, sha256: sha256(initial) }
        expect(await (await preflight(initialId, sha256(initial))).json()).toEqual(firstReceipt)
        const firstResent = await submit(initialId, initial)
        expect(await firstResent.json()).toEqual(firstReceipt)
        expect(relay.store.listLegacySnapshotRecovery(user, Number.MAX_SAFE_INTEGER, doc, page).drafts).toEqual(drafts)
        expect(new Uint8Array(await (await request('/rm', token)).arrayBuffer())).toEqual(weft)

        // Weft restores the original bytes at a new native head. A stale
        // stock page that contains a previously undone stroke must be held.
        relay.store.putSnapshot(...pageKey, encodeSnapshot(initial, overlay), true)
        const undoReplay = await submit(undoReplayId, newer)
        expect(await undoReplay.json()).toEqual({ status: 'held', captureId: undoReplayId, sha256: sha256(newer) })
        expect(new Uint8Array(await (await request('/rm', token)).arrayBuffer())).toEqual(initial)
        expect(relay.store.listLegacySnapshotRecovery(user, Number.MAX_SAFE_INTEGER, doc, page).drafts).toHaveLength(9)
    } finally {
        relay.stop()
        relay.store.close()
        rmSync(directory, { recursive: true, force: true })
        if (previousDevMode === undefined) delete process.env.CLOUD_DEV_USER
        else process.env.CLOUD_DEV_USER = previousDevMode
    }
})

test('discovers one stock notebook atomically and refuses excluded, stale or unsupported claims', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'weft-stock-discovery-'))
    const db = join(directory, 'relay.db')
    const options = { db, port: 0 }
    let relay = startCloud({ ...options, pairedSync: true })
    const account = 'stock-discovery-owner'
    const token = relay.store.mintDeviceToken(account, 'source tablet')
    const peer = relay.store.mintDeviceToken(account, 'sibling tablet')
    const createdTime = 1_700_000_000_000
    const lastModified = createdTime + 40
    const lastOpened = lastModified + 60
    const title = '☕ Notes'
    const empty = RmDocument.empty(stock).serialize()
    const version = (x: number) => append(empty, stock, x)
    const identity = (bytes = empty, doc = crypto.randomUUID()) =>
        ({ doc, page: crypto.randomUUID(), capture: crypto.randomUUID(), bytes })
    type Claim = ReturnType<typeof identity>
    const url = () => `http://127.0.0.1:${relay.port}`
    const claimUrl = (claim: Claim, suffix = 'stock-new') =>
        `${url()}/api/documents/${claim.doc}/pages/${claim.page}/${suffix}`
    const claimHeaders = (claim: Claim, method: 'GET' | 'PUT') => ({
        'x-device-token': token, 'x-weft-stock-parents': 'root', 'x-weft-stock-template': 'Blank',
        'x-weft-stock-capture': claim.capture, 'x-weft-stock-sha256': sha256(claim.bytes),
        ...(method === 'PUT' && {
            'x-weft-stock-title': encodeURIComponent(title),
            'x-weft-stock-times': JSON.stringify([createdTime, lastModified, lastOpened]),
        }),
    })
    const send = (claim: Claim, method: 'GET' | 'PUT', suffix?: string) =>
        fetch(claimUrl(claim, suffix), {
            method, headers: claimHeaders(claim, method),
            ...(method === 'PUT' && { body: Buffer.from(claim.bytes) }),
        })
    const list = () => JSON.parse(relay.store.getDocuments(account)).documents
    const unchanged = async (claim: Claim, status: number) => {
        const before = list()
        expect((await send(claim, 'PUT')).status).toBe(status)
        expect(list()).toEqual(before)
        expect(relay.store.getPage(account, claim.doc, claim.page)).toBeNull()
    }
    try {
        const unrelated = { id: crypto.randomUUID(), type: 'notebook', parent: '', name: 'Existing', pages: [] }
        relay.store.putDocuments(account, JSON.stringify({ documents: [unrelated] }))
        const inventory = (method: 'HEAD' | 'PUT', base?: string, documents = [unrelated]) => fetch(url() + '/api/documents', {
            method,
            headers: { 'x-device-token': token, ...(base !== undefined && { 'x-weft-inventory-base': base }) },
            ...(method === 'PUT' && { body: JSON.stringify({ documents }) }),
        })
        const enabled = await inventory('PUT', '0', [])
        expect(enabled.status).toBe(200)
        const inventoryBase = enabled.headers.get('x-weft-inventory-revision')!

        const denied = identity()
        const preflight = await send(denied, 'GET')
        expect(preflight.status).toBe(204)
        expect(preflight.headers.get('x-weft-stock-scope')).toBe('parents-v2')
        const reading = Promise.withResolvers<void>()
        const release = Promise.withResolvers<void>()
        const body = new ReadableStream<Uint8Array>({
            async pull(controller) {
                reading.resolve()
                await release.promise
                controller.enqueue(denied.bytes)
                controller.close()
            },
        }, { highWaterMark: 0 })
        const inFlight = relay.fetch(new Request(claimUrl(denied), {
            method: 'PUT', headers: claimHeaders(denied, 'PUT'), body,
        }))
        // The request passed admission and is now waiting for the page bytes.
        await Promise.race([reading.promise, inFlight.then(() => { throw new Error('Discovery did not read the body') })])
        relay.store.setSyncExclusions(account, [crypto.randomUUID()])
        release.resolve()
        expect((await inFlight).status).toBe(403)
        expect(list()).toEqual([unrelated])
        expect(relay.store.getPage(account, denied.doc, denied.page)).toBeNull()
        relay.store.setSyncExclusions(account, [])

        relay.store.setUserQuota(account, 'created', 1)
        await unchanged(denied, 507)
        relay.store.setUserQuota(account, 'created', 64 * 1024 * 1024)

        const typed = RmDocument.empty(stock)
        createRootText(typed)
        insertText(typed, null, 'Not ordinary ink', { authorUuid: stock })
        await unchanged(identity(typed.serialize()), 422)

        const orphan = identity()
        relay.store.putPage(account, orphan.doc, crypto.randomUUID(), '', version(4), 'fixture')
        await unchanged(orphan, 409)

        // A rename receipt can survive a title-only catalogue entry.
        const retired = identity()
        relay.store.putDocuments(account, JSON.stringify({ documents: [...list(), { ...unrelated, id: retired.doc }] }))
        const base = relay.store.readPairedNotebookTitle(account, retired.doc, token)
        if (base.status !== 'ready') throw new Error('Missing enrolled title')
        const authority = crypto.randomUUID()
        expect(relay.store.renamePairedNotebook(account, retired.doc, token, {
            requestId: crypto.randomUUID(), name: 'Renamed', expectedName: base.name,
            expectedStamp: base.stamp, expectedGeneration: base.generation, authority,
        }, authority).status).toBe('renamed')
        relay.store.putDocuments(account, JSON.stringify({ documents: [unrelated] }))
        await unchanged(retired, 409)

        expect((await inventory('HEAD')).headers.get('x-weft-inventory-revision')).toBe(inventoryBase)
        const first = identity(version(1))
        const contender = { ...first, capture: crypto.randomUUID(), bytes: version(2) }
        const claims = [first, contender]
        for (const claim of claims) expect((await send(claim, 'GET')).status).toBe(204)
        const results = await Promise.all(claims.map(claim => send(claim, 'PUT')))
        expect(results.map(result => result.status).sort()).toEqual([201, 409])
        const winner = results.findIndex(result => result.status === 201)
        const accepted = claims[winner]!
        const rejected = claims[1 - winner]!
        const digest = sha256(accepted.bytes)
        expect(await results[winner]!.json()).toMatchObject({ id: accepted.doc, page: accepted.page, sha256: digest })
        expect(list()).toEqual([unrelated, expect.objectContaining({
            id: accepted.doc, name: title, type: 'notebook', parent: '', createdTime, lastModified, lastOpened,
            pages: [{ id: accepted.page, template: 'Blank' }],
        })])
        expect(relay.store.getPage(account, accepted.doc, accepted.page)?.bytes).toEqual(accepted.bytes)
        const deviceCatalogue = async (credential: string) =>
            (await (await fetch(url() + '/api/documents', { headers: { 'x-device-token': credential } })).json())
                .documents.find((item: { id: string }) => item.id === accepted.doc)
        expect((await deviceCatalogue(token)).create).toBeUndefined()
        expect((await deviceCatalogue(peer)).create).toBe(true)
        const staleInventory = await inventory('PUT', inventoryBase)
        expect(staleInventory.status).toBe(409)
        const discoveredRevision = staleInventory.headers.get('x-weft-inventory-revision')
        expect(discoveredRevision).toMatch(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/)
        expect(discoveredRevision).not.toBe(inventoryBase)

        relay.stop()
        relay.store.close()
        relay = startCloud({ ...options, pairedSync: true })
        const legacyInventory = await inventory('PUT')
        expect(legacyInventory.status).toBe(409)
        expect(legacyInventory.headers.get('x-weft-inventory-revision')).toBe(discoveredRevision)
        expect((await deviceCatalogue(token)).id).toBe(accepted.doc)
        const receipt = await send(accepted, 'GET', 'stock-native')
        expect(receipt.status).toBe(200)
        expect(await receipt.json()).toEqual({ status: 'accepted', captureId: accepted.capture, sha256: digest })
        expect((await send(rejected, 'GET', 'stock-native')).status).toBe(204)
        expect(relay.store.getPage(account, accepted.doc, accepted.page)?.bytes).toEqual(accepted.bytes)
    } finally {
        relay.stop()
        relay.store.close()
        rmSync(directory, { recursive: true, force: true })
    }
})

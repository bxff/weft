import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startCloud } from '../src/server'

test('first delivery offers new Weft entries without changing the tablet inventory', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'weft-first-delivery-'))
    const relay = startCloud({ db: join(directory, 'relay.db'), port: 0, pairedSync: true })
    const owner = 'first-delivery-owner'
    const device = relay.store.mintDeviceToken(owner, 'tablet')
    const current = 'b1111111-1111-4111-a111-111111111111'
    const old = 'b2222222-2222-4222-a222-222222222222'
    const hidden = 'b3333333-3333-4333-a333-333333333333'
    const child = 'b4444444-4444-4444-a444-444444444444'
    const documents = [
        { id: current, type: 'folder', parent: '', name: 'New folder', create: true },
        { id: old, type: 'folder', parent: '', name: 'From tablet' },
        { id: hidden, type: 'folder', parent: '', name: 'Excluded', create: true },
        { id: child, type: 'folder', parent: current, name: 'Nested folder', create: true },
    ]
    const request = (route: string, headers: Record<string, string> = {}, method = 'GET') =>
        relay.fetch(new Request(`http://localhost${route}`, {
            method, headers: { 'x-device-token': device, ...headers },
        }))
    const path = '/api/paired/creations'
    const inventory = '/api/paired/catalogue'
    try {
        relay.store.putDocuments(owner, JSON.stringify({ documents }))
        relay.store.setSyncExclusions(owner, [hidden])
        const head = await request(inventory, {}, 'HEAD')
        const revision = head.headers.get('x-weft-inventory-revision')!
        const hash = (text: string) => new Bun.CryptoHasher('sha256').update(text).digest('hex')
        const scope = hash(JSON.stringify([hidden]))
        const headers = { 'x-weft-inventory-base': revision, 'x-weft-catalogue-exclusions': scope }
        expect((await request(path, headers)).status).toBe(409)
        const first = { ...headers, 'x-weft-first-delivery': '1' }
        const list = await request(path, first)
        expect(list.headers.get('x-weft-first-delivery')).toBe('1')
        expect(await list.json()).toEqual({ documents: [current, child] })
        const baseline = await (await request(path, { ...first, 'x-weft-first-delivery': 'bootstrap' })).json()
        expect(baseline.documents).toEqual([current, child])
        expect(baseline.knownDigests).toContain(hash(`${hash(device)}:${hidden}`))
        expect(JSON.stringify(baseline)).not.toContain(hidden)
        expect((await request(`${path}/${old}`, first)).status).toBe(404)
        const offer = await request(`${path}/${current}`, first)
        expect((await request(`${path}/${current}`, { ...first, 'if-match': '"wrong"' })).status).toBe(412)
        expect((await request(`${path}/${current}`, { ...first, 'if-match': offer.headers.get('etag')! })).status).toBe(200)
        const nested = await request(`${path}/${child}`, first)
        expect((await nested.json()).ancestors).toEqual([current])
        documents[0]!.parent = old
        relay.store.putDocuments(owner, JSON.stringify({ documents }))
        expect((await request(`${path}/${child}`, { ...first, 'if-match': nested.headers.get('etag')! })).status).toBe(412)
        expect((await (await request(`${path}/${child}`, first)).json()).ancestors).toEqual([current, old])
        relay.store.setSyncExclusions(owner, [current])
        expect((await request(path, first)).status).toBe(409)
        expect((await request(inventory, {}, 'HEAD')).headers.get('x-weft-inventory-revision')).toBe(revision)
    } finally {
        relay.stop()
        relay.store.close()
        rmSync(directory, { recursive: true, force: true })
    }
})


test('isolated reports protect creations and move existing notebooks through a parent revision', async () => {
    const relay = startCloud({ db: ':memory:', port: 0, pairedSync: true })
    const owner = 'isolated-catalogue-owner'
    const token = relay.store.mintDeviceToken(owner, 'tablet')
    const folder = 'b1111111-1111-4111-a111-111111111111'
    const notebook = 'b2222222-2222-4222-a222-222222222222'
    const local = 'b3333333-3333-4333-a333-333333333333'
    const page = 'b4444444-4444-4444-a444-444444444444'
    const createdFolder = { id: folder, type: 'folder', parent: '', name: 'From Weft', create: true }
    const stored = { id: notebook, type: 'notebook', parent: '', name: 'Existing', lastModified: 1, pages: [{ id: page }] }
    const report = (documents: unknown[], revision: string, installs: string[] = []) => relay.fetch(new Request('http://localhost/api/paired/first-catalogue', {
        method: 'PUT',
        headers: {
            'x-device-token': token, 'x-weft-inventory-base': revision,
            'x-weft-catalogue-exclusions': relay.store.syncExclusionsRevision(owner),
        },
        body: JSON.stringify({ documents, pairedCreationInstalls: installs, nativeDeletedPages: { [notebook]: [page] } }),
    }))
    const key = new Bun.CryptoHasher('sha256').update(token).digest('hex')
    try {
        const initial = relay.store.deviceInventoryState(owner, token)!.revision
        const scope = relay.store.syncExclusionsRevision(owner)
        relay.store.commitDeviceInventory(owner, token, key, initial, initial, JSON.stringify({ documents: [stored] }), false, scope)
        const revision = relay.store.deviceInventoryState(owner, token)!.revision
        // A browser creates a folder while the tablet is preparing its report.
        relay.store.putDocuments(owner, JSON.stringify({ documents: [createdFolder, stored] }))
        const localFolder = { ...createdFolder, create: undefined, name: 'Different local version', lastModified: 2 }
        const child = { id: local, parent: folder, type: 'folder', name: 'Child' }
        const move = { ...stored, name: 'Tablet rename', lastModified: 2, pages: [] }
        const held = await report([localFolder, child, move], revision)
        expect(held.status).toBe(202)
        expect([...relay.store.deviceManifest(owner, key)]).toEqual([notebook])
        const head = held.headers.get('x-weft-inventory-revision')!
        const offers = relay.store.readPairedCreations(owner, token, key, head, relay.store.syncExclusionsRevision(owner), undefined, true)
        expect(offers).toEqual({ status: 'listed', documents: [folder], knownDigests: undefined })
        const installed = await report([localFolder, child, { ...move, parent: folder, lastModified: 3 }], head, [folder])
        expect(installed.status).toBe(200)
        const revisionAfterInstall = installed.headers.get('x-weft-inventory-revision')!
        const parentRequest = (method: string, body?: unknown) => relay.fetch(new Request('http://localhost/api/paired/parents', {
            method, headers: { 'x-device-token': token, 'x-weft-inventory-base': revisionAfterInstall,
                'x-weft-catalogue-exclusions': scope, 'content-type': 'application/json' },
            ...(body && { body: JSON.stringify(body) }),
        }))
        const { parents } = await (await parentRequest('GET')).json()
        const source = parents.find((entry: { id: string }) => entry.id === notebook)
        expect(source.parent).toBe('')
        expect((await parentRequest('POST', { id: folder, source: parents.find((entry: { id: string }) => entry.id === folder), destination: local, ancestors: [local, folder], requestId: 'a'.repeat(64) })).status).toBe(409)
        const request = { id: notebook, source, destination: folder, ancestors: [folder], requestId: 'b'.repeat(64) }
        const accepted = await parentRequest('POST', request)
        expect(accepted.status).toBe(200)
        const placement = await accepted.json()
        expect(placement).toMatchObject({ parent: folder })
        expect(await (await parentRequest('POST', { ...request, receiptOnly: true })).json()).toEqual(placement)
        expect((await parentRequest('POST', { ...request, ancestors: [], requestId: 'd'.repeat(64) })).status).toBe(409)
        expect((await parentRequest('POST', { ...request, destination: '' })).status).toBe(409)
        expect((await parentRequest('POST', { ...request, destination: '', requestId: 'c'.repeat(64) })).status).toBe(409)
        const docs = JSON.parse(relay.store.getDocuments(owner)).documents
        expect(docs.find((doc: { id: string }) => doc.id === folder).name).toBe('From Weft')
        expect(docs.find((doc: { id: string }) => doc.id === notebook)).toMatchObject({ name: 'Tablet rename', parent: folder, pages: [{ id: page }] })
        expect(relay.store.deviceManifest(owner, key)).toEqual(new Set([folder, notebook, local]))
        const membership = relay.store["db"].query<{ page_catalogue: string }, [string, string, string]>(
            'SELECT page_catalogue FROM device_doc_manifests WHERE user_id=? AND device=? AND doc=?',
        ).get(owner, key, notebook)
        expect(JSON.parse(membership!.page_catalogue)).toEqual([page])
    } finally {
        relay.stop()
        relay.store.close()
    }
})

test('hosted paired routes admit only the selected account and device', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'weft-paired-admission-'))
    const options = { db: join(directory, 'relay.db'), port: 0 }
    let relay = startCloud(options)
    const owner = 'paired-owner'
    const tablet = relay.store.mintDeviceToken(owner, 'paired')
    const sibling = relay.store.mintDeviceToken(owner, 'ordinary')
    const other = relay.store.mintDeviceToken('other-owner', 'other')
    const catalogue = (token: string, path = '/api/paired/catalogue') => relay.fetch(
        new Request(`http://localhost${path}`, { method: 'HEAD', headers: { 'x-device-token': token } }),
    )
    try {
        expect((await catalogue(tablet)).status).toBe(403)
        relay.stop()
        relay.store.close()
        const device = new Bun.CryptoHasher('sha256').update(tablet).digest('hex')
        relay = startCloud({ ...options, pairedSync: { account: owner, device } })
        const allowed = await catalogue(tablet)
        expect(allowed.status).toBe(204)
        expect(allowed.headers.get('x-weft-inventory-revision')).toBeTruthy()
        for (const token of [sibling, other]) {
            const denied = await catalogue(token)
            expect(denied.status).toBe(403)
            expect(denied.headers.has('x-weft-inventory-revision')).toBe(false)
            expect((await catalogue(token, '/api/documents')).status).toBe(204)
        }
    } finally {
        relay.stop()
        relay.store.close()
        rmSync(directory, { recursive: true, force: true })
    }
})

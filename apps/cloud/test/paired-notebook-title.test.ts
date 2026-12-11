import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startCloud } from '../src/server'

const user = 'paired-title-owner'
const doc = 'b1111111-1111-4111-a111-111111111111'
const sibling = 'b2222222-2222-4222-a222-222222222222'

test('paired title CAS preserves scope, rejects ABA, and recovers a durable receipt', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'weft-paired-title-'))
    const db = join(directory, 'relay.db')
    const previousDevMode = process.env.CLOUD_DEV_USER
    process.env.CLOUD_DEV_USER = '1'
    let relay = startCloud({ db, port: 0, pairedSync: true })
    const device = relay.store.mintDeviceToken(user, 'paired tablet')
    const otherDevice = relay.store.mintDeviceToken(user, 'same-account tablet')
    const stranger = relay.store.mintDeviceToken('another-account', 'another-account tablet')
    const docs = { documents: [
        { id: doc, type: 'notebook', name: 'Before', parent: '', pages: [], fieldStamps: { name: 40 } },
        { id: sibling, type: 'notebook', name: 'Unrelated', parent: '', pages: [] },
    ] }
    const state = () => JSON.parse(relay.store.getDocuments(user)) as typeof docs
    const uri = `/api/documents/${doc}/stock-title`
    const request = (method: string, route: string, headers: Record<string, string>, body?: object) =>
        relay.fetch(new Request(`http://localhost${route}`, {
            method, headers: { 'content-type': 'application/json', ...headers },
            ...(body && { body: JSON.stringify(body) }),
        }))
    const read = (credential = device, route = uri) => request('GET', route, { 'x-device-token': credential })
    const write = (body: object, credential = device) => request('PATCH', uri, { 'x-device-token': credential }, body)
    const web = (name: string, id = doc) => request('PATCH', `/api/documents/${id}`,
        { authorization: `Bearer dev:${user}` }, { name })
    const proposal = (value: { name: string; stamp: number; generation: string; authority: string }, name: string) => ({
        requestId: crypto.randomUUID(), name, expectedName: value.name, expectedStamp: value.stamp,
        expectedGeneration: value.generation, authority: value.authority,
    })
    try {
        relay.store.putDocuments(user, JSON.stringify(docs))
        expect((await read(stranger)).status).toBe(404)
        expect((await read(device, '/api/documents/b3333333-3333-4333-a333-333333333333/stock-title')).status).toBe(404)
        expect((await request('GET', uri, { authorization: `Bearer dev:${user}` })).status).toBe(403)
        expect((await request('PATCH', `/api/documents/${doc}`, { 'x-device-token': device }, { name: 'Blocked' })).status).toBe(403)
        const before = await (await read()).json()
        expect(before).toMatchObject({ name: 'Before', stamp: 40 })

        // Existing catalogue writes can carry a different title at an equal stamp.
        // Restoring the earlier name and field stamp must still invalidate its CAS.
        const intermediate = state()
        intermediate.documents[0]!.name = 'Same-stamp intermediate'
        relay.store.putDocuments(user, JSON.stringify(intermediate))
        relay.store.putDocuments(user, JSON.stringify(docs))
        const afterABA = await (await read()).json()
        expect(afterABA).toMatchObject({ name: before.name, stamp: before.stamp })
        expect(afterABA.generation).not.toBe(before.generation)
        expect((await write(proposal(before, 'Stale tablet title'))).status).toBe(409)
        expect(state().documents[0]!.name).toBe('Before')

        const ambiguous = state()
        ambiguous.documents.push({ ...ambiguous.documents[0]!, name: "A different duplicate title" })
        relay.store.putDocuments(user, JSON.stringify(ambiguous))
        expect((await read()).status).toBe(404)
        relay.store.putDocuments(user, JSON.stringify(docs))
        const qualified = await (await read()).json()
        expect(qualified.generation).not.toBe(afterABA.generation)
        expect((await write(proposal(afterABA, 'Stale ambiguous title'))).status).toBe(409)

        // A separate document's mutation is not a title precondition failure.
        expect((await web('Sibling changed', sibling)).status).toBe(200)
        expect((await (await read()).json()).generation).toBe(qualified.generation)
        const unchanged = proposal(qualified, qualified.name)
        expect(await (await write(unchanged)).json()).toMatchObject({ name: qualified.name, replayed: false })
        expect((await write({ ...unchanged, name: 'Reused no-op request' })).status).toBe(409)
        const committed = proposal(qualified, 'Paired title')
        const response = await write(committed)
        expect(response.status).toBe(200)
        const receipt = await response.json()
        expect(receipt).toMatchObject({ name: 'Paired title', replayed: false })
        expect(receipt.generation).not.toBe(qualified.generation)
        expect(receipt.stamp).toBeGreaterThan(qualified.stamp)
        expect(state().documents).toEqual([
            { ...docs.documents[0], name: 'Paired title', fieldStamps: { name: receipt.stamp } },
            { ...docs.documents[1], name: 'Sibling changed',
                lastModified: state().documents[1]!.lastModified,
                fieldStamps: { name: state().documents[1]!.lastModified } },
        ])
        expect(JSON.stringify(state())).not.toContain(committed.requestId)
        expect(JSON.stringify(state())).not.toContain(receipt.generation)

        // The response may have been lost before the relay recycled. An old
        // receipt proves that write, while the current visible name stays newer.
        expect((await web('Newer browser title')).status).toBe(200)
        relay.stop()
        relay.store.close()
        relay = startCloud({ db, port: 0, pairedSync: true })
        const replay = await write(committed)
        expect(await replay.json()).toEqual({ ...receipt, replayed: true })
        expect(await (await write(unchanged)).json()).toMatchObject({
            name: qualified.name, stamp: qualified.stamp, generation: qualified.generation, replayed: true,
        })
        expect((await write({ ...committed, name: 'Reused receipt' })).status).toBe(409)
        expect((await write(committed, otherDevice)).status).toBe(409)
        expect(state().documents[0]!.name).toBe('Newer browser title')

        const visible = await (await read()).json()
        relay.store.setSyncExclusions(user, [doc])
        expect((await read()).status).toBe(403)
        expect((await write(proposal(visible, 'Excluded title'))).status).toBe(403)
        relay.store.setSyncExclusions(user, [])
        const hidden = state()
        hidden.documents[0]!.parent = 'trash'
        relay.store.putDocuments(user, JSON.stringify(hidden))
        expect((await read()).status).toBe(404)
        expect((await write(proposal(visible, 'Do not restore'))).status).toBe(404)
        expect(state().documents[0]).toMatchObject({ name: 'Newer browser title', parent: 'trash' })
        relay.store.stageAccountPurge(user)
        expect(relay.store.getDocuments(user)).toBe('{"documents":[]}')
        expect((await read()).status).toBe(401)
    } finally {
        relay.stop()
        relay.store.close()
        rmSync(directory, { recursive: true, force: true })
        if (previousDevMode === undefined) delete process.env.CLOUD_DEV_USER
        else process.env.CLOUD_DEV_USER = previousDevMode
    }
})

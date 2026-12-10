import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startCloud } from '../src/server'

test('first delivery offers new Weft entries without changing the tablet inventory', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'weft-first-delivery-'))
    const relay = startCloud({ db: join(directory, 'relay.db'), port: 0 })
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

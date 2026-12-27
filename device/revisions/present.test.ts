import { beforeAll, expect, test } from 'bun:test'
import { testDatabase } from '../../apps/cloud/test/postgres'
import { startCloud } from '../../apps/cloud/src/server'
import { init, MemoryStorage, newNotebookKey } from './client'
import { Stream } from './stream'
import { Vault } from '../target/revisions/weft_revisions.js'

beforeAll(async () => {
    await init({ module_or_path: await Bun.file(new URL('../target/revisions/weft_revisions_bg.wasm', import.meta.url)).arrayBuffer() })
})

test('restart reuses staged pieces and a later signed reference reuses committed ciphertext', async () => {
    await using db = await testDatabase()
    const relay = await startCloud({ db: db.url, port: 0, testLocal: true })
    const profile = newNotebookKey('http://127.0.0.1:' + relay.port)
    const { key } = await relay.store.mintApiKey('user', 'resume')
    const store = new MemoryStorage()
    let puts = 0, bytes = 0, appends = 0, probes = 0, controlBytes = 0
    const open = () => {
        const stream = new Stream(profile, { store, token: async () => key })
        const request = stream.request.bind(stream)
        stream.request = async (path, init = {}) => {
            const response = await request(path, init)
            if (path.endsWith('/present')) {
                probes++
                controlBytes += new TextEncoder().encode(String(init.body)).length
                controlBytes += (await response.clone().arrayBuffer()).byteLength
            }
            if (path.endsWith('/append')) appends++
            if (init.method === 'PUT') {
                bytes += (init.body as Uint8Array).byteLength
                if (++puts === 2) {
                    await response.body?.cancel()
                    throw Error('lost final object reply')
                }
            }
            return response
        }
        return stream
    }
    const content = new Uint8Array(4_200_000).fill(31)
    const first = open()
    try {
        await first.pull()
        await expect(first.commit(new Map([['api/scan', content]]))).rejects.toThrow('lost final object reply')
        expect(probes).toBe(0)
        expect(appends).toBe(0)
        const pending = await first.cache.pending()
        expect(pending).toHaveLength(1)
        expect(pending[0]!.objects).toHaveLength(2)
        first.close()
        const retry = open()
        try {
            await retry.sync()
            expect(await retry.cache.pending()).toEqual([])
            await retry.commit(new Map([['api/printed', content]]))
            const saves = await retry.cache.saved()
            expect(saves).toHaveLength(2)
            expect(saves[0]).toEqual(pending[0]!)
            expect(saves[1]!.objects).toEqual(pending[0]!.objects)
        } finally { retry.close() }
        const peer = new Stream(profile, { store: new MemoryStorage(), token: async () => key })
        try {
            await peer.pull()
            for (const name of ['api/scan', 'api/printed']) {
                const value = await peer.read(peer.version(), name)
                expect(value && Buffer.compare(value, content)).toBe(0)
            }
        } finally { peer.close() }
        const counts = { puts, bytes, appends, probes, controlBytes }
        console.info('interrupted two-piece upload plus committed reuse', counts)
        expect({ puts, bytes, appends, probes }).toEqual({ puts: 2, bytes: 4_200_082, appends: 2, probes: 2 })
        expect(controlBytes).toBeLessThan(1024)
    } finally {
        if (!first.signal.aborted) first.close()
        await relay.stop()
        relay.store.close()
    }
}, 180_000)

test('only announced, exact checks for this generation can skip a verified object', async () => {
    const stream = new Stream(newNotebookKey('http://127.0.0.1:1'), {
        store: new MemoryStorage(), token: async () => { throw Error('no network') },
    })
    const data = new Uint8Array(128 << 10).fill(91)
    const id = Vault.id(data), objects = new Map([[id, data]])
    const inventory = { version: 3, generation: 0, checkpoints: [], tag: '0'.repeat(64), have: [] }
    let capability = false, probes = 0, puts = 0
    let reply: unknown = { generation: 0, present: [id] }
    stream.request = async (path, init = {}) => {
        if (path.endsWith('/inventory'))
            return Response.json(inventory, { headers: capability ? { 'x-weft-object-check': '1' } : {} })
        if (path.endsWith('/present')) {
            probes++
            if (reply === 404) throw Object.assign(Error('old node'), { status: 404 })
            return Response.json(reply)
        }
        expect(init.method).toBe('PUT')
        puts++
        return Response.json({ ok: true })
    }
    try {
        await stream.inventory()
        await stream.stage({ objects })
        expect([probes, puts]).toEqual([0, 1])
        capability = true
        await stream.inventory()
        await stream.stage({ objects })
        data[0] = 9
        await expect(stream.stage({ objects })).rejects.toThrow('Incorrect local attachment')
        data[0] = 91
        for (reply of [{ generation: 1, present: [id] }, { generation: 0, present: [id, id] },
            { generation: 0, present: ['9'.repeat(64)] }, null, {}, [0, [id]],
            { generation: 0, present: [id], extra: true }, { generation: 0, present: ['0'.repeat(1024)] }])
            await expect(stream.stage({ objects })).rejects.toThrow('Invalid encrypted object response')
        expect(puts).toBe(1)
        reply = 404
        await stream.stage({ objects })
        await stream.stage({ objects })
        expect([probes, puts]).toEqual([11, 3])
        await stream.inventory()
        const small = new Uint8Array(40 << 10)
        await stream.stage({ objects: new Map([[Vault.id(small), small]]) })
        expect([probes, puts]).toEqual([11, 4])
    } finally { stream.close() }
})

test('check at most eight exact IDs per request and upload only misses', async () => {
    const stream = new Stream(newNotebookKey('http://127.0.0.1:1'), {
        store: new MemoryStorage(), token: async () => { throw Error('no network') },
    })
    const objects = new Map<string, Uint8Array>()
    for (let i = 0; i < 19; i++) {
        const value = new Uint8Array(48 << 10).fill(i)
        objects.set(Vault.id(value), value)
    }
    let allHeld = false
    const groups: string[][] = [], puts: string[] = []
    stream.request = async (path, init = {}) => {
        if (path.endsWith('/inventory'))
            return Response.json({ version: 3, generation: 2, checkpoints: [], tag: '0'.repeat(64), have: [] },
                { headers: { 'x-weft-object-check': '1' } })
        if (path.endsWith('/present')) {
            const { ids, generation } = JSON.parse(String(init.body))
            expect(generation).toBe(2)
            groups.push(ids)
            return Response.json({ generation, present: allHeld ? ids : ids.slice(1) })
        }
        puts.push(path.split('/').at(-1)!)
        return Response.json({ ok: true })
    }
    try {
        await stream.inventory()
        await stream.stage({ objects })
        expect(groups.map(group => group.length)).toEqual([8, 8, 3])
        expect(groups.flat()).toEqual([...objects.keys()])
        expect(puts).toEqual(groups.map(group => group[0]!))

        allHeld = true
        groups.length = puts.length = 0
        await stream.stage({ objects: new Map([...objects].slice(0, 9)) })
        expect(groups.map(group => group.length)).toEqual([8, 1])
        expect(puts).toEqual([])
    } finally { stream.close() }
})

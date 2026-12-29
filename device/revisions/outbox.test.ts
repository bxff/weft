import { beforeAll, expect, test } from 'bun:test'
import { testDatabase } from '../../apps/cloud/test/postgres'
import { startCloud } from '../../apps/cloud/src/server'
import { init, MemoryStorage, newNotebookKey } from './client'
import { randomKey, Stream } from './stream'

beforeAll(async () => {
    await init({ module_or_path: await Bun.file(new URL('../target/revisions/weft_revisions_bg.wasm', import.meta.url)).arrayBuffer() })
})

class Disk extends MemoryStorage {
    acknowledgements = 0
    override update: MemoryStorage['update'] = (keys, change) => {
        if (keys.some(k => k.startsWith('v3/send/')) && keys.some(k => k.includes('/retired/')) &&
            !keys.some(k => k.includes('/save/'))) this.acknowledgements++
        return super.update(keys, change)
    }
}

test('offline attachments are staged once and a lost append reply recovers every signed save', async () => {
    await using db = await testDatabase()
    const cloud = await startCloud({ db: db.url, port: 0, testLocal: true })
    const disk = new Disk()
    const profile = newNotebookKey('http://127.0.0.1:' + cloud.port)
    const { key } = await cloud.store.mintApiKey('user', 'outbox')
    let appends = 0, puts = 0, bytes = 0
    const open = (store = disk) => {
        const stream = new Stream(profile, { store, token: async () => key })
        const send = stream.request.bind(stream)
        stream.request = async (path, init = {}) => {
            const response = await send(path, init)
            if (init.method === 'PUT') {
                puts++
                bytes += (init.body as Uint8Array).byteLength
            }
            if (path.endsWith('/append') && ++appends === 1) {
                await response.body?.cancel()
                throw Error('lost append reply')
            }
            return response
        }
        return stream
    }
    const image = new Uint8Array(96 << 10).fill(18)
    const changed = image.slice()
    changed[changed.length - 1] = 19
    const first = open()
    try {
        await first.pull()
        for (let i = 0; i < 12; i++) {
            const make = await first.edits(new Map([['api/photo/' + i, i === 11 ? changed : image]]))
            await first.append(() => ({ batch: make() }))
        }
        const pending = await first.cache.pending()
        expect(pending).toHaveLength(12)
        expect(new Set(pending.flatMap(save => save.objects)).size).toBe(2)
        disk.acknowledgements = 0
        await expect(first.sync()).rejects.toThrow('lost append reply')
        expect(await first.cache.pending()).toEqual(pending)
        expect(disk.acknowledgements).toBe(0)
        first.close()
        const recovered = open(), peer = open(new Disk())
        try {
            await recovered.sync()
            await peer.pull()
            expect(await recovered.cache.pending()).toEqual([])
            expect(await peer.cache.saved()).toEqual(pending)
            expect(await peer.read(peer.version(), 'api/photo/0')).toEqual(image)
            expect(await peer.read(peer.version(), 'api/photo/11')).toEqual(changed)
            const counts = { appends, puts, bytes, acks: disk.acknowledgements }
            console.info('12 offline saves with one lost reply', counts)
            expect(counts).toEqual({ appends: 1, puts: 2, bytes: 2 * (image.length + 41), acks: 1 })
        } finally { recovered.close(); peer.close() }
    } finally {
        if (!first.signal.aborted) first.close()
        await cloud.stop()
        cloud.store.close()
    }
}, 120_000)

test('failed staging never carries an earlier PUT into another sync attempt', async () => {
    await using db = await testDatabase()
    const cloud = await startCloud({ db: db.url, port: 0, testLocal: true })
    const profile = newNotebookKey('http://127.0.0.1:' + cloud.port)
    const { key } = await cloud.store.mintApiKey('user', 'retry')
    const stream = new Stream(profile, { store: new Disk(), token: async () => key })
    try {
        await stream.pull()
        for (let i = 0; i < 3; i++) {
            const bytes = new Uint8Array(48 << 10).fill(i === 2 ? 7 : 6)
            const make = await stream.edits(new Map([['api/scan/' + i, bytes]]))
            await stream.append(() => ({ batch: make() }))
        }
        const pending = await stream.cache.pending()
        const unique = [...new Set(pending.flatMap(save => save.objects))]
        expect(unique).toHaveLength(2)
        const puts: string[] = []
        const request = stream.request.bind(stream)
        stream.request = async (path, init = {}) => {
            if (init.method === 'PUT') {
                puts.push(path.split('/').at(-1)!)
                if (puts.length === 2) throw Error('staging interrupted')
            }
            return request(path, init)
        }
        await expect(stream.sync()).rejects.toThrow('staging interrupted')
        expect(await stream.cache.pending()).toEqual(pending)
        await stream.sync()
        expect(puts).toEqual([...unique, ...unique])
        expect(await stream.cache.pending()).toEqual([])
        expect(await stream.cache.saved()).toEqual(pending)
    } finally {
        stream.close()
        await cloud.stop()
        cloud.store.close()
    }
}, 120_000)

test('queued copies of a photo retain every reseal input when the account rotates offline', async () => {
    await using db = await testDatabase()
    const cloud = await startCloud({ db: db.url, port: 0, testLocal: true })
    const profile = newNotebookKey('http://127.0.0.1:' + cloud.port)
    const disk = new Disk()
    const old = await cloud.store.mintApiKey('user', 'before rotation')
    const first = new Stream(profile, { store: disk, token: async () => old.key })
    const image = new Uint8Array(64 << 10).fill(17)
    try {
        await first.pull()
        const next = { ...profile, key: profile.key + '.' + first.tag + randomKey() }
        for (const name of ['api/a', 'api/b', 'api/c']) {
            const make = await first.edits(new Map([[name, image]]))
            await first.append(() => ({ batch: make() }))
        }
        const pending = await first.cache.pending()
        expect(pending.map(save => save.generation)).toEqual([0, 0, 0])
        const prior = new Set(pending.flatMap(save => save.objects))
        expect(prior.size).toBe(1)
        first.close()

        // Only advance the disposable fixture's account. Use a new client
        // credential and key chain while retaining the old offline queue.
        await cloud.store.sql`UPDATE accounts SET generation=1 WHERE user_id='user'`
        const { key } = await cloud.store.mintApiKey('user', 'after rotation')
        const open = (store: Disk) => new Stream(next, { store, token: async () => key, generation: 1 })
        const retry = open(disk)
        const puts: string[] = []
        const request = retry.request.bind(retry)
        retry.request = async (path, init = {}) => {
            if (init.method === 'PUT') puts.push(path.split('/').at(-1)!)
            return request(path, init)
        }
        try {
            await retry.sync()
            expect(await retry.cache.pending()).toEqual([])
        } finally { retry.close() }

        const peer = open(new Disk())
        try {
            await peer.pull()
            const saves = await peer.cache.saved()
            expect(saves.map(s => s.commitment)).toEqual(pending.map(s => s.commitment))
            expect(saves.map(s => s.signature)).toEqual(pending.map(s => s.signature))
            expect(saves.map(s => s.generation)).toEqual([1, 1, 1])
            const objects = new Set(saves.flatMap(save => save.objects))
            expect(objects.size).toBeGreaterThan(0)
            expect(puts.sort()).toEqual([...objects].sort())
            expect(puts.some(id => prior.has(id))).toBeFalse()
            for (const name of ['api/a', 'api/b', 'api/c'])
                expect(await peer.read(peer.version(), name)).toEqual(image)
        } finally { peer.close() }
    } finally {
        if (!first.signal.aborted) first.close()
        await cloud.stop()
        cloud.store.close()
    }
}, 120_000)

import { beforeAll, expect, test, vi } from 'bun:test'
import { init, MemoryStorage, newNotebookKey } from './client'
import { Stream, type ReplayProgress } from './stream'
import type { Save } from './browser'

beforeAll(async () => {
    await init({ module_or_path: await Bun.file(new URL('../target/revisions/weft_revisions_bg.wasm', import.meta.url)).arrayBuffer() })
})

// Deliver genuine signed saves in reverse so that a failed transaction
// leaves a hole, even though the reader has already seen the highest ID.
async function fixture(count: number, attachment = -1, bytes = 0) {
    const key = newNotebookKey('http://127.0.0.1:1')
    const token = async () => { throw Error('Unexpected connection') }
    const writer = new Stream(key, { store: new MemoryStorage(), token, generation: 1 })
    const stop = new AbortController()
    const commits: number[] = [], batches: number[][] = []
    const progress: ReplayProgress = { inputTurn: async () => {}, verified: (_, n) => commits.push(n) }
    const store = new MemoryStorage()
    const reader = new Stream(key, { store, token, signal: stop.signal, replayProgress: progress })
    for (let i = 1; i <= count; i++) {
        const value = i === attachment ? new Uint8Array(1 << 20)
            : bytes ? crypto.getRandomValues(new Uint8Array(bytes)) : Uint8Array.of(i)
        const build = await writer.edits(new Map([[i === attachment ? 'pdf' : 'custom', value]]))
        await writer.append(() => ({ batch: build() }))
    }
    const records = (await writer.cache.pending()).reverse()
    const view = { version: 3, generation: 1, have: JSON.parse(writer.log.have()), tag: writer.log.tag(), checkpoints: [] }
    const control = { fail: 0, rewrite: (s: Save[]) => s }
    reader.request = async (path, init) => {
        if (path.endsWith('/inventory')) return Response.json(view)
        const id = path.split('/objects/')[1]
        if (id) return new Response(new Uint8Array((await writer.cache.object(id))!))
        if (!path.endsWith('/read')) throw Error('Unexpected request')
        const { want } = JSON.parse(String(init?.body)) as { want: typeof view.have }
        const saves = records.filter(save => want.some((entry: { writer: string; ranges: [number, number][] }) =>
            entry.writer === save.writer && entry.ranges.some(([lo, hi]) => lo <= save.seq && save.seq <= hi)))
        return Response.json({ saves: control.rewrite(saves) })
    }
    const cache = reader.cache.receive.bind(reader.cache)
    reader.cache.receive = async (batch, ...args) => {
        batches.push(batch.map(s => s.seq))
        if (batches.length === control.fail) throw Error('Cache write interrupted')
        return cache(batch, ...args)
    }
    return { writer, reader, control, commits, batches, progress, records, stop, key, store, token,
        [Symbol.dispose]() { reader.close(); writer.close() } }
}

test('small foreground downloads are verified individually and cached in order around attachments', async () => {
    using f = await fixture(37, 19)
    await f.reader.pull()
    expect(f.batches.map(batch => batch.length)).toEqual([16, 2, 1, 16, 2])
    expect(f.batches.flat()).toEqual(f.records.map(s => s.seq))
    expect(f.commits).toEqual([16, 18, 19, 35, 37])
    expect(f.reader.log.tag()).toBe(f.writer.log.tag())
    expect((await f.reader.read(f.reader.version(), 'pdf'))?.length).toBe(1 << 20)
    expect(await f.reader.cache.pending()).toHaveLength(0)
})

test('a failed opening write retains the exact gap and verifies every retry', async () => {
    for (const fail of [1, 2, 3]) {
        using f = await fixture(33)
        f.control.fail = fail
        await expect(f.reader.pull()).rejects.toThrow('Cache write interrupted')
        expect(await f.reader.cache.saved()).toHaveLength(16 * (fail - 1))
        expect(f.commits).toHaveLength(fail - 1)
        await f.reader.pull()
        expect(await f.reader.cache.saved()).toHaveLength(33)
        expect(f.reader.log.tag()).toBe(f.writer.log.tag())
        const reopened = new Stream(f.key, { store: f.store, token: f.token })
        try {
            await reopened.local()
            expect(reopened.log.tag()).toBe(f.writer.log.tag())
        } finally { reopened.close() }
    }
})

test('a bad save cannot enter a shared cache write, and a retry can finish it', async () => {
    for (const rewrite of [
        (s: Save) => ({ ...s, signature: '0'.repeat(128) }),
        (s: Save) => ({ ...s, generation: s.generation + 1 }),
        (s: Save) => ({ ...s, body: s.body.slice(4) }),
        (_: Save, prior: Save) => prior,
    ]) {
        using f = await fixture(21)
        f.control.rewrite = rows => rows.map((s, i) => i === 18 ? rewrite(s, rows[i - 1]!) : s)
        await expect(f.reader.pull()).rejects.toBeDefined()
        expect(await f.reader.cache.saved()).toHaveLength(16)
        expect(f.commits).toEqual([16])
        f.control.rewrite = rows => rows
        await f.reader.pull()
        expect(await f.reader.cache.saved()).toHaveLength(21)
        expect(f.reader.log.tag()).toBe(f.writer.log.tag())
    }
})

test('Cancel during a local replay stops before accepting another save and leaves every durable entry intact', async () => {
    using f = await fixture(32)
    delete f.progress.inputTurn
    await f.reader.pull()
    expect(f.batches).toHaveLength(32)
    const stop = new AbortController()
    let count = 0
    const now = vi.spyOn(performance, 'now').mockImplementation(() => count * 7)
    const observer = {
        verified() { count++ },
        async inputTurn() { stop.abort(Error('Closed during replay')) },
    }
    const local = new Stream(f.key, { store: f.store, token: f.token, replayProgress: observer, signal: stop.signal })
    try {
        await expect(local.local()).rejects.toThrow('Closed during replay')
        expect(count).toBe(1)
        expect(await local.cache.saved()).toHaveLength(32)
    } finally { now.mockRestore(); local.close() }
})

test('opening groups respect the byte cap as well as the record cap', async () => {
    using f = await fixture(15, -1, 16 << 10)
    await f.reader.pull()
    expect(f.batches.length).toBeGreaterThan(1)
    expect(f.batches.length).toBeLessThan(15)
    for (const batch of f.batches) {
        const saves = f.records.filter(save => batch.includes(save.seq))
        expect(saves.reduce((sum, row) => sum + row.header.length + row.body.length, 0)).toBeLessThanOrEqual(128 << 10)
    }
})

test('Cancel between downloaded groups keeps only the committed prefix and the next browser fills its gaps', async () => {
    using f = await fixture(32)
    f.progress.verified = () => f.stop.abort(Error('Cancelled'))
    await expect(f.reader.pull()).rejects.toThrow('Cancelled')
    expect(await f.reader.cache.saved()).toHaveLength(16)
    const reopened = new Stream(f.key, { store: f.store, token: f.token, replayProgress: { inputTurn: async () => {} } })
    reopened.request = f.reader.request
    try {
        await reopened.pull()
        expect(await reopened.cache.saved()).toHaveLength(32)
        expect(reopened.log.tag()).toBe(f.writer.log.tag())
    } finally { reopened.close() }
})

test('finishing the opening view mid-read never drops a verified save or enables batching on later pulls', async () => {
    using f = await fixture(21)
    const seen: number[] = []
    f.progress.verified = (_, n) => {
        seen.push(n)
        delete f.progress.inputTurn
        delete f.progress.verified
    }
    await f.reader.pull()
    expect(seen).toEqual([16])
    expect(f.batches.map(batch => batch.length)).toEqual([16, 1, 1, 1, 1, 1])
    expect(f.batches.flat()).toEqual(f.records.map(record => record.seq))
    expect(f.reader.log.tag()).toBe(f.writer.log.tag())
    await f.reader.pull()
    expect(f.batches).toHaveLength(6)
    expect(await f.reader.cache.pending()).toHaveLength(0)
})

test('a replay after notification reads past an older local snapshot', async () => {
    using f = await fixture(1)
    await f.reader.local()
    const first = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    const pair = f.store.getPair.bind(f.store)
    let reads = 0
    f.store.getPair = async (key, other) => {
        const snapshot = await pair(key, other)
        if (key.endsWith('/changed') && ++reads === 1) {
            first.resolve()
            await release.promise
        }
        return snapshot
    }
    const earlier = f.reader.local()
    await first.promise
    await f.reader.cache.receive(f.records)
    const replay = f.reader.local(true)
    release.resolve()
    await Promise.all([earlier, replay])
    expect(f.reader.log.tag()).toBe(f.writer.log.tag())
    expect(reads).toBe(2)
})

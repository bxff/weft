import { beforeAll, expect, spyOn, test } from 'bun:test'
import { decode, order, prepare, proposed, requested, SLOTS, type Entry } from '../../apps/cloud/src/pack-codec'
import { new_catalogue } from '../target/revisions/weft_revisions.js'
import { EditSet, init, Library, MemoryStorage, newNotebookKey, type SaveHeader } from './client'
import { Stream, unpack } from './stream'

beforeAll(async () => {
    await init({ module_or_path: await Bun.file(new URL('../target/revisions/weft_revisions_bg.wasm', import.meta.url)).arrayBuffer() })
})

const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value))
const relay = 'https://relay.invalid'
const ranges = (wanted: string): [number, number][] => JSON.parse('[' + wanted.slice(1, -1) + ']')
const token = async () => 'synthetic'

async function fixture() {
    const store = new MemoryStorage(), document = crypto.randomUUID()
    const rootKey = newNotebookKey(relay), book = newNotebookKey(relay)
    const stream = new Stream(book, { store, token, generation: 1 })
    const entries: Entry[] = [], all: SaveHeader[] = []
    function add(writer: number, seq: number, counter = seq) {
        const seed = writer.toString(16).padStart(64, '0')
        // All writers tie on physical time. Device time is deliberately skewed.
        const now = writer % 7 + 1
        const { save, clock } = unpack(stream.log.prepare(JSON.stringify({
            seed, seq, previous: [100, counter], now, generation: 1, kind: 'edit',
        }), new EditSet(), stream.version()))
        entries.push(...prepare(book.library, [save]))
        all.push({ writer: save.writer, sequence: seq, revision: save.commitment, time: now, action: 'edit', clock })
    }
    add(1, 1)
    const root = new Stream(rootKey, { store, token, generation: 1 })
    const [metadata] = JSON.parse(new TextDecoder().decode(new_catalogue(encode({
        name: 'A', parent: '', createdTime: 1000, orientation: 'portrait', pages: [{ id: crypto.randomUUID() }],
    }))))
    const edits = new EditSet()
    edits.put('directory', undefined, encode([{
        document, metadata: JSON.stringify(metadata),
        book: { library: book.library, key: book.key, revision: all[0]!.revision, kind: 'notebook' },
    }]))
    const { save, objects } = root.prepare(edits, 'directory')
    await root.cache.receive([save], objects)
    root.close()
    const file = JSON.stringify({ version: 2, ...rootKey, revision: save.commitment })
    const library = await Library.recover(file, relay, token, store, undefined, 'local', { generation: 1 })
    const reads: number[] = []
    let inventories = 0
    const options = {
        limit: SLOTS,
        rateLimited: false,
        adjust: (_headers: ReturnType<typeof decode>[]) => {},
    }
    const send = async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) === relay + stream.path + 'inventory') {
            inventories++
            const have = proposed(entries.sort(order)).map(({ writer, wanted }) => ({ writer, ranges: ranges(wanted) }))
            return Response.json({ version: 3, generation: 1, have, tag: '0'.repeat(64), checkpoints: [] })
        }
        expect(String(input)).toBe(relay + stream.path + 'read')
        const { want, headers } = JSON.parse(String(init?.body))
        expect(headers).toBe(true)
        const byWriter = new Map(requested(want).map(({ writer, wanted }) => [writer, ranges(wanted)]))
        const batch = entries.filter(e => byWriter.get(e.writer)?.some(([a, b]) => a <= e.seq && e.seq <= b))
        expect(batch.length).toBeLessThanOrEqual(SLOTS)
        const saves = batch.slice(0, options.limit).map(e => decode(book.library, e, true)).reverse()
        reads.push(saves.length)
        if (options.rateLimited) return new Response(null, { status: 429, headers: { 'retry-after': '3' } })
        options.adjust(saves)
        return Response.json({ saves, more: batch.length > saves.length })
    }
    const spy = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(send, { preconnect: fetch.preconnect }))
    const expected = () => [...all].sort((a, b) => b.clock[1] - a.clock[1] || b.writer.localeCompare(a.writer))
    return {
        library, add, expected, reads, options, query: () => library.recentSaves(document),
        inventories: () => inventories, local: () => store.keys('v3/' + book.library),
        close() { spy.mockRestore(); library.close(); stream.close() },
    }
}

test('cold save headers follow sparse available slots, freezing inventory across pages', async () => {
    const f = await fixture()
    try {
        for (let i = 2; i <= 41; i++) f.add(1, i * 2)
        f.add(2, 7)
        f.options.limit = 9
        const page = await f.query()
        const expected = f.expected()
        expect(page.saves).toEqual(expected.slice(0, 30))
        expect(f.reads).toEqual([9, 9, 9, 4])
        f.add(1, 81)
        f.add(1, 83)
        const older = await page.earlier!()
        expect(older.saves).toEqual(expected.slice(30))
        expect(older.earlier).toBeUndefined()
        older.saves.find(row => row.sequence === 7)!.clock[1] = 99
        expect((await page.earlier!()).saves).toEqual(expected.slice(30))
        expect(f.inventories()).toBe(1)
        expect((await f.query()).saves).toEqual(f.expected().slice(0, 30))
        expect(await f.local()).toEqual([])
    } finally { f.close() }
})

test('more than 30 writers need one head each and only 29 more per leading writer, including ties', async () => {
    const f = await fixture()
    try {
        for (let writer = 1; writer <= 60; writer++)
            for (let seq = writer === 1 ? 2 : 1; seq <= 32; seq++) f.add(writer, seq)
        const expected = f.expected()
        let page = await f.query()
        expect(page.saves).toEqual(expected.slice(0, 30))
        expect(f.reads).toEqual([60, SLOTS, 30 * 29 - SLOTS])
        // The leading 30 alternate on every page. All verified tails fit
        // in the bounded cache, so each slot should be fetched just once.
        const seen = [...page.saves]
        while (page.earlier) {
            page = await page.earlier()
            seen.push(...page.saves)
        }
        expect(seen).toEqual(expected)
        expect(f.reads.reduce((n, rows) => n + rows, 0)).toBe(seen.length)
        expect(f.inventories()).toBe(1)
        expect(await f.local()).toEqual([])
    } finally { f.close() }
}, 30_000)

test('large sparse slots can be read without expanding any missing positions', async () => {
    const f = await fixture()
    try {
        f.add(1, Number.MAX_SAFE_INTEGER, 9)
        const page = await f.query()
        expect(page.saves).toEqual(f.expected())
        expect(page.earlier).toBeUndefined()
    } finally { f.close() }
})

test('missing, repeated, corrupt and out-of-order headers cannot produce a plausible history', async () => {
    const f = await fixture()
    try {
        f.add(1, 2)
        f.options.adjust = headers => { headers.length = 0 }
        await expect(f.query()).rejects.toThrow()
        f.options.adjust = headers => { headers[1] = headers[0]! }
        await expect(f.query()).rejects.toThrow()
        f.options.adjust = headers => { Object.assign(headers[0]!, { bodyHash: '0'.repeat(64) }) }
        await expect(f.query()).rejects.toBeDefined()
        f.options.adjust = () => {}
        f.add(1, 3, 1)
        await expect(f.query()).rejects.toThrow()
        expect(await f.local()).toEqual([])
    } finally { f.close() }
})

test('a frozen header cursor observes cancellation and library closure', async () => {
    const f = await fixture()
    try {
        for (let seq = 2; seq <= 31; seq++) f.add(1, seq)
        const { earlier } = await f.query()
        await expect(earlier!(AbortSignal.abort())).rejects.toThrow()
        f.library.close()
        await expect(earlier!()).rejects.toThrow('Library closed')
        expect(f.reads).toEqual([30])
    } finally { f.close() }
})

test('cancel a frozen header read during the relay retry delay', async () => {
    const f = await fixture()
    try {
        for (let seq = 2; seq <= 31; seq++) f.add(1, seq)
        const { earlier } = await f.query()
        f.options.rateLimited = true
        const stop = new AbortController()
        const result = earlier!(stop.signal).catch(error => error)
        await Bun.sleep(0)
        expect(f.reads).toEqual([30, 1])
        stop.abort()
        expect(await Promise.race([result, Bun.sleep(0)])).toBe(stop.signal.reason)
        expect(f.reads).toEqual([30, 1])
        f.options.rateLimited = false
        expect((await earlier!()).saves).toEqual(f.expected().slice(30))
    } finally { f.close() }
})

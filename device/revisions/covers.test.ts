import { beforeAll, expect, test } from 'bun:test'
import { crc32, deflateSync } from 'node:zlib'
import init, { ClientLog, Vault } from '../target/revisions/weft_revisions.js'
import { MemoryStorage } from '../../packages/sync-engine/src/storage'
import { coverSlot, selectedPage, coverInput, legacyCover, paperPacket } from './covers'
import { PreviewBudget, Stream, randomKey } from './stream'
import { blankNotebook, EditSet, Library, newNotebookKey } from './client'
import { LocalLog } from './browser'

beforeAll(async () => {
    await init({ module_or_path: await Bun.file(new URL('../target/revisions/weft_revisions_bg.wasm', import.meta.url)).arrayBuffer() })
})

test('explicit cover, automatic page, retired selection and legacy catalogues use live order only', () => {
    const pages = ['a', 'c', 'b']
    const v2 = { formatVersion: 2, cPages: { lastOpened: { value: 'b' } } }
    expect(selectedPage(pages, { ...v2, coverPageNumber: 1 }, {})).toBe('c')
    expect(selectedPage(pages, { ...v2, coverPageNumber: -1 }, {})).toBe('b')
    expect(selectedPage(pages, v2, { lastOpenedPage: 0 })).toBe('b')
    expect(selectedPage(['a', 'c'], v2, { lastOpenedPage: 1 })).toBe('a')
    expect(selectedPage(pages, {}, { lastOpenedPage: 1 })).toBe('c')
    expect(selectedPage(pages, {}, {})).toBe('a')
    expect(selectedPage(pages, { coverPageNumber: 90 }, {})).toBe('a')
    expect(selectedPage([], v2, {})).toBeUndefined()
})

test('preview slots survive notebook body eviction but reject wrong scopes, keys, changed listings and corrupt old data', async () => {
    const disk = new MemoryStorage()
    const vault = new Vault(new Uint8Array(16).fill(2), Vault.generate_key())
    const other = new Vault(new Uint8Array(16).fill(2), Vault.generate_key())
    const root = new ClientLog(vault), foreign = new ClientLog(other)
    const slot = (scope = 'lib', log = root, listing = 'old') => coverSlot(disk, log, [scope], 'book', listing, () => true)
    const image = await Bun.file('fixtures/test-photo.png').bytes()
    const result = { image, tag: 'aa'.repeat(32) }
    try {
        await disk.set('v3/book/changed', Uint8Array.of(4))
        await disk.set('v3/book/save/1', Uint8Array.of(1, 2, 3))
        expect(await (await slot()).save(result)).toBe(true)
        await disk.delete('v3/book/save/1')
        expect((await slot()).cached).toEqual(result)
        expect((await slot('lib', root, 'next')).cached).toBeUndefined()
        expect((await slot('lib', foreign)).cached).toBeUndefined()
        expect((await slot('other')).cached).toBeUndefined()
        const pdf = () => coverSlot(disk, root, ['lib'], 'book', 'old', () => true, true)
        const oldPaper = await pdf()
        expect(oldPaper.upgrade).toBe(true)
        expect(oldPaper.cached).toEqual(result)
        expect(await oldPaper.save(result)).toBe(true)
        expect((await pdf()).upgrade).toBe(false)
        expect((await pdf()).cached).toEqual(result)
        expect((await slot()).cached).toBeUndefined()
        const [path] = await disk.keys('covers/page-1/')
        await disk.set(path!, Uint8Array.of(1, 2, 3))
        expect((await slot()).cached).toBeUndefined()
        await (await slot()).save(result)
        const old = await slot()
        await disk.set('v3/book/changed', Uint8Array.of(5))
        expect(await old.save(result)).toBe(false)
        expect((await slot()).cached).toBeUndefined()
    } finally { root.free(); foreign.free(); vault.free(); other.free() }
})

test('an old expiry and an old miss both need inventory before local pixels, a new miss can retry directly', async () => {
    const disk = new MemoryStorage()
    const vault = new Vault(new Uint8Array(16).fill(2), Vault.generate_key())
    const root = new ClientLog(vault)
    const tag = 'ab'.repeat(32)
    const epoch = Uint8Array.of(12)
    const id = (...v: unknown[]) => Vault.id(Buffer.from(JSON.stringify(v)))
    const path = 'covers/page-1/' + id('lib', 'book')
    const binding = path + '/' + id('list', Vault.id(epoch)) + '/preview-4'
    await disk.set('v3/book/changed', epoch)
    try {
        for (const paper of [true, false]) {
            const open = () => coverSlot(disk, root, ['lib'], 'book', 'list', () => true, paper)
            // The previous client wrote the same 64 bytes after a cache miss
            // and after confirming that newer ink existed on another device.
            await disk.set(path, root.seal_local(binding + (paper ? '/paper-2' : ''), Buffer.from(tag)))
            const old = await open()
            expect(old.local).toBe(true)
            expect(old.cached).toEqual({ tag, image: undefined, deferred: 'unverified' })
            expect(await old.save({ tag, image: undefined })).toBe(true)
            expect((await open()).cached).toEqual({ tag, image: undefined })
            await (await open()).expire(tag)
            expect((await open()).cached?.deferred).toBe('superseded')
        }
    } finally { root.free(); vault.free() }
})

test('a long cover read gives cancellation a turn without spending a request', async () => {
    const budget = new PreviewBudget(true, { bytes: 4096, requests: 1 })
    const cancel = new AbortController()
    // Let the first slice expire before the next synchronous stage.
    await new Promise(resolve => setTimeout(resolve, 12))
    const beforeParse = budget.pause(cancel.signal)
    cancel.abort(new Error('Left the library'))
    await expect(beforeParse).rejects.toThrow('Left the library')

    const next = new AbortController().signal
    expect(budget.request(next).aborted).toBe(false)
    expect(() => budget.request(next)).toThrow()
})

test('a preview has a shared streaming and request budget, even without content-length', async () => {
    const signal = new AbortController().signal
    expect(() => new PreviewBudget(false).request(signal)).toThrow()
    const budget = new PreviewBudget(true)
    const first = budget.request(signal)
    expect((await budget.limit(new Response(new Uint8Array(4 << 20))).arrayBuffer()).byteLength).toBe(4 << 20)
    await expect(budget.limit(new Response(new Uint8Array(3 << 20))).arrayBuffer()).rejects.toThrow()
    expect(first.aborted).toBe(true)
    const headers = new PreviewBudget(true)
    expect(() => headers.limit(new Response('small', { headers: { 'content-length': '10000000' } }))).toThrow()
    const requests = new PreviewBudget(true)
    for (let i = 0; i < 16; i++) requests.request(signal)
    expect(() => requests.request(signal)).toThrow()
})

test('distant cards share a streaming budget without limiting visible cards', async () => {
    const signal = new AbortController().signal
    const group = { bytes: 8, requests: 2 }
    const a = new PreviewBudget(true, group), b = new PreviewBudget(true, group)
    a.request(signal)
    const active = b.request(signal)
    await a.limit(new Response('12345')).arrayBuffer()
    await expect(b.limit(new Response('6789')).arrayBuffer()).rejects.toThrow()
    expect(active.aborted).toBe(true)
    expect(() => new PreviewBudget(true, group).request(signal)).toThrow()
    expect(new PreviewBudget(true).request(signal).aborted).toBe(false)

    const requests = { bytes: 100, requests: 1 }
    new PreviewBudget(true, requests).request(signal)
    expect(() => new PreviewBudget(true, requests).request(signal)).toThrow()
})

test('optional cover bytes and count are capped without evicting notebooks, even for a corrupt index or a full disk', async () => {
    const disk = new MemoryStorage()
    const vault = new Vault(new Uint8Array(16).fill(3), Vault.generate_key())
    const root = new ClientLog(vault)
    const slot = () => coverSlot(disk, root, ['lib'], 'book', 'first', () => true)
    const image = await Bun.file('fixtures/test-photo.png').bytes()
    const result = { image, tag: 'aa'.repeat(32) }
    const book = 'v3/book/save/1'
    const write = (entries: unknown[]) => disk.set('covers/', new TextEncoder().encode(JSON.stringify(entries)))
    try {
        await disk.set(book, Uint8Array.of(12))
        await disk.set('covers/big', Uint8Array.of(1))
        await write([['covers/big', 16 << 20]])
        expect(await (await slot()).save(result)).toBe(true)
        expect(await disk.get('covers/big')).toBeNull()
        await disk.set('covers/0', Uint8Array.of(1))
        await write(Array.from({ length: 512 }, (_, i) => ['covers/' + i, 1]))
        expect(await (await slot()).save(result)).toBe(true)
        expect(await disk.get('covers/0')).toBeNull()
        expect(JSON.parse(new TextDecoder().decode((await disk.get('covers/'))!))).toHaveLength(512)
        const unsafe = image.slice()
        new DataView(unsafe.buffer, unsafe.byteOffset).setUint32(16, 1 << 20)
        await expect((await slot()).save({ ...result, image: unsafe })).rejects.toThrow('Invalid preview')
        await write([[book, 16 << 20]])
        const blank = { ...result, image: undefined }
        expect(await (await slot()).save(blank)).toBe(true)
        expect(await disk.get(book)).toEqual(Uint8Array.of(12))
        expect((await slot()).cached).toEqual(result)
        disk.update = async () => { throw new DOMException('Full', 'QuotaExceededError') }
        const before = await slot()
        expect(await before.save(blank)).toBe(true)
        expect(await disk.get(book)).toEqual(Uint8Array.of(12))
        expect((await slot()).cached).toEqual(result)
        await disk.set('v3/book/changed', Uint8Array.of(2))
        expect(await before.save(blank)).toBe(false)
        const current = await slot()
        const [path] = await disk.keys('covers/page-1/')
        await disk.delete(path!)
        expect(await current.save(blank)).toBe(false)
    } finally { root.free(); vault.free() }
})

test('a changed epoch requires a fresh sheet proof and cannot leak pixels into another listing', async () => {
    const disk = new MemoryStorage()
    const vault = new Vault(new Uint8Array(16).fill(6), Vault.generate_key())
    const root = new ClientLog(vault)
    const slot = (scope = 'lib', listing = 'first', paper = true) =>
        coverSlot(disk, root, [scope], 'book', listing, () => true, paper)
    const image = await Bun.file('fixtures/test-photo.png').bytes()
    const result = { image, tag: 'bc'.repeat(32), input: '24'.repeat(32) }
    try {
        const cursor = 'v3/book/changed'
        await disk.set(cursor, Uint8Array.of(1))
        expect(await (await slot()).save(result)).toBe(true)
        expect((await slot()).cached).toEqual(result)
        const late = await slot()
        const redrawn = { ...result, tag: 'cd'.repeat(32) }
        await (await slot()).save(redrawn)
        await late.expire(result.tag)
        expect((await slot()).cached).toEqual(redrawn)
        await (await slot()).expire(redrawn.tag)
        const expired = await slot()
        expect(expired.cached).toEqual({ tag: redrawn.tag, image: undefined, deferred: 'superseded' })
        expect(await expired.save({ tag: redrawn.tag, image: undefined, deferred: 'oversized' })).toBe(true)
        expect((await slot()).cached?.deferred).toBe('oversized')
        await expect(expired.save({ ...result, deferred: 'oversized' })).rejects.toThrow('Invalid deferred preview')
        await (await slot()).save(result)
        await disk.set(cursor, Uint8Array.of(2))
        const changed = await slot()
        expect(changed.cached).toBeUndefined()
        expect(changed.previous).toEqual(result)
        for (const other of [await slot('other'), await slot('lib', 'second'), await slot('lib', 'first', false)]) {
            expect(other.cached).toBeUndefined()
            expect(other.previous).toBeUndefined()
        }
        const [path] = await disk.keys('covers/page-1/')
        const raw = (await disk.get(path!))!
        expect(Buffer.from(raw).includes(result.input)).toBe(false)
        expect(Buffer.from(raw).includes(result.tag)).toBe(false)
        expect(Buffer.from(raw).includes(Buffer.from(image))).toBe(false)
        await disk.set(cursor, Uint8Array.of(3))
        expect(await changed.save(result)).toBe(false)
        await disk.set(path!, raw.slice(0, -1))
        expect((await slot()).previous).toBeUndefined()
    } finally { root.free(); vault.free() }
})

test('distant notebook previews use one attachment request at a time and foreground readers keep their parallelism', async () => {
    const objects = Array.from({ length: 4 }, (_, i) => new Uint8Array([i]))
    const ids = objects.map(bytes => Vault.id(bytes))
    for (const idle of [true, false]) {
        const stream = new Stream({
            relay: 'http://127.0.0.1', library: crypto.randomUUID().replaceAll('-', ''), key: randomKey(),
        }, {
            store: new MemoryStorage(), generation: 1, token: async () => { throw Error('No network') },
            budget: new PreviewBudget(true, idle ? { bytes: 2048, requests: 8 } : undefined),
        })
        let running = 0, peak = 0
        stream.request = async path => {
            const index = ids.indexOf(path.split('/').at(-1)!)
            peak = Math.max(peak, ++running)
            await new Promise(resolve => setTimeout(resolve, 5))
            running--
            return new Response(objects[index]!)
        }
        try {
            const downloaded = await stream.objects(ids)
            expect(downloaded.size).toBe(4)
            expect(peak).toBe(idle ? 1 : 4)
        } finally { stream.close() }
    }
})

function frame(width: number, height: number) {
    const int = (n: number) => {
        const out = Buffer.alloc(4)
        out.writeUInt32BE(n)
        return out
    }
    const chunk = (type: string, bytes: Buffer) => {
        const body = Buffer.concat([Buffer.from(type), bytes])
        return Buffer.concat([int(bytes.length), body, int(crc32(body))])
    }
    return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'),
        chunk('IHDR', Buffer.concat([int(width), int(height), Buffer.from([8, 0, 0, 0, 0])])),
        chunk('IDAT', deflateSync(Buffer.alloc(height * (width + 1)))), chunk('IEND', Buffer.alloc(0))])
}

test('a version change retires shifted notebook rasters, including sheets inserted in a PDF', async () => {
    const disk = new MemoryStorage()
    const vault = new Vault(new Uint8Array(16).fill(4), Vault.generate_key())
    const root = new ClientLog(vault)
    const tag = 'a0'.repeat(32), input = '11'.repeat(32)
    const id = (...parts: unknown[]) => Vault.id(Buffer.from(JSON.stringify(parts)))
    const path = 'covers/page-1/' + id('lib', 'book')
    const slot = (paper: boolean) => coverSlot(disk, root, ['lib'], 'book', 'list', () => true, paper)
    try {
        for (const paper of [true, false]) for (const width of [288, 384]) {
            const image = frame(width, width * 4 / 3)
            for (const [binding, prefix] of [
                [path + '/' + id('list', null) + (paper ? '/paper-2' : ''), tag],
                [path + '/sheet-3/' + id('list', paper), id(null) + input + tag],
            ] as const) {
                await disk.set(path, root.seal_local(binding, Buffer.concat([Buffer.from(prefix), image])))
                expect(!!(await slot(paper)).cached?.image).toBe(paper && width === 384)
            }
        }
        const stream = { fingerprint: () => 'same' } as unknown as Stream
        const proof = (landscape: boolean) => coverInput(stream, '', 'sheet', null, 'Blank', [], landscape)
        expect(proof(false)).not.toBe(proof(true))
        const packet = paperPacket(vault, { tag, image: frame(288, 384), input })!
        const remote = { vault, path: '', request: async () => new Response(new Uint8Array(packet), {
            headers: { etag: '"' + Vault.id(packet) + '"', 'x-base-revision': tag },
        }) } as unknown as Stream
        const result = await legacyCover(remote, false, tag)
        expect(result.image).toBeDefined()
        // A local, authorized metadata move retags the pixels. It does not
        // change their original download marker or trigger another render.
        const moved = { ...result, tag: 'ae'.repeat(32) }
        expect(await (await slot(false)).save(moved)).toBe(true)
        expect((await slot(false)).cached).toEqual(moved)
    } finally { root.free(); vault.free() }
})

test('preview transfers recheck only the selected notebook outbox, including edits made after rendering', async () => {
    const scans: string[] = []
    const returned: string[] = []
    class Disk extends MemoryStorage {
        override async keys(prefix: string) {
            const keys = await super.keys(prefix)
            if (prefix.startsWith('v3/send/')) {
                scans.push(prefix)
                returned.push(...keys)
            }
            return keys
        }
    }
    const store = new Disk(), relay = 'https://relay.invalid'
    // Stop at the credential boundary. A blocked transfer must never reach it.
    const token = async () => { throw Error('Offline') }
    const options = { store, token, generation: 1 }
    const key = newNotebookKey(relay), root = newNotebookKey(relay)
    const child = new Stream(key, options), directory = new Stream(root, options)
    const document = crypto.randomUUID(), page = crypto.randomUUID()
    const first = child.prepare(blankNotebook(document, 'Preview', '', page), 'edit')
    await child.cache.receive([first.save], first.objects)
    await child.local()
    const metadata = new TextDecoder().decode(await child.read(child.version(), 'metadata'))
    const edits = new EditSet()
    edits.put('directory', undefined, Buffer.from(JSON.stringify([{
        document, metadata, book: { library: key.library, key: key.key, revision: first.save.commitment, kind: 'notebook' },
    }])))
    const listing = directory.prepare(edits, 'directory')
    await directory.cache.receive([listing.save], listing.objects)
    child.close()
    directory.close()
    const file = JSON.stringify({ version: 2, ...root, revision: listing.save.commitment })
    const library = await Library.recover(file, relay, token, store, undefined, 'local', options)
    const { book, tip } = await library.open(document, 'local')
    try {
        const base = 'v3/send/' + key.library, prefix = base + '/'
        const foreignMarkers = Array.from({ length: 2048 }, (_, i) =>
            ['v3/send/' + root.library + '/' + 'b'.repeat(64) + '/' + String(i + 1).padStart(16, '0'), Uint8Array.of(1)] as const)
        await store.update([], () => ({ result: undefined, writes: foreignMarkers }))
        for (const foreign of [base, base + '0/', 'v3/send/' + root.library + '/other'])
            await store.set(foreign, Uint8Array.of(255))
        const card = (await library.cover(document, new AbortController().signal))!
        const render = async () => frame(288, 384)
        const image = await card.draw('local', render)
        const offer = () => card.offer(image!.tag, { requests: 1, bytes: 1 << 20 }, () => {})
        scans.length = returned.length = 0
        await expect(offer()).rejects.toThrow('Offline')
        await expect(card.fallback()).rejects.toThrow('Offline')
        const initial = scans.splice(0)

        const revision = await book.saveText(tip, page, 'First')
        await book.saveText(revision, page, 'Newest')
        const [one, two] = await book.main.cache.pending()
        scans.length = 0
        expect(await card.draw('online', render)).toBeUndefined()
        expect(await offer()).toBeUndefined()
        expect(await book.main.cache.ack(one!)).toBeTrue()
        expect(await card.fallback()).toBeUndefined()
        expect(await book.main.cache.ack(two!)).toBeTrue()
        await expect(card.fallback()).rejects.toThrow('Offline')
        const whileEditing = scans.splice(0)

        // Even a damaged marker or an empty suffix can represent unsent edits.
        await store.set(prefix, Uint8Array.of(255))
        expect(await offer()).toBeUndefined()
        expect(await card.fallback()).toBeUndefined()
        console.info('Preview outbox keys returned', returned.length, 'UTF-8 bytes', Buffer.byteLength(returned.join('')))
        expect(initial).toEqual([prefix, prefix])
        expect(whileEditing).toEqual([prefix, prefix, prefix, prefix])
        expect(scans).toEqual([prefix, prefix])
        expect(returned.every(key => key.startsWith(prefix))).toBeTrue()
        for (const invalid of ['', key.library + '/', key.library.slice(1), 'g'.repeat(32)])
            await expect(LocalLog.hasPending(store, invalid)).rejects.toThrow('Invalid log scope')
        expect(scans).toEqual([prefix, prefix])
    } finally { book.close(); library.close() }
})

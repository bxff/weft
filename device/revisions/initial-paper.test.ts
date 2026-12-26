import { beforeAll, expect, spyOn, test } from 'bun:test'
import init, { ClientLog, EditSet, OpeningPaper, Vault } from '../target/revisions/weft_revisions.js'
import { MemoryStorage } from '../../packages/sync-engine/src/storage'
import { onePagePdf } from '../../e2e/pdf-fixture'
import { Notebook } from './client'
import { PreviewBudget, Stream, randomKey, withBlobs } from './stream'

beforeAll(async () => {
    await init({ module_or_path: await Bun.file(new URL('../target/revisions/weft_revisions_bg.wasm', import.meta.url)).arrayBuffer() })
})

function fixture(kind: 'import' | 'edit') {
    const key = { relay: 'http://127.0.0.1', library: crypto.randomUUID().replaceAll('-', ''), key: randomKey() }
    const stream = new Stream(key, { store: new MemoryStorage(), generation: 1, token: async () => { throw Error('offline') } })
    const pdf = new Uint8Array(onePagePdf(210, 297, 0, 5 << 20))
    const batch = new EditSet()
    batch.put('pdf', undefined, pdf)
    batch.put('title', undefined, Uint8Array.of(1))
    const sealed = stream.prepare(batch, kind)
    const save = JSON.stringify(sealed.save)
    const objects = new Map(sealed.objects)
    withBlobs(objects, b => stream.log.receive_for_pdf(save, b))
    return { key, stream, pdf, save, objects }
}

for (const kind of ['import', 'edit'] as const) {
    test(kind + ' can finish opening after a different writer’s edit has arrived', () => {
        const { stream, pdf, save, objects } = fixture(kind)
        const title = new EditSet()
        title.put('title', Uint8Array.of(1), Uint8Array.of(3))
        const next = stream.prepare(title, 'edit')
        const rename = (log: ClientLog) => withBlobs(new Map(next.objects), b => log.receive(JSON.stringify(next.save), b))
        const normal = stream.log
        rename(normal)
        for (const when of ['before', 'during', 'after']) {
            const log = new ClientLog(stream.vault)
            if (when === 'before') rename(log)
            const reader = log.initial_paper(save)!
            expect(reader).toBeDefined()
            for (let part = 0; part < 2 * objects.size; part++) {
                expect(reader.step(log, objects)).toBeUndefined()
                if (when === 'during' && !part) rename(log)
                expect(log.count()).toBe(when === 'after' ? 0 : 1)
            }
            expect(reader.step(log, objects)).toBeTrue()
            if (when === 'after') rename(log)
            expect(log.tag()).toBe(normal.tag())
            expect(log.have()).toBe(normal.have())
            expect(log.held()).toBeFalse()
            expect(withBlobs(new Map(), b => log.read(log.pin(), 'title', b))).toEqual(Uint8Array.of(3))
            expect(Buffer.from(log.take_pdf(log.pin())!).equals(Buffer.from(pdf))).toBeTrue()
            expect(log.take_pdf(log.pin())).toBeUndefined()
            reader.free()
            log.free()
        }
        stream.close()
    })
}

test('a replacement received mid-read remains the selected PDF', () => {
    const { stream, pdf, save, objects } = fixture('import')
    const log = new ClientLog(stream.vault)
    const reader = log.initial_paper(save)!
    const replacement = onePagePdf(120, 120)
    const changed = new EditSet()
    changed.put('pdf', pdf, replacement)
    const newer = stream.prepare(changed, 'edit')
    expect(reader.step(log, objects)).toBeUndefined()
    withBlobs(new Map(newer.objects), b => log.receive(JSON.stringify(newer.save), b))
    for (let i = 1; i < 2 * objects.size; i++) expect(reader.step(log, objects)).toBeUndefined()
    expect(reader.step(log, objects)).toBeTrue()
    expect(log.take_pdf(log.pin())).toBeUndefined()
    const selected = withBlobs(new Map(), b => log.read(log.pin(), 'pdf', b))
    expect(Buffer.from(selected!).equals(replacement)).toBeTrue()
    reader.free()
    log.free()
    stream.close()
})

test('a canceled or invalid read never advances the log or exposes partial paper', () => {
    const { key, stream, save, objects } = fixture('import')
    const log = new ClientLog(stream.vault)
    const otherVault = Vault.from_hex(key.library, randomKey())
    const other = new ClientLog(otherVault)
    const interrupted = log.initial_paper(save)!
    expect(interrupted.step(log, objects)).toBeUndefined()
    interrupted.free()
    expect(log.count()).toBe(0)
    for (const mode of ['missing', 'damaged', 'other']) {
        const reader = log.initial_paper(save)!
        const map = new Map(objects)
        const [id, value] = [...map].find(([, bytes]) => bytes.length < 3 << 20)!
        if (mode === 'missing') map.delete(id)
        if (mode === 'damaged') {
            const altered = value.slice()
            altered[0] = altered[0]! ^ 1
            map.set(id, altered)
        }
        expect(() => {
            for (let i = 0; i <= 2 * objects.size; i++) reader.step(mode === 'other' ? other : log, map)
        }).toThrow()
        expect(log.count()).toBe(0)
        expect(other.count()).toBe(0)
        expect(log.take_pdf('')).toBeUndefined()
        reader.free()
    }
    // A failed storage write can leave a verified save only in memory.
    // Verify the retransmission without decoding the entire PDF a second time.
    const retry = stream.log.initial_paper(save)!
    for (let i = 0; i < 2 * objects.size; i++) expect(retry.step(stream.log, objects)).toBeUndefined()
    expect(retry.step(stream.log, objects)).toBeFalse()
    expect(stream.log.count()).toBe(1)
    retry.free()
    const broken = { ...JSON.parse(save), signature: '1'.repeat(128) }
    expect(log.initial_paper(JSON.stringify(broken))).toBeUndefined()
    expect(log.count()).toBe(0)
    other.free()
    otherVault.free()
    log.free()
    stream.close()
})

test('reopening the library yields between parts of the same PDF as the editor', async () => {
    const { key, stream, pdf, save, objects } = fixture('import')
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'window')
    const step = spyOn(OpeningPaper.prototype, 'step')
    const ordinary = spyOn(ClientLog.prototype, 'receive_for_pdf')
    try {
        await stream.cache.receive([JSON.parse(save)], objects)
        if (!descriptor) Object.defineProperty(globalThis, 'window', { value: globalThis, configurable: true })
        const offline = async () => { throw Error('should open offline') }
        for (const mode of [{ pdf: 'local' }, { preview: 'local', paper: true, budget: new PreviewBudget(false) }] as const) {
            step.mockClear()
            const book = await Notebook.open(key, offline, stream.store, undefined, mode, { generation: 1 })
            try {
                const read = await book.read(book.head(key.library)!, 'pdf')
                expect(Buffer.from(read!).equals(Buffer.from(pdf))).toBeTrue()
                expect(step).toHaveBeenCalledTimes(2 * objects.size + 1)
                expect(ordinary).not.toHaveBeenCalled()
            } finally { book.close() }
        }
    } finally {
        if (!descriptor) Reflect.deleteProperty(globalThis, 'window')
        step.mockRestore()
        ordinary.mockRestore()
        stream.close()
    }
})

test('leaving the grid during cover replay stops before loading paper and leaves the original readable', async () => {
    const { key, stream, pdf, save, objects } = fixture('import')
    const stop = new AbortController()
    const budget = new PreviewBudget(false)
    const pause = budget.pause.bind(budget)
    budget.pause = async signal => {
        stop.abort(Error('Left the library'))
        await pause(signal)
    }
    const preview = new Stream(key, {
        store: stream.store, signal: stop.signal, token: async () => { throw Error('offline') },
        generation: 1, budget, localOnly: true,
    })
    const load = spyOn(preview.cache, 'object')
    try {
        await stream.cache.receive([JSON.parse(save)], objects)
        await expect(preview.local()).rejects.toThrow('Left the library')
        expect(load).not.toHaveBeenCalled()
        const paper = await stream.read(stream.version(), 'pdf')
        expect(Buffer.from(paper!).equals(Buffer.from(pdf))).toBeTrue()
    } finally {
        load.mockRestore()
        preview.close()
        stream.close()
    }
})

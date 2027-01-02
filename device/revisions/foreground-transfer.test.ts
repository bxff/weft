import { beforeAll, expect, spyOn, test, vi } from 'bun:test'
import { startCloud } from '../../apps/cloud/src/server'
import { testDatabase } from '../../apps/cloud/test/postgres'
import { RmDocument } from '../../packages/rm-format/src/index'
import { blankNotebook, init, MemoryStorage, newNotebookKey, Notebook } from './client'
import { SyncPass } from './transfer'

beforeAll(async () => {
    await init({ module_or_path: await Bun.file(new URL('../target/revisions/weft_revisions_bg.wasm', import.meta.url)).arrayBuffer() })
})

const chunk = 8 << 10
type Delivery = 'moving' | 'stall' | 'cancel' | 'navigation' | 'cap' | 'oversized'

// Start from a real, already synced page. At 16 missing edits the relay
// returns signed saves inline. At 17 it directs the reader to /read.
async function transfer(route: 'inventory' | 'read', delivery: Delivery) {
    await using db = await testDatabase()
    const relay = await startCloud({ db: db.url, port: 0, testLocal: true })
    const key = newNotebookKey('http://127.0.0.1:' + relay.port)
    const token = (await relay.store.mintApiKey('u', 'paper')).key
    const open = (disk = new MemoryStorage()) => Notebook.open(key, async () => token, disk)
    const disk = new MemoryStorage()
    const writer = await open(), reader = await open(disk)
    const page = crypto.randomUUID(), stream = key.library
    const other = newNotebookKey(key.relay)
    const sibling = delivery === 'moving' ? await Notebook.open(other, async () => token, new MemoryStorage()) : undefined
    try {
        if (sibling) await sibling.publish(await sibling.stage(other.library, 'new', blankNotebook(crypto.randomUUID(), 'Idle')))
        await writer.publish(await writer.stage(stream, 'new', blankNotebook(crypto.randomUUID(), 'Notes', '', page)))
        await reader.exchangeEditor()
        const base = reader.head(stream)!
        const receipts = await reader.main.cache.receipts()
        expect(receipts).toHaveLength(1)
        const source = RmDocument.parse(await Bun.file(new URL('../../fixtures/ferrari-poc-append-history.rm', import.meta.url)).bytes())
        const strokes = [...source.tree().walk()].flatMap(([, item]) => item.kind === 'line' ? [item] : [])
        const count = delivery === 'cap' ? 64 : route === 'inventory' ? 16 : 17
        let edit = base
        for (const source of strokes.slice(0, count)) edit = await writer.saveOps(edit, page, [{ type: 'paste-ink', source }])
        await writer.syncEditor()
        const tip = writer.head(stream)!

        const original = fetch
        const calls: string[] = []
        const parent = new AbortController()
        let holding!: () => void
        const held = new Promise<void>(resolve => { holding = resolve })
        let bytes = 0, delivered = 0
        const intercept = async (input: RequestInfo | URL, init?: RequestInit) => {
            const response = await original(input, init)
            const stop = init!.signal!
            if (String(input).endsWith('/' + other.library + '/inventory')) {
                await response.body?.cancel()
                return new Promise<Response>((_, reject) => {
                    stop.addEventListener('abort', () => reject(stop.reason), { once: true })
                    holding()
                })
            }
            const path = String(input).split('/').at(-1)!
            // The editor can also compare peer agreements while waiting.
            if (path !== 'inventory' && path !== 'read') return response
            calls.push(path)
            if (path !== route) return response
            const data = new Uint8Array(await response.arrayBuffer())
            bytes = data.length
            const body = JSON.parse(new TextDecoder().decode(data))
            expect((route === 'inventory' ? body.page : body).saves).toHaveLength(count)
            expect(bytes).toBeGreaterThan((delivery === 'cap' ? 10 : 3) * chunk)
            // Backpressure lets the real JSON reader consume each chunk
            // before the next interval. Never call a progress hook here.
            // Moving reads start at 12 s, so missing the first 8 KiB
            // would hit the idle deadline before the second chunk at 24 s.
            return new Response(new ReadableStream<Uint8Array>({
                pull(controller) {
                    if (delivery === 'oversized') {
                        // Invalid endless response. Reuse one relay chunk up
                        // to the renewal ceiling, then keep sending slowly.
                        if (delivered >= (64 << 20) - chunk) vi.advanceTimersByTime(12_000)
                    } else if (delivery === 'stall' && delivered === 2 * chunk) {
                        vi.advanceTimersByTime(19_999)
                        expect(stop.aborted).toBe(false)
                        vi.advanceTimersByTime(1)
                    } else if (delivery === 'cancel' && delivered) parent.abort()
                    else if (delivery === 'navigation' && delivered) reader.close()
                    else if (delivered || delivery === 'moving') vi.advanceTimersByTime(12_000)
                    if (stop.aborted) return controller.error(stop.reason)
                    if (delivered > (64 << 20) + chunk) throw Error('Unbounded renewal')
                    const from = delivery === 'oversized' ? 0 : delivered
                    const part = data.subarray(from, from + chunk)
                    controller.enqueue(part)
                    delivered += part.length
                    if (delivery !== 'oversized' && delivered === bytes) controller.close()
                },
            }, { highWaterMark: 0 }), { headers: response.headers })
        }
        const spy = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(intercept, { preconnect: original.preconnect }))
        vi.useFakeTimers()
        const start = performance.now()
        const pass = new SyncPass(parent.signal, 20_000)
        const idle = new SyncPass(parent.signal, 20_000)
        try {
            // Even with a shared navigation lifetime, only the notebook
            // whose body is moving can renew its own deadline.
            const stalled = sibling?.exchangeEditor(other.library, idle.signal).catch(error => error.name)
            if (stalled) await held
            const exchange = reader.exchangeEditor(stream, pass.signal)
            if (delivery === 'moving') {
                expect(await exchange).toEqual([])
                expect(delivered).toBe(bytes)
                expect(performance.now() - start).toBe(Math.ceil(bytes / chunk) * 12_000)
                expect(pass.expired).toBe(false)
                expect(idle.expired).toBe(true)
                expect(await stalled).toBe('TimeoutError')
                expect(reader.head(stream)).toBe(tip)
                expect(await reader.main.cache.receipts()).toHaveLength(count + 1)
            } else {
                const cancelled = delivery === 'cancel' || delivery === 'navigation'
                await expect(exchange).rejects.toMatchObject({ name: cancelled ? 'AbortError' : 'TimeoutError' })
                expect(pass.expired).toBe(!cancelled)
                if (cancelled) expect(delivered).toBe(chunk)
                if (delivery === 'cap') expect(performance.now() - start).toBe(120_000)
                if (delivery === 'stall') expect(performance.now() - start).toBe(32_000)
                if (delivery === 'oversized') expect(delivered).toBe((64 << 20) + chunk)
                expect(await reader.main.cache.receipts()).toEqual(receipts)
            }
            expect(calls).toEqual(route === 'inventory' ? ['inventory'] : ['inventory', 'read'])
            expect(pass.receiving).toBe(false)
        } finally {
            pass.close()
            idle.close()
            vi.useRealTimers()
            spy.mockRestore()
        }
        const reopened = await open(disk)
        try {
            if (delivery !== 'moving') {
                expect(reopened.head(stream)).toBe(base)
                await reopened.exchangeEditor()
            }
            expect(reopened.head(stream)).toBe(tip)
            expect(reopened.main.log.versions()).toEqual(writer.main.log.versions())
            expect(await reopened.read(tip, page + '/ink')).toEqual(await writer.read(tip, page + '/ink'))
        } finally { reopened.close() }
    } finally {
        sibling?.close()
        reader.close()
        writer.close()
        await relay.stop()
    }
}

for (const route of ['inventory', 'read'] as const) {
    test('foreground /' + route + ' accepts signed 8 KiB chunks 12 seconds apart', () => transfer(route, 'moving'), 30_000)
    test('foreground /' + route + ' still expires 20 seconds after the last bytes', () => transfer(route, 'stall'), 30_000)
    for (const mode of ['cancel', 'navigation'] as const)
        test('foreground /' + route + ' leaves no partial receipt after ' + mode, () => transfer(route, mode), 30_000)
}
for (const mode of ['cap', 'oversized'] as const)
    test('foreground interrupted transfer leaves no partial receipt, ' + mode, () => transfer('read', mode), 30_000)

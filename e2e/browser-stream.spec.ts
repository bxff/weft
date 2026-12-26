import { execFileSync } from 'node:child_process'
import { homedir } from 'node:os'
import { expect, type Page } from '@playwright/test'
import type { Stream } from '../device/revisions/stream'
import { test } from './notebook'

declare global {
    interface Window {
        fixture: Stream
        annotation: typeof import('./browser-stream').annotation
        exhaustWriter: typeof import('./browser-stream').exhaustWriter
    }
}

let bundle: Buffer
test.beforeAll(() => {
    bundle = execFileSync(homedir() + '/.bun/bin/bun', ['--no-env-file', 'build', '--target=browser', '--format=esm',
        'e2e/browser-stream.ts'])
})
async function open(page: Page, origin: string) {
    await page.route('**/__stream', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }))
    await page.route('**/__stream.js', route => route.fulfill({ contentType: 'text/javascript', body: bundle }))
    await page.route('**/__stream.wasm', route => route.fulfill({ contentType: 'application/wasm',
        path: 'device/target/revisions/weft_revisions_bg.wasm' }))
    await page.goto(origin + '/__stream')
    await page.evaluate(async () => {
        const entry = '/__stream.js'
        const module = await import(entry)
        window.annotation = module.annotation
        window.exhaustWriter = module.exhaustWriter
        window.fixture = await module.open()
    })
}

async function append(page: Page, n: number) {
    await page.evaluate(async value => {
        const stream = window.fixture
        const basis = stream.version()
        const make = await stream.edits(new Map([['assets/image-' + value, new Uint8Array(64 * 1024).fill(value)]]), basis)
        await stream.append(() => ({ batch: make() }), 'edit', basis)
    }, n)
}

const sync = (page: Page) => page.evaluate(() => window.fixture.sync())
const pending = (page: Page) => page.evaluate(async () => (await window.fixture.cache.pending()).map(s => s.seq))
const values = (page: Page) => page.evaluate(async () => {
    const stream = window.fixture
    await stream.local()
    return Promise.all(stream.keys().sort().map(async key => {
        const bytes = await stream.read('', key)
        const value = Number(key.split('-').pop())
        return bytes?.length === 64 * 1024 && bytes.every(b => b === value) ? value : -1
    }))
})

test('a retried download becomes available offline after local storage fills mid-save',
    async ({ browser, context, page, baseURL }) => {
        await open(page, baseURL!)
        const writer = await browser.newPage()
        try {
            await open(writer, baseURL!)
            await append(writer, 1)
            await sync(writer)
        } finally { await writer.close() }
        await page.evaluate(() => {
            const put = IDBObjectStore.prototype.put
            IDBObjectStore.prototype.put = function (value, key) {
                if (typeof key === 'string' && key.includes('/save/') && !document.body.dataset.space)
                    throw new DOMException('Full', 'QuotaExceededError')
                return put.call(this, value, key)
            }
        })
        await expect(sync(page)).rejects.toThrow()
        expect(await page.evaluate(async () => (await window.fixture.cache.saved()).length)).toBe(0)
        await page.evaluate(() => document.body.dataset.space = 'available')
        await sync(page)
        expect(await page.evaluate(async () => (await window.fixture.cache.saved()).length)).toBe(1)
        await page.close()
        const reopened = await context.newPage()
        await open(reopened, baseURL!)
        await reopened.route('**/api/encrypted/**', route => route.abort())
        expect(await values(reopened)).toEqual([1])
    })

test('either tab can disappear before upload or after a lost receipt without stranding encrypted edits',
    async ({ browser, context, page, baseURL }) => {
        const other = await context.newPage()
        await Promise.all([open(page, baseURL!), open(other, baseURL!)])
        await Promise.all([append(page, 1), append(other, 2)])
        await page.close()
        expect(await pending(other)).toEqual([1, 2])
        expect(await values(other)).toEqual([1, 2])

        const replacement = await context.newPage()
        await open(replacement, baseURL!)
        let accepted = false
        await other.route('**/append', async route => {
            const result = await route.fetch()
            accepted = result.ok()
            await route.abort()
        })
        await expect(sync(other)).rejects.toThrow()
        expect(accepted).toBe(true)
        await other.close()
        expect(await pending(replacement)).toEqual([1, 2])
        await sync(replacement)
        expect(await pending(replacement)).toEqual([])
        expect(await values(replacement)).toEqual([1, 2])

        const peer = await browser.newPage()
        try {
            await open(peer, baseURL!)
            await sync(peer)
            expect(await values(peer)).toEqual([1, 2])
        } finally { await peer.close() }
    })

test('two concurrent retries and a new save preserve one receipt per signed change',
    async ({ context, page, baseURL }) => {
        const other = await context.newPage()
        await Promise.all([open(page, baseURL!), open(other, baseURL!)])
        await Promise.all([append(page, 1), append(other, 2)])
        let release!: () => void
        const gate = new Promise<void>(resolve => { release = resolve })
        let attempts = 0
        await context.route('**/append', async route => {
            attempts++
            await gate
            await route.continue()
        })
        const uploads = Promise.all([sync(page), sync(other)])
        try {
            await expect.poll(() => attempts).toBe(2)
            await append(other, 3)
        } finally { release() }
        await uploads
        expect(await pending(page)).toEqual([3])
        await sync(page)
        expect(await pending(other)).toEqual([])
        expect(await values(page)).toEqual([1, 2, 3])
        expect(await values(other)).toEqual([1, 2, 3])
        expect(await other.evaluate(async () => (await window.fixture.cache.receipts()).length)).toBe(3)
    })

test('a newly opened stream detects relay rollback after all confirmed bodies were evicted',
    async ({ context, page, baseURL }) => {
        await open(page, baseURL!)
        const empty = await page.evaluate(() => window.fixture.inventory())
        await append(page, 1)
        await sync(page)
        expect(await page.evaluate(() => window.fixture.prune())).toBe(true)
        await page.close()

        const next = await context.newPage()
        await open(next, baseURL!)
        await next.route('**/inventory', route => route.fulfill({ json: empty }))
        await expect(sync(next)).rejects.toThrow(/missing previously confirmed saves/)
        await next.unroute('**/inventory')
        await sync(next)
        expect(await values(next)).toEqual([1])
    })

async function checkpointPdf(page: Page) {
    return page.evaluate(async () => {
        const stream = window.fixture
        await stream.commit(new Map([['pdf', new Uint8Array(1 << 20).fill(73)]]))
        await stream.checkpoint()
        return stream.inventory()
    })
}

test('a cold PDF checkpoint cannot advance the signed selection beyond the advertised inventory',
    async ({ browser, page, baseURL }) => {
        await open(page, baseURL!)
        const empty = await page.evaluate(() => window.fixture.inventory())
        const writer = await browser.newPage()
        try {
            await open(writer, baseURL!)
            const { checkpoints } = await checkpointPdf(writer)
            expect(checkpoints).toHaveLength(1)
            await page.route('**/inventory', route => route.fulfill({ json: { ...empty, checkpoints } }))
            await sync(page)
            expect(await page.evaluate(() => window.fixture.log.count())).toBe(0)
            expect(await page.evaluate(() => window.fixture.cache.checkpoints())).toEqual([])
            await page.unroute('**/inventory')
            await sync(page)
            expect(await page.evaluate(() => window.fixture.log.reduced())).toBe(true)
        } finally { await writer.close() }
    })

test('a confirmed PDF checkpoint detects rollback after restart without counting an offline edit as confirmed',
    async ({ browser, context, page, baseURL }) => {
        await open(page, baseURL!)
        const empty = await page.evaluate(() => window.fixture.inventory())
        const writer = await browser.newPage()
        try {
            await open(writer, baseURL!)
            await checkpointPdf(writer)
        } finally { await writer.close() }
        await sync(page)
        expect(await page.evaluate(() => window.fixture.log.reduced())).toBe(true)
        expect(await page.evaluate(async () => (await window.fixture.read('', 'pdf'))?.length)).toBe(1 << 20)
        // A browser that originally downloaded only a checkpoint can have
        // its authenticated inventory but no per-save bodies or receipt rows.
        await page.evaluate(async () => {
            const { store, scope } = window.fixture
            for (const key of await store.keys('v3/' + scope + '/seen/')) await store.delete(key)
        })
        await context.setOffline(true)
        await append(page, 2)
        await page.close()
        const next = await context.newPage()
        await context.setOffline(false)
        await open(next, baseURL!)
        expect(await next.evaluate(() => window.fixture.log.reduced())).toBe(true)
        expect(await pending(next)).toEqual([1])
        await next.route('**/inventory', route => route.fulfill({ json: empty }))
        await expect(next.evaluate(() => window.fixture.pull())).rejects.toThrow(/missing previously confirmed saves/)
        expect(await pending(next)).toEqual([1])
        await next.unroute('**/inventory')
        await next.evaluate(() => window.fixture.pull())
        expect(await pending(next)).toEqual([1])
        await sync(next)
        expect(await pending(next)).toEqual([])
        expect(await next.evaluate(async () => (await window.fixture.read('', 'assets/image-2'))?.[0])).toBe(2)
    })

test('verified disagreement survives reload, missing originals and invalid reports without stalling new edits',
    async ({ context, page, baseURL }) => {
        await open(page, baseURL!)
        await append(page, 1)
        await sync(page)
        const check = (p: Page) => p.evaluate(() => window.fixture.verifyPeers())
        const report = (p: Page) => p.evaluate(() =>
            JSON.parse(window.fixture.log.agreement('3'.repeat(64), window.fixture.generation)))
        const valid = await report(page)
        await page.route('**/agreement', route => route.fulfill({ json: { peers: [valid] } }))
        expect(await check(page)).toBe('checked')
        // The Rust tests exercise a genuinely different materialization.
        // Inject that one decision after checking an authentic report, then
        // lose the network while rebuilding from the original signed saves.
        await page.evaluate(() => {
            const log = window.fixture.log
            const compare = log.compare.bind(log)
            log.compare = peer => compare(peer) === 'equal' ? 'conflict' : 'different'
        })
        await page.route('**/read', route => route.fulfill({ status: 503 }))
        await expect(check(page)).rejects.toThrow()
        expect(await page.evaluate(() => window.fixture.disagreement)).toBe(true)
        expect(await page.evaluate(() => window.fixture.prune())).toBe(false)
        await page.close()
        const next = await context.newPage()
        await open(next, baseURL!)
        expect(await next.evaluate(() => window.fixture.disagreement)).toBe(true)
        expect(await values(next)).toEqual([1])
        await append(next, 2)
        await sync(next)
        expect(await pending(next)).toEqual([])
        const current = await report(next)
        const own = await next.evaluate(async () => {
            const stream = window.fixture
            const bytes = await stream.store.get('v3/' + stream.scope + '/verifier')
            const seed = new TextDecoder().decode(stream.log.open_local('verifier', bytes!))
            return JSON.parse(stream.log.agreement(seed, stream.generation))
        })
        for (const peers of [[], [valid, own, { ...current, sealed: 'ff'.repeat(50) }, { ...current, generation: 99 }]]) {
            await next.route('**/agreement', route => route.fulfill({ json: { peers } }), { times: 1 })
            expect(await check(next)).toBe('waiting')
            expect(await next.evaluate(() => window.fixture.disagreement)).toBe(true)
        }
        await next.route('**/agreement', route => route.fulfill({ json: { peers: [current] } }))
        const original = next.waitForRequest('**/read')
        expect(await check(next)).toBe('checked')
        await original
        expect(await next.evaluate(() => window.fixture.disagreement)).toBe(false)
        expect(await values(next)).toEqual([1, 2])
        const again = await context.newPage()
        await open(again, baseURL!)
        expect(await again.evaluate(() => window.fixture.disagreement)).toBe(false)
        expect(await values(again)).toEqual([1, 2])
    })

test('a checkpoint can reopen after cache eviction and expand to the original history when requested',
    async ({ context, page, baseURL }) => {
        await open(page, baseURL!)
        const verified = await page.evaluate(async () => {
            const stream = window.fixture
            const sheet = 'a5f7ec49-c1f8-4232-9cff-3101c05aaac1'
            let ink: Uint8Array | undefined
            for (let n = 1; n <= 256; n++) {
                const from = stream.version()
                ink = window.annotation(sheet, ink, 'x'.repeat(n))
                const files = new Map<string, Uint8Array>([['example', Uint8Array.of((n - 1) % 64 + 1)],
                    [sheet + '/ink', ink]])
                if (n === 1) files.set('content', new TextEncoder().encode(JSON.stringify({ fileType: 'notebook', pages: [sheet] })))
                const make = await stream.edits(files, from)
                await stream.append(() => ({ batch: make() }), 'edit', from)
            }
            await stream.sync()
            await stream.checkpoint()
            return { checkpoints: (await stream.cache.checkpoints()).length, pruned: await stream.prune() }
        })
        expect(verified).toEqual({ checkpoints: 1, pruned: true })
        await page.close()
        const next = await context.newPage()
        await open(next, baseURL!)
        expect(await next.evaluate(async () => {
            const stream = window.fixture
            return [stream.log.reduced(), (await stream.read('', 'example'))?.[0]]
        })).toEqual([true, 64])
        // Listing the entire timeline uses encrypted receipts from the
        // checkpoint. Browsing dates must not read the original bodies.
        let reads = 0
        next.on('request', request => { if (request.url().endsWith('/read')) reads++ })
        expect(await next.evaluate(async () => {
            const stream = window.fixture
            const sheet = 'a5f7ec49-c1f8-4232-9cff-3101c05aaac1'
            const parent = stream.version()
            const ids = new Set()
            let cursor = '', batches = 0
            do {
                const group = JSON.parse(stream.log.page_history(sheet, parent, cursor))
                if (group.saves.length > 30 || ++batches > 9) throw Error('Unexpected history page')
                for (const save of group.saves) ids.add(save.version)
                cursor = group.before
            } while (cursor)
            return [ids.size, batches, stream.log.reduced(), (await stream.cache.saved()).length]
        })).toEqual([256, 9, true, 0])
        expect(reads).toBe(0)
        await next.route('**/read', route => route.fulfill({ status: 503 }), { times: 1 })
        await expect(next.evaluate(() => window.fixture.originals())).rejects.toThrow()
        // An interrupted rebuild leaves the checkpoint in use. A retry
        // must not expose an empty document, or lose an intervening edit.
        let resume!: () => void
        const waiting = new Promise<void>(resolve => { resume = resolve })
        const request = next.waitForRequest('**/read')
        await next.route('**/read', async route => { await waiting; await route.continue() }, { times: 1 })
        const rebuild = next.evaluate(() => window.fixture.originals())
        await request
        try {
            expect(await next.evaluate(async () => (await window.fixture.read('', 'example'))?.[0])).toBe(64)
            await append(next, 2)
        } finally { resume() }
        await rebuild
        expect(await pending(next)).toEqual([257])
        expect(await next.evaluate(async () => {
            const stream = window.fixture
            return [stream.log.reduced(), stream.log.count(), (await stream.read('', 'example'))?.[0],
                (await stream.read('', 'assets/image-2'))?.[0]]
        })).toEqual([false, 257, 64, 2])
    })

test('a private draft keeps its own queued edits after reopening a checkpointed Main PDF',
    async ({ context, page, baseURL }) => {
        const selectDraft = (tab: Page) => tab.evaluate(async () => {
            const entry = '/__stream.js'
            window.fixture = await (await import(entry)).draft(window.fixture)
        })
        await open(page, baseURL!)
        await checkpointPdf(page)
        await selectDraft(page)
        await context.setOffline(true)
        await append(page, 2)
        await page.close()
        await context.setOffline(false)
        const next = await context.newPage()
        await open(next, baseURL!)
        expect(await next.evaluate(() => window.fixture.log.reduced())).toBe(true)
        await context.setOffline(true)
        await selectDraft(next)
        expect(await pending(next)).toEqual([2])
        expect(await next.evaluate(async () => (await window.fixture.read('', 'pdf'))?.length)).toBe(1 << 20)
        await context.setOffline(false)
        await next.evaluate(() => window.fixture.pull())
        expect(await pending(next)).toEqual([2])
        await sync(next)
        expect(await pending(next)).toEqual([])
        expect(await next.evaluate(async () => {
            const draft = window.fixture, main = draft.connection.lineage!
            await main.pull()
            return [(await draft.read('', 'assets/image-2'))?.[0], main.keys().includes('assets/image-2')]
        })).toEqual([2, false])
    })

test('an idle reader verifies, evicts and refills attachments that arrived without the original save bodies',
    async ({ page, browser, baseURL }) => {
        await open(page, baseURL!)
        await checkpointPdf(page)
        const reader = await browser.newPage()
        try {
            await open(reader, baseURL!)
            await sync(reader)
            const bytes = () => reader.evaluate(async () => (await window.fixture.read('', 'pdf'))?.length)
            const cache = () => reader.evaluate(async () => {
                const s = window.fixture
                return [(await s.cache.saved()).length, (await s.cache.objectIds()).length, (await s.cache.checkpoints()).length]
            })
            expect(await bytes()).toBe(1 << 20)
            expect(await cache()).toEqual([0, 1, 1])
            await reader.route('**/read', route => route.fulfill({ json: { saves: [] } }))
            expect(await reader.evaluate(() => window.fixture.prune())).toBe(false)
            expect(await cache()).toEqual([0, 1, 1])
            await reader.unroute('**/read')
            const evicted = await reader.evaluate(async () => {
                const s = window.fixture
                const dropped = await s.evict()
                if (!dropped) throw Error('Eviction failed')
                const left = await s.cache.objectIds()
                await s.refill(dropped)
                return [left.length, dropped.copies.length, dropped.attachments.length]
            })
            expect(evicted).toEqual([0, 0, 1])
            expect(await cache()).toEqual([0, 1, 1])
            await reader.context().setOffline(true)
            expect(await bytes()).toBe(1 << 20)
            await append(reader, 2)
            await reader.context().setOffline(false)
            expect(await reader.evaluate(() => window.fixture.prune())).toBe(false)
            expect(await pending(reader)).toEqual([1])
        } finally { await reader.close() }
    })

test('a legacy mixed-cache checkpoint keeps its PDF, signed edits and writer after offline restart',
    async ({ context, page, baseURL }) => {
        await open(page, baseURL!)
        await checkpointPdf(page)
        await context.setOffline(true)
        await append(page, 2)
        await page.evaluate(async () => {
            const { store, scope } = window.fixture
            // Older profiles kept signed checkpoint material alongside the
            // encrypted PDF chunks, without the isolated marker.
            const root = 'v3/' + scope + '/'
            const [id] = await window.fixture.cache.checkpoints()
            const manifest = await window.fixture.cache.checkpointObject(id!)
            const objects = window.fixture.log.checkpoint_objects(id!, manifest!)
            for (const key of [id!, ...objects]) {
                const value = await store.get(root + 'checkpoint/' + key)
                if (!value) throw Error('Incomplete checkpoint fixture')
                await store.set(root + 'object/' + key, value)
                await store.delete(root + 'checkpoint/' + key)
            }
            await store.set(root + 'checkpoints', new TextEncoder().encode(JSON.stringify([{ id, objects }])))
        })
        await page.close()
        const next = await context.newPage()
        await context.setOffline(false)
        await open(next, baseURL!)
        await context.setOffline(true)
        const read = () => next.evaluate(async () => {
            const stream = window.fixture
            return [stream.log.reduced(), (await stream.read('', 'pdf'))?.length,
                (await stream.read('', 'assets/image-2'))?.[0]]
        })
        expect(await read()).toEqual([true, 1 << 20, 2])
        expect(await next.evaluate(() => window.fixture.prune())).toBe(false)
        expect(await pending(next)).toEqual([2])
        await context.setOffline(false)
        await sync(next)
        expect(await pending(next)).toEqual([])
        expect(await next.evaluate(() => window.fixture.prune())).toBe(true)
        await open(next, baseURL!)
        expect(await next.evaluate(() => window.fixture.log.reduced())).toBe(true)
        await sync(next)
        expect(await read()).toEqual([true, 1 << 20, 2])
        await append(next, 3)
        expect(await pending(next)).toEqual([3])
    })

test('a sibling writing during a quota recheck leaves two unique durable writer slots',
    async ({ page, context, baseURL }) => {
        await open(page, baseURL!)
        const peer = await context.newPage()
        await open(peer, baseURL!)
        const gate = await page.evaluateHandle(() => {
            const { store, scope } = window.fixture
            let release!: () => void
            const wait = new Promise<void>(resolve => { release = resolve })
            const state = { finish: window.exhaustWriter(scope), rooms: 0, checks: 0, release }
            Object.defineProperty(store, 'makeRoom', { value: async () => {
                state.rooms++
                return state.rooms === 1
            } })
            Object.defineProperty(navigator.storage, 'estimate', { value: async () => {
                if (++state.checks === 2) await wait
                return {}
            } })
            return state
        })
        const a = append(page, 1)
        try {
            await expect.poll(() => gate.evaluate(s => s.checks)).toBe(2)
            expect(await pending(peer)).toEqual([])
            await append(peer, 2)
            expect(await pending(peer)).toEqual([1])
        } finally { await gate.evaluate(s => s.release()) }
        await a
        expect(await gate.evaluate(s => [s.finish(), s.rooms, s.checks])).toEqual([3, 1, 2])
        expect(await pending(peer)).toEqual([1, 2])
        await page.close()
        await peer.close()
        const next = await context.newPage()
        await open(next, baseURL!)
        expect(await values(next)).toEqual([1, 2])
        await sync(next)
        expect(await pending(next)).toEqual([])
        expect(await values(next)).toEqual([1, 2])
    })

test('a queued sibling edit protects a detached checkpoint chunk during verification',
    async ({ page, browser, baseURL }) => {
        await open(page, baseURL!)
        await checkpointPdf(page)
        const both = await browser.newContext()
        const reader = await both.newPage()
        try {
            await open(reader, baseURL!)
            await sync(reader)
            const bytes = () => reader.evaluate(async () => (await window.fixture.read('', 'pdf'))?.length)
            expect(await bytes()).toBe(1 << 20)
            const peer = await both.newPage()
            await open(peer, baseURL!)
            let release!: () => void
            const gate = new Promise<void>(resolve => { release = resolve })
            await reader.route('**/read', async route => { await gate; await route.continue() }, { times: 1 })
            const started = reader.waitForRequest('**/read')
            const prune = reader.evaluate(() => window.fixture.prune())
            try {
                await started
                await append(peer, 2)
                expect(await pending(peer)).toEqual([1])
            } finally { release() }
            expect(await prune).toBe(false)
            await reader.context().setOffline(true)
            expect(await bytes()).toBe(1 << 20)
            expect(await peer.evaluate(async () => (await window.fixture.read('', 'assets/image-2'))?.[0])).toBe(2)
            await reader.context().setOffline(false)
            await sync(peer)
            expect(await pending(reader)).toEqual([])
        } finally { await both.close() }
    })

test('an editor closed during quota recheck leaves no allocation and restores the victim',
    async ({ page, baseURL }) => {
        await open(page, baseURL!)
        const result = await page.evaluate(async () => {
            const stream = window.fixture
            const { store, scope } = stream
            const basis = stream.version()
            const make = await stream.edits(new Map([['assets/image-1', new Uint8Array(64 << 10).fill(1)]]), basis)
            let active = true, attempts = 0, checks = 0, restored = 0
            const initial = await store.keys('v3/')
            await store.set('victim', Uint8Array.of(2))
            Object.defineProperty(store, 'makeRoom', { value: async () => {
                await store.delete('victim')
                return async () => { restored++; await store.set('victim', Uint8Array.of(2)) }
            } })
            Object.defineProperty(navigator.storage, 'estimate', { value: async () => {
                if (++checks === 2) active = false
                return {}
            } })
            const finish = window.exhaustWriter(scope)
            let failed = false
            try { await stream.append(() => ({ batch: make() }), 'edit', basis, () => active) }
            catch { failed = true }
            finally { attempts = finish() }
            return {
                failed, attempts, checks, restored, count: stream.log.count(), victim: (await store.get('victim'))?.[0],
                changed: (await store.keys('v3/')).filter(key => !initial.includes(key)).length,
            }
        })
        expect(result).toEqual({ failed: true, attempts: 2, checks: 2, restored: 1, count: 0, victim: 2, changed: 0 })
        expect(await pending(page)).toEqual([])
    })

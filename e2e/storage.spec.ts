import { expect, test } from '@playwright/test'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import type { IdbStorage } from '../packages/sync-engine/src/storage'

declare global {
    interface Window { storage: IdbStorage }
}

// Exercise the real storage implementation in Chromium, without app or relay state.
const source = readFileSync('packages/sync-engine/src/storage.ts', 'utf8')
const script = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText

test.beforeEach(async ({ page }) => {
    await page.route('**/__storage_test', (route) => route.fulfill({
        contentType: 'text/html', body: '<!doctype html><title>Storage regression</title>',
    }))
    await page.goto('/__storage_test')
    await page.addScriptTag({ content: `const exports = {}; ${script}; window.storage = new exports.IdbStorage('weft-encrypted/test');` })
})

test('local writes resolve after transaction completion and survive a new connection', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const storage = window.storage
        const original = IDBDatabase.prototype.transaction
        let completed = false
        IDBDatabase.prototype.transaction = function (...args: Parameters<typeof original>) {
            const tx = original.apply(this, args)
            tx.addEventListener('complete', () => { completed = true })
            return tx
        } as typeof original
        try {
            await storage.set('page:test', new Uint8Array([1, 2, 3]))
            const completeWhenResolved = completed
            const reopened = new (storage.constructor as typeof IdbStorage)('weft-encrypted/test')
            const bytes = Array.from((await reopened.get('page:test'))!)
            const keys = await reopened.keys('page:')
            await reopened.delete('page:test')
            return { completeWhenResolved, bytes, keys, afterDelete: await reopened.get('page:test') }
        } finally {
            IDBDatabase.prototype.transaction = original
        }
    })
    expect(result).toEqual({ completeWhenResolved: true, bytes: [1, 2, 3], keys: ['page:test'], afterDelete: null })
})

for (const operation of ['set', 'delete', 'commitSave'] as const) {
    test(`an aborted ${operation} rejects even after its request succeeds`, async ({ page }) => {
        const result = await page.evaluate(async (operation) => {
            const storage = window.storage
            await storage.set('page:test', new Uint8Array([7]))
            const original = IDBDatabase.prototype.transaction
            let requestSucceeded = false
            let aborted!: () => void
            const abortFinished = new Promise<void>((resolve) => { aborted = resolve })
            IDBDatabase.prototype.transaction = function (...args: Parameters<typeof original>) {
                const tx = original.apply(this, args)
                tx.addEventListener('success', event => {
                    // Abort after the outbox write, not on the initial checkpoint read.
                    if (operation === 'commitSave' && (event.target as IDBRequest).result !== 'outbox/page') return
                    requestSucceeded = true
                    tx.abort()
                }, { capture: true })
                tx.addEventListener('abort', aborted, { once: true })
                return tx
            } as typeof original
            let error: string | null = null
            try {
                if (operation === 'set') await storage.set('page:test', new Uint8Array([9]))
                else if (operation === 'delete') await storage.delete('page:test')
                else await storage.commitSave({
                    expected: [new Uint8Array([7]), null],
                    checkpoint: [['page:test', new Uint8Array([9])], ['page:cursor', new Uint8Array([10])]],
                    writes: [['page:edit', new Uint8Array([11])], ['outbox/page', new Uint8Array([9])]], mayWrite: () => true,
                })
            } catch (caught) {
                error = (caught as DOMException).name
            } finally {
                await abortFinished
                IDBDatabase.prototype.transaction = original
            }
            const reopened = new (storage.constructor as typeof IdbStorage)('weft-encrypted/test')
            return { requestSucceeded, error, saved: Array.from((await reopened.get('page:test'))!),
                keys: await reopened.keys('page:'), pending: await reopened.keys('outbox/') }
        }, operation)
        expect(result).toEqual({ requestSucceeded: true, error: 'AbortError', saved: [7], keys: ['page:test'], pending: [] })
    })
}

test('an older reply cannot clear the retry for a later edit', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const storage = window.storage
        const head = Uint8Array.of(2)
        const cursor = Uint8Array.of(3)
        await storage.commitSave({
            expected: [null, null], checkpoint: [['editor', head], ['cursor', cursor]],
            writes: [['outbox/page', head]], mayWrite: () => true,
        })
        const stale = Uint8Array.of(1)
        const outcome = await storage.commitSave({
            expected: [stale, cursor], checkpoint: [['editor', stale], ['cursor', cursor]],
            writes: [['outbox/page', null]], mayWrite: () => true,
        })
        return [outcome, (await storage.get('editor'))?.[0], (await storage.get('outbox/page'))?.[0]]
    })
    expect(result).toEqual(['conflict', 2, 2])
})

test('batch reads preserve request order and stop when verification fails', async ({ page }) => {
    const replay = await page.evaluate(async () => {
        const storage = window.storage
        await storage.set('first', Uint8Array.of(1))
        await storage.set('second', Uint8Array.of(2))
        const seen: number[] = []
        try {
            await storage.readBatch(['second', 'first', 'missing', 'second'], bytes => {
                if (!bytes) throw Error('Missing revision')
                seen.push(bytes[0]!)
            })
        } catch (error) {
            return { seen, error: (error as Error).message }
        }
    })
    expect(replay).toEqual({ seen: [2, 1], error: 'Missing revision' })
})

// Strict transactions can commit a deletion before the browser credits
// the freed space. Simulate exactly one stale quota response or a full disk.
for (const scenario of ['cover', 'book', 'full'] as const) test(`recheck quota after eviction (${scenario})`, async ({ page }) => {
    const result = await page.evaluate(async scenario => {
        const disk = new (window.storage.constructor as typeof IdbStorage)('weft-encrypted/quota', 'covers/')
        if (scenario === 'cover') await disk.set('covers/old', Uint8Array.of(4))
        await disk.set('older', Uint8Array.of(1))
        await disk.set('recent', Uint8Array.of(2))
        const removed: string[] = []
        const refreshAt: number[] = []
        Object.defineProperty(navigator.storage, 'estimate', { value: async () => {
            refreshAt.push(writes)
            // Padded usage figures do not tell us whether a write will fit.
            return { quota: 1 << 30, usage: 0 }
        } })
        disk.makeRoom = async () => {
            const victim = ['older', 'recent'][removed.length]
            if (!victim) return false
            await disk.removeIf(victim, [], names => names)
            removed.push(victim)
            return async () => { await disk.set(victim, Uint8Array.of(1)) }
        }
        const put = IDBObjectStore.prototype.put
        let writes = 0
        IDBObjectStore.prototype.put = function (value, key) {
            const request = put.call(this, value, key)
            if (key === 'incoming' && (++writes <= 2 || scenario === 'full')) {
                const tx = this.transaction
                request.addEventListener('success', () => {
                    Object.defineProperty(tx, 'error', { value: new DOMException('Full', 'QuotaExceededError') })
                    tx.abort()
                })
            }
            return request
        }
        let error = ''
        try { await disk.setStrict('incoming', Uint8Array.of(3)) }
        catch (reason) { error = (reason as DOMException).name }
        finally { IDBObjectStore.prototype.put = put }
        return { error, removed, writes, refreshAt, keys: await disk.keys('') }
    }, scenario)
    if (scenario === 'cover') expect(result).toEqual({
        error: '', removed: [], writes: 3, refreshAt: [1, 2], keys: ['incoming', 'older', 'recent'],
    })
    else if (scenario === 'full') expect(result).toEqual({
        error: 'QuotaExceededError', removed: ['older', 'recent'], writes: 5, refreshAt: [1, 2, 3, 4], keys: ['older', 'recent'],
    })
    else expect(result).toEqual({ error: '', removed: ['older'], writes: 3, refreshAt: [1, 2], keys: ['incoming', 'recent'] })
})

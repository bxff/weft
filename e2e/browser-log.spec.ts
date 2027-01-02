import { expect, test, type Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import type { BrowserStorage, LocalLog, Save } from '../device/revisions/browser'

declare global {
    interface Window {
        localLog: LocalLog
        localDisk: BrowserStorage
        changes: string[]
        appendFixture(): Promise<{ seq: number; author: string; high: number; logical: number }>
    }
}

function source(path: string) {
    const js = ts.transpileModule(readFileSync(path, 'utf8'), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    }).outputText
    return '((exports, require) => { ' + js + '\nreturn exports })'
}

// Real browser storage and transaction code. The fake sealed packets below
// contain no notes, and need neither a logged-in account nor a network.
const storage = source('packages/sync-engine/src/storage.ts')
const log = source('device/revisions/browser.ts')
async function setup(page: Page, account = 'fixture', draft = false) {
    await page.route('**/__log_test', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }))
    await page.goto('/__log_test')
    await page.addScriptTag({ content: `{
        const storage = ${storage}({})
        const { BrowserStorage, LocalLog } = ${log}({}, () => storage)
        const main = 'a'.repeat(32)
        const page = 'aaaabbbb-1111-2222-3333-444455556666'
        const writer = 'e'.repeat(64)
        const disk = window.localDisk = new BrowserStorage('weft-encrypted/' + ${JSON.stringify(account)})
        window.changes = []
        disk.watch(main, field => window.changes.push(field))
        const local = window.localLog = new LocalLog(disk, ${draft} ? 'b'.repeat(32) : main, main, {seal:b=>b,open:b=>b})
        window.appendFixture = async () => (await local.append(at => {
            const { seq, authorUuid, previous } = at
            const high = (at.native[page] ?? 100) + 1
            const commitment = seq.toString(16).padStart(64, '0')
            return {
                save: { writer, seq, commitment, signature:commitment.repeat(2), generation:0, sealer:writer,
                    seal:commitment.repeat(2), header:'eA==', body:'AQ==', objects:[commitment] },
                objects: new Map([[commitment, Uint8Array.of(seq)]]),
                native:{ [page]:high }, clock:[100, previous[1]+1],
                result: { seq, author:authorUuid, high, logical:previous[1]+1 }
            }
        })).result
    }` })
}

test('two stale tabs and a draft reserve disjoint native clocks and exact, retryable outboxes', async ({ context, page }) => {
    const other = await context.newPage(), branch = await context.newPage()
    await Promise.all([setup(page), setup(other), setup(branch, 'fixture', true)])
    const batch = (p: Page) => p.evaluate(() => Promise.all(Array.from({ length: 18 }, () => window.appendFixture())))
    const [a, b, d] = await Promise.all([batch(page), batch(other), batch(branch)])
    const ascending = (n: number) => Array.from({ length: n }, (_, i) => i + 1)
    const main = [...a, ...b], all = [...main, ...d]
    expect(main.map(r => r.seq).sort((x, y) => x - y)).toEqual(ascending(36))
    expect(d.map(r => r.seq)).toEqual(ascending(18))
    expect(all.every(r => r.seq === r.logical)).toBe(true)
    expect(new Set(all.map(r => r.author)).size).toBe(1)
    expect(all.map(r => r.high - 100).sort((x, y) => x - y)).toEqual(ascending(54))
    const retry = await page.evaluate(() => window.localLog.pending())
    expect(retry.map(s => s.seq)).toEqual(ascending(36))
    await other.close()
    await branch.close()

    const takeover = await context.newPage()
    await setup(takeover)
    expect(await takeover.evaluate(() => window.localLog.pending())).toEqual(retry)
    expect(await takeover.evaluate(async () => {
        for (const save of await window.localLog.pending())
            if ((await window.localLog.object(save.objects[0]!))?.[0] !== save.seq) return false
        return true
    })).toBe(true)
    const duplicate = (p: Page, save: Save) => p.evaluate(save => window.localLog.ack(save), save)
    const [first, second, newer] = await Promise.all([
        duplicate(page, retry[0]!), duplicate(takeover, retry[0]!), takeover.evaluate(() => window.appendFixture()),
    ])
    expect([first, second].sort()).toEqual([false, true])
    expect(newer).toMatchObject({ seq: 37, logical: 37, high: 155, author: a[0]!.author })
    await page.close()
    expect(await takeover.evaluate(async () => (await window.localLog.pending()).map(s => s.seq))).toEqual(ascending(37).slice(1))

    const different = await context.newPage()
    await setup(different, 'another-account')
    expect(await different.evaluate(() => window.localLog.pending())).toEqual([])
    const isolated = await different.evaluate(() => window.appendFixture())
    expect(isolated.author).not.toBe(a[0]!.author)
    expect(isolated.high).toBe(101)
})

test('only committed changes reach matching tabs and eviction needs no quota for replacement writes', async ({ context, page }) => {
    const peer = await context.newPage(), other = await context.newPage()
    await Promise.all([setup(page), setup(peer), setup(other, 'unrelated')])
    await page.evaluate(() => window.appendFixture())
    await expect.poll(() => peer.evaluate(() => window.changes)).toEqual(['content'])
    const result = await peer.evaluate(async () => {
        const log = window.localLog
        const saves = await log.pending()
        const first = saves[0]!
        await log.receive(saves)
        const firstAttempt = await log.prune(saves)
        const released = await log.ack(first)
        const duplicate = await log.ack(first)
        const put = IDBObjectStore.prototype.put
        IDBObjectStore.prototype.put = () => { throw new DOMException('Full', 'QuotaExceededError') }
        try {
            return { firstAttempt, released, duplicate, evicted: await log.prune(saves), saved: await log.saved(),
                receipts: (await log.receipts()).length, missing: await log.object(first.objects[0]!) }
        } finally { IDBObjectStore.prototype.put = put }
    })
    expect(result).toEqual({ firstAttempt: false, released: true, duplicate: false, evicted: true,
        saved: [], receipts: 1, missing: null })
    await expect.poll(() => page.evaluate(() => window.changes)).toEqual(['content', 'size'])
    expect(await other.evaluate(() => window.changes)).toEqual([])
})

test('aborting after the outbox insert leaves no partial data and the next tab takes the same free slot', async ({ context, page }) => {
    await setup(page)
    const result = await page.evaluate(async () => {
        const original = IDBDatabase.prototype.transaction
        let aborted = false, strict = false
        IDBDatabase.prototype.transaction = function (this: IDBDatabase, ...args: Parameters<typeof original>) {
            const tx = original.apply(this, args)
            tx.addEventListener('success', event => {
                if (String((event.target as IDBRequest).result).startsWith('v3/send/')) {
                    strict = tx.durability === 'strict'
                    aborted = true
                    tx.abort()
                }
            }, { capture: true })
            return tx
        } as typeof original
        try { await window.appendFixture() }
        catch (cause) { return { error: (cause as DOMException).name, aborted, strict } }
        finally { IDBDatabase.prototype.transaction = original }
    })
    expect(result).toEqual({ error: 'AbortError', aborted: true, strict: true })
    await page.close()
    const tab = await context.newPage()
    await setup(tab)
    expect(await tab.evaluate(() => window.localDisk.keys('v3/'))).toEqual([])
    const result2 = await tab.evaluate(() => window.appendFixture())
    expect(result2).toMatchObject({ seq: 1, high: 101, logical: 1 })
    expect(await tab.evaluate(async () => {
        const prior = await window.localLog.pending()
        try {
            await window.localDisk.update([], () => ({
                result: null, writes: [['should-not-exist', Uint8Array.of(1)]], require: ['missing'],
            }))
        } catch (cause) {
            return { error: (cause as Error).message, absent: !await window.localDisk.has('should-not-exist'),
                unchanged: JSON.stringify(prior) === JSON.stringify(await window.localLog.pending()) }
        }
    })).toEqual({ error: 'Missing local object', absent: true, unchanged: true })
})

test('resume reads only uncovered bodies, including a gap before each batch and a concurrent pending edit',
    async ({ page, context }) => {
        const other = await context.newPage()
        await Promise.all([setup(page), setup(other)])
        await page.evaluate(async () => {
            const writer = 'f'.repeat(64)
            const rows = Array.from({ length: 259 }, (_, i) => {
                const seq = i + 1
                const commitment = seq.toString(16).padStart(64, '0')
                return { writer, seq, commitment, signature: commitment.repeat(2), generation: 0, sealer: writer,
                    seal: commitment.repeat(2), header: 'eA==', body: 'a'.repeat(32 * 1024), objects: [] }
            })
            await window.localLog.receive(rows)
        })
        await other.evaluate(() => window.appendFixture())
        const result = await page.evaluate(async () => {
            const get = IDBObjectStore.prototype.get
            let bodies = 0, proofs = 0
            IDBObjectStore.prototype.get = function (this: IDBObjectStore, ...args: Parameters<typeof get>) {
                if (String(args[0]).includes('/save/')) bodies++
                return get.apply(this, args)
            }
            try {
                const rows = await window.localLog.saved(({ writer, seq, commitment, signature }) => {
                    proofs++
                    return writer[0] === 'f' && ![1, 129, 257].includes(seq) &&
                        commitment === seq.toString(16).padStart(64, '0') && signature === commitment.repeat(2)
                })
                return { bodies, proofs, missing: rows.map(({ writer, seq }) => writer[0]! + seq) }
            } finally { IDBObjectStore.prototype.get = get }
        })
        expect(result).toEqual({ bodies: 4, proofs: 260, missing: ['e1', 'f1', 'f129', 'f257'] })
    })

declare global {
    interface Window {
        trusted: typeof import('../apps/web/src/lib/trusted-browser')
        timings: typeof import('../apps/web/src/lib/local-timing')
        timing: typeof import('../packages/sync-engine/src/local-timing')
        historyLog: import('../apps/web/src/lib/local-timing').TimingHistory
        finishTimingRead(): Promise<number>
    }
}

async function timedProfile(page: Page) {
    await setup(page)
    await page.addScriptTag({ content: `
        window.timing = ${source('packages/sync-engine/src/local-timing.ts')}({})
        window.timings = ${source('apps/web/src/lib/local-timing.ts')}({}, () => window.timing)
        window.trusted = ${source('apps/web/src/lib/trusted-browser.ts')}({}, () => window.timings)
    ` })
}

test('stale tabs cannot undo verification progress or regrant offline access after rotation or sign-out',
    async ({ page }) => {
        await timedProfile(page)
        const outcome = await page.evaluate(async () => {
            const { browserDevice, cacheAccess, saveRotation, clearBrowserAccess } = window.trusted
            const current = () => true
            const granted = async (action: Promise<unknown>) => action.then(() => true, () => false)
            const a = 'fixture', b = 'other', root = 'a'.repeat(32)
            const initial = (await cacheAccess(a, await browserDevice(a, current), current, root, 0, 'old'))!
            const progress = (await saveRotation(a, initial, current, 'step one'))!
            const staleStep = await granted(saveRotation(a, initial, current, 'step zero'))
            const rotated = (await cacheAccess(a, progress, current, root, 1, 'new'))!
            const staleKey = await granted(cacheAccess(a, progress, current, root, 0, 'old'))
            const staleFinish = await granted(saveRotation(a, progress, current))
            const other = await cacheAccess(b, await browserDevice(b, current), current, root, 0, 'unrelated')
            await clearBrowserAccess(a)
            const staleGrant = await granted(cacheAccess(a, rotated, current, root, 1, 'new'))
            const staleReport = await granted(saveRotation(a, rotated, current, 'step two'))
            const signedOut = await browserDevice(a, current)
            return { staleStep, staleKey, staleFinish, staleGrant, staleReport, cleared: !signedOut.cache,
                resumable: signedOut.rotation === 'step one', unrelated: (await browserDevice(b, current)).cache === other?.cache }
        })
        expect(outcome).toEqual({ staleStep: false, staleKey: false, staleFinish: false, staleGrant: false,
            staleReport: false, cleared: true, resumable: true, unrelated: true })
    })

test('local timings roll over, survive reload and reject extra fields on both sides of storage', async ({ page }) => {
    await timedProfile(page)
    const limit = await page.evaluate(async () => {
        const { openTimingHistory, timingLimit } = window.timings
        const history = openTimingHistory()
        const row = { at: 0, kind: 'draw', result: 'saved', stages: [['storage', 4]], note: 'private' }
        for (let i = 0; i < timingLimit + 16; i++) {
            history.record({ ...row, at: i })
            if (i % 32 === 31) await history.read()
        }
        history.record({ ...row, result: 'private' })
        history.record({ ...row, stages: [['private', 1]] })
        const { rows } = await history.read()
        if (rows.length !== timingLimit || rows.some((entry, i) => entry.at !== timingLimit + 15 - i || 'note' in entry))
            throw Error('Incorrect history ring')
        history.close()
        await new Promise<void>((resolve, reject) => {
            const open = indexedDB.open('weft-local-timing')
            open.onerror = () => reject(open.error)
            open.onsuccess = () => {
                const tx = open.result.transaction('history', 'readwrite')
                open.result.close()
                const store = tx.objectStore('history')
                const all = store.getAll()
                all.onsuccess = () => {
                    if (all.result.length !== timingLimit + 1 || JSON.stringify(all.result).includes('private')) return tx.abort()
                    // Simulate a stale version with a stray field and an invalid entry.
                    store.put({ ...row, at: 99_999 }, 15)
                    store.put({ ...row, kind: 'private' }, 14)
                }
                tx.oncomplete = () => resolve()
                tx.onabort = () => reject(Error('Unbounded or unsanitized history'))
            }
        })
        return timingLimit
    })
    await timedProfile(page)
    expect(await page.evaluate(async () => {
        const history = window.timings.openTimingHistory()
        const { rows } = await history.read()
        history.close()
        return [rows.length, rows[0]?.at, JSON.stringify(rows).includes('private')]
    })).toEqual([limit - 1, 99_999, false])
})

test('late operations and a stale tab cannot restore cleared, paused or signed-out history', async ({ page, context }) => {
    const stale = await context.newPage()
    for (const tab of [page, stale]) {
        await timedProfile(tab)
        await tab.evaluate(async () => {
            // The durable transaction must protect a tab that missed every notification.
            Object.defineProperty(window, 'BroadcastChannel', { value: undefined })
            const owner = await window.trusted.browserDevice('fixture', () => true)
            window.historyLog = window.timings.openTimingHistory(owner.epoch)
            await window.historyLog.read()
        })
    }
    const draw = (tab: Page) => tab.evaluate(() => window.timing.startTiming('draw')?.finish('saved', 'storage'))
    // Halt a real queued batch before it can start a transaction. A clear
    // from another tab must win even after that batch is allowed to finish.
    await stale.evaluate(() => new Promise<void>(started => {
        const estimate = navigator.storage.estimate.bind(navigator.storage)
        let release: () => void
        navigator.storage.estimate = () => new Promise(resolve => {
            release = () => resolve({ quota: 1 << 30, usage: 0 })
            started()
        })
        window.timing.startTiming('draw')?.finish('saved', 'storage')
        const pending = window.historyLog.read()
        window.finishTimingRead = async () => {
            navigator.storage.estimate = estimate
            release()
            return (await pending).rows.length
        }
    }))
    await page.evaluate(async () => {
        const running = window.timing.startTiming('paste')
        await window.historyLog.clear()
        running?.finish('saved', 'storage')
    })
    expect(await stale.evaluate(() => window.finishTimingRead())).toBe(0)
    expect((await page.evaluate(() => window.historyLog.read())).rows).toEqual([])
    await page.evaluate(() => window.historyLog.pause(true))
    await draw(stale)
    const paused = await stale.evaluate(() => window.historyLog.read())
    expect(paused.paused).toBe(true)
    expect(paused.rows).toEqual([])
    await page.evaluate(() => window.historyLog.pause(false))
    await stale.evaluate(() => window.historyLog.read())
    await draw(stale)
    expect((await stale.evaluate(() => window.historyLog.read())).rows).toHaveLength(1)
    await draw(stale)
    await page.evaluate(async () => {
        await window.trusted.clearBrowserAccess('fixture')
        window.historyLog.close()
        const fresh = await window.trusted.browserDevice('fixture', () => true)
        window.historyLog = window.timings.openTimingHistory(fresh.epoch)
        await window.historyLog.read()
    })
    await draw(stale)
    expect(await stale.evaluate(() => window.historyLog.read().then(() => 'opened', () => 'closed'))).toBe('closed')
    expect((await page.evaluate(() => window.historyLog.read())).rows).toEqual([])
})

test('timing pressure and failed timing writes leave the local outbox untouched', async ({ page }) => {
    await timedProfile(page)
    const result = await page.evaluate(async () => {
        const history = window.timings.openTimingHistory()
        await history.read()
        await window.appendFixture()
        const before = await window.localLog.pending()
        const estimate = navigator.storage.estimate.bind(navigator.storage)
        const put = IDBObjectStore.prototype.put
        let limited = false, failed = false
        try {
            navigator.storage.estimate = async () => ({ quota: 1_000_000, usage: 999_999 })
            window.timing.startTiming('draw')?.finish('saved', 'storage')
            const low = await history.read()
            limited = low.limited && !low.rows.length
            navigator.storage.estimate = async () => ({ quota: 1 << 30, usage: 0 })
            IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args: Parameters<typeof put>) {
                if (this.name === 'history') throw new DOMException('Full', 'QuotaExceededError')
                return put.apply(this, args)
            }
            window.timing.startTiming('edit')?.finish('saved', 'storage')
            failed = await history.read().then(() => false, () => true)
            await window.appendFixture()
        } finally {
            IDBObjectStore.prototype.put = put
            navigator.storage.estimate = estimate
        }
        const after = await window.localLog.pending()
        const { rows } = await history.read()
        history.close()
        return { limited, failed, rows: rows.length, count: after.length, retained: JSON.stringify(before[0]) === JSON.stringify(after[0]) }
    })
    expect(result).toEqual({ limited: true, failed: true, rows: 0, count: 2, retained: true })
})

test('a move reuses identical drawing bytes and atomically restores an evicted or damaged object', async ({ page }) => {
    await setup(page)
    const result = await page.evaluate(async () => {
        const { localDisk: disk, localLog: log } = window
        const id = '9'.repeat(64), key = 'v3/' + 'a'.repeat(32) + '/object/' + id
        const writer = 'e'.repeat(64)
        const bytes = new Uint8Array(46_448).fill(7)
        const append = () => log.append(({ seq, previous }) => {
            const commitment = seq.toString(16).padStart(64, '0')
            return {
                save: { writer, seq, commitment, signature: commitment.repeat(2), generation: 0,
                    sealer: writer, seal: commitment.repeat(2), header: 'eA==', body: 'AQ==', objects: [id] },
                objects: new Map([[id, bytes.slice()]]), clock: [100, previous[1] + 1] as [number, number],
            }
        })
        const writes: number[] = []
        let abort = false
        const put = IDBObjectStore.prototype.put
        IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args: Parameters<typeof put>) {
            const request = put.apply(this, args)
            if (args[1] === key) {
                writes.push(args[0].byteLength)
                if (abort) request.onsuccess = () => this.transaction.abort()
            }
            return request
        }
        try {
            await append()
            const first = writes.splice(0)
            await append()
            await append()
            const same = writes.splice(0)
            const damaged = bytes.slice()
            damaged[damaged.length - 1] = 8
            await disk.set(key, damaged)
            writes.length = 0
            await append()
            const repaired = writes.splice(0)
            const intact = (await log.object(id))?.every(b => b === 7)
            await disk.delete(key)
            abort = true
            const error = await append().then(() => 'committed', e => e.name)
            const missing = await log.object(id) === null
            const pending = (await log.pending()).map(s => s.seq)
            abort = false
            writes.length = 0
            const next = await append()
            return { first, same, repaired, intact, missing, error, pending, seq: next.save.seq,
                restored: writes, bytes: (await log.object(id))?.length }
        } finally { IDBObjectStore.prototype.put = put }
    })
    expect(result).toEqual({
        first: [46_448], same: [], repaired: [46_448], intact: true, missing: true,
        error: 'AbortError', pending: [1, 2, 3, 4], seq: 5, restored: [46_448], bytes: 46_448,
    })
})

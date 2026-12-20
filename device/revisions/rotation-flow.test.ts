import { beforeAll, expect, setSystemTime, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { encryptedRoute } from '../../apps/cloud/src/library-routes'
import { inventoryTag } from '../../apps/cloud/src/packs'
import { CloudStore } from '../../apps/cloud/src/store'
import { SyncWindow } from '../../apps/cloud/src/sync-window'
import { Usage } from '../../apps/cloud/src/usage'
import { testDatabase } from '../../apps/cloud/test/postgres'
import { proof, verifiedFixture } from '../../apps/cloud/test/relay-fixture'
import { flowSeeds } from '../../scripts/flow-seeds'
import { LocalLog } from './browser'
import { init, Library, MemoryStorage } from './client'

beforeAll(async () => {
    await init({ module_or_path: await Bun.file(new URL('../target/revisions/weft_revisions_bg.wasm', import.meta.url)).arrayBuffer() })
})

for (const seed of flowSeeds(2)) test('Free rotation and interrupted browser drafts ' + seed, async () => {
    await using db = await testDatabase()
    const store = await CloudStore.open(db.url)
    const dir = mkdtempSync(join(tmpdir(), 'weft-window-'))
    const user = 'reader', relay = 'https://relay.invalid', token = async () => 'local'
    const prior = process.env.WEFT_FREE_SYNC_WINDOW_ACCOUNTS
    const send = spyOn(globalThis, 'fetch').mockRejectedValue(Error('Unexpected network request'))
    let owner: Library | undefined
    try {
        process.env.WEFT_FREE_SYNC_WINDOW_ACCOUNTS = user
        const usage = await Usage.open(store, undefined, { capacity: 0, quota507: 0 }, true)
        const window = new SyncWindow(usage, dir)
        const tablet = usage.context((await store.lookup('device', await store.mintDeviceToken(user, 'tablet')))!, false)
        let loseReply = ''
        const request = async (input: RequestInfo | URL, init?: RequestInit) => {
            const req = new Request(input, init)
            const ctx = usage.context({ userId: user, via: 'selfhost' }, true, undefined, req.headers.get('x-weft-directory'))
            try {
                const result = await encryptedRoute(req, ctx, usage, window, async () => {})
                if (result.ok && loseReply && req.url.endsWith('/' + loseReply + '/append')) {
                    loseReply = ''
                    throw new TypeError('Lost upload receipt')
                }
                return result
            } catch (error) {
                if (error instanceof Response) return error
                throw error
            }
        }
        send.mockImplementation(Object.assign(request, { preconnect: fetch.preconnect }))

        const opened = Date.UTC(2026, 0, 1) + seed
        const boundary = opened + 50 * 86_400_000
        setSystemTime(opened)
        const disk = new MemoryStorage()
        let browser = await Library.create(relay, token, disk)
        owner = browser
        const capture = async (name: string) => {
            const document = await browser.createItem('notebook', name)
            const { book, library, tip } = await browser.open(document)
            try {
                const page = (await book.pages(tip))[0]!
                const saves = await book.main.cache.saved()
                return { document, library, page, saves, anchor: book.anchor }
            } finally { book.close() }
        }
        const first = await capture('Notes'), second = await capture('Ideas'), read = await capture('Reading')
        const active = seed % 2 ? second : first, draft = seed % 2 ? first : second
        await verifiedFixture(store, db.url, dir)
        const head = await inventoryTag(db.sql, user, browser.id)
        const items = [first, second, read].map(b => [b.library, b.anchor, '21'.repeat(16), opened, 'open'])
        type Survey = { checks?: [string, string][]; status?: string[][] }
        const report = (body: object): Promise<Survey> => window.handle(tablet, browser.id, { head, ...body })
        const checks = async () => new Map((await report({ items })).checks)
        const confirm = (b: typeof first, nonce: string) => report({ confirm: [nonce, proof(nonce, b.saves)] })
        setSystemTime(boundary - 1)
        expect((await checks()).size).toBe(0)
        setSystemTime(boundary)
        const due = await checks()
        expect(due.size).toBe(3)

        // The tablet has the confirmed saves. Browser edits after the survey
        // are local until the owner reconnects, and only one open reached the relay.
        const edits = new Map<string, string>()
        for (const b of [first, second, read]) {
            const { book, tip } = await browser.open(b.document, b === active ? 'online' : 'local')
            try {
                await browser.markOpened(b.document, book, b !== active)
                if (b !== read) edits.set(b.library, await book.saveText(tip, b.page, 'draft ' + b.document))
            } finally { book.close() }
        }
        await expect(confirm(active, due.get(active.library)!)).rejects.toMatchObject({ status: 409 })
        for (const b of [draft, read]) expect((await confirm(b, due.get(b.library)!)).status).toEqual([[b.library, 'tablet']])

        const resume = () => browser.resumeEdits(new AbortController().signal)
        // Lose a real acknowledgement on either side of the tablet's return.
        const lost = seed % 4 === 0 || seed % 4 === 3 ? active : draft
        loseReply = lost.library
        if (lost === active) {
            expect(await resume()).toBe(2)
            expect((await LocalLog.pendingStreams(disk)).sort()).toEqual([active.library, draft.library].sort())
        }
        for (let retry = 0; retry < 1 + seed % 3; retry++) {
            expect(await resume()).toBe(1)
            expect(await LocalLog.pendingStreams(disk)).toEqual([draft.library])
        }
        const status = new Map(browser.list().map(b => [b.document, b.availability]))
        expect(status.get(read.document)).toBe('tablet')
        expect(status.get(draft.document)).toBe('requested')
        expect((await report({ items })).status).toContainEqual([draft.library, 'upload'])
        const stale = (await checks()).get(draft.library)!
        setSystemTime(boundary + 30_000)
        await expect(confirm(draft, stale)).rejects.toMatchObject({ status: 409 })
        const file = browser.keyFile
        browser.close()
        browser = await Library.recover(file, relay, token, disk)
        owner = browser
        expect(await resume()).toBe(1)
        expect(await LocalLog.pendingStreams(disk)).toEqual([draft.library])
        expect((await confirm(draft, (await checks()).get(draft.library)!)).status).toEqual([])
        if (lost === draft) {
            expect(await resume()).toBe(1)
            expect(await LocalLog.pendingStreams(disk)).toEqual([draft.library])
        }
        expect(loseReply).toBe('')
        expect(await resume()).toBe(0)
        expect(await LocalLog.pendingStreams(disk)).toEqual([])

        const peer = await Library.recover(file, relay, token, new MemoryStorage())
        try {
            for (const b of [active, draft]) {
                const { book, tip } = await peer.open(b.document)
                try {
                    expect(await book.text(tip, b.page)).toBe('draft ' + b.document)
                    expect((await book.main.cache.saved()).map(s => s.commitment).sort())
                        .toEqual([b.anchor, edits.get(b.library)!].sort())
                } finally { book.close() }
            }
            await expect(peer.open(read.document)).rejects.toMatchObject({ status: 423 })
        } finally { peer.close() }
    } finally {
        owner?.close()
        send.mockRestore()
        setSystemTime()
        if (prior === undefined) delete process.env.WEFT_FREE_SYNC_WINDOW_ACCOUNTS
        else process.env.WEFT_FREE_SYNC_WINDOW_ACCOUNTS = prior
        rmSync(dir, { recursive: true, force: true })
        await store.close()
    }
}, 60_000)

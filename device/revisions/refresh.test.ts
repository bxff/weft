import { beforeAll, expect, spyOn, test } from 'bun:test'
import { startCloud } from '../../apps/cloud/src/server'
import { testDatabase } from '../../apps/cloud/test/postgres'
import { init, Library, MemoryStorage } from './client'
import { LocalLog } from './browser'

beforeAll(async () => {
    await init({ module_or_path: await Bun.file(new URL('../target/revisions/weft_revisions_bg.wasm', import.meta.url)).arrayBuffer() })
})

// Two independent writers. Only interleave actual commits at the browser's
// request boundary. The ordinary relay checks all tags, identities and holds.
async function writers(db: Awaited<ReturnType<typeof testDatabase>>) {
    const relay = await startCloud({ db: db.url, port: 0, testLocal: true })
    const url = 'http://127.0.0.1:' + relay.port
    const disk = new MemoryStorage()
    let browser = await relay.store.mintApiKey('u', 'browser')
    const tablet = (await relay.store.mintApiKey('u', 'peer')).key
    const auth = async () => browser.key
    let library = await Library.create(url, auth, disk)
    const key = library.keyFile
    const first = await library.createItem('notebook', 'A', '', '10000000-1111-4111-8111-111111111111')
    const second = await library.createItem('notebook', 'B', '', '20000000-1111-4111-8111-111111111111')
    const active = await library.open(first)
    const root = library.id
    // Existing, online registration, as on a relay retaining Free history.
    await db.sql`INSERT INTO sync_window(user_id,library,root,anchor,used,opened,state)
        VALUES ('u',${active.library},${root},${active.book.anchor},1,1,'online')`
    const peer = await Library.recover(key, url, async () => tablet, new MemoryStorage())
    const requests: string[] = []
    const conflicts: string[] = []
    let before: ((path: string) => Promise<void>) | undefined
    const original = fetch
    const send = async (input: RequestInfo | URL, options?: RequestInit) => {
        if (new Headers(options?.headers).get('authorization') !== 'Bearer ' + browser.key) return original(input, options)
        const path = new URL(String(input)).pathname
        requests.push(path)
        await before?.(path)
        const response = await original(input, options)
        if (response.status === 409) conflicts.push((await response.clone().json()).error)
        return response
    }
    const spy = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(send, { preconnect: original.preconnect }))
    return {
        get library() { return library }, first, second, active, peer, requests, conflicts, disk,
        intercept(callback?: typeof before) { before = callback },
        revoke: () => relay.store.revoke('u', 'apikey', browser.id),
        async authorize() { browser = await relay.store.mintApiKey('u', 'reconnected browser') },
        async restart() {
            active.book.close()
            library.close()
            library = await Library.recover(key, url, auth, disk)
        },
        async [Symbol.asyncDispose]() {
            spy.mockRestore()
            active.book.close()
            peer.close()
            library.close()
            await relay.stop()
        },
    }
}

test('a moving directory admits one verified foreground read per poll, never an unapproved upload', async () => {
    await using db = await testDatabase()
    await using f = await writers(db)
    const { book, tip, library } = f.active
    const page = (await book.pages(tip))[0]!
    await book.editorPage(page)
    const local = await book.saveText(tip, page, 'Waiting in the browser')
    const remote = await f.peer.open(f.first)
    try { await remote.book.updatePageName(remote.tip, page, 'From the tablet') }
    finally { remote.book.close() }
    let changes = 0, presented = 0
    f.intercept(async path => {
        if (path.endsWith('/window')) await f.peer.createItem('folder', 'Other ' + ++changes)
    })
    const signal = new AbortController().signal
    const probes: boolean[] = []
    const foreground = { ...f.active, async onRead(changed: boolean) {
        // A peer check from the foreground callback cannot wait for
        // this same policy refresh to complete.
        expect(await f.library.browserDirectoryChanged()).toBe(false)
        probes.push(changed)
        if (!changed) return
        const target = book.editorUpdate()!
        expect(await book.pageNames(target)).toEqual({ [page]: 'From the tablet' })
        expect(await book.text(target, page)).toBe('Waiting in the browser')
        await book.adoptEditor(book.editorTip(), target, book.editorRepair)
        presented++
    } }
    for (let pass = 1; pass <= 3; pass++) {
        await expect(f.library.refresh(signal, foreground)).rejects.toMatchObject({ status: 409 })
        expect(changes).toBe(3 * pass)
        expect(f.conflicts).toEqual(Array(3 * pass).fill('Sync the library again'))
        expect(presented).toBe(1)
        expect(f.requests.filter(path => path.endsWith(library + '/inventory'))).toHaveLength(pass)
        expect(f.requests.some(path => /\/(?:append|commit|agreement|checkpoints|objects\/)/.test(path))).toBe(false)
        expect(await book.pending()).toEqual([local])
    }
    expect(probes).toEqual([true, false, false])
    // A new hold in the race denies the early read at the relay itself.
    f.intercept(async path => {
        if (!path.endsWith('/window')) return
        f.intercept()
        await f.peer.createItem('folder', 'Before a hold')
        await db.sql`UPDATE sync_window SET state='tablet' WHERE user_id='u' AND library=${library}`
    })
    expect(await f.library.refresh(signal, foreground)).toBe(true)
    expect(f.library.list().find(item => item.document === f.first)?.availability).toBe('tablet')
    expect(presented).toBe(1)
    expect(await book.pending()).toEqual([local])
    await db.sql`UPDATE sync_window SET state='online' WHERE user_id='u' AND library=${library}`
    await f.library.refresh(signal)
    // An exclusion in the verified directory must stop even the early read.
    f.requests.length = 0
    f.intercept(async path => {
        if (!path.endsWith('/window')) return
        f.intercept()
        await f.peer.setSync(f.first, false)
    })
    expect(await f.library.refresh(signal, foreground)).toBe(true)
    expect(await f.library.resumeEdits(signal, f.active, true)).toBe(1)
    expect(f.library.heldEdits.paused).toEqual(['A'])
    expect(f.requests.some(path => path.includes('/' + library + '/'))).toBe(false)
    expect(await book.pending()).toEqual([local])
    await f.peer.setSync(f.first, true)
    await f.library.refresh(signal)
    // A revoked grant must stop even the optional read. The same signed
    // outbox resumes only on an authorized reconnect.
    f.requests.length = 0
    f.intercept(async path => {
        if (path.endsWith('/window')) await f.peer.createItem('folder', 'Before revocation')
        if (path.endsWith(library + '/inventory')) await f.revoke()
    })
    await expect(f.library.refresh(signal, foreground)).rejects.toMatchObject({ status: 401 })
    expect(probes).toEqual([true, false, false])
    expect(f.requests.filter(path => path.endsWith('/window'))).toHaveLength(1)
    expect(f.requests.filter(path => path.includes('/' + library + '/'))).toEqual(['/api/encrypted/v3/' + library + '/inventory'])
    expect(presented).toBe(1)
    expect(await book.pending()).toEqual([local])
    f.intercept()
    await f.authorize()
    await f.restart()
    expect(await f.library.resumeEdits(signal)).toBe(0)
    expect(f.requests.filter(path => path.endsWith(library + '/append'))).toHaveLength(1)
    const recovered = await f.peer.open(f.first)
    try {
        expect(await recovered.book.text(recovered.tip, page)).toBe('Waiting in the browser')
        expect(await recovered.book.pageNames(recovered.tip)).toEqual({ [page]: 'From the tablet' })
        expect(recovered.book.trace().filter(row => row.revision === local && row.confirmed)).toHaveLength(1)
    } finally { recovered.book.close() }
})

test('a stalled first outbox cannot consume every retry after a browser restart', async () => {
    await using db = await testDatabase()
    await using f = await writers(db)
    const { book, tip, library } = f.active
    const firstPage = (await book.pages(tip))[0]!
    const first = await book.saveText(tip, firstPage, 'Keep this pending')
    const suffix: string[] = []
    const queue = async () => {
        const next = await f.library.open(f.second)
        try {
            const page = (await next.book.pages(next.tip))[0]!
            suffix.push(await next.book.saveText(next.tip, page, 'Healthy ' + suffix.length))
            return page
        } finally { next.book.close() }
    }
    const page = await queue()
    await f.restart()
    const expire = async () => {
        const pass = new AbortController()
        f.intercept(async path => {
            if (path.endsWith(library + '/inventory')) pass.abort(Error('Deadline expired'))
        })
        await expect(f.library.resumeEdits(pass.signal)).rejects.toThrow('Deadline expired')
    }
    await expire()
    expect(await LocalLog.pendingStreams(f.disk)).toHaveLength(2)
    for (let i = 0; i < 10; i++) {
        if (i) await queue()
        await expire()
        expect(await LocalLog.pendingStreams(f.disk)).toEqual([library])
    }
    f.intercept()
    await f.restart()
    expect(await f.library.resumeEdits(new AbortController().signal)).toBe(0)
    expect(await LocalLog.pendingStreams(f.disk)).toEqual([])
    const healthy = await f.peer.open(f.second)
    try {
        for (const [i, id] of suffix.entries()) expect(await healthy.book.text(id, page)).toBe('Healthy ' + i)
        expect(await healthy.book.text(healthy.tip, page)).toBe('Healthy 9')
    } finally { healthy.book.close() }
    const restored = await f.peer.open(f.first)
    try {
        expect(await restored.book.text(restored.tip, firstPage)).toBe('Keep this pending')
        expect(restored.book.trace().filter(row => row.revision === first && row.confirmed)).toHaveLength(1)
    } finally { restored.book.close() }
})

test('a healthy edit reaches another writer while the first inventory is still open', async () => {
    await using db = await testDatabase()
    await using f = await writers(db)
    const { book, tip, library } = f.active
    const first = (await book.pages(tip))[0]!
    await book.saveText(tip, first, 'Waiting locally')
    const other = await f.library.open(f.second)
    const page = (await other.book.pages(other.tip))[0]!
    const expected = await other.book.saveText(other.tip, page, 'Read before the stall ends')
    other.book.close()
    await f.restart()
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    f.intercept(async path => {
        if (path.endsWith(library + '/inventory')) {
            entered.resolve()
            await release.promise
        }
    })
    const controller = new AbortController()
    const task = f.library.resumeEdits(controller.signal)
    try {
        await entered.promise
        const started = performance.now()
        while ((await LocalLog.pendingStreams(f.disk)).length !== 1 && performance.now() - started < 2000)
            await Bun.sleep(10)
        expect(await LocalLog.pendingStreams(f.disk)).toEqual([library])
        const received = await f.peer.open(f.second)
        try {
            expect(received.book.trace().filter(row => row.revision === expected && row.confirmed)).toHaveLength(1)
            expect(await received.book.text(expected, page)).toBe('Read before the stall ends')
            expect(await received.book.text(received.tip, page)).toBe('Read before the stall ends')
        } finally { received.book.close() }
    } finally {
        controller.abort(Error('Close while pending'))
        release.resolve()
        await expect(task).rejects.toThrow('Close while pending')
    }
    f.intercept()
    await f.restart()
    expect(await f.library.resumeEdits(new AbortController().signal)).toBe(0)
    expect(await LocalLog.pendingStreams(f.disk)).toEqual([])
    const received = await f.peer.open(f.first)
    try { expect(await received.book.text(received.tip, first)).toBe('Waiting locally') }
    finally { received.book.close() }
})

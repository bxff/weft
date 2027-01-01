import { beforeAll, expect, spyOn, test, vi } from 'bun:test'
import { startCloud } from '../../apps/cloud/src/server'
import { testDatabase } from '../../apps/cloud/test/postgres'
import { EditSet, init, Library, MemoryStorage, pageNameFile } from './client'
import { LocalLog } from './browser'
import { SyncPass } from './transfer'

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
    let after: ((path: string, response: Response, signal?: AbortSignal | null) => Promise<Response | void>) | undefined
    let legacy = false
    const original = fetch
    const send = async (input: RequestInfo | URL, options?: RequestInit) => {
        if (new Headers(options?.headers).get('authorization') !== 'Bearer ' + browser.key) return original(input, options)
        const path = new URL(String(input)).pathname
        requests.push(path)
        await before?.(path)
        const reply = await original(input, options)
        const response = await after?.(path, reply, options?.signal) ?? reply
        if (response.status === 409) conflicts.push((await response.clone().json()).error)
        if (legacy && path.endsWith('/inventory')) {
            const headers = new Headers(response.headers)
            headers.delete('x-weft-inline')
            return new Response(response.body, { headers, status: response.status })
        }
        return response
    }
    const spy = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(send, { preconnect: original.preconnect }))
    return {
        get library() { return library }, first, second, active, peer, requests, conflicts, disk,
        intercept(callback?: typeof before) { before = callback },
        reply(callback?: typeof after) { after = callback },
        legacy() { legacy = true },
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

test('an unstaged object starts with ordinary exchange and survives a lost append response', async () => {
    await using db = await testDatabase()
    await using f = await writers(db)
    const { book, tip, library } = f.active
    await book.editorPage((await book.pages(tip))[0]!)
    const bytes = crypto.getRandomValues(new Uint8Array(46_482))
    const change = new EditSet()
    change.put('z-asset', undefined, bytes)
    const id = await book.saveEdit(tip, change)
    const [save] = await book.main.cache.pending()
    expect(save!.objects).toHaveLength(1)
    expect(book.main.hasFresh(id)).toBe(false)
    f.requests.length = 0
    await f.library.publishEditor(f.active, id, AbortSignal.timeout(5000))
    expect(f.requests).toEqual([])
    f.reply(async (path, response) => {
        if (!path.endsWith(library + '/append')) return
        expect(response.status).toBe(200)
        await response.body?.cancel()
        throw Error('Lost object append response')
    })
    await expect(book.exchangeEditor()).rejects.toThrow()
    expect(await book.pending()).toEqual([id])
    f.reply()
    await book.exchangeEditor()
    expect(await book.pending()).toEqual([])
    expect(f.requests.filter(path => path.includes(library + '/objects/'))).toHaveLength(1)
    expect(f.requests.filter(path => path.endsWith(library + '/append'))).toHaveLength(1)
    const other = await f.peer.open(f.first)
    try {
        expect(await other.book.read(other.tip, 'z-asset')).toEqual(bytes)
        expect(other.book.trace().filter(row => row.revision === id && row.confirmed)).toHaveLength(1)
    } finally { other.book.close() }
})

test('a large inline edit waits for normal sync and uploads once', async () => {
    await using db = await testDatabase()
    await using f = await writers(db)
    const { book, tip } = f.active
    const page = (await book.pages(tip))[0]!
    await book.editorPage(page)
    const text = Array.from({ length: 32_768 }, (_, n) => String.fromCharCode(0x4e00 + (n * 7919) % 20_993)).join('')
    const id = await book.saveText(tip, page, text)
    const [save] = await book.main.cache.pending()
    expect(save!.objects).toHaveLength(0)
    expect(save!.body.length).toBeGreaterThan(64 << 10)
    expect(book.main.hasFresh(id)).toBe(false)
    f.requests.length = 0
    await f.library.publishEditor(f.active, id, AbortSignal.timeout(5000))
    expect(f.requests).toEqual([])
    expect(await book.pending()).toEqual([id])
    await book.sync()
    expect(f.requests.filter(path => path.endsWith('/append'))).toHaveLength(1)
    const recovered = await f.peer.open(f.first)
    try { expect(await recovered.book.text(recovered.tip, page)).toBe(text) }
    finally { recovered.book.close() }
})

test('a replaced outbox body cannot be sent speculatively under the original receipt', async () => {
    await using db = await testDatabase()
    await using f = await writers(db)
    const { book, tip } = f.active
    const page = (await book.pages(tip))[0]!
    await book.editorPage(page)
    const id = await book.saveText(tip, page, 'Small')
    const [save] = await book.main.cache.pending()
    const damaged = spyOn(book.main.cache, 'pending').mockResolvedValueOnce([{ ...save!, body: 'A'.repeat(80_000) }])
    f.requests.length = 0
    try { await f.library.publishEditor(f.active, id, AbortSignal.timeout(5000)) }
    finally { damaged.mockRestore() }
    expect(f.requests).toEqual([])
    expect(await book.pending()).toEqual([id])
})

test('a lost conditional reply leaves one signed edit for verified recovery after restart', async () => {
    await using db = await testDatabase()
    await using f = await writers(db)
    const { book, tip, library } = f.active
    const page = (await book.pages(tip))[0]!
    await book.editorPage(page)
    const id = await book.saveText(tip, page, 'Lost reply')
    const send = () => f.library.publishEditor(f.active, id, AbortSignal.timeout(5000))
    f.reply(async (path, response) => {
        if (!path.endsWith(library + '/append')) return
        expect(response.status).toBe(200)
        await response.body?.cancel()
        throw Error('Lost response')
    })
    f.requests.length = 0
    await expect(send()).rejects.toThrow()
    await send()
    expect(f.requests).toEqual(['/api/encrypted/v3/' + library + '/append'])
    expect(await book.pending()).toEqual([id])
    f.reply()
    await f.restart()
    expect(await f.library.resumeEdits(AbortSignal.timeout(5000))).toBe(0)
    const recovered = await f.peer.open(f.first)
    try {
        expect(await recovered.book.text(recovered.tip, page)).toBe('Lost reply')
        expect(recovered.book.trace().filter(row => row.revision === id && row.confirmed)).toHaveLength(1)
    } finally { recovered.book.close() }
    expect(f.requests.filter(path => path.endsWith('/append'))).toHaveLength(1)
})

for (const [race, status] of [['pause', 409], ['peer', 412], ['hold', 423], ['revoked', 401]] as const) {
    test('a foreground upload still obeys a concurrent ' + race, async () => {
        await using db = await testDatabase()
        await using f = await writers(db)
        const { book, tip, library } = f.active
        const page = (await book.pages(tip))[0]!
        await book.editorPage(page)
        const id = await book.saveText(tip, page, 'Local')
        f.intercept(async path => {
            if (!path.endsWith(library + '/append')) return
            f.intercept()
            if (race === 'pause') await f.peer.setSync(f.first, false)
            if (race === 'peer') {
                const other = await f.peer.open(f.first)
                try { await other.book.updatePageName(other.tip, page, 'Concurrent') }
                finally { other.book.close() }
            }
            if (race === 'hold')
                await db.sql`UPDATE sync_window SET state='tablet' WHERE user_id='u' AND library=${library}`
            if (race === 'revoked') await f.revoke()
        })
        await expect(f.library.publishEditor(f.active, id, AbortSignal.timeout(5000))).rejects.toMatchObject({ status })
        expect(await book.pending()).toEqual([id])
        if (race === 'hold')
            await db.sql`UPDATE sync_window SET state='online' WHERE user_id='u' AND library=${library}`
        if (race === 'revoked') await f.authorize()
        if (race === 'pause') await f.peer.setSync(f.first, true)
        const other = await f.peer.open(f.first)
        try {
            await other.book.editorPage(page)
            expect(other.book.trace().some(row => row.revision === id)).toBe(false)
            await f.library.refresh()
            await book.exchangeEditor()
            expect(await book.pending()).toEqual([])
            await other.book.exchangeEditor()
            const target = other.book.editorUpdate()!
            expect(await other.book.text(target, page)).toBe('Local')
            if (race === 'peer') expect(await other.book.pageNames(target)).toEqual({ [page]: 'Concurrent' })
        } finally { other.book.close() }
    })
}

for (const sibling of [false, true]) test('a second edit during authentication defers the whole outbox to sync ' +
    (sibling ? 'from another tab' : 'in the same tab'), async () => {
    await using db = await testDatabase()
    await using f = await writers(db)
    const { book, tip } = f.active
    const page = (await book.pages(tip))[0]!
    await book.editorPage(page)
    const peer = sibling ? await f.library.open(f.first) : undefined
    await peer?.book.editorPage(page)
    const one = await book.saveText(tip, page, 'One')
    const { connection } = book.main, token = connection.token
    let two = ''
    f.requests.length = 0
    const delayed = spyOn(connection, 'token').mockImplementationOnce(async signal => {
        if (peer) {
            two = await peer.book.saveText(peer.tip, page, 'Two')
            await book.replayEditor()
        } else two = await book.saveText(one, page, 'Two')
        return token(signal)
    })
    try {
        await expect(f.library.publishEditor(f.active, one, AbortSignal.timeout(5000))).rejects.toMatchObject({ status: 412 })
    } finally {
        delayed.mockRestore()
        peer?.book.close()
    }
    expect(f.requests).toEqual([])
    expect(await book.pending()).toEqual([one, two])
    await book.exchangeEditor()
    expect(await book.pending()).toEqual([])
})

test('fetching an inventory without checking retained receipts cannot authorize a fresh upload', async () => {
    await using db = await testDatabase()
    await using f = await writers(db)
    const { book, tip } = f.active
    const page = (await book.pages(tip))[0]!
    await book.editorPage(page)
    const other = await f.peer.open(f.first)
    try { await other.book.updatePageName(other.tip, page, 'New name') }
    finally { other.book.close() }
    const failed = spyOn(book.main.cache, 'receipts').mockRejectedValueOnce(Error('Interrupted receipt check'))
    try { await expect(book.pull()).rejects.toThrow('Interrupted receipt check') }
    finally { failed.mockRestore() }
    f.requests.length = 0
    const one = await book.saveText(tip, page, 'Before verification')
    await f.library.publishEditor(f.active, one, AbortSignal.timeout(5000))
    expect(f.requests).toEqual([])
    expect(await book.pending()).toEqual([one])
    await book.sync()
    const two = await book.saveText(book.editorTip(), page, 'After verification')
    f.requests.length = 0
    await f.library.publishEditor(f.active, two, AbortSignal.timeout(5000))
    expect(f.requests).toEqual(['/api/encrypted/v3/' + f.active.library + '/append'])
    expect(await book.pending()).toEqual([two])
    await book.sync()
    expect(await book.pending()).toEqual([])
})

test('an echo requires verified receipts and a displayed Main revision', async () => {
    await using db = await testDatabase()
    await using f = await writers(db)
    const { book, tip, library } = f.active
    const page = (await book.pages(tip))[0]!
    await book.editorPage(page)
    const feed = book.events('browser')[0]!
    let token = ''
    f.reply(async (path, response) => {
        if (!path.endsWith(library + '/inventory')) return
        const { generation, tag } = await response.clone().json()
        token = [generation, response.headers.get('x-weft-revision'), tag].join('.')
    })
    await book.pull()
    expect(token).toMatch(/^\d+\.\d+\.[0-9a-f]{64}$/)
    expect(feed.covers(token)).toBe(false)
    await book.exchangeEditor()
    expect(feed.covers(token)).toBe(true)
    expect(f.library.events('browser').covers(token)).toBe(false)
    expect(feed.covers(token.replace(/^\d+\./, '100.'))).toBe(false)
    expect(feed.covers(token.replace(/\.\d+\./, '.100.'))).toBe(false)
    const first = token
    const peer = await f.peer.open(f.first)
    try { await peer.book.updatePageName(peer.tip, page, 'A peer edit') }
    finally { peer.book.close() }
    const failed = spyOn(book.main.cache, 'receipts').mockRejectedValueOnce(Error('Interrupted receipt check'))
    try { await expect(book.pull()).rejects.toThrow('Interrupted receipt check') }
    finally { failed.mockRestore() }
    expect(token).not.toBe(first)
    expect(feed.covers(token)).toBe(false)
    expect(feed.covers(first)).toBe(false)
    await book.pull()
    const target = book.editorUpdate()!
    expect(target).toBeTruthy()
    expect(feed.covers(token)).toBe(false)
    await book.adoptEditor(book.editorTip(), target, book.editorRepair)
    expect(feed.covers(token)).toBe(false)
    await book.exchangeEditor()
    expect(feed.covers(token)).toBe(true)
    const local = await book.saveText(target, page, 'Unsent')
    expect(feed.covers(token)).toBe(false)
    await f.library.publishEditor(f.active, local, AbortSignal.timeout(5000))
    expect(feed.covers(token)).toBe(false)
    await book.exchangeEditor()
    expect(await book.pending()).toEqual([])
    expect(feed.covers(token)).toBe(true)
    await f.revoke()
    await expect(book.exchangeEditor()).rejects.toMatchObject({ status: 401 })
    expect(feed.covers(token)).toBe(false)
    await f.authorize()
    await book.exchangeEditor()
    expect(feed.covers(token)).toBe(true)
    let reads = 0
    f.intercept(async path => {
        if (path.endsWith(library + '/inventory') && ++reads > 1)
            throw Object.assign(Error('Generation changed'), { status: 409 })
    })
    // The second operation is already queued when the first completes.
    // Its failure must invalidate the just-completed receipt too.
    const results = await Promise.allSettled([book.exchangeEditor(), book.pull()])
    expect(results.map(r => r.status)).toEqual(['fulfilled', 'rejected'])
    expect(feed.covers(token)).toBe(false)
    await expect(book.pull()).rejects.toMatchObject({ status: 409 })
    expect(feed.covers(token)).toBe(false)
})

test('old relays and queued or unregistered edits use only the normal exchange', async () => {
    await using db = await testDatabase()
    await using f = await writers(db)
    const { book, tip } = f.active
    const page = (await book.pages(tip))[0]!
    await book.editorPage(page)
    const signal = AbortSignal.timeout(5000)
    const one = await book.saveText(tip, page, 'One')
    f.requests.length = 0
    await f.library.publishEditor({ document: f.second, book }, one, signal)
    const two = await book.saveText(one, page, 'Two')
    await f.library.publishEditor(f.active, one, signal)
    await f.library.publishEditor(f.active, two, signal)
    expect(f.requests).toEqual([])
    expect(await book.pending()).toEqual([one, two])
    f.legacy()
    await book.exchangeEditor()
    expect(await book.pending()).toEqual([])
    const three = await book.saveText(two, page, 'Three')
    expect(book.main.hasFresh(three)).toBe(false)
    f.requests.length = 0
    await f.library.publishEditor(f.active, three, signal)
    expect(f.requests).toEqual([])
    expect(await book.pending()).toEqual([three])
    await book.exchangeEditor()
    expect(await book.pending()).toEqual([])
})

for (const change of ['sibling', 'pause', 'revoke']) test('a hinted read is cancelled before retry on ' + change, async () => {
    await using db = await testDatabase()
    await using f = await writers(db)
    const { book, tip, library } = f.active
    const page = (await book.pages(tip))[0]!
    await book.editorPage(page)
    await book.exchangeEditor()
    const remote = await f.peer.open(f.first)
    let id: string
    try {
        id = await remote.book.updatePageName(remote.tip, page, 'Tablet')
    } finally { remote.book.close() }

    const inventory = library + '/inventory'
    const held = Promise.withResolvers<void>()
    const order: string[] = []
    let local = ''
    f.requests.length = 0
    f.reply(async (path, response, signal) => {
        if (!path.endsWith(inventory) || order.length) return
        expect(response.ok).toBe(true)
        order.push('held')
        held.resolve()
        await new Promise<never>((_, reject) => {
            signal!.addEventListener('abort', () => {
                order.push('aborted')
                reject(signal!.reason)
            }, { once: true })
        })
    })
    f.intercept(async path => {
        if (path.endsWith(inventory) && order.length) order.push('retry')
        if (!path.endsWith('/window') || local) return
        expect(f.requests.some(request => request.endsWith(inventory))).toBe(true)
        await held.promise
        local = await book.saveText(tip, page, 'Hello 24')
        if (change === 'sibling') await f.peer.createItem('folder', 'Other')
        if (change === 'pause') await f.peer.setSync(f.first, false)
        if (change === 'revoke') await f.revoke()
    })
    const pass = new SyncPass(new AbortController().signal, 5000)
    try {
        const check = f.library.refresh(pass.signal, { ...f.active, hinted: true, async onRead(changed) {
            expect(changed).toBe(true)
            order.push('presented')
            await book.adoptEditor(book.editorTip(), book.editorUpdate()!, book.editorRepair)
        } })
        if (change === 'revoke') await expect(check).rejects.toMatchObject({ status: 401 })
        else await check
        expect(pass.signal.aborted).toBe(false)
        expect(order).toEqual(change === 'sibling' ? ['held', 'aborted', 'retry', 'presented'] : ['held', 'aborted'])
        expect(book.hasRevision(id)).toBe(change === 'sibling')
        expect(await book.pending()).toEqual([local])
        expect(f.requests.some(path => /\/(?:append|commit|agreement|checkpoints|objects\/)/.test(path))).toBe(false)
    } finally { pass.close() }

    if (change === 'revoke') await f.authorize()
    if (change === 'pause') await f.peer.setSync(f.first, true)
    await f.library.refresh()
    await book.exchangeEditor()
    expect(await book.text(local, page)).toBe('Hello 24')
    expect(await book.pageNames(id)).toEqual({ [page]: 'Tablet' })
    expect(book.trace().filter(row => row.revision === local && row.confirmed)).toHaveLength(1)
    expect(book.trace().filter(row => row.revision === id && row.confirmed)).toHaveLength(1)
})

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

for (const race of ['local', 'twice', 'peer', 'pause']) test('a closed outbox retries only one eligible directory advance, ' + race, async () => {
    await using db = await testDatabase()
    await using f = await writers(db)
    const { book, tip, library } = f.active
    const page = (await book.pages(tip))[0]!
    const id = await book.saveText(tip, page, 'Queued')
    await f.restart()
    const statuses: number[] = []
    const appending = (path: string) => path.endsWith(library + '/append')
    f.intercept(async path => {
        if (!appending(path) || statuses.length && race !== 'twice' || statuses.length >= 2) return
        // Make the real relay reject the already-guarded request. A
        // directory read in another client is not our verified successor.
        if (race === 'pause') await f.library.setSync(f.first, false)
        else await (race === 'peer' ? f.peer : f.library).createItem('folder', 'Other ' + statuses.length)
    })
    f.reply(async (path, response) => { if (appending(path)) statuses.push(response.status) })
    const waiting = await f.library.resumeEdits(AbortSignal.timeout(5000))
    expect(statuses).toEqual(race === 'local' ? [409, 200] : race === 'twice' ? [409, 409] : [409])
    expect(waiting).toBe(race === 'local' ? 0 : 1)
    expect(await LocalLog.pendingStreams(f.disk)).toEqual(waiting ? [library] : [])
    f.intercept()
    if (race === 'pause') await f.library.setSync(f.first, true)
    await f.restart()
    expect(await f.library.resumeEdits(AbortSignal.timeout(5000))).toBe(0)
    expect(statuses.filter(status => status === 200)).toHaveLength(1)
    await f.peer.refresh()
    const recovered = await f.peer.open(f.first)
    try {
        expect(await recovered.book.text(recovered.tip, page)).toBe('Queued')
        expect(recovered.book.trace().filter(row => row.revision === id && row.confirmed)).toHaveLength(1)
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

// Drive the same foreground and drain turn as the editor. The two blocked
// requests have real headers. Only actual signed bodies renew the deadline.
for (const mode of ['editor', 'outbox', 'cap', 'navigation']) test('concurrent foreground read and outbox drain, ' + mode, async () => {
    await using db = await testDatabase()
    await using f = await writers(db)
    const reverse = mode === 'outbox' || mode === 'navigation'
    const queue = async (document: string) => {
        const item = await f.library.open(document)
        const page = (await item.book.pages(item.tip))[0]!
        const [name, bytes] = pageNameFile(page, 'Pending')
        const change = new EditSet()
        change.put(name, undefined, bytes)
        const id = await item.book.saveEdit(item.tip, change)
        const cache = item.book.main.cache
        item.book.close()
        return { document, library: item.library, cache, page, id }
    }
    const b = await queue(f.second)
    const c = await queue(await f.library.createItem('notebook', 'C', '', '30000000-1111-4111-8111-111111111111'))
    const d = await queue(await f.library.createItem('notebook', 'D', '', '40000000-1111-4111-8111-111111111111'))
    const a = f.active
    const page = (await a.book.pages(a.tip))[0]!
    await a.book.editorPage(page)
    await a.book.exchangeEditor()
    await f.library.refresh()
    const { document, page: target, library, cache } = reverse ? b : { ...a, page, cache: a.book.main.cache }
    const before = await cache.receipts()
    await f.peer.refresh()
    const other = await f.peer.open(document)
    const text = Array.from({ length: mode === 'cap' ? 32_768 : 7000 }, (_, n) => String.fromCharCode(0x4e00 + (n * 7919) % 20_993)).join('')
    const revision = await other.book.saveText(other.tip, target, text)
    await other.book.sync()
    other.book.close()

    const blocked = [(reverse ? a : b).library, c.library]
    const route = library + (reverse ? '/read' : '/inventory')
    const ready = Promise.withResolvers<void>(), midway = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>()
    const expired: number[] = [], shown: boolean[] = []
    let entered = 0, sent = 0, total = 0, stopped: number | undefined
    const chunk = 8 << 10, pauseAt = mode === 'navigation' ? chunk : 2 * chunk
    f.reply(async (path, response, signal) => {
        if (blocked.some(scope => path.endsWith(scope + '/inventory'))) {
            await response.body?.cancel()
            if (++entered === 2) ready.resolve()
            return new Promise<never>((_, reject) => signal!.addEventListener('abort', () => {
                expired.push(performance.now() - start)
                reject(signal!.reason)
            }, { once: true }))
        }
        if (!path.endsWith(route) || total) return
        signal!.addEventListener('abort', () => { stopped = performance.now() - start })
        const data = new Uint8Array(await response.arrayBuffer())
        total = data.length
        return new Response(new ReadableStream({
            async pull(controller) {
                if (!sent) await ready.promise
                else vi.advanceTimersByTime(12_000)
                if (sent === pauseAt) {
                    midway.resolve()
                    await resume.promise
                }
                if (signal!.aborted) return controller.error(signal!.reason)
                const part = data.subarray(sent, sent + chunk)
                controller.enqueue(part)
                sent += part.length
                if (sent === total) controller.close()
            },
        }, { highWaterMark: 0 }), { headers: response.headers })
    })

    vi.useFakeTimers()
    const parent = new AbortController()
    const pass = new SyncPass(parent.signal, 20_000)
    // The outer pass has already used eight seconds before starting its children.
    if (mode === 'cap') vi.advanceTimersByTime(8000)
    const start = performance.now()
    const drain = f.library.resumeEdits(pass.signal, a, true).catch(error => error.name)
    const probe = f.library.foregroundRead({ ...a, async onRead(changed) { shown.push(changed) } }, pass.signal)
    const read = probe().catch(error => error.name)
    try {
        await midway.promise
        expect(sent).toBe(pauseAt)
        if (!reverse) expect(pass.receiving).toBe(true)
        expect(pass.signal.aborted).toBe(false)
        expect(shown).toEqual([])
        expect(await cache.receipts()).toEqual(before)
        if (mode === 'navigation') {
            // Leave the editor with two inventories waiting and B mid-read.
            expect(expired).toEqual([])
            parent.abort()
            expect(stopped).toBe(12_000)
            resume.resolve()
            expect(await Promise.all([read, drain])).toEqual(['AbortError', 'AbortError'])
            expect(expired).toEqual([12_000, 12_000])
            expect(await cache.receipts()).toEqual(before)
            expect((await LocalLog.pendingStreams(f.disk)).sort()).toEqual([b.library, c.library, d.library].sort())
            return
        }
        expect(expired).toEqual([20_000, 20_000])
        // D must drain before A's third chunk, without waiting for another turn.
        if (!reverse) expect(await drain).toBe(2)
        resume.resolve()
        const result = await read
        expect(await drain).toBe(reverse ? 1 : 2)
        expect(pass.receiving).toBe(false)
        expect((await LocalLog.pendingStreams(f.disk)).sort()).toEqual((reverse ? [c.library] : blocked).sort())
        if (mode === 'cap') {
            expect(pass.expired).toBe(true)
            expect(stopped).toBe(112_000)
            expect(sent).toBe(10 * chunk)
            expect(result).toBe('TimeoutError')
            expect(shown).toEqual([])
            expect(await cache.receipts()).toEqual(before)
            return
        }
        expect(result).toBe(reverse ? 'TimeoutError' : undefined)
        expect(performance.now() - start).toBe(36_000)
        expect(sent).toBe(total)
        expect(shown).toEqual(reverse ? [] : [true])
        expect((await cache.receipts()).filter(row => row.commitment === revision)).toHaveLength(1)
        const local = await f.library.open(document, 'local')
        try {
            expect(await local.book.text(local.tip, target)).toBe(text)
            if (reverse) expect(await local.book.pageNames(local.tip)).toEqual({ [target]: 'Pending' })
        } finally { local.book.close() }
        const healthy = await f.peer.open(d.document)
        try { expect(healthy.book.trace().filter(row => row.revision === d.id && row.confirmed)).toHaveLength(1) }
        finally { healthy.book.close() }
    } finally {
        resume.resolve()
        pass.close()
        await Promise.all([read, drain])
        vi.useRealTimers()
    }
}, 30_000)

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

test('a fresh edit checks just its outbox before sending, then verifies retained receipts as usual', async () => {
    await using db = await testDatabase()
    await using f = await writers(db)
    const { book, tip, library } = f.active
    const page = (await book.pages(tip))[0]!
    await book.editorPage(page)
    const visited = spyOn(f.disk, 'visit')
    try {
        for (let i = 0; i < 4; i++) {
            const id = await book.saveText(book.editorTip(), page, 'Hello ' + (24 + i))
            expect(book.main.hasFresh(id)).toBe(true)
            expect(book.main.hasFresh(tip)).toBe(false)
            f.requests.length = 0
            visited.mockClear()
            await f.library.publishEditor(f.active, id, AbortSignal.timeout(5000))
            expect(f.requests).toEqual(['/api/encrypted/v3/' + library + '/append'])
            expect(visited.mock.calls.map(([prefix]) => prefix)).toEqual(['v3/send/' + library + '/'])
            expect(book.main.hasFresh(id)).toBe(false)
            expect(await book.pending()).toEqual([id])
            visited.mockClear()
            await book.exchangeEditor()
            expect(visited.mock.calls.map(([prefix]) => prefix)).toContain('v3/' + library + '/seen/')
            expect(await book.pending()).toEqual([])
        }
    } finally { visited.mockRestore() }
    const peer = await f.peer.open(f.first)
    try { expect(await peer.book.text(peer.tip, page)).toBe('Hello 27') }
    finally { peer.book.close() }
})

for (const when of ['before', 'during a retry of', 'after']) test('a sibling append ' + when +
    ' the local write still requires replay', async () => {
    await using db = await testDatabase()
    await using f = await writers(db)
    const { book, tip, library } = f.active
    const page = (await book.pages(tip))[0]!
    await book.editorPage(page)
    const peer = await f.library.open(f.first)
    await peer.book.editorPage(page)
    const visited = spyOn(f.disk, 'visit')
    const update = f.disk.update.bind(f.disk)
    try {
        let other = ''
        const sibling = async () => { other = await peer.book.saveText(peer.tip, page, 'Sibling') }
        if (when === 'before') await sibling()
        if (when === 'during a retry of') {
            // IndexedDB can retry a prepared transaction after eviction.
            // A sibling commits before the callback runs a second time.
            f.disk.update = async (keys, change) => {
                if (keys.includes('v3/' + library + '/writer')) {
                    f.disk.update = update
                    change(await Promise.all(keys.map(key => f.disk.get(key))))
                    await sibling()
                }
                return update(keys, change)
            }
        }
        const own = await book.saveText(tip, page, 'Own edit')
        if (when === 'after') await sibling()
        expect(other).toBeTruthy()
        f.requests.length = 0
        visited.mockClear()
        await f.library.publishEditor(f.active, own, AbortSignal.timeout(5000))
        expect(visited.mock.calls.map(([prefix]) => prefix)).toContain('v3/' + library + '/save/')
        expect(f.requests).toEqual([])
        expect(await book.pending()).toEqual(when === 'after' ? [own, other] : [other, own])
        const saves = await book.main.cache.pending()
        for (const save of saves)
            expect(book.main.log.receipt(save.writer, BigInt(save.seq), save.commitment, save.signature)).toBe(true)
        await book.exchangeEditor()
        expect(await book.pending()).toEqual([])
        const remote = await f.peer.open(f.first)
        try {
            const received = remote.book.trace().map(row => row.revision)
            expect(received.filter(id => id === own || id === other).sort()).toEqual([own, other].sort())
        } finally { remote.book.close() }
    } finally {
        f.disk.update = update
        visited.mockRestore()
        peer.book.close()
    }
})

test('a local hold still fences an edit whose own replay is current', async () => {
    await using db = await testDatabase()
    await using f = await writers(db)
    const { book, tip } = f.active
    const page = (await book.pages(tip))[0]!
    await book.editorPage(page)
    const id = await book.saveText(tip, page, 'Held')
    expect(book.main.hasFresh(id)).toBe(true)
    // Holds are checked alongside the cursor even when the epoch is unchanged.
    await book.main.cache.hold()
    f.requests.length = 0
    await f.library.publishEditor(f.active, id, AbortSignal.timeout(5000))
    expect(f.requests).toEqual([])
    expect(book.main.disagreement).toBe(true)
    expect(await book.pending()).toEqual([id])
})

test('foreground reads the already replayed epoch and outbox concurrently, but a later local hold still prevents upload', async () => {
    await using db = await testDatabase()
    await using f = await writers(db)
    const { book, tip, library } = f.active
    const page = (await book.pages(tip))[0]!
    await book.editorPage(page)
    const one = await book.saveText(tip, page, 'First local')
    expect(book.main.hasFresh(one)).toBe(true)
    const local = spyOn(book.main, 'local')
    f.requests.length = 0
    try {
        await f.library.publishEditor(f.active, one, AbortSignal.timeout(5000))
        expect(local).not.toHaveBeenCalled()
    } finally { local.mockRestore() }
    expect(f.requests).toEqual(['/api/encrypted/v3/' + library + '/append'])
    await book.exchangeEditor()
    expect(await book.pending()).toEqual([])
    const two = await book.saveText(book.editorTip(), page, 'Second local')
    expect(book.main.hasFresh(two)).toBe(true)
    const pending = book.main.cache.pending.bind(book.main.cache)
    const race = spyOn(book.main.cache, 'pending').mockImplementationOnce(async () => {
        const rows = await pending()
        await book.main.cache.hold()
        return rows
    })
    f.requests.length = 0
    try {
        await expect(f.library.publishEditor(f.active, two, AbortSignal.timeout(5000))).rejects.toMatchObject({ status: 412 })
    } finally { race.mockRestore() }
    expect(f.requests).toEqual([])
    expect(await book.pending()).toEqual([two])
    expect(await f.disk.get(book.main.cache.holdKey)).not.toBeNull()
})


test('conditional durable hint publishes before the committed page read without clearing the outbox', async () => {
    await using db = await testDatabase()
    await using f = await writers(db)
    const { book, tip, library } = f.active
    const page = (await book.pages(tip))[0]!
    const journal = await book.editorPage(page)
    const readEntered = Promise.withResolvers<void>(), readRelease = Promise.withResolvers<void>()
    const requestEntered = Promise.withResolvers<void>()
    let durable = '', publication: Promise<void> | undefined, returned = false, hadFresh = false
    let guardStorageIssued = false, issuedBeforeRead = false
    const getPair = f.disk.getPair.bind(f.disk)
    const foregroundPair = spyOn(f.disk, 'getPair').mockImplementation((first, second) => {
        if (durable && second === book.main.cache.holdKey) guardStorageIssued = true
        return getPair(first, second)
    })
    const read = book.read.bind(book)
    const blocked = spyOn(book, 'read').mockImplementation(async (version, key, signal) => {
        if (version === durable && key === page + '/overlay') {
            issuedBeforeRead = guardStorageIssued
            readEntered.resolve()
            await readRelease.promise
        }
        return read(version, key, signal)
    })
    const controller = new AbortController()
    journal.durablySaved = id => {
        durable = id
        hadFresh = book.main.hasFresh(id)
        publication = f.library.publishEditor(f.active, id,
            AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]), true)
        void publication.catch(() => {})
    }
    f.requests.length = 0
    f.intercept(async path => {
        if (!path.endsWith(library + '/append')) return
        requestEntered.resolve()
    })
    const task = journal.commit(journal.revision, [{
        type: 'edit-root-text', create: {}, inserts: [{ afterKey: null, text: 'Durable before display' }],
    }]).then(result => { returned = true; return result })
    try {
        await Promise.race([readEntered.promise, task.then(() => { throw Error('Commit returned before blocked read') })])
        expect(durable).not.toBe('')
        expect(hadFresh).toBe(true)
        expect(issuedBeforeRead).toBe(true)
        const [pending] = await book.main.cache.pending()
        expect(pending?.commitment).toBe(durable)
        expect(book.main.log.receipt(pending!.writer, BigInt(pending!.seq), pending!.commitment, pending!.signature)).toBe(true)
        if (!publication) throw Error('Missing early publish')
        await Promise.race([requestEntered.promise, publication.then(() => { throw Error('No early request') })])
        await publication
        expect(returned).toBe(false)
        expect(await book.pending()).toEqual([durable])
        // A second conditional call must not resend or clear the durable save.
        await f.library.publishEditor(f.active, durable, AbortSignal.timeout(5000))
        expect(f.requests).toEqual(['/api/encrypted/v3/' + library + '/append'])
    } finally {
        readRelease.resolve()
        blocked.mockRestore()
        foregroundPair.mockRestore()
        f.intercept()
        controller.abort()
        await publication?.catch(() => {})
        await task.catch(() => {})
    }
    const result = await task
    expect(result.revision).toBe(durable)
    expect(await book.text(result.revision, page)).toBe('Durable before display')
    await book.exchangeEditor()
    expect(await book.pending()).toEqual([])
})

test('early foreground hold defers without local replay until normal publication', async () => {
    await using db = await testDatabase()
    await using f = await writers(db)
    const { book, tip } = f.active
    const page = (await book.pages(tip))[0]!
    const journal = await book.editorPage(page)
    let durable = '', publication: Promise<void> | undefined
    const readEntered = Promise.withResolvers<void>(), readRelease = Promise.withResolvers<void>()
    const read = book.read.bind(book)
    const blocked = spyOn(book, 'read').mockImplementation(async (version, key, signal) => {
        if (version === durable && key === page + '/overlay') {
            readEntered.resolve()
            await readRelease.promise
        }
        return read(version, key, signal)
    })
    const local = spyOn(book.main, 'local')
    let localAtDurability = 0
    journal.durablySaved = id => {
        durable = id
        localAtDurability = local.mock.calls.length
        publication = (async () => {
            await book.main.cache.hold()
            await f.library.publishEditor(f.active, id, AbortSignal.timeout(5000), true)
        })()
        void publication.catch(() => {})
    }
    f.requests.length = 0
    const task = journal.commit(journal.revision, [{
        type: 'edit-root-text', create: {}, inserts: [{ afterKey: null, text: 'Held durable' }],
    }])
    try {
        await Promise.race([readEntered.promise, task.then(() => { throw Error('Commit returned before blocked read') })])
        // Ignore any precursor local read; the early send itself must not
        // enter the replay/repair path after durability.
        if (!publication) throw Error('Missing early publish')
        await publication
        expect(local.mock.calls.length).toBe(localAtDurability)
        expect(f.requests).toEqual([])
        expect(book.main.hasFresh(durable)).toBe(true)
        expect(await book.pending()).toEqual([durable])
    } finally {
        readRelease.resolve()
        blocked.mockRestore()
        await publication?.catch(() => {})
        await task.catch(() => {})
        local.mockRestore()
    }
    expect((await task).revision).toBe(durable)
    await f.library.publishEditor(f.active, durable, AbortSignal.timeout(5000))
    expect(book.main.disagreement).toBe(true)
    expect(f.requests).toEqual([])
    expect(await book.pending()).toEqual([durable])
})

test('an optional durable hint cannot turn an accepted local save into a failed commit', async () => {
    await using db = await testDatabase()
    await using f = await writers(db)
    const { book, tip } = f.active
    const page = (await book.pages(tip))[0]!
    const journal = await book.editorPage(page)
    let durable = ''
    journal.durablySaved = revision => { durable = revision; throw Error('Scheduling failure') }
    const result = await journal.commit(journal.revision, [{
        type: 'edit-root-text', create: {}, inserts: [{ afterKey: null, text: 'Still durable' }],
    }])
    expect(durable).toBe(result.revision)
    expect(await book.pending()).toEqual([result.revision])
    expect(await book.text(result.revision, page)).toBe('Still durable')
})

test('a rejected durable hint and changed foreground selection do not fail the pinned commit', async () => {
    await using db = await testDatabase()
    await using f = await writers(db)
    const { book, tip } = f.active
    const page = (await book.pages(tip))[0]!
    const journal = await book.editorPage(page)
    const access = new AbortController()
    let durable = '', publication: Promise<void> | undefined
    journal.durablySaved = revision => {
        durable = revision
        publication = f.library.publishEditor(f.active, revision, access.signal, true)
        // Model a view/selection replacement before the queued guard runs.
        access.abort()
        void publication.catch(() => {})
        return Promise.reject(Error('Optional scheduling rejected'))
    }
    f.requests.length = 0
    const result = await journal.commit(journal.revision, [{
        type: 'edit-root-text', create: {}, inserts: [{ afterKey: null, text: 'Pinned committed page' }],
    }])
    await publication?.catch(() => {})
    expect(result.revision).toBe(durable)
    expect(await book.pending()).toEqual([durable])
    expect(await book.text(result.revision, page)).toBe('Pinned committed page')
    expect(f.requests).toEqual([])
})

test('a failed atomic local allocation emits no durable publication hint', async () => {
    await using db = await testDatabase()
    await using f = await writers(db)
    const { book, tip } = f.active
    const page = (await book.pages(tip))[0]!
    const journal = await book.editorPage(page)
    let hints = 0
    journal.durablySaved = () => { hints++ }
    const append = spyOn(book.main.cache, 'append').mockRejectedValueOnce(Error('Write did not commit'))
    f.requests.length = 0
    try {
        await expect(journal.commit(journal.revision, [{
            type: 'edit-root-text', create: {}, inserts: [{ afterKey: null, text: 'No outbox' }],
        }])).rejects.toThrow('Write did not commit')
    } finally { append.mockRestore() }
    expect(hints).toBe(0)
    expect(await book.pending()).toEqual([])
    expect(f.requests).toEqual([])
})

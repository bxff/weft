import { beforeAll, expect, spyOn, test } from 'bun:test'
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { serve, serveApiKey, localProof } from './examples/http'
import { History, Vault, Kind, merge_scene, revise_pages } from '../target/revisions/weft_revisions.js'
import { createRootText, insertText, lww, writeBlocks, crdtId, crdtIdKey, linearizeRootText, ParagraphStyle, Pen, PenColor, RmDocument, rootTextCharPositions } from '../../packages/rm-format/src/index'
import { polylineToPoints } from '../../packages/rm-ink/src/points'
import { editPageText, pageText, parseTextPage } from '../../packages/sync-engine/src/page-text'
import { applyOps } from '../../packages/sync-engine/src/apply-ops'
import { itemRefKey } from '../../packages/sync-engine/src/types'
import { OfflineSession } from '../../packages/sync-engine/src/offline-session'
import { auditOverlay } from '../../packages/sync-engine/test/audit-overlay'
import { streamNotebookExport } from '../../apps/cloud/src/account-export'
import { provisionLedger, RESTORE_LEDGER_KEY, restoreWithLedger } from '../../apps/cloud/src/offline-restore-ledger'
import { startCloud } from '../../apps/cloud/src/server'
import { Action, Changes, blankNotebook, createTabletEnrollment, Library, MemoryStorage, Notebook, TabletRequired, init, newNotebookKey, readRecoveryFile, libraryBackup, restoreTablet } from './client'

const encode = (s: string) => new TextEncoder().encode(s)
const draft = '02'.repeat(16)
function edit(before: string, after: string) {
    const changes = new Changes()
    changes.put('page/text', before ? encode(before) : undefined, encode(after))
    return changes
}

beforeAll(async () => {
    await init({ module_or_path: await Bun.file(new URL('../target/revisions/weft_revisions_bg.wasm', import.meta.url)).arrayBuffer() })
})

test('local label text stays encrypted, page-specific and separate across offline tabs', async () => {
    const key = newNotebookKey('https://example.org')
    const disk = new MemoryStorage()
    const open = () => Notebook.open(key, async () => { throw Error('offline') }, disk)
    const page = crypto.randomUUID()
    const a = await open(), b = await open()
    const first = a.localText(page), second = b.localText(page)
    const secret = 'unprojected canvas text'
    await Promise.all([first.save('initial'), second.save('other tab'), first.save(secret)])
    expect((await first.prior()).map(d => d.text)).toEqual(['other tab'])
    expect(await b.localText(crypto.randomUUID()).prior()).toEqual([])
    const keys = await disk.keys('')
    expect(keys).toHaveLength(2)
    for (const name of keys) {
        expect(name).toContain('/unsaved-labels/')
        const stored = name + new TextDecoder().decode((await disk.get(name))!)
        expect(stored).not.toContain(page)
        expect(stored).not.toContain(secret)
    }
    const [stale] = await second.prior()
    await first.save('new copy')
    await stale!.remove()
    await second.save('')
    a.close()
    b.close()

    const restored = await open()
    const prior = await restored.localText(page).prior()
    expect(prior.map(d => d.text)).toEqual(['new copy'])
    await prior[0]!.remove()
    expect(await disk.keys('')).toEqual([])
    restored.close()
})

test('local label text survives failed writes, retries and delayed cleanup', async () => {
    class Disk extends MemoryStorage {
        attempts = 0
        beforeCommit?: () => Promise<void>
        async commitSave(commit: Parameters<MemoryStorage['commitSave']>[0]) {
            if (++this.attempts === 2) throw Error('full')
            const run = this.beforeCommit
            delete this.beforeCommit
            await run?.()
            return super.commitSave(commit)
        }
    }
    const disk = new Disk(), key = newNotebookKey('https://example.org')
    const open = () => Notebook.open(key, async () => { throw Error('offline') }, disk)
    const book = await open()
    const draft = book.localText('page')
    await Promise.all([draft.save('one'), draft.save('one')])
    expect(disk.attempts).toBe(1)
    await expect(draft.save('two')).rejects.toThrow('full')
    const other = await open()
    const recovery = other.localText('page')
    const [saved] = await recovery.prior()
    expect(saved!.text).toBe('one')
    // The original tab retries between the read and the dismissal transaction.
    disk.beforeCommit = () => draft.save('two')
    await saved!.remove()
    const clear = draft.save('')
    book.close()
    await expect(clear).rejects.toThrow('closed')
    expect((await recovery.prior()).map(d => d.text)).toEqual(['two'])
    other.close()
})

function interceptFetch(reply: (url: string, method?: string) => Response | undefined) {
    const original = fetch
    const send = async (input: RequestInfo | URL, init?: RequestInit) =>
        reply(String(input), init?.method) ?? original(input, init)
    return spyOn(globalThis, 'fetch').mockImplementation(Object.assign(send, { preconnect: original.preconnect }))
}

function interruptedResponse(headers: HeadersInit = {}, abort?: AbortController) {
    return new Response(new ReadableStream({
        pull(controller) {
            abort?.abort()
            controller.error(new TypeError('Connection interrupted'))
        },
    }), { headers })
}

test('a packed pull transfers only new edits, survives an old relay and detects corruption', async () => {
    const relay = startCloud({ port: 0, testLocal: true })
    const token = async () => api
    const api = relay.store.mintApiKey('u', 'sync').key
    let legacy = false, damage = '', reads = 0
    let feed = Buffer.alloc(0)
    const proxy = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
        const url = new URL(req.url)
        if (legacy) url.searchParams.delete('packed')
        if (req.method === 'GET') reads++
        const response = await fetch('http://127.0.0.1:' + relay.port + url.pathname + url.search, req)
        if (!url.searchParams.has('inline')) return response
        feed = Buffer.from(await response.arrayBuffer())
        if (damage === 'truncate') return new Response(feed.subarray(0, -1))
        if (damage === 'extend') return new Response(Buffer.concat([feed, Buffer.of(0)]))
        if (damage === 'corrupt') {
            const last = feed.at(-1)
            if (last === undefined) throw Error('Missing packet to corrupt')
            feed[feed.length - 1] = last ^ 1
        }
        return new Response(feed)
    } })
    const key = newNotebookKey('http://127.0.0.1:' + proxy.port)
    const open = () => Notebook.open(key, token, new MemoryStorage())
    const writer = await open(), reader = await open()
    try {
        const seed = edit('', 'first')
        seed.put('source', undefined, crypto.getRandomValues(new Uint8Array(8192)))
        const root = await writer.stage(key.library, 'new', seed)
        await writer.publish(root)
        legacy = true
        reads = 0
        await reader.pull()
        expect(reads).toBe(1)
        expect(reader.head(key.library)).toBe(root)
        legacy = false
        const next = edit('first', 'second')
        const data = crypto.getRandomValues(new Uint8Array(8192))
        next.put('image', undefined, data)
        const id = await writer.stage(key.library, root, next)
        await writer.publish(id)
        reads = 0
        for (damage of ['truncate', 'extend', 'corrupt']) {
            await expect(reader.pull()).rejects.toBeTruthy()
            expect(reader.head(key.library)).toBe(root)
        }
        damage = ''
        await reader.pull()
        expect(feed[0]).toBe(0)
        expect(JSON.parse(feed.subarray(1, feed.indexOf(10)).toString()).map((r: { id: string }) => r.id)).toEqual([id])
        expect(reads).toBe(0)
        expect(await reader.read(id, 'image')).toEqual(data)
        await reader.pull()
        expect(feed.toString()).toBe('[]')
    } finally {
        writer.close()
        reader.close()
        proxy.stop(true)
        relay.stop()
        relay.store.close()
    }
})

test('a deferred packet outage keeps a verified notebook readable until the next open', async () => {
    const relay = startCloud({ port: 0, testLocal: true })
    let failure = 0
    const proxy = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
        const url = new URL(req.url)
        if (failure && req.method === 'GET') return new Response(null, { status: failure })
        return fetch('http://127.0.0.1:' + relay.port + url.pathname + url.search, req)
    } })
    const source = newNotebookKey('http://127.0.0.1:' + proxy.port)
    const key = relay.store.mintApiKey('u', 'editor').key, token = async () => key
    const disk = new MemoryStorage()
    const reopen = (store = disk) => Notebook.open(source, token, store, undefined, 'prefer-online')
    const writer = await Notebook.open(source, token, new MemoryStorage())
    try {
        const seed = edit('', 'cached')
        seed.put('source', undefined, crypto.getRandomValues(new Uint8Array(65536)))
        const root = await writer.stage(source.library, 'new', seed)
        await writer.publish(root)
        const cached = await reopen()
        expect(cached.head(source.library)).toBe(root)
        cached.close()
        const change = edit('cached', 'newer')
        change.put('photo', undefined, crypto.getRandomValues(new Uint8Array(65536)))
        const next = await writer.stage(source.library, root, change)
        await writer.publish(next)
        failure = 502
        await expect(reopen(new MemoryStorage())).rejects.toMatchObject({ status: 502 })
        const offline = await reopen()
        expect(offline.head(source.library)).toBe(root)
        expect(await offline.read(root, 'page/text')).toEqual(encode('cached'))
        offline.close()
        for (failure of [403, 404]) await expect(reopen()).rejects.toMatchObject({ status: failure })
        failure = 0
        const endpoint = 'http://127.0.0.1:' + proxy.port
        let packet = false, malformed = false, abort: AbortController | undefined
        const mock = interceptFetch((url, method) => {
            if (url.startsWith(endpoint + '/') && (method === 'GET') === packet)
                return malformed ? new Response('broken') : interruptedResponse(undefined, abort)
        })
        try {
            for (packet of [false, true]) {
                await expect(reopen(new MemoryStorage())).rejects.toThrow('Couldn’t reach the relay')
                const offline = await reopen()
                expect(offline.head(source.library)).toBe(root)
                offline.close()
                malformed = true
                await expect(reopen()).rejects.toBeTruthy()
                malformed = false
                abort = new AbortController()
                await expect(Notebook.open(source, token, disk, abort.signal, 'prefer-online')).rejects.toBeTruthy()
                abort = undefined
            }
        } finally { mock.mockRestore() }
        const updated = await reopen()
        expect(updated.head(source.library)).toBe(next)
        updated.close()
    } finally { writer.close(); proxy.stop(); relay.stop() }
})

test('two encrypted clients can retry, fork and read history offline', async () => {
    const relay = startCloud({ port: 0, testLocal: true })
    const endpoint = 'http://127.0.0.1:' + relay.port
    const credential = newNotebookKey(endpoint)
    const main = credential.library
    const { key } = relay.store.mintApiKey('user', 'script')
    const token = async () => key
    const disk = new MemoryStorage()
    const open = () => Notebook.open(credential, token, disk)
    let drop = true, corrupt = true, damaged = '', unavailable = 0
    const proxy = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(request) {
        const url = new URL(request.url)
        if (unavailable) return new Response(null, { status: unavailable })
        if (corrupt) url.searchParams.delete('packed') // a legacy relay returns base64
        if (damaged && request.method === 'GET' && url.pathname.endsWith(damaged)) return new Response('bad data')
        const response = await fetch(endpoint + url.pathname + url.search, request)
        if ((request.method === 'PUT' || url.pathname === '/api/encrypted/commit') && response.ok && drop) {
            drop = false
            return new Response(null, { status: 502 })
        }
        if (corrupt && url.searchParams.has('inline')) {
            corrupt = false
            const rows = await response.json()
            expect(rows[0].packet).toBeString()
            rows[0].packet = 'AA=='
            return Response.json(rows)
        }
        return response
    } })
    credential.relay = 'http://127.0.0.1:' + proxy.port
    const a = await open()
    const b = await Notebook.open(credential, token, new MemoryStorage())
    try {
        const seed = edit('', 'private notes')
        seed.put('pdf', undefined, encode('opaque source'))
        await expect(a.stage(draft, 'new', seed)).rejects.toThrow('live branch')
        expect(await a.pending()).toEqual([])
        const root = await a.stage(main, 'new', seed)
        await expect(a.publish(root)).rejects.toMatchObject({ status: 502 })
        expect(a.head(main)).toBeUndefined()
        // Even a locally staged packet must not mask a damaged receipt.
        await expect(a.pull()).rejects.toBe('Invalid encrypted object')
        expect(a.head(main)).toBeUndefined()
        await b.pull()
        expect(b.head(main)).toBe(root)
        a.close()
        const reloaded = await open()
        expect(await reloaded.pending()).toEqual([root])
        await reloaded.publish(root)
        expect(await reloaded.pending()).toEqual([])
        const reopen = () => Notebook.open(credential, token, disk, undefined, 'prefer-online')
        for (unavailable of [503, 429]) {
            const cached = await reopen()
            expect(await cached.read(root, 'page/text')).toEqual(encode('private notes'))
            cached.close()
        }
        unavailable = 403
        await expect(reopen()).rejects.toMatchObject({ status: 403 })
        unavailable = 0
        await b.pull()
        expect(await b.read(root, 'page/text')).toEqual(encode('private notes'))
        const stale = await b.stage(main, root, edit('private notes', 'other edit'))
        await expect(b.discardStaged(stale)).rejects.toThrow('No superseded proposal')
        const fork = await b.stage(draft, root, edit('private notes', 'draft'), Action.Fork)
        const current = await reloaded.stage(main, root, edit('private notes', 'current'))
        // A page read pinned before the next commit still sees its original bytes.
        const get = disk.get.bind(disk), commit = disk.commitSave.bind(disk)
        let resume!: () => void
        const paused = new Promise<void>(resolve => { resume = resolve })
        disk.get = async key => {
            if (key.endsWith(root)) await paused
            return get(key)
        }
        const reading = Promise.all([reloaded.read(root, 'page/text'), reloaded.read(root, 'pdf')])
        disk.commitSave = async save => {
            expect(() => reloaded.head(main)).toThrow()
            resume()
            expect(await reading).toEqual([encode('private notes'), encode('opaque source')])
            return commit(save)
        }
        await reloaded.publish(current)
        disk.get = get
        disk.commitSave = commit
        await expect(b.publish(stale)).rejects.toMatchObject({ status: 409 })
        drop = true
        await expect(b.publish(fork)).rejects.toMatchObject({ status: 502 })
        await b.pull()
        damaged = fork
        await expect(b.discardStaged(fork)).rejects.toThrow('No superseded proposal')
        await expect(b.publish(fork)).rejects.toThrow('Missing accepted revision')
        expect(await b.pending()).toContain(fork)
        damaged = ''
        await b.publish(fork)
        expect(await b.pending()).toEqual([stale])
        await b.discardStaged(stale)
        expect(await b.pending()).toEqual([])
        expect(await b.sync(main)).toEqual([]) // a private fork stays separate
        expect(b.mergeBase(fork)).toBe(root)
        await expect(b.stageMerge(main, current, fork)).rejects.toBe('Overlapping edits')
        expect(b.head(main)).toBe(current)
        expect(await b.read(current, 'page/text')).toEqual(encode('current'))
        const secondTab = await open()
        await Promise.all([reloaded.pull(), secondTab.pull(), reloaded.pull()])
        expect(await secondTab.read(fork, 'page/text')).toEqual(encode('draft'))
        secondTab.close()
        expect(await reloaded.read(fork, 'page/text')).toEqual(encode('draft'))
        let tip = current, text = 'current'
        for (let i = 2; i < 32; i++) {
            tip = await reloaded.stage(main, tip, edit(text, String(i)))
            await reloaded.publish(tip)
            text = String(i)
            if (i === 15 || i === 31) expect(await reloaded.read(tip, 'page/text')).toEqual(encode(text))
        }
        const images = new Changes()
        images.put('second/photo', undefined, new Uint8Array(8192).fill(7))
        const photo = await reloaded.stage('03'.repeat(16), tip, images, Action.Replica)
        await reloaded.publish(photo)
        expect(reloaded.forks()).toEqual([draft])
        const ink = await reloaded.stage(main, tip, edit(text, 'peer'))
        await reloaded.publish(ink)
        drop = true
        await expect(reloaded.sync(main)).rejects.toMatchObject({ status: 502 })
        expect(await reloaded.sync(main)).toEqual([])
        const combined = reloaded.head(main)!
        expect(combined).not.toBe(ink)
        expect(await reloaded.pending()).toEqual([])
        expect(await reloaded.stageMerge(main, combined, photo)).toBeUndefined()
        await b.pull()
        expect(await b.read(combined, 'second/photo')).toEqual(new Uint8Array(8192).fill(7))
        expect(await b.read(combined, 'page/text')).toEqual(encode('peer'))
        const undo = new Changes()
        undo.put('second/photo', new Uint8Array(8192).fill(7), undefined)
        const deletion = await b.stage('03'.repeat(16), photo, undo)
        await b.publish(deletion)
        const removed = (await b.stageMerge(main, combined, deletion))!
        await b.publish(removed)
        await reloaded.pull()
        expect(await reloaded.read(removed, 'second/photo')).toBeUndefined()
        expect(await reloaded.read(removed, 'page/text')).toEqual(encode('peer'))
        expect(await reloaded.read(tip, 'page/text')).toEqual(encode(text))
        const writer = '03'.repeat(16)
        const adopted = await reloaded.stageAdoption(writer, deletion, removed)
        const advanced = await reloaded.stage(main, removed, edit('peer', 'later'))
        await reloaded.publish(advanced)
        await reloaded.publish(adopted)
        expect(reloaded.mergeBase(adopted)).toBe(adopted)
        await expect(reloaded.stageAdoption(writer, adopted, removed)).rejects.toBe('Revision does not follow this history')
        const caches = (await disk.keys('')).filter(name => name.includes('/cache/'))
        expect(caches).toHaveLength(1)
        await disk.set(caches[0]!, encode('broken'))
        reloaded.close()
        const offline = await Notebook.open(credential, async () => { throw Error('offline') }, disk)
        expect(offline.head(main)).toBe(advanced)
        expect(offline.head(writer)).toBe(adopted)
        expect(await offline.read(adopted, 'page/text')).toEqual(encode('peer'))
        expect(await offline.read(advanced, 'page/text')).toEqual(encode('later'))
        expect(await offline.read(combined, 'second/photo')).toEqual(new Uint8Array(8192).fill(7))
        expect(await offline.read(tip, 'page/text')).toEqual(encode(text))
        expect(await offline.read(root, 'page/text')).toEqual(encode('private notes'))
        const local = '04'.repeat(16)
        const early = await open()
        const otherTab = await open()
        const one = await offline.saveDraft(local, advanced, edit('later', 'first'))
        await expect(otherTab.saveDraft(local, advanced, edit('later', 'race'))).rejects.toThrow('Cannot advance')
        otherTab.close()
        const two = await offline.saveDraft(local, one, edit('first', 'second'))
        await expect(offline.stageMerge(main, advanced, two)).rejects.toThrow('Publish the draft')
        offline.close()
        await b.pull()
        const peer = new Changes()
        peer.put('third/ink', undefined, encode('cloud'))
        await b.publish(await b.stage(main, advanced, peer))
        const retry = await open()
        expect(await retry.read(two, 'page/text')).toEqual(encode('second'))
        drop = true
        await expect(retry.flushDraft(local)).rejects.toMatchObject({ status: 502 })
        retry.close()
        const resumed = await open()
        await resumed.pull()
        expect(await resumed.pending()).toEqual([])
        await resumed.flushDraft(local)
        expect(await resumed.pending()).toEqual([])
        const final = (await resumed.stageMerge(main, resumed.head(main)!, two))!
        await resumed.publish(final)
        await b.pull()
        expect(await b.read(one, 'page/text')).toEqual(encode('first'))
        expect(await b.read(final, 'page/text')).toEqual(encode('second'))
        expect(await b.read(final, 'third/ink')).toEqual(encode('cloud'))
        await early.pull()
        await expect(early.stageAdoption(local, two, final)).rejects.toThrow('Reopen this draft')
        early.close()
        const staleWriter = await open()
        await resumed.publish(await resumed.stageAdoption(local, two, final))
        await expect(staleWriter.saveDraft(local, two, edit('second', 'race'))).rejects.toThrow('Cannot advance')
        staleWriter.close()
        resumed.close()
        await b.pull()
        const move = new Changes()
        move.put('fourth/ink', undefined, encode('elsewhere'))
        const ahead = await b.stage(main, final, move)
        await b.publish(ahead)
        await b.publish(await b.stageAdoption(local, b.head(local)!, ahead))
        const observer = await open()
        await observer.pull()
        observer.close()
        const reopened = await open()
        const three = await reopened.saveDraft(local, reopened.head(local)!, edit('second', 'third'))
        expect(await reopened.read(three, 'third/ink')).toEqual(encode('cloud'))
        reopened.close()
        const restore = await b.stageRestore(main, ahead, combined, 'second')
        await b.publish(restore)
        const verify = await open()
        await verify.pull()
        verify.close()
        const restored = await open()
        const next = new Changes()
        next.put('second/photo', new Uint8Array(8192).fill(7), encode('after restore'))
        const latest = await b.stage(main, restore, next)
        await b.publish(latest)
        drop = true
        await restored.publish(restore)
        expect(drop).toBe(true) // The accepted restore needs no second PUT.
        expect(restored.head(main)).toBe(latest)
        expect(await restored.read(latest, 'second/photo')).toEqual(encode('after restore'))
        expect(restored.versions(latest, 'second')).toEqual([latest, restore, removed, combined])
        expect(await restored.read(restore, 'second/photo')).toEqual(new Uint8Array(8192).fill(7))
        expect(await restored.read(restore, 'page/text')).toEqual(encode('second'))
        expect((await disk.get(credential.relay + '/api/encrypted/' + credential.library + '/' + restore))!.length).toBeLessThan(512)
        restored.close()
        for (const key of await disk.keys('')) {
            expect(Buffer.from((await disk.get(key))!).includes('private notes')).toBe(false)
            expect(key).not.toContain(credential.key)
        }
        await expect(Notebook.open({ ...credential, key: newNotebookKey(endpoint).key }, token, disk)).rejects.toBeTruthy()
    } finally {
        a.close()
        b.close()
        proxy.stop(true)
        relay.stop()
    }
})

test('the companion captures offline undo and image replacements, then reconciles after a lost reply', async () => {
    const root = mkdtempSync(join(tmpdir(), 'weft-offline-'))
    const live = join(root, 'tablet'), document = crypto.randomUUID(), page = crypto.randomUUID()
    const images = join(live, document, page), ink = images + '.rm'
    const second = crypto.randomUUID(), received = join(live, document, second + '.rm')
    const metadata = { type: 'DocumentType', parent: '', visibleName: 'Notes' }
    const config = join(root, 'cloud.json')
    const { key, library } = newNotebookKey('https://example.org')
    const dir = join(root, 'history-' + library)
    const files = () => readdirSync(dir).filter(f => !f.startsWith('.')).sort()
    const blank = new Uint8Array(RmDocument.empty(crypto.randomUUID()).serialize())
    const drawn = new Uint8Array(await Bun.file('fixtures/ferrari-bridge-real-page.rm').arrayBuffer())
    const start = (folder = live) => Bun.spawn([process.env.WEFT_RMSYNCD ?? 'device/target/release/rmsyncd',
        '--no-dbus', '--port', '0', '--xochitl-dir', folder, '--cloud-config', config], { stderr: 'pipe' })
    let child: ReturnType<typeof start> | undefined
    const password = process.env.WEFT_PASSWORD
    let uploaded = 0
    const stop = async () => {
        child?.kill()
        await child?.exited
        child = undefined
    }
    const wait = async (ready: () => boolean | Promise<boolean>) => {
        for (let i = 0; i < 160; i++) {
            if (await ready()) return
            if (child?.exitCode != null) throw Error(await new Response(child.stderr).text())
            await Bun.sleep(50)
        }
        throw Error(`Companion stalled after ${uploaded} uploads`)
    }
    const saved = (count: number) => wait(async () =>
        !!await Bun.file(dir).stat().catch(() => null) && files().length >= count && child?.exitCode === null)
    const resume = async (count: number, folder = live) => {
        child = start(folder)
        await wait(() => uploaded >= count)
    }
    try {
        mkdirSync(images, { recursive: true })
        writeFileSync(join(live, document + '.metadata'), JSON.stringify(metadata))
        writeFileSync(join(live, document + '.content'), JSON.stringify({
            fileType: 'notebook', formatVersion: 2,
            cPages: { uuids: [], pages: [
                { id: second, idx: { value: 'bb', timestamp: '0:2' } },
                { id: crypto.randomUUID(), deleted: { value: 1, timestamp: '0:3' } },
                { id: page, idx: { value: 'aa', timestamp: '0:1' } },
            ] },
        }))
        writeFileSync(received, blank)
        writeFileSync(ink, blank)
        const photo = join(images, 'photo.png')
        writeFileSync(photo, 'before')
        const encrypted = [{ key, library, document }]
        for (const invalid of [
            { url: 'http://127.0.0.1', token: 'che_' + '01'.repeat(32) },
            ['http://127.0.0.1', 'token'],
            { url: 'http://127.0.0.1', token: ' ' },
            { url: 'http://127.0.0.1/?private', token: 'test' },
            { encrypted, token: 'ignored', url: 'http://127.0.0.1' },
            { encrypted: [...encrypted, { key, library: draft, document }] },
            { encrypted: [...encrypted, { key, library, document: crypto.randomUUID() }] },
        ]) {
            writeFileSync(config, JSON.stringify(invalid), { mode: 0o600 })
            child = start()
            expect(await child.exited).toBe(78)
        }
        expect(readdirSync(root)).not.toContain('history-' + library)
        writeFileSync(config, JSON.stringify({ encrypted }))
        child = start()
        await saved(1)
        writeFileSync(ink, drawn)
        await saved(2)
        writeFileSync(ink, blank)
        await saved(3)
        await stop()
        writeFileSync(photo, 'after')
        child = start()
        await saved(4)
        const log = new History(new Vault(Buffer.from(library, 'hex'), Buffer.from(key, 'hex')))
        const packets = new Map<string, Uint8Array>()
        for (const name of files()) {
            const id = name.split('.')[1]!
            const bytes = await Bun.file(join(dir, name)).bytes()
            log.ingest(library, log.head(library) ?? 'new', id, bytes)
            packets.set(id, bytes)
        }
        const read = (seq: number, name: string) => log.replay([...packets.keys()][seq]!, page + '/' + name)
            .reduce<Uint8Array | undefined>((prior, id) => log.apply(id, packets.get(id)!, page + '/' + name, prior), undefined)
        expect(read(1, 'ink')).toEqual(drawn)
        expect(read(2, 'ink')).toEqual(blank)
        expect(read(2, 'photo.png')).toEqual(encode('before'))
        expect(read(3, 'photo.png')).toEqual(encode('after'))
        log.free()
        await stop()

        process.env.WEFT_PASSWORD = crypto.randomUUID()
        const cloud = startCloud({ port: 0, db: join(root, 'relay.db'), testLocal: true })
        const endpoint = 'http://127.0.0.1:' + cloud.port
        for (const path of ['/', '/join', '/app/test/page']) {
            const landing = await fetch(endpoint + path, { redirect: 'manual' })
            expect(landing.headers.get('location')).toBe('/library')
        }
        const token = cloud.store.mintDeviceToken('user', 'tablet')
        const { id, key: script } = cloud.store.mintApiKey('user', 'script')
        let dropped = false, unexpected = false, withheld = ''
        let loseReply: 'batch' | 'single' | undefined
        const proxy = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
            const url = new URL(req.url)
            const batch = req.method === 'POST' && url.pathname === '/api/encrypted/commit'
            const rows: string[][] = batch ? await req.clone().json() : []
            if (batch && (rows.length < 2 || rows.length > 128 || rows.some(row => row[0] !== library)))
                unexpected = true
            if (req.headers.get('authorization')) {
                const response = await fetch(endpoint + url.pathname + url.search, req)
                if (response.ok && (batch && loseReply === 'batch' || req.method === 'PUT' && loseReply === 'single')) {
                    loseReply = undefined
                    return new Response(null, { status: 502 })
                }
                return response
            }
            // Simulate an older relay with a missing packet.
            if (withheld) url.searchParams.delete('inline')
            if (withheld && url.pathname.endsWith('/' + withheld)) return new Response(null, { status: 503 })
            if ((!batch && !url.pathname.startsWith('/api/encrypted/' + library)) || req.headers.get('x-device-token') !== token)
                unexpected = true
            const res = await fetch(endpoint + url.pathname + url.search, req)
            if ((batch || req.method === 'PUT') && res.ok) {
                uploaded += batch ? rows.length : 1
                if (uploaded > 5 && url.searchParams.get('branch') === library && !dropped) {
                    // Stop after the commit and before any confirmation pull.
                    dropped = true
                    await child?.exited
                    return new Response(null, { status: 502 })
                }
            }
            return res
        } })
        const web = await Notebook.open({ key, library, relay: endpoint }, async () => script, new MemoryStorage())
        try {
            const relay = 'http://127.0.0.1:' + proxy.port
            const { profile, keyFile } = createTabletEnrollment(relay, document, token, { relay, key, library })
            const revision = [...packets.keys()].at(-1)!
            const importFile = (revision: string | undefined) => JSON.stringify({ ...JSON.parse(keyFile), revision })
            const imported = importFile(revision)
            const api = cloud.store.mintApiKey('import', 'offline').key
            await withBridge(relay, api, importFile([...packets.keys()][0]), async bridge => {
                await expect(bridge('--publish-initial')).rejects.toThrow()
            }, dir)
            await withBridge(relay, api, imported, async bridge => {
                loseReply = 'batch'
                await expect(bridge('--publish-initial')).rejects.toThrow()
                expect(loseReply).toBeUndefined()
                for (let i = 0; i < 2; i++) expect(await bridge('--publish-initial')).toBe(revision)
            }, dir)
            await withBridge(relay, api, imported, async bridge => {
                expect((await bridge('--trace')).split('\n').map(row => JSON.parse(row).revision)).toEqual([...packets.keys()])
            })
            const draft = profile.sync.replica
            expect(createTabletEnrollment(relay, document, token).profile.sync.replica).not.toBe(draft)
            expect(keyFile).not.toContain(token)
            // Refuse a restored v1 config or a misplaced API key before any upload.
            for (const invalid of [
                { url: relay, token: 'chd_' + 'a'.repeat(32) },
                { ...profile, sync: { ...profile.sync, token: script } },
            ]) {
                writeFileSync(config, JSON.stringify(invalid))
                child = start()
                await wait(() => child?.exitCode != null || unexpected)
                expect(child.exitCode).toBe(78)
                expect(unexpected).toBe(false)
            }
            rmSync(config)
            writeFileSync(config, JSON.stringify(profile), { mode: 0o600, flag: 'wx' })
            child = start()
            await wait(() => uploaded === 5)
            await stop()
            await web.pull()
            expect(await web.read([...packets.keys()][1]!, page + '/ink')).toEqual(drawn)
            const browser = new Changes()
            const overlay = second + '/overlay'
            const shapes = encode('{"shapes":[],"tombstones":{"label":{"ts":1,"actor":"browser"}}}')
            browser.put(overlay, undefined, shapes)
            browser.put(second + '/ink', blank, drawn)
            const peer = await web.stage(library, web.head(library)!, browser)
            await web.publish(peer)
            writeFileSync(photo, 'offline')
            child = start()
            await wait(() => dropped)
            await stop()
            // A capture error must not strand a previously committed packet.
            rmSync(join(live, document + '.metadata'))
            child = start()
            await saved(8)
            await web.pull()
            const combined = web.head(library)!
            expect(files().at(-1)).toEndWith(combined)
            expect(web.mergeBase(web.head(draft)!)).toBe(web.head(draft)!)
            expect(await web.read(combined, page + '/photo.png')).toEqual(encode('offline'))
            expect(await web.read(combined, second + '/ink')).toEqual(drawn)
            expect(await web.read(peer, page + '/photo.png')).toEqual(encode('after'))
            expect(uploaded).toBe(7)
            await stop()
            expect(await Bun.file(received).bytes()).toEqual(blank)
            writeFileSync(join(live, document + '.metadata'), JSON.stringify(metadata))
            await resume(8)
            await web.pull()
            const installed = web.head(draft)!
            expect(web.mergeBase(installed)).toBe(installed)
            expect(await web.read(installed, overlay)).toEqual(shapes)
            expect(await Bun.file(received).bytes()).toEqual(drawn)
            expect(await Bun.file(ink).bytes()).toEqual(blank)
            expect(await Bun.file(photo).text()).toBe('offline')
            expect(await Bun.file(join(live, document + '.metadata')).json()).toEqual(metadata)
            await stop()
            child = start()
            await Bun.sleep(500)
            expect(files()).toHaveLength(9)
            expect(uploaded).toBe(8)
            expect(unexpected).toBe(false)

            const recover = (file: string) => Notebook.recover(file, relay, async () => script, new MemoryStorage())
            const recovered = await recover(keyFile)
            expect(recovered.tip).toBe(combined)
            expect(await recovered.book.pages(combined)).toEqual([page, second])
            expect(await recovered.book.read(combined, second + '/ink')).toEqual(drawn)
            const copy = join(root, 'peer')
            cpSync(live, copy, { recursive: true })
            const peerProfile = recovered.tabletProfile(token)
            const swap = new Changes()
            swap.put('document', encode(document), encode(crypto.randomUUID()))
            await expect(recovered.book.stage(peerProfile.sync.replica, combined, swap, Action.Replica))
                .rejects.toBe('Revision does not follow this history')
            const pinned = recovered.keyFile
            expect(pinned).not.toContain(script)
            recovered.book.close()
            await expect(recover(keyFile.replace(key, 'ab'.repeat(32)))).rejects.toBeTruthy()
            await expect(recover(pinned.replace(combined, 'cd'.repeat(32)))).rejects.toThrow('Incomplete notebook history')
            await expect(recover(pinned.replace(combined, installed))).rejects.toThrow('Incomplete notebook history')
            for (const file of [
                JSON.stringify({ ...JSON.parse(pinned), token }),
                pinned.replace('{', '{"version":1,'),
                keyFile.replace(',"revision":null', ''),
                pinned.padEnd(4097),
                await readRecoveryFile(new Blob(['\uFEFF', pinned.padEnd(4096)])),
            ]) await expect(recover(file)).rejects.toThrow('Invalid notebook key file')
            await expect(Notebook.recover(keyFile, endpoint, async () => { throw Error('Unexpected token request') },
                new MemoryStorage())).rejects.toThrow('Invalid notebook key file')
            await stop()
            const image = await Bun.file('fixtures/test-photo.png').bytes()
            const group = new Changes()
            group.put(page + '/overlay', undefined, shapes)
            group.put(page + '/ink', blank, drawn)
            group.put(second + '/ink', drawn, blank)
            group.put(second + '/photo.png', undefined, image)
            group.put(page + '/photo.png', encode('offline'), image)
            await web.publish(await web.stage(library, combined, group))
            await resume(9)
            expect(await Bun.file(ink).bytes()).toEqual(drawn)
            expect(await Bun.file(received).bytes()).toEqual(blank)
            expect(await Bun.file(photo).bytes()).toEqual(image)
            expect(await Bun.file(join(live, document, second, 'photo.png')).bytes()).toEqual(image)

            await stop()

            // A new writer may only fork from the version actually on disk.
            const peerImage = join(copy, document, page, 'photo.png')
            const peerPage = join(copy, document, page + '.rm')
            const blocked = async (from: string, profile: typeof peerProfile | ReturnType<typeof restoreTablet> = peerProfile,
                folder = copy, reason = 'Encrypted enrollment pending') => {
                const count = uploaded
                writeFileSync(config, JSON.stringify('from' in profile.sync ? { ...profile, sync: { ...profile.sync, from } } : profile))
                child = start(folder)
                let log = ''
                for await (const chunk of child.stderr.pipeThrough(new TextDecoderStream())) {
                    log += chunk
                    if (log.includes(reason)) break
                }
                expect(log).toContain(reason)
                await stop()
                expect(uploaded).toBe(count)
                expect(await Bun.file(peerPage).bytes()).toEqual(blank)
            }
            withheld = combined
            await blocked(combined)
            withheld = ''
            await blocked(installed) // another writer's draft
            rmSync(peerImage)
            await blocked(combined)
            writeFileSync(peerImage, 'other')
            await blocked(combined)
            writeFileSync(peerImage, 'offline')
            await resume(11, copy)
            await stop()
            expect(await Bun.file(peerPage).bytes()).toEqual(drawn)
            expect(await Bun.file(peerImage).bytes()).toEqual(image)
            writeFileSync(peerPage, blank)
            await resume(13, copy)
            await web.pull()
            expect(await web.read(web.head(library)!, page + '/ink')).toEqual(blank)
            expect(await web.read(combined, page + '/photo.png')).toEqual(encode('offline'))
            expect(web.mergeBase(web.head(peerProfile.sync.replica)!)).toBe(web.head(peerProfile.sync.replica)!)
            await stop()

            const fresh = join(root, 'fresh')
            mkdirSync(fresh)
            const latest = await recover(keyFile)
            const freshProfile = restoreTablet(token, [latest])
            expect(() => restoreTablet(token, [latest, latest])).toThrow('Duplicate notebook')
            latest.book.close()
            writeFileSync(config, JSON.stringify(freshProfile))
            await resume(14, fresh)
            await stop()
            expect(await Bun.file(join(fresh, document + '.metadata')).json()).toEqual(metadata)
            expect(await Bun.file(join(fresh, document + '.content')).bytes()).toEqual(await Bun.file(join(copy, document + '.content')).bytes())
            for (const id of [page, second]) {
                expect(await Bun.file(join(fresh, document, id + '.rm')).bytes()).toEqual(blank)
                expect(await Bun.file(join(fresh, document, id, 'photo.png')).bytes()).toEqual(image)
            }
            expect(readdirSync(join(fresh, document)).some(name => name.startsWith('.weft-'))).toBe(false)
            const writer = freshProfile.sync.replica
            const webOnly = new Changes()
            const updated = encode('{"shapes":[],"tombstones":{"label":{"ts":2,"actor":"browser"}}}')
            webOnly.put(page + '/overlay', shapes, undefined)
            webOnly.put(overlay, shapes, updated)
            await web.publish(await web.stage(library, web.head(library)!, webOnly))
            await resume(15, fresh)
            await web.pull()
            expect(await web.read(web.head(writer)!, overlay)).toEqual(updated)
            expect(await web.read(web.head(writer)!, page + '/overlay')).toBeUndefined()
            expect(await web.read(freshProfile.encrypted[0]!.from, overlay)).toEqual(shapes)
            expect(await Bun.file(join(fresh, document, overlay)).exists()).toBe(false)
            writeFileSync(join(fresh, document, second + '.rm'), drawn)
            await wait(() => uploaded >= 17)
            await web.pull()
            expect(await web.read(web.head(library)!, second + '/ink')).toEqual(drawn)
            expect(await web.read(web.head(library)!, overlay)).toEqual(updated)
            await stop()

            // Resume an interrupted enrollment only from its own pinned files.
            const retry = join(root, 'retry'), folder = join(retry, document)
            mkdirSync(folder, { recursive: true })
            freshProfile.sync.replica = crypto.randomUUID().replaceAll('-', '')
            const marker = join(folder, '.weft-enroll-' + freshProfile.sync.replica)
            const pin = freshProfile.encrypted[0]!.from
            writeFileSync(marker, 'wrong')
            await blocked(pin, freshProfile, retry)
            expect(await Bun.file(marker).text()).toBe('wrong')
            writeFileSync(marker, pin)
            symlinkSync(join(root, 'absent'), join(folder, page))
            await blocked(pin, freshProfile, retry)
            expect(await Bun.file(join(retry, document + '.metadata')).exists()).toBe(false)
            rmSync(join(folder, page))
            await resume(19, retry)
            expect(await Bun.file(join(folder, second + '.rm')).bytes()).toEqual(drawn)
            await stop()
            // A folder on the receiving tablet can differ from the sender.
            const parent = crypto.randomUUID()
            const destination = join(retry, parent + '.metadata')
            const meta = join(retry, document + '.metadata')
            const moved = encode(JSON.stringify({ ...metadata, parent, version: 2, lastModified: '5' }))
            const move = new Changes()
            move.put('metadata', encode(JSON.stringify(metadata)), moved)
            move.put(page + '/ink', blank, drawn)
            writeFileSync(destination, JSON.stringify({ type: 'CollectionType', parent }))
            await web.pull()
            await web.publish(await web.stage(library, web.head(library)!, move))
            await blocked(pin, freshProfile, retry, 'Encrypted notebook pending')
            expect(await Bun.file(meta).json()).toEqual(metadata)
            expect(await Bun.file(join(folder, page + '.rm')).bytes()).toEqual(blank)
            writeFileSync(destination, JSON.stringify({ type: 'CollectionType', parent: '' }))
            // Rename locally while the relay's move is waiting.
            const renamed = { ...metadata, visibleName: 'Field notes', version: 2, lastModified: '4' }
            writeFileSync(meta, JSON.stringify(renamed))
            await resume(22, retry)
            const merged = await Bun.file(meta).bytes()
            expect(JSON.parse(new TextDecoder().decode(merged))).toEqual({ ...renamed, parent, version: 3, lastModified: '5' })
            expect(await Bun.file(join(folder, page + '.rm')).bytes()).toEqual(drawn)
            writeFileSync(join(folder, second + '.rm'), blank)
            await wait(() => uploaded >= 24)
            await web.pull()
            expect(await web.read(web.head(library)!, 'metadata')).toEqual(merged)
            expect(await web.read(web.head(library)!, second + '/ink')).toEqual(blank)
            expect(uploaded).toBe(24)
            await stop()
            const before = web.editorTip()
            const reordered = await web.saveOrder(before, [second, page])
            expect(await web.saveOrder(reordered, [second, page])).toBe(reordered)
            // The browser disconnects between publishing and merging its edit.
            await web.publish(reordered)
            expect(web.head(library)).toBe(before)
            writeFileSync(join(folder, second + '.rm'), drawn)
            const title = encode(JSON.stringify({ ...JSON.parse(new TextDecoder().decode(merged)),
                visibleName: 'Notes from the field', version: 4, lastModified: '6' }))
            writeFileSync(meta, title)
            await resume(28, retry)
            await web.pull()
            const current = web.head(library)!
            expect(web.mergeBase(reordered)).toBe(reordered)
            expect(await web.pages(before)).toEqual([page, second])
            expect(await web.pages(current)).toEqual([second, page])
            expect(await web.read(current, 'metadata')).toEqual(title)
            expect(await web.read(current, second + '/ink')).toEqual(drawn)
            expect(await web.read(reordered, 'content')).toEqual(await Bun.file(join(retry, document + '.content')).bytes())
            await stop()
            await web.syncEditor()
            // Only the tablet is online when the two pen saves meet.
            const tablet = RmDocument.parse(drawn), browserPage = RmDocument.parse(drawn)
            const previous = browserPage.blocks.find(b => b.type === 'sceneLineItem' && b.line)
            if (previous?.type !== 'sceneLineItem') throw Error('Missing fixture stroke')
            expect(browserPage.tombstone(previous.itemId)).toBe(true)
            draw(tablet, 30)
            const author = crypto.randomUUID()
            draw(browserPage, 40, author)
            draw(browserPage, 50, author)
            const draftInk = browserPage.serialize(), localInk = tablet.serialize()
            const mergedInk = merge_scene(drawn, draftInk, localInk, false, [])!
            expect(mergedInk).toBeDefined()
            expect(RmDocument.parse(mergedInk).findLineItem(previous.itemId)?.deletedLength).toBe(1)
            expect(merge_scene(drawn, draftInk, draftInk, false, [])).toEqual(draftInk)
            const invalid = draftInk.slice()
            new DataView(invalid.buffer).setUint32(invalid.length - 17, 0x7f800001, true) // NaN in the last stroke
            expect(merge_scene(drawn, invalid, localInk, false, [])).toBeUndefined()
            const change = new Changes()
            change.put(page + '/ink', drawn, draftInk)
            const pending = await web.saveEdit(web.editorTip(), change)
            await web.publish(pending)
            const path = join(folder, page + '.rm')
            writeFileSync(path, localInk)
            child = start(retry)
            await wait(async () => Buffer.from(await Bun.file(path).bytes()).equals(mergedInk))
            await stop()
            await web.pull()
            const penTip = web.head(library)!
            expect(web.mergeBase(pending)).toBe(pending)
            expect(await web.read(penTip, page + '/ink')).toEqual(mergedInk)
            expect(await web.read(pending, page + '/ink')).toEqual(draftInk)
            await web.syncEditor()
            const added = crypto.randomUUID()
            const prior = web.editorTip()
            await expect(web.saveOrder(prior, [second])).rejects.toBe('Invalid page order')
            const expanded = await web.saveOrder(prior, [second, added, page], { add: added })
            const photoId = crypto.randomUUID()
            const placement = { type: 'insert-image' as const, assetUuid: photoId, filename: photoId + '.png',
                vertices: [0, 0, 0, 0, 80, 0, 1, 0, 80, 60, 1, 1, 0, 60, 0, 1] }
            const photos = new OfflineSession(await web.editorPage(added), () => {})
            await expect(photos.apply([placement])).rejects.toThrow()
            await expect(photos.insertJournalImage({ ...placement, vertices: Array(16) }, image)).rejects.toThrow()
            await expect(photos.insertJournalImage(placement, blank)).rejects.toThrow()
            expect(web.editorTip()).toBe(expanded)
            await photos.insertJournalImage(placement, image)
            await expect(photos.insertJournalImage(placement, image)).rejects.toThrow()
            await photos.disposeAndDrainLocalWrites()
            const written = await web.saveText(web.editorTip(), added, 'Offline page')
            const reduced = await web.saveOrder(written, [second, added], { retire: page })
            const movedCover = await web.saveOrder(reduced, [added, second])
            await expect(web.saveOrder(movedCover, [added, second, page.toUpperCase()], { add: page.toUpperCase() }))
                .rejects.toBe('Invalid page order')
            expect(await web.syncEditor()).toEqual([])
            await resume(uploaded + 1, retry)
            const content = (await web.read(movedCover, 'content'))!
            await wait(async () => Buffer.from(await Bun.file(join(retry, document + '.content')).bytes()).equals(content))
            expect(await web.pages(reduced)).toEqual([second, added])
            expect(await Bun.file(join(folder, added, placement.filename)).bytes()).toEqual(image)
            expect(await web.read(written, added + '/ink')).toEqual(await Bun.file(join(folder, added + '.rm')).bytes())
            expect(mergedInk).toEqual(await Bun.file(path).bytes())
            expect(await web.read(prior, page + '/ink')).toEqual(mergedInk)
            await expect(web.stageRestore(library, web.head(library)!, current, added))
                .rejects.toBe('No saved page at this revision')
            await stop()
            const withPhoto = web.head(library)!
            const reader = await recover(keyFile)
            const { parent: viewed, versions } = await reader.book.editorHistory(second)
            expect(viewed).toBe(withPhoto)
            expect(versions.at(-1)).toBe([...packets.keys()][0]!)
            const preview = await reader.book.editorPage(second, versions.at(-1)!)
            expect(preview.doc.serialize()).toEqual(blank)
            await expect(preview.commit(viewed, [])).rejects.toThrow('Read-only')
            loseReply = 'single'
            const without = await reader.book.restorePage(second, viewed, preview.revision)
            expect(loseReply).toBeUndefined()
            expect(reader.book.head(library)).toBe(without)
            expect(await reader.book.pending()).toEqual([])
            reader.book.close()
            await web.pull()
            const asset = join(folder, second, 'photo.png')
            await resume(uploaded + 1, retry)
            await wait(async () => !await Bun.file(asset).exists())
            expect(await Bun.file(join(folder, second + '.rm')).bytes()).toEqual(blank)
            expect(await web.read(withPhoto, second + '/photo.png')).toEqual(image)
            await stop()
            await web.publish(await web.stageRestore(library, without, withPhoto, second))
            await resume(uploaded + 1, retry)
            await wait(async () => Buffer.from(await Bun.file(join(folder, second + '.rm')).bytes()).equals(drawn))
            expect(await Bun.file(asset).bytes()).toEqual(image)
            await stop()
            // A photo already shared by both editors must not block later ink.
            const pen = async (parent: string, x: number) => {
                const ink = added + '/ink'
                const bytes = (await web.read(parent, ink))!
                const doc = RmDocument.parse(bytes)
                draw(doc, x)
                const changes = new Changes()
                changes.put(ink, bytes, doc.serialize())
                return changes
            }
            const base = web.head(library)!
            await web.saveEdit(web.editorTip(), await pen(web.editorTip(), 10))
            await web.publish(await web.stage(library, base, await pen(base, 20)))
            expect(await web.syncEditor()).toEqual([])
            const liveTip = web.head(library)!
            const open = (keyForRelay: string) => Notebook.open({ key, library, relay: endpoint }, async () => keyForRelay, new MemoryStorage())
            const wrong = await open('chk_' + 'a'.repeat(64))
            await expect(wrong.pull()).rejects.toThrow('encrypted API key')
            wrong.close()
            const restored = await recover(keyFile)
            try {
                expect(restored.tip).toBe(liveTip)
                const merged = await restored.book.page(liveTip, added)
                expect(merged.doc.blocks.flatMap(b => b.type === 'sceneLineItem' && b.line ? [b.line.points[0]!.x] : []).sort())
                    .toEqual([10, 20])
                expect(await restored.book.read(liveTip, added + '/' + placement.filename)).toEqual(image)
            } finally { restored.book.close() }

            // The browser publishes a text edit and goes away. The companion
            // alone must reconcile it with a partial erase of a two-line label.
            const points = polylineToPoints([{ x: 5, y: 10 }, { x: 5, y: 30 }], { width: 40 })
            const label = await web.saveOps(web.editorTip(), added, [{
                type: 'upsert-shape', shape: { shapeId: 'shape:ii', kind: 'text', props: { text: 'ii' },
                    x: 5, y: 10, rotation: 0, renderRevision: 'ii', version: { ts: 1, actor: 'web' } },
                parts: [{ partKey: 'ii', strokes: [{ points, color: 'red' }, { points, color: 'black' }] }],
            }])
            expect(await web.syncEditor()).toEqual([])
            const installedLabel = (await web.read(label, added + '/ink'))!
            const paper = join(folder, added + '.rm')
            await resume(uploaded + 1, retry)
            await wait(async () => Buffer.from(await Bun.file(paper).bytes()).equals(installedLabel))
            await stop()
            const erase = RmDocument.parse(installedLabel)
            const [part] = erase.blocks.filter(b => b.type === 'sceneLineItem' && b.line).slice(-2)
            if (part?.type !== 'sceneLineItem') throw Error('No projected stroke')
            expect(erase.tombstone(part.itemId)).toBe(true)
            writeFileSync(paper, erase.serialize())
            const text = await web.saveText(web.editorTip(), added, 'After the erase')
            await web.publish(text)
            await resume(uploaded + 2, retry)
            await wait(async () => {
                await web.pull()
                const tip = web.head(library)!
                return web.mergeBase(text) === text && await web.text(tip, added) === 'After the erase' &&
                    (await web.page(tip, added)).overlay.shapes[0]?.state === 'detached' &&
                    Buffer.from(await Bun.file(paper).bytes()).equals((await web.read(tip, added + '/ink'))!)
            })
            await stop()
            const final = await web.page(web.head(library)!, added)
            expect(final.overlay.shapes).toHaveLength(1)
            expect(final.overlay.shapes[0]).toMatchObject({ shapeId: 'shape:ii', state: 'detached', props: { text: 'ii' } })
            expect(final.overlay.shapes[0]!.rendered[0]!.items).toHaveLength(1)
            expect([...final.doc.tree().walk()].filter(([, item]) => item.kind === 'line')).toHaveLength(3)
            expect(await web.read(web.head(library)!, added + '/' + placement.filename)).toEqual(image)
            expect((await web.page(label, added)).overlay.shapes).toHaveLength(1)
            expect(unexpected).toBe(false)
            cloud.store.revokeApiKey('user', id)
            await expect(recover(keyFile)).rejects.toMatchObject({ status: 401 })
        } finally {
            web.close()
            proxy.stop(true)
            cloud.stop()
            cloud.store.close()
        }
    } finally {
        if (password === undefined) delete process.env.WEFT_PASSWORD
        else process.env.WEFT_PASSWORD = password
        if (child) await stop()
        rmSync(root, { recursive: true, force: true })
    }
}, 30_000)

const draw = (doc: RmDocument, x: number, authorUuid: string = crypto.randomUUID()) => doc.appendLine({
    kind: 'line', tool: Pen.FINELINER_2, color: PenColor.BLACK, timestamp: crdtId(0, 0),
    moveId: null, thicknessScale: 2, startingLength: 0,
    points: [{ x, y: 0, speed: 0, width: 20, direction: 0, pressure: 128 }],
}, { authorUuid })

test('a compact erase preserves native depth on Undo and adjacent concurrent moves', async () => {
    const fixture = await Bun.file('fixtures/ferrari-bridge-real-page.rm').bytes()
    const paint = (bytes: Uint8Array) => [...RmDocument.parse(bytes).tree().walk()]
        .flatMap(([, item]) => item.kind === 'line' ? [item.points[0]!.x] : [])
    for (const split of [false, true]) {
        const source = RmDocument.parse(fixture)
        const lines = source.blocks.filter(b => b.type === 'sceneLineItem')
        const [range, lower, upper] = lines
        expect(range?.deletedLength).toBe(20)
        expect(lower?.leftId).toEqual(crdtId(1, 35))
        if (split) {
            // Author sorting separates the two adjacent erases from their successor.
            const index = source.blocks.indexOf(range!)
            range!.deletedLength = 10
            source.blocks.splice(index, 1, range!, {
                ...range!, itemId: crdtId(1, 26), leftId: crdtId(1, 25),
            })
            lower!.itemId = lower!.line!.timestamp = upper!.leftId = crdtId(source.resolveAuthor(crypto.randomUUID()), 36)
            source.normalizeLayout()
        }
        const base = source.serialize()
        const change = (i: number, undo: boolean) => {
            const page = RmDocument.parse(base)
            const { itemId, line } = lines[i]!
            const item = { authorUuid: page.authorTable().get(itemId.part1)!, clock: itemId.part2 }
            applyOps(page, { shapes: [] }, undo ? [
                { type: 'remove-ink', items: [item] }, { type: 'restore-ink', item, source: line! },
            ] : [{ type: 'transform-ink', items: [{
                ref: item, points: line!.points.map(p => ({ ...p, x: 70 + i })),
            }] }], { authorUuid: crypto.randomUUID() })
            return page
        }
        const peer = change(2, false)
        for (const undo of [true, false]) {
            const edited = change(1, undo)
            const want = paint(base)
            if (!undo) want[0] = 71
            expect(paint(edited.serialize())).toEqual(want)
            want[1] = 72
            for (const page of [peer, edited]) page.normalizeLayout()
            for (const [a, b] of [[peer, edited], [edited, peer]] as const) {
                const result = merge_scene(base, a.serialize(), b.serialize(), false, [])!
                expect(paint(result)).toEqual(want)
            }
            // The replacement splits a real edge even when a compact
            // predecessor has no addressable last record.
            const placed = edited.blocks.find(b => b.type === 'sceneLineItem' && b.rightId.part2 === 37)
            if (placed?.type !== 'sceneLineItem') throw Error('Expected a bounded gap')
            expect(placed.leftId).toEqual(lower!.itemId)
            const authorUuid = edited.authorTable().get(placed.itemId.part1)!
            applyOps(edited, { shapes: [] }, [{ type: 'transform-ink', items: [{
                ref: { authorUuid, clock: placed.itemId.part2 },
                points: placed.line!.points.map(p => ({ ...p, x: 80 })),
            }] }], { authorUuid })
            edited.normalizeLayout()
            want[0] = 80
            for (const [a, b] of [[peer, edited], [edited, peer]] as const) {
                expect(paint(merge_scene(base, a.serialize(), b.serialize(), false, [])!)).toEqual(want)
            }
        }
    }
})

test('a stored compact erase or a group can bound a move without changing its layer', async () => {
    const fixture = await Bun.file('fixtures/ferrari-bridge-real-page.rm').bytes()
    for (const group of [true, false]) {
        const source = RmDocument.parse(fixture)
        const [range, first, next] = source.blocks.filter(b => b.type === 'sceneLineItem')
        const anchor = group ? source.blocks.find(b => b.type === 'sceneGroupItem')! : range!
        source.blocks.splice(source.blocks.indexOf(first!), 1)
        source.blocks.splice(source.blocks.indexOf(anchor), 0, first!)
        next!.leftId = first!.leftId
        first!.itemId = first!.line!.timestamp = crdtId(1, 15)
        first!.parentId = anchor.parentId
        first!.leftId = crdtId(0, 0)
        anchor.leftId = first!.itemId
        const base = source.serialize()
        const edit = (clock: number) => {
            const page = RmDocument.parse(base)
            const ref = { authorUuid: page.authorTable().get(1)!, clock }
            applyOps(page, { shapes: [] }, [{ type: 'transform-ink', items: [{
                ref, points: (clock === 15 ? first : next)!.line!.points.map(p => ({ ...p, x: 55 })),
            }] }], { authorUuid: crypto.randomUUID() })
            return page
        }
        const local = edit(15), peer = edit(37)
        local.normalizeLayout()
        peer.normalizeLayout()
        const prior = local.blocks.find(b => b.type === 'sceneLineItem' && b.line && b.leftId.part2 === 15)
        if (prior?.type !== 'sceneLineItem') throw Error('Expected placement')
        const authorUuid = local.authorTable().get(prior.itemId.part1)!
        applyOps(local, { shapes: [] }, [{ type: 'transform-ink', items: [{
            ref: { authorUuid, clock: prior.itemId.part2 },
            points: prior.line!.points.map(p => ({ ...p, x: 66 })),
        }] }], { authorUuid })
        for (const [a, b] of [[local, peer], [peer, local]] as const) {
            const merged = RmDocument.parse(merge_scene(base, a.serialize(), b.serialize(), false, [])!)
            const placed = merged.blocks.find(b => b.type === 'sceneLineItem' && b.line && b.leftId.part2 === prior.itemId.part2)
            if (placed?.type !== 'sceneLineItem') throw Error('Expected bounded placement')
            expect(placed.rightId).toEqual(anchor.itemId)
            expect(placed.parentId).toEqual(anchor.parentId)
            const lines = [...merged.tree().walk()].filter(([, it]) => it.kind === 'line')
            expect(lines[0]![0]).toEqual(placed.itemId)
        }
    }
})

test('an unrelated successor does not grant a bounded paint slot', async () => {
    const page = RmDocument.parse(await Bun.file('fixtures/ferrari-bridge-real-page.rm').bytes())
    const [, first, next] = page.blocks.filter(b => b.type === 'sceneLineItem')
    next!.leftId = crdtId(0, 0)
    const item = { authorUuid: page.authorTable().get(1)!, clock: 36 }
    applyOps(page, { shapes: [] }, [
        { type: 'remove-ink', items: [item] }, { type: 'restore-ink', item, source: first!.line! },
    ], { authorUuid: crypto.randomUUID() })
    const placed = page.blocks.at(-1)
    expect(placed?.type === 'sceneLineItem' && placed.rightId).toEqual(crdtId(0, 0))
})

test('moving and restoring ink survives tablet record order and an independent stroke', () => {
    const tablet = crypto.randomUUID(), authorUuid = crypto.randomUUID()
    const doc = RmDocument.empty(tablet)
    const strokes = [draw(doc, 10, tablet), draw(doc, 20, authorUuid), draw(doc, 30, tablet)]
    doc.normalizeLayout() // file order 10, 30, 20
    const base = doc.serialize()
    const refs = strokes.map(({ itemId }, i) => ({ authorUuid: i === 1 ? authorUuid : tablet, clock: itemId.part2 }))
    const paint = (bytes: Uint8Array) => [...RmDocument.parse(bytes).tree().walk()]
        .flatMap(([, item]) => item.kind === 'line' ? [item.points[0]!.x] : [])
    // Moving the top two strokes must not allocate the same gap on both writers.
    const adjacent = [1, 2].map(i => {
        const page = RmDocument.parse(base)
        applyOps(page, { shapes: [] }, [{ type: 'transform-ink', items: [
            { ref: refs[i]!, points: [], translation: { x: 1, y: 0 } },
        ] }], { authorUuid: crypto.randomUUID() })
        return page.serialize()
    })
    for (const i of [0, 1]) {
        expect(paint(merge_scene(base, adjacent[i]!, adjacent[1 - i]!, false, [])!)).toEqual([10, 21, 31])
    }
    draw(doc, 40)
    const peer = doc.serialize()
    for (const move of [true, false]) {
        const edit = RmDocument.parse(base)
        const layer = strokes[0]!.parentId
        const end = edit.appendFrontier(layer)
        if (move) applyOps(edit, { shapes: [] }, [{
            type: 'transform-ink', items: [2, 0, 1].map(i => ({ ref: refs[i]!, points: [], translation: { x: 1, y: 0 } })),
        }], { authorUuid })
        else applyOps(edit, { shapes: [] }, [
            { type: 'remove-ink', items: [refs[0]!] }, { type: 'restore-ink', item: refs[0]!, source: strokes[0]!.line! },
        ], { authorUuid })
        // None of these replacements is an append at the file frontier.
        expect(edit.appendFrontier(layer)).toEqual(end)
        const want = move ? [11, 21, 31] : [10, 20, 30]
        for (let pass = 0; pass < 2; pass++) {
            const bytes = edit.serialize()
            expect(paint(bytes)).toEqual(want)
            for (const [a, b] of [[bytes, peer], [peer, bytes]] as const) {
                const ink = paint(merge_scene(base, a, b, false, [])!)
                expect(ink.filter(x => x !== 40)).toEqual(want)
                expect(ink).toHaveLength(4)
            }
            edit.normalizeLayout()
        }
    }
})

test('the tablet defers old books and rotates verified history, then returns both after an offline request', async () => {
    const root = mkdtempSync(join(tmpdir(), 'weft-window-')), live = join(root, 'tablet')
    const db = join(root, 'relay.db'), config = join(root, 'profile'), ledger = join(root, 'ledger')
    let cloud = startCloud({ port: 0, testLocal: true, db })
    const { port } = cloud, { key } = cloud.store.mintApiKey('user', 'script')
    const library = await Library.create('http://127.0.0.1:' + port, async () => key, new MemoryStorage())
    const profile = library.tabletProfile(cloud.store.mintDeviceToken('user', 'tablet'))
    const page = crypto.randomUUID(), ink = await Bun.file('fixtures/ferrari-bridge-real-page.rm').bytes()
    const add = (days: number) => {
        const id = crypto.randomUUID()
        mkdirSync(join(live, id), { recursive: true })
        writeFileSync(join(live, id, page + '.rm'), ink)
        writeFileSync(join(live, id + '.content'), JSON.stringify({ fileType: 'notebook', formatVersion: 2,
            cPages: { uuids: [], pages: [{ id: page, idx: { value: 'aa', timestamp: '0:1' } }] } }))
        writeFileSync(join(live, id + '.metadata'), JSON.stringify({ type: 'DocumentType', visibleName: id,
            parent: '', lastOpened: String(Date.now() - days * 86_400_000) }))
        return id
    }
    const boot = (folder = live) => Bun.spawn([process.env.WEFT_RMSYNCD ?? 'device/target/release/rmsyncd',
        '--no-dbus', '--port', '0', '--xochitl-dir', folder, '--cloud-config', config])
    let child: ReturnType<typeof boot> | undefined
    const stop = async () => { child?.kill(); await child?.exited; child = undefined }
    const entry = (id: string) => library.list().find(x => x.document === id)
    const until = async (ready: () => boolean) => {
        for (let i = 0; i < 180 && child?.exitCode === null; i++) {
            await library.refresh()
            if (ready()) return
            await Bun.sleep(200)
        }
        throw Error('Tablet sync stalled')
    }
    const deployment = crypto.randomUUID()
    const env = { HOST: '127.0.0.1', WEFT_PASSWORD: '', CLERK_SECRET_KEY: 'sk_test_only', WEFT_DELETION_DEPLOYMENT: deployment,
        WEFT_DELETION_LEDGER_PATH: ledger, WEFT_DELETION_MIN_GENERATION: '0', WEFT_FREE_SYNC_WINDOW_ACCOUNTS: 'user',
        WEFT_SYNC_WINDOW_RESTORE: '' }
    const before = Object.keys(env).map(k => [k, process.env[k]] as const)
    try {
        writeFileSync(config, JSON.stringify(profile), { mode: 0o600 })
        const prior = add(51), trash = add(52)
        child = boot()
        await until(() => !!entry(prior) && !!entry(trash))
        await stop()
        const original = await library.open(prior)
        // A backup taken at first visibility includes the tablet writer, too.
        expect(cloud.store.encrypted.sequence('user', original.library)).toBe(2)
        original.book.close()
        const pinned = await library.verifiedKeyFile()
        cloud.store['db'].run('INSERT INTO config VALUES (?,?)', [RESTORE_LEDGER_KEY, deployment])
        provisionLedger(ledger, deployment)
        env.WEFT_SYNC_WINDOW_RESTORE = restoreWithLedger({ archive: cloud.store.backup(join(root, 'snapshots')),
            ledger, deployment, minimumGeneration: 0, finalDir: join(root, 'restore') })
        cloud.stop()
        cloud.store.close()
        Object.assign(process.env, env)
        cloud = startCloud({ port, db })
        const old = add(51), current = add(0)
        child = boot()
        await until(() => !!entry(current) && [old, prior, trash].every(id => entry(id)?.availability === 'tablet'))
        const meta = join(live, trash + '.metadata')
        writeFileSync(meta, JSON.stringify({ ...await Bun.file(meta).json(), parent: 'trash' }))
        await until(() => !!entry(trash)?.trashed)
        await stop()
        // A second client can change the directory between pull and availability.
        const disk = new MemoryStorage(), read = disk.getPair.bind(disk)
        const url = 'http://127.0.0.1:' + port
        const peer = await Library.recover(pinned, url, async () => key, disk)
        await expect(peer.verifyPins()).rejects.toBeInstanceOf(TabletRequired)
        expect(await peer.verifyPins({ deferUnavailable: true })).toBe(2)
        await expect(peer.verifiedKeyFile()).rejects.toBeInstanceOf(TabletRequired)
        await expect(peer.prepareRotation(() => { throw Error('Premature enrollment') })).rejects.toBeInstanceOf(TabletRequired)
        expect(peer.keyFile).toBe(pinned)
        const missing = JSON.parse(pinned)
        missing.pins.find(([id]: string[]) => id === original.library)[1] = ['0'.repeat(64)]
        const stale = await Library.recover(JSON.stringify(missing), url, async () => key, new MemoryStorage())
        expect(await stale.verifyPins({ deferUnavailable: true })).toBe(2)
        disk.getPair = async (path, guard) => {
            if (path.startsWith('availability/')) {
                disk.getPair = read
                await library.updateItem(current, entry(current)!.listingRevision, { name: 'Updated' })
            }
            return read(path, guard)
        }
        expect(await peer.refresh()).toBe(true)
        expect(peer.list().find(x => x.document === current)?.metadata.visibleName).toBe('Updated')
        expect(peer.list().find(x => x.document === old)?.availability).toBe('tablet')
        const anchor = entry(old)!.listingRevision
        expect(cloud.store.encrypted.read('user', original.library, original.tip)).toBeNull()
        expect(cloud.store.encrypted.markers('user')).toHaveLength(2)
        expect([...cloud.store.encrypted.export('user', cloud.store.recovery)].some(x => x.id === anchor)).toBe(false)
        const sibling = await library.open(current)
        sibling.book.close()
        for (const id of [old, prior, trash]) {
            await library.requestSync(id)
            expect(entry(id)?.availability).toBe('requested')
            await expect(id === trash ? library.previewTrash(id) : library.open(id)).rejects.toBeInstanceOf(TabletRequired)
        }
        // An empty replacement can recover the archives, including Trash, without installing a deleted notebook.
        cloud.store.revokeDeviceToken('user', cloud.store.deviceId(profile.sync.token)!)
        const pair = async () => cloud.store.mintDeviceToken('user', 'tablet')
        const fresh = join(root, 'replacement')
        mkdirSync(fresh)
        const replacement = await peer.pairTablet(pair)
        // Only the original pair had verified history. A later registration can still be tablet-only.
        expect(replacement.directory.pins).toEqual(JSON.parse(pinned).pins)
        const backup = await libraryBackup(new File([JSON.stringify(replacement)], 'tablet.json'), url)
        const tar = join(root, 'export.tar')
        writeFileSync(tar, await new Response(streamNotebookExport(cloud.store, 'user', () => {})).bytes())
        await withBridge(url, '', backup, async bridge => {
            const out = await bridge('--recover-hosted-export', tar)
            expect((await Bun.file(join(out, 'coverage.json')).json()).reportedTabletOnly).toEqual([old])
            for (const id of [prior, trash, current]) {
                expect(await Bun.file(join(out, 'files', id, page + '.rm')).bytes()).toEqual(ink)
            }
        })
        writeFileSync(config, JSON.stringify(replacement))
        child = boot(fresh)
        await until(() => !entry(prior)?.availability && !entry(trash)?.availability)
        const preview = await library.previewTrash(trash)
        expect(await preview.book.read(preview.tip, page + '/ink')).toEqual(ink)
        preview.book.close()
        expect(await Bun.file(join(fresh, trash + '.metadata')).exists()).toBe(false)
        await peer.refresh()
        await stale.refresh()
        expect(await peer.verifyPins()).toBe(0)
        await expect(stale.verifyPins({ deferUnavailable: true })).rejects.toThrow('Incomplete notebook history')
        await expect(stale.open(prior)).rejects.toThrow('Incomplete notebook history')
        peer.close()
        stale.close()
        expect(entry(old)?.availability).toBe('requested')
        expect(await Bun.file(join(fresh, prior, page + '.rm')).bytes()).toEqual(ink)
        await stop()
        writeFileSync(config, JSON.stringify(await library.reconnectTablet(JSON.stringify(profile), pair)))
        child = boot()
        await until(() => [old, prior].every(id => !entry(id)?.availability))
        expect(library.list()).toHaveLength(4)
        expect((await library.prepareRotation()).submitted).toBe(false)
        for (const id of [old, prior]) {
            const { book, tip, library: scope } = await library.open(id)
            expect(tip).toBe(id === old ? anchor : original.tip)
            if (id === prior) expect(scope).toBe(original.library)
            expect(await book.read(tip, page + '/ink')).toEqual(ink)
            book.close()
        }
    } finally {
        await stop()
        library.close()
        cloud.stop()
        cloud.store.close()
        for (const [key, value] of before) {
            if (value === undefined) delete process.env[key]
            else process.env[key] = value
        }
        rmSync(root, { recursive: true, force: true })
    }
}, 90_000)

test('tablet discovery registers the other notebook while a first page waits for its photo', async () => {
    const root = mkdtempSync(join(tmpdir(), 'weft-discover-')), live = join(root, 'tablet')
    const cloud = startCloud({ port: 0, testLocal: true })
    const { key } = cloud.store.mintApiKey('user', 'script')
    const library = await Library.create('http://127.0.0.1:' + cloud.port, async () => key, new MemoryStorage())
    const profile = library.tabletProfile(cloud.store.mintDeviceToken('user', 'test'))
    const config = join(root, 'profile'), page = crypto.randomUUID()
    const waiting = crypto.randomUUID(), other = crypto.randomUUID(), assetUuid = crypto.randomUUID()
    const filename = assetUuid + '.png', image = await Bun.file('fixtures/test-photo.png').bytes()
    const add = (id: string, doc: RmDocument) => {
        mkdirSync(join(live, id, page), { recursive: true })
        writeFileSync(join(live, id, page + '.rm'), doc.serialize())
        writeFileSync(join(live, id + '.content'), JSON.stringify({ fileType: 'notebook', formatVersion: 2,
            cPages: { uuids: [], pages: [{ id: page, idx: { value: 'aa', timestamp: '0:1' } }] } }))
        writeFileSync(join(live, id + '.metadata'), JSON.stringify({ type: 'DocumentType', visibleName: id, parent: '' }))
    }
    const doc = RmDocument.empty(page)
    applyOps(doc, { shapes: [] }, [{ type: 'insert-image', assetUuid, filename,
        vertices: [0, 0, 0, 0, 80, 0, 1, 0, 80, 60, 1, 1, 0, 60, 0, 1] }], { authorUuid: page })
    add(waiting, doc)
    writeFileSync(config, JSON.stringify(profile), { mode: 0o600 })
    const child = Bun.spawn([process.env.WEFT_RMSYNCD ?? 'device/target/release/rmsyncd',
        '--no-dbus', '--port', '0', '--xochitl-dir', live, '--cloud-config', config])
    const listed = (id: string) => library.list().some(item => item.document === id)
    const until = async (ready: () => boolean) => {
        for (let i = 0; i < 150 && child.exitCode === null; i++) {
            await library.refresh()
            if (ready()) return
            await Bun.sleep(100)
        }
        throw Error('Tablet discovery stalled')
    }
    try {
        const history = 'history-' + profile.directory.library + '-' + profile.sync.replica
        const journal = join(root, history)
        const recorded = () => readdirSync(journal).find(scope => /^[a-f0-9]{32}$/.test(scope) &&
            readdirSync(join(journal, scope)).some(file => file.startsWith('0000000000000001.')))
        await until(() => readdirSync(root).includes(history) && !!recorded())
        const waitingScope = recorded()!
        add(other, RmDocument.empty(page))
        await until(() => listed(other))
        expect(listed(waiting)).toBe(false)
        expect(cloud.store.encrypted.since('user', waitingScope, [])).toEqual([])
        writeFileSync(join(live, waiting, page, filename), image)
        await until(() => listed(waiting))
        const { book, tip } = await library.open(waiting)
        const first = [...book.trace()][0]!.revision
        expect(first).not.toBe(tip)
        expect(await book.read(first, page + '/ink')).toEqual(doc.serialize())
        expect(await book.read(tip, page + '/ink')).toEqual(doc.serialize())
        expect(await book.read(tip, page + '/' + filename)).toEqual(image)
        book.close()
    } finally {
        child.kill()
        await child.exited
        library.close()
        cloud.stop()
        cloud.store.close()
        rmSync(root, { recursive: true, force: true })
    }
}, 45_000)

test('a refused multipart photo costs nothing and retries after a tablet restart', async () => {
    const root = mkdtempSync(join(tmpdir(), 'weft-parts-')), live = join(root, 'tablet'), config = join(root, 'profile')
    const cloud = startCloud({ port: 0, testLocal: true })
    let refused = false
    const proxy = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
        const response = await cloud.fetch(request)
        if (response.status === 507) refused = true
        return response
    } })
    const { key } = cloud.store.mintApiKey('user', 'script')
    const library = await Library.create('http://127.0.0.1:' + proxy.port, async () => key, new MemoryStorage())
    const profile = library.tabletProfile(cloud.store.mintDeviceToken('user', 'tablet'))
    const boot = () => Bun.spawn([process.env.WEFT_RMSYNCD ?? 'device/target/release/rmsyncd',
        '--no-dbus', '--port', '0', '--xochitl-dir', live, '--cloud-config', config])
    let child: ReturnType<typeof boot> | undefined
    const stop = async () => { child?.kill(); await child?.exited; child = undefined }
    const until = async (ready: () => boolean) => {
        for (let i = 0; i < 450 && child?.exitCode === null; i++) {
            if (ready()) return
            await Bun.sleep(100)
        }
        throw Error('Tablet sync stalled')
    }
    try {
        const doc = crypto.randomUUID(), path = join(live, doc), page = crypto.randomUUID()
        mkdirSync(join(path, page), { recursive: true })
        writeFileSync(config, JSON.stringify(profile), { mode: 0o600 })
        writeFileSync(path + '.metadata', JSON.stringify({ type: 'DocumentType', parent: '', visibleName: 'Notes' }))
        writeFileSync(path + '.content', JSON.stringify({ fileType: 'pdf', pages: [page] }))
        writeFileSync(path + '.pdf', '%PDF-1.7\n%%EOF')
        const log = cloud.store.encrypted, usage = () => cloud.store.usageTotal('user')
        const initial = usage()
        child = boot()
        await until(() => usage() > initial)
        await stop()
        await library.refresh()
        const first = await library.open(doc)
        first.book.close()
        const before = usage(), count = log.sequence('user', first.library)

        // The first 16 MiB packet fits, but its successor does not.
        const assetUuid = crypto.randomUUID(), filename = assetUuid + '.jpg'
        const sheet = RmDocument.empty(page)
        applyOps(sheet, { shapes: [] }, [{ type: 'insert-image', assetUuid, filename,
            vertices: [0, 0, 0, 0, 80, 0, 1, 0, 80, 60, 1, 1, 0, 60, 0, 1] }], { authorUuid: page })
        const photo = new Uint8Array(20 << 20)
        for (let i = 0; i < photo.length; i += 65536) crypto.getRandomValues(photo.subarray(i, i + 65536))
        photo.set([0xff, 0xd8, 0xff])
        photo.set([0xff, 0xd9], photo.length - 2)
        writeFileSync(join(path, page, filename), photo)
        writeFileSync(join(path, page + '.rm'), sheet.serialize())
        cloud.store.setUserQuota('user', before + (18 << 20))
        child = boot()
        await until(() => refused)
        await stop()
        expect(usage()).toBe(before)
        expect(log.sequence('user', first.library)).toBe(count)
        expect((await library.prepareRotation()).submitted).toBe(false)

        cloud.store.setUserQuota('user', null)
        child = boot()
        await until(() => log.head('user', first.library) !== first.tip)
        await stop()
        const fresh = await library.open(doc)
        expect(await fresh.book.read(fresh.tip, page + '/' + filename)).toEqual(photo)
        expect(await fresh.book.read(fresh.tip, page + '/ink')).toEqual(sheet.serialize())
        fresh.book.close()
    } finally {
        await stop()
        library.close()
        proxy.stop(true)
        cloud.stop()
        cloud.store.close()
        rmSync(root, { recursive: true, force: true })
    }
}, 120_000)

test('page reads gate staged and automatic merges, receipt failures retry', async () => {
    const cloud = startCloud({ port: 0, testLocal: true })
    const { key } = cloud.store.mintApiKey('user', 'script')
    const profile = newNotebookKey('http://127.0.0.1:' + cloud.port)
    const live = profile.library, page = crypto.randomUUID()
    const book = await Notebook.open(profile, async () => key, new MemoryStorage())
    try {
        const root = await book.stage(live, 'new', blankNotebook(crypto.randomUUID(), 'Ink', '', page))
        await book.publish(root)
        const { doc } = await book.page(root, page)
        const before = doc.serialize(), changes = new Changes()
        draw(doc, 10)
        changes.put(page + '/ink', before, doc.serialize())
        const source = await book.stage(draft, root, changes, Action.Replica)
        await book.publish(source)
        const staged = (await book.stageMerge(live, root, source))!
        const read = book.read.bind(book)
        book.read = async () => { throw Error('Missing local revision') }
        await expect(book.publish(staged)).rejects.toThrow('Missing local revision')
        await expect(book.sync(live)).rejects.toThrow('Missing local revision')
        book.read = read
        expect(book.head(live)).toBe(root)

        // A receipt failure cannot retroactively turn a published merge into a held draft.
        const pull = book.pull.bind(book)
        let calls = 0
        book.pull = async (...args) => {
            if (++calls === 2) throw 'Overlapping edits'
            return pull(...args)
        }
        await expect(book.sync(live)).rejects.toBe('Overlapping edits')
        expect(await book.sync(live)).toEqual([])
        expect(book.mergeBase(source)).toBe(source)
        expect(await book.read(book.head(live)!, page + '/ink')).toEqual(doc.serialize())
    } finally { book.close(); cloud.stop() }
})

test('offline photo erases use each insert revision when a peer adds ink', async () => {
    const cloud = startCloud({ port: 0, testLocal: true })
    const { key } = cloud.store.mintApiKey('user', 'script')
    const image = await Bun.file('fixtures/test-photo.png').bytes()
    try {
        for (const peerFirst of [false, true]) for (const scenario of ['keep second', 'erase separately', 'erase together']) {
            const profile = newNotebookKey('http://127.0.0.1:' + cloud.port)
            const page = crypto.randomUUID()
            const open = () => Notebook.open(profile, async () => key, new MemoryStorage())
            const a = await open(), b = await open()
            try {
                const root = await a.stage(profile.library, 'new', blankNotebook(crypto.randomUUID(), 'Photos', '', page))
                await a.publish(root)
                await b.pull()
                const journal = await a.editorPage(page)
                const session = new OfflineSession(journal, () => {})
                const insert = async () => {
                    const assetUuid = crypto.randomUUID()
                    await session.insertJournalImage({ type: 'insert-image', assetUuid, filename: assetUuid + '.png',
                        vertices: [0, 0, 0, 0, 80, 0, 1, 0, 80, 60, 1, 1, 0, 60, 0, 1] }, image)
                    const id = session.document.appendFrontier(session.document.defaultLayerId()!)
                    return { ref: { authorUuid: journal.authorUuid, clock: id.part2 }, filename: assetUuid + '.png' }
                }
                const first = await insert()
                if (scenario !== 'erase together') await session.apply([{ type: 'remove-ink', items: [first.ref] }])
                const second = await insert()
                if (scenario !== 'keep second') await session.apply([{
                    type: 'remove-ink', items: scenario === 'erase together' ? [first.ref, second.ref] : [second.ref],
                }])
                const pen = (x: number) => ({ type: 'paste-ink' as const, source: draw(RmDocument.empty(page), x).line! })
                await session.apply([pen(10)])
                await session.disposeAndDrainLocalWrites()
                await b.saveOps(root, page, [pen(20)])
                for (const book of peerFirst ? [b, a] : [a, b]) expect(await book.syncEditor()).toEqual([])
                const reader = await open()
                try {
                    await reader.pull()
                    const head = reader.head(profile.library)!
                    const { doc } = await reader.page(head, page)
                    const items = [...doc.tree().walk()].map(([, item]) => item)
                    expect(items.flatMap(item => item.kind === 'line' ? [item.points[0]!.x] : []).sort()).toEqual([10, 20])
                    expect(items.flatMap(item => item.kind === 'image' ? [item.filename] : []))
                        .toEqual(scenario === 'keep second' ? [second.filename] : [])
                    for (const photo of [first, second]) expect(await reader.read(head, page + '/' + photo.filename)).toEqual(image)
                } finally { reader.close() }
            } finally { a.close(); b.close() }
        }
    } finally { cloud.stop(); cloud.store.close() }
})

test('a page waits for its image without losing the earlier save', async () => {
    const cloud = startCloud({ port: 0, testLocal: true })
    const { key } = cloud.store.mintApiKey('user', 'script')
    const profile = newNotebookKey('http://127.0.0.1:' + cloud.port)
    const book = await Notebook.open(profile, async () => key, new MemoryStorage())
    const page = crypto.randomUUID(), photo = crypto.randomUUID(), file = photo + '.png'
    try {
        const root = await book.stage(profile.library, 'new', blankNotebook(crypto.randomUUID(), 'Photos', '', page))
        await book.publish(root)
        const { doc } = await book.page(root, page)
        const before = doc.serialize()
        applyOps(doc, { shapes: [] }, [{ type: 'insert-image', assetUuid: photo, filename: file,
            vertices: [0, 0, 0, 0, 80, 0, 1, 0, 80, 60, 1, 1, 0, 60, 0, 1] }], { authorUuid: page })
        const ink = new Changes()
        ink.put(page + '/ink', before, doc.serialize())
        const waiting = await book.stage(draft, root, ink, Action.Replica)
        await book.publish(waiting)
        expect(await book.sync(profile.library)).toEqual([waiting])
        expect(book.head(profile.library)).toBe(root)
        const image = await Bun.file('fixtures/test-photo.png').bytes()
        const upload = new Changes()
        upload.put(page + '/' + file, undefined, image)
        await book.publish(await book.stage(draft, waiting, upload))
        expect(await book.sync(profile.library)).toEqual([])
        const head = book.head(profile.library)!
        expect(await book.read(head, page + '/' + file)).toEqual(image)
        expect(await book.read(waiting, page + '/ink')).toEqual(doc.serialize())
        await expect(book.stageRestore(profile.library, head, waiting, page)).rejects.toBe('Missing page image')
    } finally { book.close(); cloud.stop() }
})

test('two observed pages keep missing ink and apply explicit erases once', async () => {
    const page = RmDocument.empty(crypto.randomUUID())
    const stroke = draw(page, 10)
    const base = page.serialize()
    const copy = RmDocument.parse(base)
    draw(page, 20)
    copy.tombstone(stroke.itemId)
    draw(copy, 30)
    const a = page.serialize(), b = copy.serialize()
    const appended = RmDocument.parse(a)
    draw(appended, 40)
    const cloud = startCloud({ port: 0, testLocal: true })
    const { key } = cloud.store.mintApiKey('user', 'script')
    const file = crypto.randomUUID() + '/ink'
    try {
        for (const [local, incoming] of [[a, b], [b, a], [a, appended.serialize()]] as const) {
            const credential = newNotebookKey('http://127.0.0.1:' + cloud.port)
            const main = credential.library
            const book = await Notebook.open(credential, async () => key, new MemoryStorage())
            const save = async (branch: string, parent: string, data: Uint8Array, kind = Action.Edit) => {
                const changes = new Changes()
                changes.put(file, parent === 'new' ? undefined : base, data)
                const id = await book.stage(branch, parent, changes, kind)
                await book.publish(id)
                return id
            }
            const root = await save(main, 'new', base)
            await save(main, root, local)
            await save(draft, root, incoming, Action.Mirror)
            expect(await book.sync(main)).toEqual([])
            const head = book.head(main)!
            const visible = [...RmDocument.parse((await book.read(head, file))!).tree().walk()]
            expect(visible.flatMap(([, item]) => item.kind === 'line' ? [item.points[0]!.x] : []).sort())
                .toEqual(incoming === b || local === b ? [20, 30] : [10, 20, 40])
            expect(await book.sync(main)).toEqual([])
            expect(book.head(main)).toBe(head)
            book.close()
        }
    } finally { cloud.stop() }
})

test('a browser edit between an erase and a stale mirror save cannot revive erased ink', async () => {
    const cloud = startCloud({ port: 0, testLocal: true })
    const { key } = cloud.store.mintApiKey('user', 'script')
    const doc = RmDocument.empty(crypto.randomUUID())
    const mark = draw(doc, 10)
    const base = doc.serialize(), file = crypto.randomUUID() + '/ink'
    const edits = [20, 30, 40].map(x => {
        const page = RmDocument.parse(base)
        if (x === 20) page.tombstone(mark.itemId)
        if (x === 30) editPageText(page, page, 'heading', crypto.randomUUID())
        draw(page, x)
        return page.serialize()
    })
    try {
        for (const order of ['012', '021', '102', '120', '201', '210']) {
            const credential = newNotebookKey('http://127.0.0.1:' + cloud.port)
            const main = credential.library
            const book = await Notebook.open(credential, async () => key, new MemoryStorage())
            try {
                const seed = new Changes()
                seed.put(file, undefined, base)
                const root = await book.stage(main, 'new', seed)
                await book.publish(root)
                for (const i of order) {
                    const changes = new Changes()
                    // The mirror may have adopted the erase before the old page arrives.
                    const parent = i === '2' && order === '012' ? book.head(main)! : root
                    changes.put(file, await book.read(parent, file), edits[+i]!)
                    const id = await book.stage(('0' + (+i + 2)).repeat(16), parent, changes, i === '2' ? Action.Mirror : Action.Replica)
                    await book.publish(id)
                    expect(await book.sync(main)).toEqual([])
                }
                const result = RmDocument.parse((await book.read(book.head(main)!, file))!)
                expect(pageText(result)).toBe('heading')
                expect([...result.tree().walk()].flatMap(([, item]) => item.kind === 'line' ? [item.points[0]!.x] : []).sort()).toEqual([20, 30, 40])
            } finally { book.close() }
        }
    } finally { cloud.stop() }
})

test('an erased layer keeps concurrent ink and honours the stroke erased with it', () => {
    const original = RmDocument.empty(crypto.randomUUID())
    const first = draw(original, 10)
    const base = original.serialize()
    const deleted = RmDocument.parse(base)
    deleted.tombstone(first.itemId)
    const link = deleted.blocks.find(b => b.type === 'sceneGroupItem')!
    link.deletedLength = 1
    link.nodeId = null
    draw(original, 20)
    const ink = original.serialize(), erase = deleted.serialize()
    const undo = RmDocument.parse(base)
    undo.blocks.pop()
    const shorter = undo.serialize()
    for (const [a, b] of [[ink, shorter], [shorter, ink]] as const) {
        const merged = RmDocument.parse(merge_scene(base, a, b, false, [])!)
        expect(merged.findLineItem(first.itemId)?.deletedLength).toBe(1)
        expect(merged.blocks.filter(b => b.type === 'sceneLineItem' && b.line)).toHaveLength(1)
    }
    for (const [draft, head] of [[ink, erase], [erase, ink]] as const) {
        const merged = merge_scene(base, draft, head, false, [])!
        const doc = RmDocument.parse(merged)
        expect([...doc.tree().walk()].flatMap(([, item]) => item.kind === 'line' ? [item.points[0]!.x] : [])).toEqual([20])
    }
    deleted.findLineItem(first.itemId)!.deletedLength = 2
    expect(merge_scene(base, deleted.serialize(), ink, false, [])).toBeUndefined()
})

test('a cloned tablet keeps its own stroke identity until adoption, including across restart', async () => {
    const cloud = startCloud({ port: 0, testLocal: true })
    const { key } = cloud.store.mintApiKey('user', 'script')
    try {
        for (const schedule of ['undo', 'move', 'offline', 'ambiguous', 'clone', 'dropped', 'erased']) {
            const reverse = schedule === 'undo', offline = schedule === 'offline' || schedule === 'ambiguous'
            const profile = newNotebookKey('http://127.0.0.1:' + cloud.port)
            const main = profile.library
            const open = () => Notebook.open(profile, async () => key, new MemoryStorage())
            let book = await open()
            const file = crypto.randomUUID() + '/ink', author = crypto.randomUUID()
            const save = async (writer: string, parent: string, doc: RmDocument, kind = Action.Edit, defer = false) => {
                const changes = new Changes()
                changes.put(file, parent === 'new' ? undefined : await book.read(parent, file), doc.serialize())
                const id = await book.stage(writer, parent, changes, kind)
                await book.publish(id)
                if (!defer) expect(await book.sync(main)).toEqual([])
                return id
            }
            const lines = async () => RmDocument.parse((await book.read(book.head(main)!, file))!).blocks
                .filter(b => b.type === 'sceneLineItem').filter(b => b.line)
            try {
                const first = RmDocument.empty(author)
                draw(first, 0, author)
                const second = RmDocument.parse(first.serialize())
                const root = await save(main, 'new', first)
                const peer = '03'.repeat(16), a = reverse ? peer : draft, b = reverse ? draft : peer
                const original = draw(first, 10, author), clone = draw(second, 20, author)
                expect(clone.itemId).toEqual(original.itemId)
                const left = await save(a, root, first, Action.Replica)
                const right = await save(b, root, second, Action.Replica, offline)
                if (offline) {
                    second.tombstone(clone.itemId)
                    if (schedule === 'ambiguous') second.findLineItem(clone.itemId)!.leftId = crdtId(0, 0)
                    draw(second, 30, author)
                    const last = await save(b, right, second, Action.Edit, true)
                    book.close()
                    book = await open()
                    const valid = schedule === 'offline'
                    expect(await book.sync(main)).toEqual(valid ? [] : [last])
                    expect((await lines()).map(b => b.line!.points[0]!.x)).toEqual(valid ? [0, 10, 30] : [0, 10])
                    expect(await book.read(last, file)).toEqual(second.serialize())
                    if (valid) {
                        await save(main, book.head(main)!, first)
                        const stale = RmDocument.parse((await book.read(right, file))!)
                        const copy = await save('04'.repeat(16), root, stale, Action.Replica, true)
                        expect(await book.sync(main)).toEqual([copy])
                    }
                    continue
                }
                const merged = book.head(main)
                book.close()
                book = await open()
                expect(await book.sync(main)).toEqual([])
                expect(book.head(main)).toBe(merged)
                expect(await book.read(right, file)).toEqual(second.serialize())
                const both = await lines()
                expect(both.map(b => b.line!.points[0]!.x)).toEqual([0, 10, 20])
                const alias = both[2]!.itemId
                expect(alias.part1).not.toBe(original.itemId.part1)
                expect(alias.part2).toBe(original.itemId.part2)
                if (schedule === 'erased') {
                    // Another save removed the aliased pen and its author table.
                    await save(main, merged!, first)
                    const late = await save('04'.repeat(16), root, second, Action.Replica, true)
                    expect(await book.sync(main)).toEqual([late])
                    expect((await lines()).map(b => b.itemId)).toEqual(both.slice(0, 2).map(b => b.itemId))
                    continue
                }
                if (schedule === 'dropped') {
                    // Native Undo can omit the record, leaving only the aliased pen.
                    const live = RmDocument.parse((await book.read(merged!, file))!)
                    live.blocks.splice(live.blocks.indexOf(live.findLineItem(original.itemId)!), 1)
                    await save(main, merged!, live)
                    await save('04'.repeat(16), root, second, Action.Replica)
                    expect((await lines()).map(b => b.itemId)).toEqual([both[0]!.itemId, alias])
                    second.blocks.pop()
                    await save(b, right, second)
                    expect((await lines()).map(b => b.itemId)).toEqual([both[0]!.itemId])
                    continue
                }
                if (schedule === 'clone') {
                    const copy = RmDocument.parse(second.serialize()), writer = '04'.repeat(16)
                    const other = await save(writer, root, copy, Action.Replica)
                    expect((await lines()).map(b => b.itemId)).toEqual(both.map(b => b.itemId))
                    copy.tombstone(clone.itemId)
                    await save(writer, other, copy)
                    draw(second, 30, author)
                    await save(b, right, second)
                    expect((await lines()).map(b => b.line!.points[0]!.x)).toEqual([0, 10, 30])
                    continue
                }
                first.blocks.pop()
                second.tombstone(clone.itemId)
                draw(second, 30, author).line!.moveId = clone.itemId
                const undo = () => save(a, left, first)
                const move = () => save(b, right, second)
                await (reverse ? undo : move)()
                expect((await lines()).map(b => b.line!.points[0]!.x)).toEqual(reverse ? [0, 20] : [0, 10, 30])
                await (reverse ? move : undo)()
                const after = await lines()
                expect(after.map(b => b.line!.points[0]!.x)).toEqual([0, 30])
                expect(after[1]!.leftId).toEqual(alias)
                expect(after[1]!.line!.moveId).toEqual(alias)
            } finally { book.close() }
        }
    } finally { cloud.stop() }
})

test('a tablet undo removes its own stroke after a concurrent browser save', async () => {
    const cloud = startCloud({ port: 0, testLocal: true })
    const credential = newNotebookKey('http://127.0.0.1:' + cloud.port)
    const main = credential.library
    const { key } = cloud.store.mintApiKey('user', 'script')
    const book = await Notebook.open(credential, async () => key, new MemoryStorage())
    const page = crypto.randomUUID(), file = page + '/ink'
    const save = async (branch: string, parent: string, doc: RmDocument, action = Action.Edit, source = '') => {
        const change = new Changes()
        change.put(file, parent === 'new' ? undefined : await book.read(parent, file), doc.serialize())
        const id = await book.stage(branch, parent, change, action, source)
        await book.publish(id)
        return id
    }
    const read = async (id: string) => RmDocument.parse((await book.read(id, file))!)
    const positions = (doc: RmDocument) => doc.blocks.flatMap(b =>
        b.type === 'sceneLineItem' && b.line ? [b.line.points[0]!.x] : [])
    try {
        const blank = RmDocument.empty(crypto.randomUUID())
        const root = await save(main, 'new', blank)
        const web = await read(root), tablet = await read(root)
        expect(draw(web, 10).itemId).toEqual(draw(tablet, 20).itemId)
        const first = await save(draft, root, tablet, Action.Replica)
        const current = await save(main, root, web)
        const otherClient = await Notebook.open(credential, async () => key, new MemoryStorage())
        try {
            await otherClient.pull()
            expect(await Promise.all([book.sync(main), otherClient.sync(main)])).toEqual([[], []])
            expect(otherClient.head(main)).toBe(book.head(main))
        } finally {
            otherClient.close()
        }
        const both = book.head(main)!
        expect(book.versions(both, page)).toEqual([both, current, root])
        expect(positions(await read(both))).toEqual([10, 20])
        const peerBranch = '03'.repeat(16)
        const peerFork = await book.stage(peerBranch, both, new Changes(), Action.Fork)
        await book.publish(peerFork)
        // Native Undo can physically remove a block, without writing a tombstone.
        const undo = await save(draft, first, blank)
        const readFile = book.read.bind(book)
        let parallel: Promise<string[]> | undefined
        book.read = async (id, key) => {
            book.read = readFile
            parallel = book.sync(main)
            await parallel
            return readFile(id, key)
        }
        expect(await book.sync(main)).toEqual([])
        expect(await parallel).toEqual([])
        const joined = book.head(main)!
        expect(positions(await read(joined))).toEqual([10])
        expect(positions(await read(first))).toEqual([20])
        expect(await book.stageMerge(main, joined, undo)).toBeUndefined()
        // The same removal arrived explicitly from a third peer. The resulting
        // file already matches, but the new branch still needs a merge receipt.
        const peer = await read(both)
        const ink = peer.blocks.find(b => b.type === 'sceneLineItem' && b.line?.points[0]?.x === 20)
        if (ink?.type !== 'sceneLineItem') throw Error('Missing tablet line')
        peer.tombstone(ink.itemId)
        const peerTip = await save(peerBranch, peerFork, peer)
        const other = await read(joined)
        draw(other, 40)
        const newer = await save(main, joined, other)
        const duplicate = (await book.stageMerge(main, newer, peerTip))!
        await book.publish(duplicate)
        expect(await book.read(duplicate, file)).toEqual(await book.read(newer, file))
        const detour = await save(draft, undo, web)
        const back = await save(draft, detour, tablet, Action.Restore, first)
        await expect(book.stageMerge(main, duplicate, back)).rejects.toBe('Overlapping edits')
        await expect(book.stageRestore(main, duplicate, detour, page)).rejects.toBe('Revision does not follow this history')
        await expect(book.stageRestore(main, duplicate, peerTip, page)).rejects.toBe('Revision does not follow this history')
        const restored = await book.stageRestore(main, duplicate, root, page)
        await book.publish(restored)
        expect(await book.read(restored, file)).toEqual(await book.read(root, file))
        expect(book.versions(restored, page)[0]).toBe(restored)
        draw(tablet, 30)
        const late = await save(draft, back, tablet)
        await expect(book.stageMerge(main, restored, late)).rejects.toBe('Draft predates a page restore')
        const bypass = new Changes()
        bypass.resolve(file, blank.serialize(), tablet.serialize())
        await expect(book.stage(main, restored, bypass, Action.Merge, late)).rejects.toBe('Invalid encrypted object')
        const separate = new Changes()
        separate.put('other/ink', undefined, web.serialize())
        await book.publish(await book.stage('04'.repeat(16), restored, separate, Action.Replica))
        expect(await book.sync(main)).toEqual([late])
        const head = book.head(main)!
        expect(await book.read(head, 'other/ink')).toEqual(web.serialize())
        expect(await book.read(head, file)).toEqual(blank.serialize())
        expect(await book.sync(main)).toEqual([late])
        expect(book.head(main)).toBe(head)
        expect(await book.pending()).toEqual([])

        // A remote editor can still have the old page open after stock
        // sync has installed a restore. Only the extra stroke is new.
        const mirror = '05'.repeat(16)
        const copy = await save(mirror, head, web, Action.Mirror)
        expect(await book.sync(main)).toEqual([late])
        expect(positions(await read(book.head(main)!))).toEqual([])
        const ack = await book.stageAdoption(mirror, copy, book.head(main)!)
        await book.publish(ack)
        draw(web, 50)
        const input = await save(mirror, ack, web)
        expect(await book.sync(main)).toEqual([late])
        expect(positions(await read(input))).toEqual([10, 50])
        expect(positions(await read(book.head(main)!))).toEqual([50])

        const owner = '06'.repeat(16)
        const shared = book.head(main)!
        const independent = await read(root)
        draw(independent, 60)
        const imported = await save(owner, shared, independent, Action.Import)
        await book.sync(main)
        const paired = book.head(main)!
        expect(positions(await read(paired)).sort()).toEqual([50, 60])
        // After the first confirmed adoption an editor can undo normally.
        const installed = await book.stageAdoption(owner, imported, paired)
        await book.publish(installed)
        await save(owner, installed, await read(shared))
        await book.sync(main)
        expect(positions(await read(book.head(main)!))).toEqual([50])

        const meta = { type: 'DocumentType', parent: '', visibleName: 'Notes' }
        const latest = encode(JSON.stringify({ ...meta, version: 3, lastOpened: '9', lastOpenedPage: 2 }))
        const older = encode(JSON.stringify({ ...meta, lastOpened: '8', lastOpenedPage: 0 }))
        const clock = new Changes(), incoming = new Changes()
        clock.put('metadata', undefined, latest)
        incoming.put('metadata', latest, older)
        const pages = encode(JSON.stringify({ fileType: 'notebook', formatVersion: 2, coverPageNumber: -1,
            cPages: { uuids: [], pages: [{ id: page, idx: { value: 'aa', timestamp: '0:1' } }] } }))
        const added = crypto.randomUUID()
        const more = revise_pages(pages, [page, added], crypto.randomUUID(), added)
        const layout = JSON.parse(new TextDecoder().decode(more))
        incoming.put(added + '/ink', undefined, blank.serialize())
        clock.put('content', undefined, pages)
        incoming.put('content', pages, more)
        const firstListing = new Changes()
        firstListing.put('content', undefined, pages)
        firstListing.put(added + '/ink', undefined, blank.serialize())
        const legacy = book.head(main)!
        const hidden = await book.stage('0b'.repeat(16), legacy, firstListing, Action.Fork)
        await book.publish(hidden)
        await expect(book.stageMerge(main, legacy, hidden)).rejects.toBe('Overlapping edits')
        const anchor = await book.stage(main, legacy, clock)
        await book.publish(anchor)
        // A partially written catalogue cannot publish a page without its native file.
        const partial = new Changes()
        partial.put('content', pages, more)
        const incomplete = await book.stage('09'.repeat(16), anchor, partial, Action.Replica)
        await book.publish(incomplete)
        await expect(book.stageMerge(main, anchor, incomplete)).rejects.toBe('Overlapping edits')
        const orphan = new Changes()
        orphan.put(added + '/ink', undefined, blank.serialize())
        const early = await book.stage('0a'.repeat(16), anchor, orphan, Action.Replica)
        await book.publish(early)
        await expect(book.stageMerge(main, anchor, early)).rejects.toBe('Overlapping edits')
        const observed = await book.stage('07'.repeat(16), anchor, incoming, Action.Mirror)
        await book.publish(observed)
        await expect(book.stage(main, anchor, new Changes(), Action.Merge, observed)).rejects.toBe('Overlapping edits')
        await book.sync(main)
        expect(book.mergeBase(observed)).toBe(observed)
        expect(await book.read(observed, 'metadata')).toEqual(older)
        expect(await book.read(book.head(main)!, 'metadata')).toEqual(latest)
        expect(await book.read(book.head(main)!, 'content')).toEqual(more)

        const sharedView = book.head(main)!
        const view = async (writer: string, size: string, action: Action) => {
            const changes = new Changes()
            const bytes = encode(JSON.stringify({ ...layout, sizeInBytes: size }))
            changes.put('content', more, bytes)
            const id = await book.stage(writer, sharedView, changes, action)
            await book.publish(id)
            return bytes
        }
        await view('08'.repeat(16), '1', Action.Mirror)
        const published = await view(main, '2', Action.Edit)
        expect(await book.sync(main)).toEqual([late])
        expect(await book.read(book.head(main)!, 'content')).toEqual(published)
    } finally {
        book.close()
        cloud.stop()
    }
})

async function withBridge(origin: string, script: string, keyFile: string, test: (bridge: (...args: string[]) => Promise<string>) => Promise<void>, journal?: string) {
    const cache = mkdtempSync(join(tmpdir(), 'weft-bridge-'))
    try {
        const file = join(cache, 'key')
        writeFileSync(file, keyFile, { mode: 0o600 })
        const dir = join(cache, 'journal')
        mkdirSync(dir)
        const bridge = async (...args: string[]) => {
            const bin = fileURLToPath(new URL('../target/debug/examples/bridge', import.meta.url))
            const child = Bun.spawn([bin, ...args], { env: {
                WEFT_RELAY: origin, WEFT_KEY_FILE: file, WEFT_API_KEY: script, WEFT_CACHE: journal ?? dir,
            } })
            const output = await new Response(child.stdout).text()
            if (await child.exited) throw Error('Bridge failed')
            return output.trim()
        }
        await test(bridge)
    } finally {
        rmSync(cache, { recursive: true, force: true })
    }
}

test('one local API key keeps saved child pins and checks authorization on every open', async () => {
    const cloud = startCloud({ port: 0, testLocal: true })
    const url = 'http://127.0.0.1:' + cloud.port
    const account = cloud.store.mintApiKey('u', 'local')
    const token = async () => account.key
    const library = await Library.create(url, token, new MemoryStorage())
    try {
        const doc = await library.createItem('notebook', 'Script')
        const file = ' \n' + await library.verifiedKeyFile() + '\n'
        const loaded = await Library.recover(file, url, token, new MemoryStorage())
        const key = loaded.apiKey(account.key)
        loaded.close()
        const saved = await Library.fromApiKey(key, url, new MemoryStorage())
        expect(saved.keyFile).toBe(file)
        saved.close()
        await expect(Library.fromApiKey(key, url.replace('127.0.0.1', 'localhost'), new MemoryStorage())).rejects.toThrow()
        await expect(Library.fromApiKey(key.slice(0, -2), url, new MemoryStorage())).rejects.toThrow()
        await expect(Library.recover(file, url, async () => key, new MemoryStorage())).rejects.toThrow('Use an encrypted API key')
        await expect(Library.recover(file, url, async () => localProof(key), new MemoryStorage())).rejects.toThrow('Use an encrypted API key')
        const local = serveApiKey(url, key)
        const request = () => fetch(local.url + 'api/documents/' + doc, {
            headers: { 'x-api-key': localProof(key) },
        })
        const bridge = () => Bun.spawn([fileURLToPath(new URL('../target/debug/examples/bridge', import.meta.url)), '--library', doc], {
            env: { WEFT_RELAY: url, WEFT_API_KEY_FILE: '-' }, stdin: new Blob([key + '\n']), stdout: 'ignore', stderr: 'ignore',
        }).exited
        try {
            expect((await request()).ok).toBe(true)
            expect(await bridge()).toBe(0)
            cloud.store.revokeApiKey('u', account.id)
            expect((await request()).status).toBe(401)
            expect(await bridge()).not.toBe(0)
            await expect(Library.fromApiKey(key, url, new MemoryStorage())).rejects.toThrow()
        } finally { local.stop() }
    } finally {
        library.close()
        cloud.stop()
    }
})

test('hosted-only export distinguishes a tablet-only book from missing history and verifies partial uploads', async () => {
    const root = mkdtempSync(join(tmpdir(), 'weft-export-'))
    const relay = startCloud({ port: 0, db: join(root, 'relay.sqlite'), testLocal: true })
    const url = 'http://127.0.0.1:' + relay.port
    const { key } = relay.store.mintApiKey('u', 'sdk')
    const lib = await Library.create(url, async () => key, new MemoryStorage())
    try {
        const synced = await lib.createItem('notebook', 'Synced')
        const prior = await lib.verifiedKeyFile()
        const doc = await lib.importPdf('Tablet', '', crypto.randomUUID(), new Blob(['%PDF-test']), 1)
        const required = await lib.verifiedKeyFile()
        const { library, book, keyFile } = await lib.open(doc)
        book.close()
        const alias = await Library.create(url, async () => key, new MemoryStorage())
        await alias.add([keyFile])
        const other = alias.keyFile
        alias.close()
        const rows = [...relay.store.encrypted.export('u')].filter(r => r.library === library)
        const db = relay.store['db'], scope = Buffer.from(library, 'hex'), tar = join(root, 'export.tar')
        const download = async () => writeFileSync(tar, await new Response(streamNotebookExport(relay.store, 'u', () => {})).bytes())
        // A tablet can stop after first deferral, before publishing its directory entry.
        const pending = Buffer.alloc(16, 0xab), anchor = 'cd'.repeat(32)
        db.run(`INSERT INTO sync_window(user_id,library,root,anchor,used,opened,state,prefix)
            VALUES ('u',?,?,?,1,1,'tablet',?)`, [pending, JSON.parse(prior).library, anchor, JSON.stringify([anchor])])
        await download()
        await withBridge(url, '', required, async bridge => {
            await expect(bridge('--recover-export', tar)).rejects.toThrow()
            const partial = await bridge('--recover-hosted-export', tar)
            expect(await Bun.file(join(partial, 'coverage.json')).json()).toMatchObject({ unlisted: 1 })
            expect(await Bun.file(join(partial, 'files', doc + '.pdf')).text()).toBe('%PDF-test')
        })
        // Keep an authenticated directory and reconstruct three first-upload snapshots.
        db.run("DELETE FROM encrypted_revisions WHERE user_id='u' AND library=?", [scope])
        await withBridge(url, '', prior, async bridge => {
            const hosted = () => bridge('--recover-hosted-export', tar)
            await download()
            await expect(hosted()).rejects.toThrow()
            db.run(`INSERT INTO sync_window(user_id,library,root,anchor,used,opened,state,prefix)
                VALUES ('u',?,?,?,1,1,'requested',?)`, [scope, JSON.parse(prior).library, rows.at(-1)!.id, JSON.stringify(rows.map(r => r.id))])
            await download()
            await expect(bridge('--recover-export', tar)).rejects.toThrow()
            const restored = await hosted()
            expect(await Bun.file(join(restored, 'files', synced + '.metadata')).exists()).toBeTrue()
            expect(await Bun.file(join(restored, 'coverage.json')).json()).toMatchObject({ reportedTabletOnly: ['Tablet'], unlisted: 1 })
            // A new browser has the directory key but no earlier notebook pins.
            const fresh = await Library.recover(lib.keyFile, url, async () => key, new MemoryStorage())
            await withBridge(url, '', await fresh.hostedExportKey(), async partial => {
                const files = await partial('--recover-hosted-export', tar)
                expect(await Bun.file(join(files, 'files', synced + '.metadata')).exists()).toBeTrue()
            })
            fresh.close()
            expect(await lib.hostedExportKey()).toBe(required)
            await withBridge(url, '', required, async pinned => { await expect(pinned('--recover-hosted-export', tar)).rejects.toThrow() })
            db.run("UPDATE sync_window SET state='returning',device='tablet' WHERE library=?", [scope])
            const upload = (i: number) => relay.store.encrypted.append('u', rows.at(i)!, () => null, 'tablet')
            for (let i = 0; i < rows.length - 1; i++) upload(i)
            await download()
            await expect(bridge('--recover-export', tar)).rejects.toThrow()
            expect(await Bun.file(join(await hosted(), 'coverage.json')).json()).toMatchObject({ incompleteFirstUpload: ['Tablet'] })
            upload(-1)
            await download()
            expect(await Bun.file(join(await hosted(), 'files', doc + '.pdf')).text()).toBe('%PDF-test')
            await withBridge(url, '', other, async linked => {
                const copy = await linked('--recover-export', tar)
                expect(await Bun.file(join(copy, 'coverage.json')).json()).toMatchObject({ stillSyncing: ['Tablet'], unlisted: 0 })
            })
            // A returning book is no longer just a deferral.
            db.run("UPDATE sync_window SET state='returning',device='tablet',prefix=NULL WHERE library=?", [pending])
            await download()
            await expect(hosted()).rejects.toThrow()
        })
    } finally {
        lib.close()
        relay.stop()
        relay.store.close()
        rmSync(root, { recursive: true, force: true })
    }
})

test('saved library key rejects a missing notebook edit or draft, even when the directory is current', async () => {
    const root = mkdtempSync(join(tmpdir(), 'weft-proof-'))
    const relay = startCloud({ port: 0, db: join(root, 'relay.sqlite'), testLocal: true })
    const url = 'http://127.0.0.1:' + relay.port
    const script = relay.store.mintApiKey('u', 'sdk').key
    const token = async () => script
    const library = await Library.create(url, token, new MemoryStorage())
    try {
        const id = await library.createItem('notebook', 'Notes')
        const old = library.keyFile
        const snapshot = async (file: string) => {
            const cache = new MemoryStorage()
            const peer = await Library.recover(file, url, token, cache)
            try {
                await peer.verifyPins()
                ;(await peer.open(id)).book.close()
                return cache
            } finally { peer.close() }
        }
        const stale = async (file: string, cache: MemoryStorage) => {
            const peer = await Library.recover(file, url, token, cache, undefined, 'local')
            try { await expect(peer.open(id, 'local')).rejects.toThrow('Incomplete notebook history') }
            finally { peer.close() }
        }
        const before = await snapshot(old)
        const { book, tip, library: scope } = await library.open(id)
        await book.saveText(tip, (await book.pages(tip))[0]!, 'Later')
        await book.syncEditor()
        const live = await library.verifiedKeyFile()
        await stale(live, before)
        const current = await snapshot(live)
        const tar = join(root, 'export.tar')
        writeFileSync(tar, new Uint8Array(await new Response(streamNotebookExport(relay.store, 'u', () => {})).arrayBuffer()))
        const latest = book.head(scope)!
        const draft = await book.createDraft('Keep', latest)
        await expect(library.verifiedKeyFile()).rejects.toThrow('pending edits')
        await book.flushDraft(draft.branch)
        const saved = await library.verifiedKeyFile()
        const profile = await library.pairTablet(async () => 'che_' + '78'.repeat(32))
        expect(profile.directory.pins).toEqual(JSON.parse(saved).pins)
        const renewed = await library.reconnectTablet(JSON.stringify(profile), async () => 'che_' + '89'.repeat(32))
        expect(renewed.directory).toEqual(profile.directory)
        expect(renewed.sync.replica).toBe(profile.sync.replica)
        await stale(saved, current)
        await withBridge(url, '', live, async bridge => { await bridge('--recover-export', tar) })
        await withBridge(url, '', saved, async bridge => {
            await expect(bridge('--recover-export', tar)).rejects.toThrow()
        })
        await book.retireDraft(draft.branch, draft.revision)
        await book.flushDraft(draft.branch)
        book.close()
        const added = await library.open(await library.createItem('notebook', 'New'))
        const profileFile = (data: unknown) => new File([JSON.stringify(data)], 'tablet.json')
        const later = library.tabletProfile(profile.sync.token)
        const backup = await libraryBackup(profileFile(later), url)
        expect(backup).not.toContain(profile.sync.token)
        await expect(libraryBackup(profileFile(later), 'https://elsewhere.example')).rejects.toThrow()
        await snapshot(backup)
        // A new entry is a registration, not proof of a hosted upload.
        expect(later.directory.pins).toEqual(profile.directory.pins)
        expect(JSON.parse(backup).revision).toBe(later.directory.from)
        await expect(snapshot(JSON.stringify({ ...JSON.parse(backup), version: 3 }))).rejects.toThrow()
        await expect(Library.recover(backup, url, token, current, undefined, 'local')).rejects.toThrow('Incomplete library history')
        const cache = await snapshot(saved)
        expect(await cache.keys(url + '/api/encrypted/' + added.library + '/')).toHaveLength(0)
        added.book.close()
        await snapshot(old)
        const key = JSON.parse(saved)
        for (const pins of [null, [], [...key.pins, ...key.pins], [[scope, []]],
            [[scope, [draft.revision]]], [[scope, [tip, latest].sort()]]])
            await expect(snapshot(JSON.stringify({ ...key, pins }))).rejects.toBeTruthy()
    } finally {
        library.close()
        relay.stop()
        rmSync(root, { recursive: true, force: true })
    }
})

test('a tablet cover needs only the directory and caches only ciphertext', async () => {
    const relay = startCloud({ port: 0, testLocal: true })
    const url = 'http://127.0.0.1:' + relay.port
    const token = relay.store.mintApiKey('u', 'test').key, auth = async () => token
    const owner = await Library.create(url, auth, new MemoryStorage())
    try {
        const doc = await owner.createItem('notebook', 'Notes')
        const { library, book, keyFile, tip } = await owner.open(doc)
        book.close()
        const root = JSON.parse(owner.keyFile)
        const vault = Vault.from_hex(library, JSON.parse(keyFile).key)
        const image = await Bun.file('fixtures/test-photo.png').bytes()
        const packet = vault.seal(Kind.Cover, image)
        vault.free()
        const endpoint = url + '/api/encrypted/' + library
        expect((await fetch(endpoint + '/cover', { method: 'PUT', body: new Uint8Array(packet), headers: {
            'x-device-token': relay.store.mintDeviceToken('u', 'tablet'), 'x-base-revision': tip,
            'x-weft-directory': root.library + '/' + root.revision,
        } })).status).toBe(204)
        const disk = new MemoryStorage()
        const peer = await Library.recover(owner.keyFile, url, auth, disk)
        expect((await peer.cover(doc))?.image).toEqual(image)
        expect((await peer.cover(doc, 'local'))?.image).toEqual(image)
        const mock = interceptFetch(url => url === endpoint + '/cover'
            ? interruptedResponse({ etag: '"' + 'ab'.repeat(32) + '"' }) : undefined)
        try {
            await expect(peer.cover(doc, 'online')).rejects.toThrow('Connection interrupted')
            expect((await peer.cover(doc, 'prefer-online'))?.image).toEqual(image)
        } finally { mock.mockRestore() }
        expect(await disk.get('covers/' + endpoint + '/cover')).toEqual(packet)
        expect(await disk.keys(endpoint)).toHaveLength(0)
        await peer.setSync(doc, false)
        expect(await peer.cover(doc, 'local')).toBeUndefined()
        peer.close()
    } finally { owner.close(); relay.stop() }
})

test('a foreground visit renews Free once, even if the tab closed offline', async () => {
    const relay = startCloud({ port: 0, testLocal: true })
    let opens = 0, requests = 0
    let windowOffline = false, full = false
    const proxy = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
        requests++
        const url = new URL(req.url)
        if (url.searchParams.has('window')) {
            if (windowOffline) return new Response(null, { status: 502 })
            const { open } = await req.json() as { open?: [string, string, string] }
            if (open) {
                if (relay.store.encrypted.head('u', open[0]) !== open[2]) return new Response(null, { status: 409 })
                opens++
            }
            return Response.json({ status: [], free: true, limit: 1024 ** 3, paused: full, capacity: false })
        }
        if (full && (req.method === 'PUT' || url.pathname.endsWith('/commit')))
            return Response.json({ reason: 'quota' }, { status: 507 })
        const res = await fetch('http://127.0.0.1:' + relay.port + url.pathname + url.search, req)
        const headers = new Headers(res.headers)
        headers.set('x-weft-window', '1')
        return new Response(res.body, { status: res.status, headers })
    } })
    const url = 'http://127.0.0.1:' + proxy.port
    const key = relay.store.mintApiKey('u', 'test').key, token = async () => key
    const owner = await Library.create(url, token, new MemoryStorage())
    try {
        const doc = await owner.createItem('notebook', 'Notes')
        const peer = await Library.recover(owner.keyFile, url, token, new MemoryStorage())
        // The directory can advance before a failed availability check.
        // The next successful poll must still tell the grid to reread it.
        const folder = await peer.createItem('folder', 'New folder')
        windowOffline = true
        await expect(owner.refresh()).rejects.toMatchObject({ status: 502 })
        windowOffline = false
        expect(await owner.refresh()).toBe(true)
        expect(owner.list().some(entry => entry.document === folder)).toBe(true)
        expect(await owner.refresh()).toBe(false)
        for (const [client, text] of [[owner, 'original'], [peer, 'updated']] as const) {
            const { book, tip } = await client.open(doc)
            await book.saveText(tip, (await book.pages(tip))[0]!, text)
            await book.syncEditor()
            book.close()
        }
        await owner.refresh()
        const again = await owner.open(doc)
        expect(again.book.editorUpdate()).toBeTruthy()
        await owner.markOpened(doc, again.book)
        expect(opens).toBe(0)
        await again.book.syncEditor()
        await again.book.exchangeEditor()
        expect(again.book.editorUpdate()).toBeFalsy()
        for (let i = 0; i < 2; i++) await owner.resumeEdits(new AbortController().signal, again)
        expect(opens).toBe(1)
        again.book.close()

        const { book } = await peer.open(doc)
        await book.syncEditor()
        const tip = book.editorTip()
        await book.saveText(tip, (await book.pages(tip))[0]!, 'while away')
        await book.syncEditor()
        book.close()
        const cached = await owner.open(doc, 'local')
        await owner.markOpened(doc, cached.book, true)
        cached.book.close()
        await owner.refresh()
        const signal = new AbortController().signal
        await owner.resumeEdits(signal)
        expect(opens).toBe(2)
        const done = requests
        await owner.resumeEdits(signal)
        expect(requests).toBe(done)

        // A queued offline edit can require an earlier visit to release
        // space. Neither a background save nor its retries count as an open.
        const local = await owner.open(doc, 'local')
        const page = (await local.book.pages(local.book.editorTip()))[0]!
        await local.book.saveText(local.book.editorTip(), page, 'pending')
        const draft = local.book.editorTip()
        const remote = await peer.open(doc)
        await remote.book.saveText(remote.book.editorTip(), page, 'newer')
        await remote.book.syncEditor()
        remote.book.close()
        full = true
        await expect(local.book.exchangeEditor()).rejects.toMatchObject({ status: 507 })
        await owner.resumeEdits(signal, local)
        expect(opens).toBe(2)
        await owner.markOpened(doc, local.book, true)
        await owner.resumeEdits(signal, local)
        expect(opens).toBe(3)
        expect(local.book.editorTip()).toBe(draft)
        local.book.close()
        for (let i = 0; i < 2; i++) expect(await owner.resumeEdits(signal)).toBe(1)
        expect(opens).toBe(3)
        full = false
        expect(await owner.resumeEdits(signal)).toBe(0)
        expect(opens).toBe(3)
        peer.close()
    } finally { owner.close(); relay.stop(); proxy.stop() }
})

test('folder Trash checks the directory revision and preserves independent child Trash', async () => {
    const relay = startCloud({ port: 0, testLocal: true })
    const url = 'http://127.0.0.1:' + relay.port
    const key = relay.store.mintApiKey('u', 'test').key
    const library = await Library.create(url, async () => key, new MemoryStorage())
    try {
        const parent = await library.createItem('folder', 'Research')
        const item = (id: string) => library.list().find(i => i.document === id)!
        const stale = item(parent).listingRevision
        const child = await library.createItem('folder', 'Drafts', parent)
        const doc = await library.createItem('notebook', 'Notes', parent)
        await expect(library.trashFolder(parent, stale)).rejects.toMatchObject({ status: 409 })
        await expect(library.trashFolder(doc, item(parent).listingRevision)).rejects.toMatchObject({ status: 409 })
        await library.trashFolder(child, item(child).listingRevision)
        await library.trashFolder(parent, item(parent).listingRevision)
        expect(library.list(true)).toHaveLength(0)
        expect(item(child).restoreRevision).toBeUndefined()
        await library.restoreItem(parent, item(parent).restoreRevision!)
        expect(item(child).trashed).toBe(true)
        expect(item(child).restoreRevision).toBeDefined()
        expect(item(doc).trashed).toBeUndefined()
    } finally { library.close(); relay.stop() }
})

test('pausing a folder stops stale uploads and keeps the pending save and child choices', async () => {
    const relay = startCloud({ port: 0, testLocal: true })
    const url = 'http://127.0.0.1:' + relay.port
    const key = relay.store.mintApiKey('u', 'test').key, token = async () => key
    const owner = await Library.create(url, token, new MemoryStorage())
    try {
        const folder = await owner.createItem('folder', 'Private')
        const doc = await owner.createItem('notebook', 'Notes', folder)
        const peer = await Library.recover(owner.keyFile, url, token, new MemoryStorage())
        const { book, tip } = await peer.open(doc)
        const page = (await book.pages(tip))[0]!
        await book.saveText(tip, page, 'Waiting')
        // Trash can arrive from the tablet before the browser reconnects.
        const signal = new AbortController().signal
        const config = JSON.parse(owner.keyFile)
        const root = await Notebook.open(config, token, new MemoryStorage(), undefined, 'online')
        const bytes = (await root.read(config.revision, 'directory'))!
        const entries = JSON.parse(new TextDecoder().decode(bytes))
        entries.find((e: { document: string }) => e.document === folder).trashed_by = ['ab'.repeat(16)]
        const trashed = encode(JSON.stringify(entries))
        const revision = await root.commitDirectory(config.revision, bytes, trashed)
        expect(await peer.resumeEdits(signal)).toBe(1)
        expect(peer.heldEdits.trash).toEqual(['Notes'])
        expect(peer.list().find(i => i.document === folder)?.restoreRevision).toBeUndefined()
        await expect(peer.restoreItem(folder, revision)).rejects.toMatchObject({ status: 409 })
        await expect(peer.verifiedKeyFile()).rejects.toThrow('Restore “Notes”')
        await expect(peer.prepareRotation()).rejects.toThrow('Restore “Notes”')
        await root.commitDirectory(revision, trashed, bytes)
        root.close()
        await Promise.all([owner.refresh(), peer.refresh()])
        await owner.setSync(doc, false)
        await owner.setSync(folder, false)
        await expect(book.exchangeEditor()).rejects.toMatchObject({ status: 409 })
        expect(await peer.resumeEdits(signal)).toBe(1)
        expect(peer.heldEdits).toEqual({ paused: ['Notes'], trash: [] })
        await expect(peer.verifiedKeyFile()).rejects.toThrow('Resume sync for “Notes”')
        expect((await book.pending()).length).toBeGreaterThan(0)
        expect(peer.list(true)).toHaveLength(0)
        await expect(peer.open(doc)).rejects.toMatchObject({ status: 423 })
        await owner.setSync(folder, true)
        expect(owner.list(true).map(item => item.document)).toEqual([folder])
        await owner.setSync(doc, true)
        await peer.refresh()
        expect(await peer.resumeEdits(signal)).toBe(0)
        expect(peer.pausedEdits).toEqual([])
        const copy = await owner.open(doc)
        expect(await copy.book.text(copy.tip, page)).toBe('Waiting')
        copy.book.close()
        book.close()
        peer.close()
    } finally { owner.close(); relay.stop() }
})

test('one encrypted move guards every notebook, folder and destination across retries', async () => {
    const relay = startCloud({ port: 0, testLocal: true })
    let before: ((rows: string[][]) => Promise<void>) | undefined
    let drop = false
    const proxy = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(request) {
        const { pathname, search } = new URL(request.url)
        const hook = pathname === '/api/encrypted/commit' && before
        if (hook) {
            before = undefined
            await hook(await request.clone().json())
        }
        const response = await fetch('http://127.0.0.1:' + relay.port + pathname + search, request)
        if (hook && drop && response.ok) { drop = false; return new Response(null, { status: 502 }) }
        return response
    } })
    const origin = 'http://127.0.0.1:' + proxy.port
    const { key } = relay.store.mintApiKey('u', 'moves')
    const token = async () => key
    const library = await Library.create(origin, token, new MemoryStorage())
    const fresh = () => Library.recover(library.keyFile, origin, token, new MemoryStorage())
    const peer = await fresh()
    try {
        const archive = await library.createItem('folder', 'Archive')
        const to = await library.createItem('folder', 'Destination', archive)
        const folder = await library.createItem('folder', 'Plans')
        const nested = await library.createItem('folder', 'Nested', folder)
        const a = await library.createItem('notebook', 'A')
        const b = await library.createItem('notebook', 'B')
        const item = (id: string) => library.list(true).find(x => x.document === id)!
        const selection = [item(a), item(b), item(folder)]
        const move = () => library.moveItems(selection, '', to)
        await expect(library.moveItems(selection, '', nested)).rejects.toBe('Missing folder or folder cycle')
        await expect(library.moveItems([...selection, item(b)], '', to)).rejects.toThrow()
        await expect(library.moveItems([item(a), { ...item(b), listingRevision: item(a).listingRevision }], '', to))
            .rejects.toMatchObject({ status: 409 })
        await expect(library.moveItems(selection, nested, to)).rejects.toMatchObject({ status: 409 })
        const usage = () => relay.store.usageTotal('u')
        const total = usage()
        before = async rows => {
            // Allow just the first encrypted child. The second must roll it back.
            relay.store.setUserQuota('u', total + Buffer.from(rows[0]![4]!, 'base64').length + 512)
        }
        await expect(move()).rejects.toMatchObject({ status: 507 })
        expect(usage()).toBe(total)
        relay.store.setUserQuota('u', null)
        before = async () => { await peer.updateItem(archive, item(archive).listingRevision, { parent: folder }) }
        await expect(move()).rejects.toMatchObject({ status: 409 })
        for (const row of selection) expect(item(row.document).metadata.parent).toBe('')
        await library.updateItem(archive, item(archive).listingRevision, { parent: '' })
        before = async () => {
            await peer.updateItem(a, item(a).listingRevision, { name: 'Updated', pinned: true })
            before = async rows => { expect(rows).toHaveLength(3) }
            drop = true
        }
        await move()
        expect(drop).toBe(false)
        await peer.refresh()
        for (const { document } of selection)
            expect(peer.list().find(x => x.document === document)!.metadata.parent).toBe(to)
        expect(item(a).metadata).toMatchObject({ visibleName: 'Updated', pinned: true })
        expect(item(nested).metadata.parent).toBe(folder)
        for (const id of [a, b]) {
            const { book, tip } = await peer.open(id)
            expect(tip).toBe(item(id).listingRevision)
            expect(JSON.parse(new TextDecoder().decode(await book.read(tip, 'metadata'))).parent).toBe(to)
            book.close()
        }
    } finally { peer.close(); library.close(); proxy.stop(true); relay.stop() }
})

test('one library key follows new books and their independent saves', async () => {
    const root = mkdtempSync(join(tmpdir(), 'weft-directory-'))
    const relay = startCloud({ port: 0, db: join(root, 'relay.sqlite'), testLocal: true })
    const source = newNotebookKey('http://127.0.0.1:' + relay.port)
    const foreign = newNotebookKey(source.relay)
    let rootScope = ''
    const drop = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
        const url = new URL(req.url)
        const reply = await fetch('http://127.0.0.1:' + relay.port + url.pathname + url.search, req)
        // Lose the receipt for every accepted directory write.
        return reply.ok && (req.method === 'PUT' && url.pathname.includes(rootScope) || url.pathname === '/api/encrypted/commit')
            ? new Response(null, { status: 502 }) : reply
    } })
    const url = 'http://127.0.0.1:' + drop.port
    const { key } = relay.store.mintApiKey('u', 'sdk')
    const token = async () => key
    const folder = crypto.randomUUID(), document = crypto.randomUUID(), page = crypto.randomUUID()
    const ink = page + '/ink'
    const drawn = await Bun.file('fixtures/ferrari-bridge-real-page.rm').bytes()
    const item = (document: string, parent = '') => ({ document, metadata: JSON.stringify({
        type: 'CollectionType', parent, visibleName: 'Design',
    }) })
    source.relay = foreign.relay = url
    const original = await Notebook.open(source, token, new MemoryStorage())
    const file = JSON.stringify({ ...source, version: 1, document, revision: null })
    const disk = new MemoryStorage()
    const library = await Library.create(url, token, disk)
    const backup = library.keyFile
    rootScope = JSON.parse(backup).library
    const recover = (file: string, relay = url) => Library.recover(file, relay, token, new MemoryStorage())
    const stale = await recover(backup)
    try {
        expect(() => blankNotebook(document, 123 as unknown as string, folder, page)).toThrow('Invalid notebook')
        expect(() => blankNotebook(document, ' ', folder, page)).toThrow()
        expect(() => blankNotebook(document, 'Notes', '../bad', page)).toThrow()
        const seed = blankNotebook(document, ' Sketchbook ', folder, page)
        const first = await original.stage(source.library, 'new', seed)
        await original.publish(first)
        const blank = (await original.read(first, ink))!
        expect(await original.pages(first)).toEqual([page])
        expect(await original.text(first, page)).toBe('')
        await expect(library.add([file])).rejects.toBe('Missing folder or folder cycle')
        await expect(library.add([item(folder, document), item(document, folder)])).rejects.toBe('Missing folder or folder cycle')
        await library.add([file, item(folder)])
        await expect(library.add([item(folder.toUpperCase())])).rejects.toBe('Invalid encrypted object')
        await expect(stale.add([item(crypto.randomUUID())])).rejects.toMatchObject({ status: 409 })
        expect(await stale.refresh()).toBe(true)
        expect(stale.list()).toEqual(library.list())
        expect(await stale.refresh()).toBe(false)
        expect(JSON.stringify(library)).toBe('{}')
        const changes = new Changes()
        changes.put(ink, blank, drawn)
        const next = await original.stage(source.library, first, changes)
        await original.publish(next)
        const reader = await recover(backup)
        expect(reader.keyFile).toBe(library.keyFile)
        expect(reader.list().map(e => e.kind).sort()).toEqual(['folder', 'notebook'])
        const { book, tip } = await reader.open(document)
        expect(tip).toBe(next)
        expect(await book.read(tip, ink)).toEqual(drawn)
        book.close()
        reader.close()
        for (const name of await disk.keys('')) {
            const value = new TextDecoder().decode((await disk.get(name))!)
            for (const secret of [document, source.key, 'Sketchbook']) expect(name + value).not.toContain(secret)
        }
        const offline = await Library.recover(backup, url, async () => { throw Error('offline') }, disk, undefined, 'local')
        const cached = await offline.open(document, 'local')
        expect(cached.tip).toBe(first)
        cached.book.close()
        offline.close()
        expect(() => reader.list()).toThrow('closed')
        const mixed = await Notebook.open(foreign, token, new MemoryStorage())
        const directory = new Changes()
        directory.put('directory', undefined, encode('[]'))
        const wrong = await mixed.stage(foreign.library, 'new', directory)
        await mixed.publish(wrong)
        // Only notebooks can fork. Even a valid directory at its first
        // revision is no longer a directory once it has a second branch.
        const privateTip = await mixed.stage(draft, wrong, new Changes(), Action.Fork)
        await mixed.publish(privateTip)
        mixed.close()
        await expect(recover(JSON.stringify({ ...foreign, version: 2, revision: wrong }))).rejects.toThrow('Incomplete library')
        await expect(recover(file)).rejects.toThrow('Expected a library key')
        await expect(recover(JSON.stringify({ ...JSON.parse(backup), document: '' }))).rejects.toThrow('Invalid notebook key')
        await expect(recover(JSON.stringify({ ...source, version: 2, revision: first }))).rejects.toThrow('Incomplete library')
        await expect(recover(backup, 'https://wrong.invalid')).rejects.toThrow('Invalid notebook key')
        await expect(recover(JSON.stringify({ ...JSON.parse(backup), revision: first }))).rejects.toThrow('Incomplete library')
        await withBridge(url, key, backup, async bridge => {
            expect(await bridge('--library')).toContain('Sketchbook')
            expect(JSON.parse(await bridge('--library', document, first)).revision).toBe(next)
            const trace = await bridge('--library', document, '--trace')
            expect(trace.split('\n').map(row => JSON.parse(row))).toEqual([...original.trace()])
        })
        const device = relay.store.mintDeviceToken('u', 'tablet')
        expect(() => library.tabletProfile(key)).toThrow('Invalid tablet token')
        const profile = stale.tabletProfile(device)
        expect(JSON.stringify(profile)).not.toContain(document)
        const live = join(root, 'native'), config = join(root, 'profile')
        mkdirSync(live)
        writeFileSync(config, JSON.stringify(profile), { mode: 0o600 })
        const daemon = process.env.WEFT_RMSYNCD ?? 'device/target/release/rmsyncd'
        const check = (candidate: typeof profile) => {
            const next = join(root, 'profile.new')
            writeFileSync(next, JSON.stringify(candidate), { mode: 0o600 })
            return Bun.spawnSync([daemon, '--check-encrypted-profile', next, '--cloud-config', config])
        }
        const replacement = relay.store.mintDeviceToken('u', 'new token')
        expect(check({ ...profile, sync: { ...profile.sync, token: replacement } }).stdout.toString().trim())
            .toBe('weft-encrypted-profile=v1')
        expect(check(stale.tabletProfile(replacement)).exitCode).toBe(78)
        expect(readdirSync(root).some(name => name.startsWith('history-'))).toBe(false)
        const start = () => Bun.spawn([daemon, '--no-dbus', '--port', '0', '--xochitl-dir', live, '--cloud-config', config])
        let child = start()
        try {
            const published = join(live, document + '.metadata')
            for (let i = 0; i < 120 && !await Bun.file(published).exists(); i++) await Bun.sleep(40)
            expect((await Bun.file(published).json()).parent).toBe(folder)
            expect(await Bun.file(join(live, folder + '.metadata')).json()).toMatchObject({ visibleName: 'Design' })
            const pageFile = join(live, document, page + '.rm')
            expect(await Bun.file(pageFile).bytes()).toEqual(drawn)

            // Another tablet already has the exact page from registration.
            child.kill()
            await child.exited
            const old = join(root, 'v1'), prior = join(old, 'cloud.json'), tokenV1 = 'chd_' + 'a'.repeat(32)
            mkdirSync(old)
            writeFileSync(prior, JSON.stringify({ url, token: tokenV1 }))
            const migrate = (pin = profile.directory.from) => Bun.spawn([daemon, '--check-encrypted-profile',
                config, '--cloud-config', prior, '--from-v1', pin, '--xochitl-dir', live], { stderr: 'pipe' }).exited
            expect(await migrate()).toBe(78)
            const identity = new Bun.CryptoHasher('sha256').update(url + '|' + tokenV1).digest('hex')
            const state = join(old, 'cloud-state.json')
            writeFileSync(state, JSON.stringify([identity]))
            expect(await migrate()).toBe(78)
            writeFileSync(state, JSON.stringify({ cloud_identity: identity }))
            expect(await migrate('0'.repeat(64))).toBe(78)
            expect(await migrate()).toBe(0)
            const extra = join(live, crypto.randomUUID() + '.metadata')
            cpSync(published, extra)
            expect(await migrate()).toBe(78)
            rmSync(extra)
            writeFileSync(pageFile, blank)
            writeFileSync(config, JSON.stringify(stale.tabletProfile(device)))
            child = start()
            for (let i = 0; i < 120 && Bun.deepEquals(await Bun.file(pageFile).bytes(), blank); i++) await Bun.sleep(40)
            expect(await Bun.file(pageFile).bytes()).toEqual(drawn)

            const added = crypto.randomUUID()
            mkdirSync(join(live, added))
            for (const suffix of ['.metadata', '.content']) cpSync(join(live, document + suffix), join(live, added + suffix))
            writeFileSync(join(live, added, page + '.rm'), blank)
            writeFileSync(published, JSON.stringify({
                ...await Bun.file(published).json(), parent: '', visibleName: 'Notebook moved', version: 2,
            }))
            // The original recovery file predates both notebooks. The proxy
            // drops the reply when the tablet publishes this registration.
            for (let i = 0; ; i++) {
                const latest = await recover(backup)
                try {
                    const moved = latest.list().find(e => e.document === document)?.metadata
                    if (latest.list().some(e => e.document === added) && moved?.visibleName === 'Notebook moved') {
                        expect(moved.parent).toBe('')
                        const { book, tip } = await latest.open(added)
                        expect(await book.read(tip, ink)).toEqual(blank)
                        book.close()
                        break
                    }
                } finally {
                    latest.close()
                }
                if (i === 40) throw Error('Tablet creation did not reach the library')
                await Bun.sleep(180)
            }
        } finally {
            child.kill()
            await child.exited
        }
        const childId = crypto.randomUUID()
        const nested = await library.createItem('folder', 'Plans', folder)
        const create = () => stale.createItem('notebook', '\u0085Draft ', nested, childId)
        expect(await create()).toBe(childId)
        expect(await create()).toBe(childId)
        await expect(stale.createItem('folder', 'Draft', nested, childId)).rejects.toThrow('already in use')
        await expect(stale.createItem('notebook', 'Draft', childId)).rejects.toThrow('Missing folder')
        const fresh = await recover(backup)
        try {
            expect(fresh.list(true).filter(item => item.metadata.parent === nested)).toHaveLength(1)
            const { book, tip } = await fresh.open(childId)
            const first = (await book.pages(tip))[0]!
            expect(await book.text(tip, first)).toBe('')
            expect([...book.trace()]).toHaveLength(1)
            book.close()
        } finally { fresh.close() }

        const saved = stale.list().find(item => item.document === childId)!.listingRevision
        const rename = (name: string) => stale.updateItem(childId, saved, { name })
        await Promise.all([rename('Minutes'), library.updateItem(childId, saved, { parent: '', pinned: true })])
        await rename('Minutes')
        const listed = stale.list().find(item => item.document === childId)!
        expect(listed.metadata).toMatchObject({ visibleName: 'Minutes', parent: '', pinned: true })
        const updated = await stale.open(childId)
        expect(updated.tip).toBe(listed.listingRevision)
        expect([...updated.book.trace()]).toHaveLength(3)
        updated.book.close()
        await library.updateItem(childId, updated.tip, { name: 'Draft' })
        await expect(rename('Minutes')).rejects.toMatchObject({ status: 409 })
        const version = library.list().find(item => item.document === folder)!.listingRevision
        await expect(library.updateItem(folder, version, { parent: nested })).rejects.toBe('Missing folder or folder cycle')

        const tar = join(root, 'export.tar')
        const bytes = new Uint8Array(await new Response(streamNotebookExport(relay.store, 'u', () => {})).arrayBuffer())
        writeFileSync(tar, bytes)
        const unpinned = JSON.stringify({ ...foreign, version: 1, document, revision: null })
        await withBridge(url, key, unpinned, async bridge => {
            await expect(bridge()).rejects.toThrow()
            await expect(bridge('--recover-export', tar)).rejects.toThrow()
        })
        await withBridge(url, '', backup, async bridge => {
            const restored = await bridge('--recover-export', tar)
            expect(await Bun.file(join(restored, 'files', document, page + '.rm')).bytes()).toEqual(drawn)
            expect((await Bun.file(join(restored, 'files', document + '.metadata')).json()).visibleName).toBe('Notebook moved')
            expect(readdirSync(join(restored, 'history'))).toHaveLength(4)
            writeFileSync(tar, bytes.subarray(0, -2048))
            await expect(bridge('--recover-export', tar)).rejects.toThrow()
        })
        const gone = crypto.randomUUID(), inside = crypto.randomUUID()
        await library.add([item(inside, gone), item(gone, 'trash')])
        expect(library.list().find(i => i.document === inside)?.trashed).toBe(true)
        expect(library.list(true).some(i => i.document === inside)).toBe(false)
        await withBridge(url, key, backup, async bridge => {
            expect(await bridge('--library')).not.toContain(inside)
        })
    } finally {
        stale.close()
        original.close()
        library.close()
        drop.stop(true)
        relay.stop()
        rmSync(root, { recursive: true, force: true })
    }
}, 15_000)

test('the encrypted editor reopens its unsent version and adopts a concurrent page once', async () => {
    const relay = startCloud({ port: 0, testLocal: true })
    const origin = 'http://127.0.0.1:' + relay.port, disk = new MemoryStorage()
    const { profile, keyFile } = createTabletEnrollment(origin, crypto.randomUUID(), relay.store.mintDeviceToken('u', 'test'))
    const { key, library, document } = profile.encrypted[0]!
    const { key: script } = relay.store.mintApiKey('u', 'editor')
    const token = async () => script
    const tablet = await Notebook.open({ key, library, relay: origin }, token, new MemoryStorage())
    const stop = new AbortController()
    const open = (local = false) => Notebook.recover(keyFile, origin, token, disk, stop.signal, local ? 'local' : 'online')
    try {
        const seed = edit('', 'before')
        seed.put('document', undefined, encode(document))
        const root = await tablet.stage(library, 'new', seed)
        await tablet.publish(root)
        await withBridge(origin, script, keyFile, async bridge => {
            expect(JSON.parse(await bridge())).toEqual({ revision: root, files: ['document', 'page/text'] })
            expect(await bridge(root)).toBe('')
            await expect(bridge('ff'.repeat(32))).rejects.toThrow('Bridge failed')
        })
        const { book: first } = await open(), { book: second } = await open(true)
        const saved = await first.saveEdit(root, edit('before', 'local'))
        await expect(second.saveEdit(root, edit('before', 'other tab'))).rejects.toThrow('Cannot advance')
        first.close()
        const changes = new Changes()
        changes.put('other/ink', undefined, encode('concurrent'))
        await tablet.publish(await tablet.stage(library, root, changes))
        const { book } = await open(true)
        expect(book.editorTip(library)).toBe(saved)
        expect([...book.trace()].at(-1)).toMatchObject({ revision: saved, action: 'Replica', confirmed: false })
        expect(book.head(library)).toBe(root)
        expect(await book.syncEditor(library)).toEqual([])
        const joined = book.editorTip(library)
        expect(await book.read(joined, 'page/text')).toEqual(encode('local'))
        expect(await book.read(joined, 'other/ink')).toEqual(encode('concurrent'))
        expect(await book.pending()).toEqual([])
        await second.pull()
        const receipts = relay.store.encrypted.since('u', library, [root])
        if (!Array.isArray(receipts)) throw Error('Expected a JSON revision list')
        const writer = receipts.find(row => row.id === saved)!.branch
        await expect(second.stageAdoption(writer, joined, book.head(library)!)).rejects.toThrow('Reopen this draft')
        second.close()
        book.close()
        const { book: again } = await open()
        await again.syncEditor(library)
        expect(again.editorTip(library)).toBe(joined)
        // A restore can put back the exact bytes this writer already has.
        await tablet.pull()
        const same = tablet.head(library)!
        const changed = await tablet.stage(library, same, edit('local', 'later'))
        await tablet.publish(changed)
        await tablet.publish(await tablet.stageRestore(library, changed, same, 'page'))
        await again.syncEditor()
        const acknowledged = again.editorTip()
        expect(acknowledged).not.toBe(joined)
        const rows = [...again.trace()]
        expect(rows.find(r => r.revision === saved)?.confirmed).toBe(true)
        expect(rows.find(r => r.revision === same)).toMatchObject({ action: 'Merge', source: saved })
        expect(rows.find(r => r.action === 'Restore')).toMatchObject({ parent: changed, source: same })
        expect(rows.at(-1)).toMatchObject({ action: 'Adopt', parent: joined, source: tablet.head(library)! })
        await withBridge(origin, script, keyFile, async bridge => {
            const trace = await bridge('--trace')
            expect(trace).not.toContain('page/text')
            expect(trace.split('\n').map(row => JSON.parse(row))).toEqual(expect.arrayContaining(rows))
            await expect(bridge('--trace', same)).rejects.toThrow('Bridge failed')
        })
        again.close()
        const { book: reopened } = await open()
        await reopened.syncEditor()
        expect(reopened.editorTip()).toBe(acknowledged)
        await reopened.saveEdit(acknowledged, edit('local', 'fresh'))
        expect(await reopened.syncEditor()).toEqual([])
        await tablet.pull()
        expect(await tablet.read(tablet.head(library)!, 'page/text')).toEqual(encode('fresh'))
        const last = reopened.editorTip()
        stop.abort()
        await expect(reopened.saveEdit(last, edit('fresh', 'late'))).rejects.toThrow()
        reopened.close()
    } finally {
        tablet.close()
        relay.stop()
    }
})

test('a new browser can restore a save from the middle of an offline edit session', async () => {
    const relay = startCloud({ port: 0, testLocal: true })
    const key = newNotebookKey('http://127.0.0.1:' + relay.port)
    const { key: token } = relay.store.mintApiKey('u', 'history')
    const disk = new MemoryStorage()
    const open = (store = disk) => Notebook.open(key, async () => token, store)
    const writer = await open(), reader = await open(new MemoryStorage())
    try {
        const page = crypto.randomUUID(), live = key.library
        const seed = new Changes()
        seed.put('content', undefined, encode(JSON.stringify({
            fileType: 'notebook', formatVersion: 2, cPages: { pages: [{ id: page, idx: { value: 'aa' } }] },
        })))
        seed.put(page + '/ink', undefined, RmDocument.empty(crypto.randomUUID()).serialize())
        const root = await writer.stage(live, 'new', seed)
        await writer.publish(root)
        const saves = []
        const photo = page + '/photo', bytes = encode('only in the offline session')
        for (let i = 0; i < 14; ++i) {
            saves.push(await writer.saveText(writer.editorTip(), page, 'Note ' + i))
            if (i !== 6) continue
            for (const added of [true, false]) {
                const patch = new Changes()
                patch.put(photo, added ? undefined : bytes, added ? bytes : undefined)
                saves.push(await writer.saveEdit(writer.editorTip(), patch))
            }
        }
        await writer.syncEditor()
        const other = new Changes()
        other.put('another/ink', undefined, encode('later'))
        await writer.publish(await writer.stage(live, writer.head(live)!, other))
        await reader.pull()
        const { parent, versions } = await reader.editorHistory(page)
        expect(versions).toEqual([writer.versions(parent, page)[0]!, ...saves.slice(0, -1).reverse(), root])
        await expect(reader.stageRestore(live, parent, saves[7]!, 'another')).rejects.toBe('Revision does not follow this history')
        const earlier = await open()
        const held = await writer.saveText(writer.editorTip(), page, 'unsynced')
        await writer.publish(held)
        await reader.pull()
        await expect(reader.stageRestore(live, parent, held, page)).rejects.toBe('Revision does not follow this history')
        const restored = await reader.restorePage(page, parent, saves[7]!)
        // The same page also arrives from another writer after the restore.
        const same = new Changes()
        const ink = page + '/ink'
        same.put(ink, await reader.read(parent, ink), await reader.read(restored, ink))
        same.put(photo, undefined, bytes)
        const peer = await reader.stage(draft, parent, same, Action.Replica)
        await reader.publish(peer)
        await reader.publish((await reader.stageMerge(live, restored, peer))!)
        const history = await reader.editorHistory(page)
        expect(history.versions[0]).toBe(restored)
        expect(history.sources[0]).toBe(saves[7]!)
        expect(history.matchesCurrent(saves[6]!)).toBe(false)
        expect(await reader.restorePage(page, history.parent, saves[7]!)).toBe(history.parent)
        expect(await reader.read(restored, photo)).toEqual(bytes)
        expect(await reader.read(parent, photo)).toBeUndefined()
        expect(await reader.text(restored, page)).toBe('Note 6')
        expect(await reader.text(parent, page)).toBe('Note 13')
        expect(await reader.syncEditor()).toEqual([held])
        let onUpload: (() => Promise<unknown>) | undefined
        const sibling = await open(), asleep = await Notebook.open(key, async () => {
            const next = onUpload
            onUpload = undefined
            await next?.()
            return token
        }, disk)
        const author = writer.editorAuthor
        expect(await writer.exchangeEditor()).toEqual([held])
        expect(writer.editorTip()).toBe(held)
        const target = writer.editorUpdate()!
        expect(target).toBe(writer.head(live)!)
        await writer.adoptEditor(held, target)
        expect(writer.editorAuthor).not.toBe(author)
        expect(await writer.text(writer.editorTip(), page)).toBe('Note 6')
        await expect(sibling.saveText(held, page, 'old tab')).rejects.toThrow()
        expect(await sibling.syncEditor()).toEqual([held])
        expect(sibling.editorTip()).toBe(target)
        sibling.close()
        expect(await earlier.syncEditor()).toEqual([held])
        expect(earlier.editorTip()).toBe(target)
        earlier.close()
        const reopened = await open()
        expect(reopened.editorTip()).toBe(target)
        // The waking tab can deliver a sibling's queued revision, but its
        // receipt cannot clear an edit made while that upload was in flight.
        const first = await reopened.saveText(target, page, 'post')
        onUpload = () => reopened.saveText(first, page, 'post-restore')
        await expect(asleep.syncEditor()).rejects.toThrow('other tab')
        expect(await disk.get('outbox/' + key.relay + '/api/encrypted/' + live))
            .toEqual(encode(JSON.stringify(reopened.editorTip())))
        expect(reopened.editorTip()).not.toBe(first)
        const active = reopened.editorAuthor
        expect(await reopened.syncEditor()).toEqual([held])
        expect(await reopened.syncEditor()).toEqual([held])
        expect(reopened.editorAuthor).toBe(active)
        expect(await asleep.syncEditor()).toEqual([held])
        expect(asleep.editorAuthor).toBe(active)
        expect(await asleep.text(asleep.editorTip(), page)).toBe('post-restore')
        asleep.close()
        expect(await reopened.text(reopened.head(live)!, page)).toBe('post-restore')
        expect((await reopened.editorHistory(page, [held])).separate).toEqual([held])
        expect(await reopened.text(held, page)).toBe('unsynced')
        reopened.close()
    } finally {
        writer.close()
        reader.close()
        relay.stop()
    }
})

test('History offers the original sheet only when the same PDF page preceded its annotation', async () => {
    const relay = startCloud({ port: 0, testLocal: true })
    const key = relay.store.mintApiKey('u', 'paper').key
    try {
        const page = crypto.randomUUID(), other = crypto.randomUUID()
        for (const action of ['turn', 'add', 'remap'] as const) {
            const source = newNotebookKey('http://127.0.0.1:' + relay.port)
            const book = await Notebook.open(source, async () => key, new MemoryStorage())
            try {
                const catalogue = (pages: string[], lastOpenedPage: number) =>
                    encode(JSON.stringify({ fileType: 'pdf', pages, lastOpenedPage }))
                const before = catalogue(action === 'add' ? [other] : [page, other], 0)
                const seed = new Changes()
                seed.put('pdf', undefined, await Bun.file('fixtures/encrypted-blank-page.pdf').bytes())
                seed.put('content', undefined, before)
                const root = await book.stage(source.library, 'new', seed)
                await book.publish(root)
                const change = new Changes()
                change.put('content', before, catalogue(action === 'remap' ? [other, page] : [page, other], 1))
                const doc = RmDocument.empty(page)
                draw(doc, 10)
                change.put(page + '/ink', undefined, doc.serialize())
                const next = await book.stage(source.library, root, change)
                await book.publish(next)
                const history = await book.editorHistory(page)
                expect(history.versions).toEqual(action === 'turn' ? [next, root] : [next])
            } finally { book.close() }
        }
    } finally { relay.stop() }
})

test('a PDF gains its first annotation without changing the source or following a replacement', async () => {
    const relay = startCloud({ port: 0, testLocal: true })
    const key = newNotebookKey('http://127.0.0.1:' + relay.port)
    const token = relay.store.mintApiKey('u', 'paper').key
    const open = () => Notebook.open(key, async () => token, new MemoryStorage())
    const a = await open(), b = await open()
    try {
        const page = crypto.randomUUID(), note = crypto.randomUUID(), live = key.library
        const pdf = await Bun.file('fixtures/encrypted-blank-page.pdf').bytes()
        const seed = new Changes()
        seed.put('pdf', undefined, pdf)
        seed.put('content', undefined, encode(JSON.stringify({ fileType: 'pdf', formatVersion: 2, cPages: { pages: [
            { id: page, idx: { value: 'bb' }, redir: { value: 0 } }, { id: note, idx: { value: 'aa' } },
        ] } })))
        const root = await a.stage(live, 'new', seed)
        await a.publish(root)
        expect(await a.pages(root)).toEqual([note, page])
        expect((await a.page(root, note)).source?.fileIndex).toBeNull()
        const journal = await a.editorPage(page)
        expect(journal.source).toMatchObject({ docType: 'pdf', fileIndex: 0, pdfId: Vault.id(pdf) })
        expect((await a.editorHistory(page)).versions).toEqual([root])
        expect((await journal.commit(root, [])).revision).toBe(root)
        expect(await a.read(root, page + '/ink')).toBeUndefined()
        expect(journal.doc.serialize()).toEqual(RmDocument.empty(page).serialize())
        await b.pull()
        await b.saveOps(root, page, [canvasLabel('note')])
        const first = await a.saveText(root, page, 'First')
        await a.saveText(first, page, 'Second')
        expect(await a.syncEditor()).toEqual([])
        expect(await b.syncEditor()).toEqual([])
        const tip = b.head(live)!
        expect((await b.page(tip, page)).overlay.shapes[0]?.shapeId).toBe('note')
        expect(await b.text(tip, page)).toBe('Second')
        expect(await b.text(first, page)).toBe('First')
        expect(await b.read(tip, 'pdf')).toEqual(pdf)
        expect((await b.page(tip, page)).source).toEqual(journal.source)
        expect((await b.editorHistory(page)).versions.at(-1)).toBe(root)
        const blank = await b.restorePage(page, tip, root)
        await b.syncEditor()
        expect(await b.read(blank, page + '/ink')).toEqual(RmDocument.empty(page).serialize())
        expect((await b.page(blank, page)).overlay.shapes).toEqual([])
        const back = await b.restorePage(page, blank, tip)
        await b.syncEditor()
        expect(await b.text(back, page)).toBe('Second')
        const update = new Changes()
        update.put('pdf', pdf, new Uint8Array([...pdf, 10]))
        const replacement = await b.stage(live, back, update)
        await b.publish(replacement)
        await b.syncEditor()
        expect((await b.editorHistory(page)).versions[0]).toBe(replacement)
        const stale = await a.saveText(a.editorTip(), page, 'Offline')
        const held = await a.syncEditor()
        expect(held).toEqual([stale])
        const preview = await a.editorHistory(page, held)
        expect(preview.separate).toEqual([stale])
        expect(preview.removed).toEqual([])
        expect(preview.versions).not.toContain(stale)
        expect((await a.editorHistory(note, held)).separate).toEqual([])
        await expect(a.restorePage(page, replacement, stale)).rejects.toThrow()
        expect(await a.text(stale, page)).toBe('Offline')
        expect(await a.text(replacement, page)).toBe('Second')
        await expect(b.restorePage(page, replacement, first)).rejects.toBe('Page background changed')
    } finally {
        a.close()
        b.close()
        relay.stop()
        relay.store.close()
    }
})

test('two scripts can save from one revision and retry after a restore', async () => {
    const relay = startCloud({ port: 0, testLocal: true })
    const key = newNotebookKey('http://127.0.0.1:' + relay.port)
    const token = relay.store.mintApiKey('u', 'script').key
    const open = () => Notebook.open(key, async () => token, new MemoryStorage())
    const a = await open(), reader = await open()
    const library = await Library.create(key.relay, async () => token, new MemoryStorage())
    let api: ReturnType<typeof serve> | undefined
    try {
        const id = crypto.randomUUID(), page = crypto.randomUUID()
        const root = await a.stage(key.library, 'new', blankNotebook(id, 'Trip', '', page))
        await a.publish(root)
        await library.add([JSON.stringify({ ...key, version: 1, document: id, revision: root })])
        api = serve(key.relay, library.keyFile)
        const endpoint = () => api!.url.origin + '/api/documents/' + id + '/pages/' + page
        const url = endpoint() + '/text'
        const save = (revision: string, text: string) => fetch(url, {
            method: 'PUT', headers: { 'x-api-key': token, 'content-type': 'application/json' },
            body: JSON.stringify({ revision, text }),
        })
        expect((await fetch(url)).status).toBe(401)
        const [, saved] = await Promise.all([a.updateText(root, page, 'A'), save(root, 'B')])
        expect(saved.ok).toBe(true)
        const merged = await reader.updateText(root, page, 'B')
        expect([...merged.text].sort()).toEqual(['A', 'B'])
        await expect(reader.stageRestore(key.library, merged.revision, root, 'api')).rejects.toBe('Revision does not follow this history')
        const fork = await reader.stage(draft, merged.revision, new Changes(), Action.Replica)
        await reader.publish(fork)
        const reset = await reader.stageRestore(draft, fork, root, page)
        await reader.publish(reset)
        expect(await reader.sync(key.library)).toEqual([])
        const restored = reader.head(key.library)!
        expect(await a.updateText(root, page, 'A')).toEqual({ revision: restored, text: '' })
        expect((await save(root, 'C')).status).toBe(409)
        // The same offline writer can continue from its own restore.
        const next = new Changes()
        const ink = page + '/ink'
        next.put(ink, await reader.read(reset, ink), await reader.read(merged.revision, ink))
        await reader.publish(await reader.stage(draft, reset, next))
        expect(await reader.sync(key.library)).toEqual([])
        const fresh = await (await save(reader.head(key.library)!, 'C')).json()
        expect(fresh.text).toBe('C')
        expect(await a.updateText(fresh.revision, page, 'C')).toEqual(fresh)
        expect(a.versions(fresh.revision, page)).toHaveLength(6)

        const restore = (revision: string, source = root) => fetch(endpoint() + '/revert', {
            method: 'POST', headers: { 'x-api-key': token, 'content-type': 'application/json' },
            body: JSON.stringify({ revision, source }),
        })
        const receipt = await (await restore(fresh.revision)).json()
        expect(await (await restore(receipt.revision)).json()).toEqual(receipt)
        const later = await a.updateText(receipt.revision, page, 'Keep this')
        api.stop(true)
        api = serve(key.relay, library.keyFile)
        expect(await (await restore(fresh.revision)).json()).toEqual(receipt)
        expect((await restore(fresh.revision, merged.revision)).status).toBe(409)
        expect((await restore(receipt.revision)).status).toBe(409) // The no-op created no receipt.
        expect(await reader.restorePage(page, fresh.revision, root)).toBe(receipt.revision)
        expect(reader.head(key.library)).toBe(later.revision)
        expect(await reader.text(later.revision, page)).toBe('Keep this')
        const again = await (await restore(later.revision)).json()
        await reader.pull()
        expect(reader.head(key.library)).toBe(again.revision)
        expect(await reader.text(again.revision, page)).toBe('')
    } finally {
        api?.stop(true)
        library.close()
        a.close()
        reader.close()
        relay.stop()
        relay.store.close()
    }
})

test('offline text writers keep distinct authors and preserve the native ink', async () => {
    const relay = startCloud({ port: 0, testLocal: true })
    const credential = newNotebookKey('http://127.0.0.1:' + relay.port)
    const { key } = relay.store.mintApiKey('u', 'text')
    const disk = new MemoryStorage(), otherDisk = new MemoryStorage()
    const open = (storage = new MemoryStorage()) => Notebook.open(credential, async () => key, storage)
    const a = await open(disk), b = await open(otherDisk)
    try {
        const page = crypto.randomUUID(), live = credential.library
        const seed = new Changes()
        const other = { id: crypto.randomUUID(), idx: { value: 'bb' } }
        const content = { fileType: 'notebook', formatVersion: 2, cPages: { pages: [{ id: page, idx: { value: 'aa' } }, other] } }
        seed.put('content', undefined, encode(JSON.stringify(content)))
        const ink = await Bun.file('fixtures/ferrari-bridge-real-page.rm').bytes()
        seed.put(page + '/ink', undefined, ink)
        const root = await a.stage(live, 'new', seed)
        await a.publish(root)
        await b.pull()
        const before = await a.text(root, page)
        await expect(a.saveText(root, page, '\ud800')).rejects.toThrow()
        await expect(a.saveOps(root, page, [{ type: 'edit-root-text', inserts: [{ afterKey: null, text: '\ud800' }] }])).rejects.toThrow()
        await expect(a.saveText(root, crypto.randomUUID(), 'gone')).rejects.toThrow()
        const override = new Changes()
        override.put('content', encode(JSON.stringify(content)), undefined)
        const rename = new Changes()
        rename.put('metadata', undefined, encode('new name'))
        const draft = await a.stage('ab'.repeat(16), root, rename, Action.Fork)
        await a.publish(draft)
        await expect(a.stage(live, root, override, Action.Merge, draft)).rejects.toBe('A merge cannot replace the catalogue')
        const textSession = new OfflineSession(await a.editorPage(page), () => { throw Error('Unexpected relay patch') })
        const typedFirst = textSession.applyStableLocalBatch(stage => stage({
            type: 'edit-root-text', create: {}, inserts: [{ afterKey: null, text: 'α' }],
        }))
        const next = textSession.apply([], () => expect(textSession.document.rootTextBlock).toBeTruthy())
        await Promise.all([typedFirst, next, textSession.disposeAndDrainLocalWrites()])
        const x = textSession.localRevision!
        expect(a.editorTip()).toBe(x)
        await expect(textSession.applyStableLocalBatch(() => {})).rejects.toThrow('Page closed')
        const column = await b.editorPage(page)
        const reader = await open(otherDisk)
        await reader.editorPage(page)
        await a.syncEditor(live)
        const peer = a.head(live)!
        // The first keystroke finishes while the other browser's new live
        // revision is between validation and its durable local commit.
        const persist = otherDisk.commitSave.bind(otherDisk)
        let typing!: ReturnType<typeof column.commit>
        otherDisk.commitSave = save => {
            if (save.checkpoint[1][0].endsWith(peer)) typing = column.commit(root, [
                { type: 'edit-root-text', create: {}, inserts: [{ afterKey: null, text: 'β' }] },
            ])
            return persist(save)
        }
        expect(await b.exchangeEditor()).toEqual([])
        otherDisk.commitSave = persist
        const y = (await typing).revision
        expect(b.editorTip()).toBe(y)
        await reader.pull()
        expect(reader.editorUpdate()).toBe(peer)
        await expect(reader.saveText(root, page, 'stale')).rejects.toThrow('Page changed')
        await expect(reader.adoptEditor(root, peer)).rejects.toThrow('other tab')
        expect(reader.editorTip()).toBe(root)
        await expect(b.adoptEditor(root, peer)).rejects.toThrow('Page changed')
        await expect(b.saveText(root, page, 'stale')).rejects.toBeTruthy()
        expect(await b.syncEditor(live)).toEqual([])
        const tip = b.head(live)!
        await reader.syncEditor()
        expect(reader.editorTip()).toBe(b.editorTip())
        expect(reader.editorAuthor).toBe(b.editorAuthor)
        expect([before + 'αβ', before + 'βα']).toContain(await b.text(tip, page))
        expect(await a.text(x, page)).toBe(before + 'α')
        expect(await b.text(y, page)).toBe(before + 'β')
        const lines = (data: Uint8Array) => RmDocument.parse(data).blocks.filter(b => b.type === 'sceneLineItem')
        expect(lines(ink).length).toBeGreaterThan(0)
        expect(lines((await b.read(tip, page + '/ink'))!)).toEqual(lines(ink))
        await a.syncEditor()
        const shape = {
            shapeId: 'shape:label', kind: 'text' as const, props: { text: 'I' }, x: 10, y: 20, rotation: 0,
            renderRevision: 'I', version: { ts: 1, actor: 'a' },
        }
        const points = polylineToPoints([{ x: 10, y: 20 }, { x: 10, y: 40 }], { width: 40 })
        const label = { type: 'upsert-shape' as const, shape, parts: [{ partKey: 'glyph:0', strokes: [{ points, color: 'black' }] }] }
        const invalid = new Changes()
        invalid.put(page + '/overlay', undefined, encode('{"shapes":[],"tombstones":[]}'))
        const bad = await a.saveDraft(crypto.randomUUID().replaceAll('-', ''), tip, invalid)
        await expect(a.page(bad, page)).rejects.toThrow('Invalid page overlay')
        await expect(a.saveOps(a.editorTip(), page, [{ ...label, shape: { ...shape, props: undefined } }])).rejects.toThrow('Invalid page overlay')
        const otherLabel = { ...label, shape: { ...shape, shapeId: 'shape:other', version: { ts: 1, actor: 'b' } } }
        const second = await b.saveOps(b.editorTip(), page, [otherLabel])
        const journal = await a.editorPage(page)
        const commit = journal.commit
        journal.commit = async () => { throw Error('Storage full') }
        const session = new OfflineSession(journal, () => { throw Error('Unexpected relay patch') })
        const withExtra = { ...label, shape: { ...shape, props: { text: 'I', unused: undefined } } }
        await expect(session.apply([withExtra])).rejects.toThrow('Storage full')
        expect(a.editorTip()).toBe(journal.revision)
        expect(session.pendingCount).toBe(1)
        journal.commit = commit
        await session.savePending()
        expect(session.pendingCount).toBe(0)
        const drawn = a.editorTip()
        expect(await a.read(drawn, page + '/ink')).toEqual(session.document.serialize())
        expect(session.currentOverlay).toStrictEqual((await a.page(drawn, page)).overlay)
        expect(await a.saveOps(drawn, page, [label])).toBe(drawn)
        await expect(a.saveOps(tip, page, [label])).rejects.toThrow()
        const typed = await a.saveText(drawn, page, before + 'γ')
        await expect(session.apply([label])).rejects.toThrow('Page changed')
        expect(a.editorTip()).toBe(typed)
        await session.disposeAndDrainLocalWrites()
        expect(await a.read(typed, page + '/overlay')).toEqual(await a.read(drawn, page + '/overlay'))
        // A second projection of the same shape would leave unowned native ink.
        const collision = new Changes()
        const fork = (await b.page(second, page)).overlay
        fork.shapes[0]!.shapeId = shape.shapeId
        collision.put(page + '/overlay', undefined, encode(JSON.stringify(fork)))
        collision.put(page + '/ink', await b.read(tip, page + '/ink'), await b.read(second, page + '/ink'))
        const stale = await a.stage('da'.repeat(16), tip, collision, Action.Fork)
        await a.publish(stale)
        // A native stroke reaches the relay while both browsers are offline.
        const pen = RmDocument.parse((await a.read(tip, page + '/ink'))!)
        draw(pen, 75)
        const stroke = new Changes()
        stroke.put(page + '/ink', await a.read(tip, page + '/ink'), pen.serialize())
        await a.publish(await a.stage(live, tip, stroke))
        expect(await a.syncEditor()).toEqual([])
        await expect(a.stageMerge(live, a.head(live)!, stale)).rejects.toThrow('Conflicting shape projections')
        expect(await b.syncEditor()).toEqual([])
        const { doc, overlay } = await b.page(b.editorTip(), page)
        expect(overlay.shapes[0]?.props).toEqual({ text: 'I' })
        expect(auditOverlay(doc, overlay)).toEqual([])
        expect(overlay.shapes.map(s => s.shapeId).sort()).toEqual(['shape:label', 'shape:other'])
        expect(lines(doc.serialize())).toHaveLength(lines(ink).length + 3)
        expect((await b.page(second, page)).overlay.shapes).toHaveLength(1)
        await reader.exchangeEditor()
        expect(reader.editorUpdate()).toBe(b.head(live))
        await reader.syncEditor()
        expect(reader.editorTip()).toBe(b.editorTip())
        reader.close()
        const history = await a.editorHistory(page)
        const cleared = await b.saveOps(b.editorTip(), page, [{ type: 'remove-shape', shapeId: shape.shapeId, version: { ts: 2, actor: 'b' } }])
        expect((await b.page(cleared, page)).overlay.shapes.map(s => s.shapeId)).toEqual(['shape:other'])
        expect((await b.page(drawn, page)).overlay.shapes).toEqual([overlay.shapes[0]!])
        expect(await b.syncEditor()).toEqual([])
        await expect(a.restorePage(page, history.parent, root)).rejects.toThrow()
        expect(await a.pending()).toEqual([bad])
        expect(await a.syncEditor()).toEqual([])
        const reopened = await a.page(a.editorTip(), page)
        expect(auditOverlay(reopened.doc, reopened.overlay)).toEqual([])
        const visible = (data: Uint8Array) => lines(data).filter(line => line.line)
        expect(visible(reopened.doc.serialize())).toHaveLength(visible(ink).length + 2)
        await a.saveOps(a.editorTip(), page, [{
            type: 'release-shape', shapeId: 'shape:other', version: { ts: 3, actor: 'b' },
        }])
        expect(await a.syncEditor()).toEqual([])
        const released = await a.page(a.head(live)!, page)
        expect(released.overlay.shapes).toEqual([])
        expect(released.doc.serialize()).toEqual(reopened.doc.serialize())
        await b.syncEditor()
        const tab = await open(disk)
        const preview = await tab.editorHistory(page)
        const offline = await a.saveText(a.editorTip(), page, before + 'α offline')
        await expect(tab.restorePage(page, preview.parent, root)).rejects.toThrow('Sync your changes')
        tab.close()
        const removed = new Changes()
        removed.put('content', encode(JSON.stringify(content)), encode(JSON.stringify({ ...content, cPages: { pages: [other] } })))
        const gesture = await a.editorPage(page)
        const last = b.head(live)!
        const retired = await b.stage(live, last, removed)
        await b.publish(retired)
        const rewind = new Changes()
        rewind.put('content', await b.read(retired, 'content'), await b.read(last, 'content'))
        await expect(b.stage(live, retired, rewind, Action.Restore, last)).rejects.toBe('Revision does not follow this history')
        await expect(b.saveText(b.editorTip(), page, 'hidden')).rejects.toThrow('Page was retired')
        // The gesture is still active. Exchange without installing a new canvas.
        expect(await a.exchangeEditor()).toEqual([offline])
        await expect(a.stage(live, retired, new Changes(), Action.Merge, offline))
            .rejects.toBe('Concurrent page retirement')
        await expect(a.editorHistory(page)).rejects.toThrow('no longer')
        expect(a.head(live)).toBe(retired)
        expect(await a.text(offline, page)).toBe(before + 'α offline')
        const kept = await gesture.commit(offline, [{ type: 'edit-root-text', inserts: [{ afterKey: null, text: 'λ' }] }])
        const held = await a.syncEditor()
        expect(held).toEqual([kept.revision])
        expect(await a.text(kept.revision, page)).toContain('λ')
        const current = await a.editorHistory(other.id, held)
        expect(current.separate).toEqual([])
        expect(current.removed).toEqual([{ page, revision: kept.revision, number: 1 }])
        const copy = current.removed[0]!
        const retained = await a.editorPage(copy.page, copy.revision)
        expect(pageText(retained.doc)).toContain('λ')
        await expect(retained.commit(retained.revision, [])).rejects.toThrow('Read-only page')
        await expect(a.restorePage(other.id, current.parent, copy.revision)).rejects.toThrow('Page history changed')
        expect(a.editorTip()).toBe(current.parent)
        expect(await a.pages(a.head(live)!)).toEqual([other.id])
        const fresh = await open()
        try {
            const history = await fresh.editorHistory(other.id, await fresh.syncEditor())
            expect(history.removed).toEqual([copy])
            expect(await fresh.text(copy.revision, copy.page)).toContain('λ')
        } finally { fresh.close() }
    } finally {
        a.close()
        b.close()
        relay.stop()
    }
})

test('a saved replacement key opens the same history after a lost reply', async () => {
    process.env.WEFT_PASSWORD = 'change-keys'
    const root = mkdtempSync(join(tmpdir(), 'weft-owner-'))
    const server = startCloud({ port: 0, db: join(root, 'db'), testLocal: true })
    const origin = 'http://127.0.0.1:' + server.port
    let writes = 0
    const proxy = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
        const { pathname, search } = new URL(request.url)
        request.headers.delete('host')
        request.headers.set('origin', origin)
        const reply = await fetch(origin + pathname + search, request)
        if (pathname !== '/api/encrypted/rotate') return reply
        ++writes
        return reply.ok ? new Response(null, { status: 502 }) : reply
    } })
    try {
        const relay = 'http://127.0.0.1:' + proxy.port
        const login = await fetch(origin + '/api/login', { method: 'POST', body: '{"password":"change-keys"}' })
        const { token } = await login.json()
        const auth = async () => token
        const disk = new MemoryStorage()
        const library = await Library.create(relay, auth, disk)
        const doc = await library.createItem('notebook', 'Practice')
        const paused = await library.createItem('notebook', 'Paused')
        await library.setSync(paused, false)
        const old = library.keyFile
        const tablet = library.tabletProfile('che_' + '73'.repeat(32))
        const offline = new MemoryStorage()
        const openPeer = (file: string) => Library.recover(file, relay, auth, offline)
        const peer = await openPeer(old)
        const { book: local, tip: before } = await peer.open(doc)
        const page = (await local.pages(before))[0]!
        const saved = await local.saveText(before, page, 'first')
        const author = local.editorAuthor
        await local.saveText(saved, page, 'offline')
        const abandoned = await local.stage('bd'.repeat(16), before, edit('', 'old key'), Action.Fork)
        await expect(local.discardStaged(abandoned)).rejects.toThrow('No superseded proposal')
        await expect(local.createDraft('\ud800', before)).rejects.toThrow()
        const named = await local.createDraft('  Projet α  ', before)
        await local.saveDraft(named.branch, named.revision, edit('', 'private copy'))
        await expect(local.retireDraft(named.branch, named.revision)).rejects.toThrow()
        local.close()
        peer.close()
        const stale = await library.prepareRotation()
        const { book, tip, keyFile: original } = await library.open(doc)
        const other = await Library.create(relay, auth, new MemoryStorage())
        await other.add([original])
        const draftTip = await book.saveDraft(draft, tip, edit('', 'private'))
        await expect(library.prepareRotation()).rejects.toThrow('Sync pending edits to “Practice” first.')
        await expect(stale.activate(stale.keyFile)).rejects.toMatchObject({ status: 409 })
        await book.flushDraft(draft)
        const change = await library.prepareRotation()
        await expect(change.activate(old)).rejects.toThrow('Choose the new')
        expect(writes).toBe(0)
        await expect(change.activate(change.keyFile, async () => { throw Error('Lost confirmation') }))
            .rejects.toThrow('Lost confirmation')
        const current = await change.activate(change.keyFile, async saved => { expect(saved).toBe(change.keyFile) })
        expect(writes).toBe(1)
        expect(current.keyFile).toBe(change.keyFile)
        await expect(current.open(paused)).rejects.toMatchObject({ status: 423 })
        const renewed = current.renewTablet(JSON.stringify(tablet))
        expect(renewed.sync).toEqual(tablet.sync)
        expect(renewed.directory.from).toBe(tablet.directory.from)
        expect(renewed.directory.key).toBe(JSON.parse(change.keyFile).key)
        expect(() => current.renewTablet(JSON.stringify({ ...tablet, sync: { ...tablet.sync, relay: 'https://elsewhere.example' } }))).toThrow()
        const { book: writer, keyFile: rotated } = await current.open(doc)
        await expect(other.open(doc)).rejects.toBeDefined()
        await other.add([rotated])
        const fixed = other.keyFile
        await other.add([rotated])
        await expect(other.add([original])).rejects.toBeDefined()
        expect(other.keyFile).toBe(fixed)
        expect((await other.prepareRotation()).keyFile).toBeTruthy()
        other.close()
        const next = await writer.saveDraft(draft, draftTip, edit('private', 'revised'))
        await writer.flushDraft(draft)
        writer.close()
        await expect(book.pull()).rejects.toBeDefined()
        book.close()
        current.close()
        const reopen = (file: string) => Library.recover(file, relay, auth, new MemoryStorage())
        await expect(reopen(old)).rejects.toBeDefined()
        const updated = await openPeer(change.keyFile)
        const { book: unsent } = await updated.open(doc)
        expect(unsent.editorAuthor).toBe(author)
        expect((await offline.keys('')).some(key => key.endsWith('/' + saved))).toBe(false)
        await unsent.discardStaged(abandoned)
        expect((await unsent.pending()).length).toBe(4)
        const [resumed] = unsent.drafts()
        const revision = unsent.head(named.branch)
        expect(revision).toBeString()
        expect(resumed).toEqual({ branch: named.branch, name: 'Projet α', revision: revision! })
        await unsent.flushDraft(named.branch)
        await unsent.syncEditor()
        unsent.close()
        updated.close()
        const fresh = await reopen(change.keyFile)
        const { book: reader, tip: live } = await fresh.open(doc)
        expect(await reader.text(live, page)).toBe('offline')
        expect(await reader.text((await reader.editorHistory(page)).versions[1]!, page)).toBe('first')
        expect(await reader.read(draftTip, 'page/text')).toEqual(encode('private'))
        expect(await reader.read(next, 'page/text')).toEqual(encode('revised'))
        expect(reader.drafts()).toEqual([resumed!])
        await expect(reader.retireDraft(named.branch, resumed!.revision)).rejects.toThrow()
        await expect(reader.stage(named.branch, resumed!.revision, new Changes(), Action.Retire)).rejects.toThrow()
        await expect(reader.stage(named.branch, resumed!.revision, edit('private copy', 'new'))).rejects.toThrow()
        await expect(reader.stage('df'.repeat(16), live, new Changes(), Action.Fork, 'ownerless')).rejects.toThrow()
        const owner = await openPeer(change.keyFile)
        const { book: mine, library: scope } = await owner.open(doc)
        await expect(mine.stage(named.branch, resumed!.revision, new Changes(), Action.Restore, live)).rejects.toThrow()
        const proposal = await reader.stageMerge(scope, live, resumed!.revision)
        await expect(reader.discardStaged(proposal!)).rejects.toThrow('No superseded proposal')
        const retired = await mine.retireDraft(named.branch, resumed!.revision)
        expect(mine.drafts()[0]?.revision).toBe(retired)
        await expect(mine.saveDraft(named.branch, retired, edit('private copy', 'new'))).rejects.toBeDefined()
        await mine.flushDraft(named.branch)
        mine.close()
        owner.close()
        await reader.pull()
        expect(reader.drafts()).toEqual([])
        expect(reader.head(scope)).toBe(live)
        expect(reader.head(named.branch)).toBe(retired)
        await reader.discardStaged(proposal!)
        expect(await reader.read(resumed!.revision, 'page/text')).toEqual(encode('private copy'))
        const empty = await reader.createDraft('Outline', live)
        await reader.flushDraft(empty.branch)
        expect(await reader.stageMerge(scope, live, empty.revision)).toBeUndefined()
        expect(await reader.pending()).toEqual([])
        const written = await reader.saveDraft(empty.branch, empty.revision, edit('', 'ready'))
        await reader.flushDraft(empty.branch)
        const published = await reader.stageMerge(scope, live, written)
        await reader.publish(published!)
        expect(await reader.read(reader.head(scope)!, 'page/text')).toEqual(encode('ready'))
        reader.close()
        fresh.close()
    } finally {
        delete process.env.WEFT_PASSWORD
        proxy.stop(true)
        server.stop()
        rmSync(root, { recursive: true, force: true })
    }
})

function canvasLabel(shapeId: string, kind: 'text' | 'arrow' = 'text', x = 10) {
    const points = polylineToPoints([{ x, y: 20 }, { x, y: 40 }], { width: 40 })
    return {
        type: 'upsert-shape' as const, parts: [{ partKey: 'glyph:0', strokes: [{ points, color: 'black' }] }],
        shape: { shapeId, kind, props: { text: 'I' }, x, y: 20, rotation: 0,
            renderRevision: 'I' + x, version: { ts: x / 10, actor: 'a' } },
    }
}

test('ink survives a merge beyond the native text layout budget without expanding deleted runs', async () => {
    const relay = startCloud({ port: 0, testLocal: true })
    const credential = newNotebookKey('http://127.0.0.1:' + relay.port)
    const { key } = relay.store.mintApiKey('user', 'text')
    const open = () => Notebook.open(credential, async () => key, new MemoryStorage())
    const a = await open(), b = await open()
    try {
        const page = crypto.randomUUID(), live = credential.library
        const doc = RmDocument.empty(page)
        createRootText(doc)
        insertText(doc, null, 'x', { authorUuid: page })
        const run = doc.rootTextBlock!.textItems[0]!
        run.value = null
        run.deletedLength = 131070
        const seed = new Changes()
        seed.put('content', undefined, encode(JSON.stringify({ fileType: 'notebook', formatVersion: 2,
            cPages: { pages: [{ id: page, idx: { value: 'aa' } }] } })))
        seed.put(page + '/ink', undefined, doc.serialize())
        const root = await a.stage(live, 'new', seed)
        await a.publish(root)
        await b.pull()
        for (const [book, text] of [[a, 'AA'], [b, 'BB']] as const)
            await book.saveOps(root, page, [{ type: 'edit-root-text', inserts: [{ afterKey: null, text }] }])
        await a.syncEditor(live)
        await b.syncEditor(live)
        await a.pull()
        const c = await open()
        try {
            await c.pull()
            const session = new OfflineSession(await c.editorPage(page), () => {})
            const text = writeBlocks([session.document.rootTextBlock!])
            const history = await c.editorHistory(page)
            const preview = await c.editorPage(page, history.versions[0]!)
            expect(writeBlocks([preview.doc.rootTextBlock!])).toEqual(text)
            await expect(preview.commit(preview.revision, [])).rejects.toThrow('Read-only page')
            expect(session.visibleText).toBeUndefined()
            expect(() => pageText(session.document)).toThrow('Page exceeds the text editing limit')
            expect(session.canEditText).toBe(false)
            await expect(c.saveText(session.localRevision, page, 'replace')).rejects.toMatchObject({ status: 413 })
            await expect(session.apply([{ type: 'edit-root-text' }])).rejects.toMatchObject({ status: 413 })
            await session.apply([{ type: 'paste-ink', source: draw(RmDocument.empty(page), 42).line! }])
            await c.syncEditor(live)
            const reopened = await open()
            try {
                await reopened.pull()
                const { doc } = await reopened.editorPage(page)
                expect(writeBlocks([doc.rootTextBlock!])).toEqual(text)
                const group = doc.blocks.find(b => b.type === 'treeNode')!
                if (group.type !== 'treeNode') throw Error('Missing group')
                const stamp = crdtId(1, 200000)
                group.anchorId = lww(stamp, run.itemId)
                group.anchorType = lww(stamp, 2)
                group.anchorThreshold = lww(stamp, 35)
                group.anchorOriginX = lww(stamp, -464)
                expect(() => parseTextPage(doc.serialize(), true)).toThrow('Page exceeds the text editing limit')
                expect(doc.blocks.some(b => b.type === 'sceneLineItem' && b.itemId.part2 > 131070)).toBe(true)
            } finally { reopened.close() }
        } finally { c.close() }
    } finally { a.close(); b.close(); relay.stop(); relay.store.close() }
})

test('a failed canvas move keeps the selected ink when another tab takes its provisional clocks', async () => {
    const cloud = startCloud({ port: 0, testLocal: true })
    const { key } = cloud.store.mintApiKey('user', 'script')
    try {
        for (const peer of [false, true]) {
            const profile = newNotebookKey('http://127.0.0.1:' + cloud.port)
            const page = crypto.randomUUID(), disk = new MemoryStorage()
            const open = () => Notebook.open(profile, async () => key, disk)
            const a = await open()
            const root = await a.stage(profile.library, 'new', blankNotebook(crypto.randomUUID(), 'Ink', '', page))
            await a.publish(root)
            const paste = (x: number) => ({ type: 'paste-ink' as const, source: draw(RmDocument.empty(page), x).line! })
            await a.saveOps(root, page, [paste(10), paste(20)])
            await a.syncEditor()
            const b = await open()
            try {
                const journal = await a.editorPage(page)
                const items = journal.doc.blocks.flatMap(block => block.type === 'sceneLineItem' ? [{
                    ref: { authorUuid: journal.authorUuid, clock: block.itemId.part2 },
                    points: [], translation: { x: 1, y: 0 },
                }] : [])
                expect(items).toHaveLength(2)
                let selected = items.map(item => item.ref)
                const session = new OfflineSession(journal, (_, __, remapped) => {
                    selected = selected.map(ref => remapped?.get(itemRefKey(ref)) ?? ref)
                })
                const save = disk.commitSave
                disk.commitSave = async () => { throw Error('Full') }
                await expect(session.apply([{ type: 'transform-ink', items }], () => {
                    selected = items.map(item => session.nativeTarget(item)!)
                })).rejects.toThrow('Full')
                disk.commitSave = save
                const provisional = selected
                if (peer) await b.saveOps(b.editorTip(), page, [paste(30)])
                await session.savePending()
                expect(session.pendingCount).toBe(0)
                expect(selected).toEqual(items.map(item => session.nativeTarget(item)!))
                expect(selected[0]!.clock).toBe(provisional[0]!.clock + Number(peer))
                await session.apply([{ type: 'remove-ink', items: selected }])
                expect(await a.syncEditor()).toEqual([])
                const { doc } = await a.page(a.head(profile.library)!, page)
                const marks = [...doc.tree().walk()].flatMap(([, item]) => item.kind === 'line' ? [item.points[0]!.x] : [])
                expect(marks).toEqual(peer ? [30] : [])
            } finally { a.close(); b.close() }
        }
    } finally { cloud.stop(); cloud.store.close() }
})

test('offline tabs append independent canvas shapes to one durable editor', async () => {
    const cloud = startCloud({ port: 0, testLocal: true })
    const { key } = cloud.store.mintApiKey('user', 'script')
    const profile = newNotebookKey('http://127.0.0.1:' + cloud.port)
    const disk = new MemoryStorage(), page = crypto.randomUUID()
    const open = (store = disk) => Notebook.open(profile, async () => key, store)
    const a = await open()
    try {
        const root = await a.stage(profile.library, 'new', blankNotebook(crypto.randomUUID(), 'Tabs', '', page))
        await a.publish(root)
        const b = await open()
        const first = await a.editorPage(page), second = await b.editorPage(page)
        const x = await first.commit(root, [canvasLabel('one')])
        await expect(second.commit(root, [canvasLabel('one')])).rejects.toThrow('Cannot advance draft')
        expect(b.editorTip()).toBe(root)
        let patches = 0
        const session = new OfflineSession(second, () => { patches++ })
        await session.apply([canvasLabel('two', 'arrow')])
        expect(patches).toBe(1)
        expect(session.currentOverlay.shapes.map(s => s.shapeId)).toEqual(['one', 'two'])
        await expect(second.commit(root, [canvasLabel('two')])).rejects.toThrow('Page changed')
        await session.apply([canvasLabel('three')])
        const next = await first.commit(x.revision, [canvasLabel('four')])
        expect(b.editorAuthor).toBe(first.authorUuid)
        expect(next.overlay.shapes.map(s => s.rendered[0]!.items[0]!.authorUuid)).toEqual([
            first.authorUuid, second.authorUuid, second.authorUuid, first.authorUuid,
        ])
        await session.disposeAndDrainLocalWrites()
        a.close()
        b.close()
        const reopened = await open()
        expect(reopened.editorTip()).toBe(next.revision)
        expect(await reopened.syncEditor()).toEqual([])
        const fresh = await open(new MemoryStorage())
        await fresh.pull()
        expect((await fresh.page(fresh.editorTip(), page)).overlay.shapes.map(s => s.shapeId).sort())
            .toEqual(['four', 'one', 'three', 'two'])
        // Neither tab may lose the next edit if one removes an object
        // while the other is offline. Reverse the order on the next save.
        const peer = await open()
        const left = new OfflineSession(await reopened.editorPage(page), () => {})
        const right = new OfflineSession(await peer.editorPage(page), () => {})
        await left.apply([canvasLabel('new')])
        await right.apply([{ type: 'remove-shape', shapeId: 'one', version: { ts: 2, actor: 'b' } }, canvasLabel('end')])
        await left.apply([canvasLabel('last', 'arrow')])
        expect(left.pendingCount + right.pendingCount).toBe(0)
        const ids = ['end', 'four', 'last', 'new', 'three', 'two']
        expect(left.currentOverlay.shapes.map(s => s.shapeId).sort()).toEqual(ids)
        peer.close()
        await reopened.syncEditor()
        await fresh.syncEditor()
        expect((await fresh.page(fresh.editorTip(), page)).overlay.shapes.map(s => s.shapeId).sort()).toEqual(ids)
        // Another client published an addition. The first tab adopts it and
        // advances the local feed and editor pointer while this tab is offline.
        const waiting = await open()
        const journal = await waiting.editorPage(page)
        await fresh.saveOps(fresh.editorTip(), page, [canvasLabel('five')])
        await fresh.syncEditor()
        await reopened.syncEditor()
        await waiting.pull()
        const unchanged = canvasLabel('three')
        unchanged.shape.version.ts++
        const followed = await journal.commit(journal.revision, [unchanged])
        expect(waiting.editorTip()).toBe(followed.revision)
        const sixth = await journal.commit(followed.revision, [canvasLabel('six')])
        expect(sixth.overlay.shapes.map(s => s.shapeId).sort()).toEqual([...ids, 'five', 'six'].sort())
        await waiting.syncEditor()
        await reopened.syncEditor()
        // The heading refers to a newline minted by the first operation in
        // the batch. Another writer allocates the same clock for a stroke.
        const column = new OfflineSession(await waiting.editorPage(page), () => {})
        await reopened.saveOps(reopened.editorTip(), page, [canvasLabel('pen')])
        await column.applyStableLocalBatch(stage => {
            stage({ type: 'edit-root-text', create: {}, inserts: [{ afterKey: null, text: 'α🖋\nTitle' }] })
            const line = rootTextCharPositions(column.document.rootTextBlock!.text).find(c => c.offset === -1)!
            stage({ type: 'edit-root-text', styles: [[crdtIdKey(line.id), ParagraphStyle.HEADING]] })
        })
        expect(await waiting.syncEditor()).toEqual([])
        await fresh.syncEditor()
        const view = await fresh.page(fresh.editorTip(), page)
        expect(linearizeRootText(view.doc.rootTextBlock!.text)[1]!.style).toBe(ParagraphStyle.HEADING)
        expect(view.overlay.shapes.some(s => s.shapeId === 'pen')).toBe(true)
        await reopened.syncEditor()
        const old = await waiting.editorPage(page)
        await reopened.restorePage(page, reopened.head(profile.library)!, root)
        await reopened.syncEditor()
        const late = await old.commit(old.revision, [canvasLabel('late')])
        const held = await waiting.syncEditor()
        expect(held).toContain(late.revision)
        expect((await waiting.page(late.revision, page)).overlay.shapes.some(s => s.shapeId === 'late')).toBe(true)
        expect((await waiting.page(waiting.editorTip(), page)).overlay.shapes).toHaveLength(0)
        await waiting.saveOps(waiting.editorTip(), page, [canvasLabel('after')])
        await waiting.syncEditor()
        await fresh.syncEditor()
        expect((await fresh.page(fresh.editorTip(), page)).overlay.shapes.map(s => s.shapeId)).toEqual(['after'])
        waiting.close()
        fresh.close()
        reopened.close()
    } finally { cloud.stop() }
})

test('a detached label follows a multi-selection erase and a peer erase in either order', async () => {
    const cloud = startCloud({ port: 0, testLocal: true })
    const { key } = cloud.store.mintApiKey('user', 'script')
    try {
        for (const first of [true, false]) {
            const profile = newNotebookKey('http://127.0.0.1:' + cloud.port)
            const open = () => Notebook.open(profile, async () => key, new MemoryStorage(), undefined, 'online')
            const a = await open(), page = crypto.randomUUID()
            const root = await a.stage(profile.library, 'new', blankNotebook(crypto.randomUUID(), 'Book', '', page))
            await a.publish(root)
            const label = canvasLabel('label')
            const richText = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'abcd' }] }] }
            const parts = [0, 1, 2, 3].map(i => ({ partKey: 'glyph:' + i, strokes: canvasLabel('', 'text', 10 + i * 20).parts[0]!.strokes }))
            await a.saveOps(root, page, [{ ...label, parts, shape: { ...label.shape, props: { richText } } }, canvasLabel('other')])
            const view = await a.page(a.editorTip(), page)
            const erase = (i: number) => ({ type: 'remove-ink' as const, items: view.overlay.shapes[0]!.rendered[i]!.items })
            await a.saveOps(a.editorTip(), page, [erase(1)])
            expect(await a.syncEditor()).toEqual([])
            const b = await open()
            await a.saveOps(a.editorTip(), page, [erase(3), { type: 'remove-shape', shapeId: 'other', version: { actor: 'a', ts: 3 } }])
            await b.saveOps(b.editorTip(), page, [erase(2)])
            for (const book of first ? [a, b] : [b, a]) {
                expect(await book.syncEditor()).toEqual([])
                book.close()
            }
            const reader = await open()
            const { doc, overlay } = await reader.page(reader.editorTip(), page)
            expect(overlay.shapes).toMatchObject([{ shapeId: 'label', props: { richText: { content: [{ content: [{ text: 'a' }] }] } } }])
            expect(auditOverlay(doc, overlay)).toEqual([])
            reader.close()
        }
    } finally { cloud.stop() }
})

test('a tablet drag, a new label and an opacity change agree in any delivery order', async () => {
    const relay = startCloud({ port: 0, testLocal: true })
    const { key } = relay.store.mintApiKey('user', 'script')
    try {
        for (const order of ['012', '021', '102', '120', '201', '210']) {
            const profile = newNotebookKey('http://127.0.0.1:' + relay.port)
            const open = () => Notebook.open(profile, async () => key, new MemoryStorage(), undefined, 'online')
            const a = await open(), page = crypto.randomUUID()
            const root = await a.stage(profile.library, 'new', blankNotebook(crypto.randomUUID(), 'Book', '', page))
            await a.publish(root)
            const label = canvasLabel('label')
            await a.saveOps(root, page, [{ ...label, shape: { ...label.shape, coordinateSpace: 'page' } }])
            await a.syncEditor()
            const b = await open(), c = await open()
            const shape = (await a.page(a.editorTip(), page)).overlay.shapes[0]!
            const ref = shape.rendered[0]!.items[0]!
            await a.saveOps(a.editorTip(), page, [{
                type: 'transform-ink', items: [{ ref, points: [], translation: { x: 226, y: 0 } }],
            }])
            await b.saveOps(b.editorTip(), page, [canvasLabel('other')])
            await c.saveOps(c.editorTip(), page, [{
                type: 'set-opacity', shapeId: 'label', version: { ts: 5, actor: 'c' }, opacity: 0.5,
            }])
            for (const i of order) {
                const writer = [a, b, c][+i]!
                expect(await writer.syncEditor()).toEqual([])
                writer.close()
            }
            const fresh = await open()
            const { overlay, doc } = await fresh.page(fresh.editorTip(), page)
            expect(overlay.shapes).toHaveLength(2)
            expect(overlay.shapes.find(s => s.shapeId === 'label')).toMatchObject({ x: 154, opacity: 0.5 })
            expect(auditOverlay(doc, overlay)).toEqual([])
            fresh.close()
        }
    } finally { relay.stop() }
})

for (const reconnect of ['first', 'second', 'restart']) test('offline moves of one label survive reconnect via ' + reconnect, async () => {
    const relay = startCloud({ port: 0, testLocal: true })
    const { key } = relay.store.mintApiKey('user', 'script')
    const profile = newNotebookKey('http://127.0.0.1:' + relay.port)
    const disk = new MemoryStorage(), page = crypto.randomUUID()
    const open = (store = disk) => Notebook.open(profile, async () => key, store, undefined, 'online')
    const move = (x: number, shapeId = 'label') => canvasLabel(shapeId, 'text', x)
    try {
        const a = await open()
        const first = crypto.randomUUID()
        const root = await a.stage(profile.library, 'new', blankNotebook(crypto.randomUUID(), 'Tabs', '', first))
        await a.publish(root)
        const order = await a.saveOrder(root, [first, page], { add: page })
        await a.saveOps(order, page, [move(10)])
        if (reconnect === 'second') await a.syncEditor()
        const b = await open()
        const left = new OfflineSession(await a.editorPage(page), () => {})
        const right = new OfflineSession(await b.editorPage(page), () => {})
        await left.apply([move(20)])
        await right.apply([move(30)])
        if (reconnect === 'second') {
            const back = move(10)
            back.shape.version.ts = 4
            await right.apply([back])
        }
        await left.apply([move(40, 'left')])
        await right.apply([move(50, 'right')])
        if (reconnect !== 'first') a.close()
        if (reconnect !== 'second') b.close()
        const client = reconnect === 'restart' ? await open() : reconnect === 'first' ? a : b
        expect(await client.syncEditor()).toEqual([])
        await client.exchangeEditor()
        client.close()
        expect((await disk.keys('')).filter(k => k.startsWith('outbox/') || k.includes('/draft/'))).toEqual([])
        const fresh = await open(new MemoryStorage())
        expect(await fresh.pages(fresh.editorTip())).toEqual([first, page])
        const { doc, overlay } = await fresh.page(fresh.editorTip(), page)
        expect(overlay.shapes.map(s => s.x).sort()).toEqual([reconnect === 'second' ? 10 : 30, 40, 50])
        expect(auditOverlay(doc, overlay)).toEqual([])
        expect([...doc.tree().walk()].filter(([, item]) => item.kind === 'line')).toHaveLength(3)
        const history = await fresh.editorHistory(page)
        const views = await Promise.all(history.versions.map(id => fresh.page(id, page)))
        expect(views.some(v => v.overlay.shapes.some(s => s.x === 20))).toBe(true)
        if (reconnect === 'restart') {
            // A fresh browser has no writer. One tab pulls page two
            // between opening page one and making the first local mark.
            const shared = new MemoryStorage()
            const tab = await open(shared), sibling = await open(shared)
            const canvas = await tab.editorPage(first)
            await fresh.saveOps(fresh.editorTip(), page, [move(60, 'peer')])
            await fresh.syncEditor()
            await sibling.pull()
            await canvas.commit(canvas.revision, [move(70, 'local')])
            tab.close()
            expect(await sibling.syncEditor()).toEqual([])
            sibling.close()
            await fresh.syncEditor()
            expect((await fresh.page(fresh.editorTip(), first)).overlay.shapes[0]?.x).toBe(70)
            expect((await fresh.page(fresh.editorTip(), page)).overlay.shapes).toHaveLength(4)
        }
        fresh.close()
    } finally { relay.stop() }
})

test('encrypted page names follow the page, independently of ink and native order', async () => {
    const relay = startCloud({ port: 0, testLocal: true })
    const origin = 'http://127.0.0.1:' + relay.port
    const { key } = relay.store.mintApiKey('owner', 'editor')
    const token = async () => key
    const source = newNotebookKey(origin), disk = new MemoryStorage()
    const open = (cache = new MemoryStorage()) => Notebook.open(source, token, cache)
    const page = crypto.randomUUID(), other = crypto.randomUUID()
    const first = await open(disk), peer = await open()
    try {
        const root = await first.stage(source.library, 'new', blankNotebook(crypto.randomUUID(), 'Book', '', page))
        await first.publish(root)
        const before = await first.saveOrder(root, [page, other], { add: other })
        expect(await first.syncEditor()).toEqual([])
        await peer.pull()
        const nav = await first.navigation(first.editorTip())
        const sibling = await open(disk)
        const otherTab = await sibling.navigation(sibling.editorTip())
        await nav.remember(other)
        const view = { x: 40, y: -15, z: 1.5 }
        const secondView = { x: 60, y: 22, z: 2 }
        await Promise.all([nav.camera(page).save(view), otherTab.camera(other).save(secondView)])
        const both = await sibling.navigation(sibling.editorTip())
        expect(both.camera(page).initial).toMatchObject(view)
        expect(both.camera(other).initial).toMatchObject(secondView)
        sibling.close()
        await nav.camera(page).save(view)
        const [key] = (await disk.keys('')).filter(k => k.endsWith('/cache/cameras'))
        expect(new TextDecoder().decode((await disk.get(key!))!)).not.toContain(page)
        expect((await peer.navigation(peer.editorTip())).camera(page).initial).toBeUndefined()
        const [slot] = (await disk.keys('')).filter(k => k.endsWith('/cache/position'))
        expect(new TextDecoder().decode((await disk.get(slot!))!)).not.toContain(other)
        expect((await peer.navigation(peer.editorTip())).index).toBe(0)
        const label = '注記 • ✓'
        const at = first.editorTip()
        const named = await first.renamePage(at, page, ' ' + label + ' ')
        expect(await first.renamePage(named, page, label)).toBe(named)
        await expect(first.renamePage(at, other, 'Stale')).rejects.toThrow('Page changed')
        await expect(first.renamePage(named, other, '   ')).rejects.toThrow()
        await expect(first.renamePage(named, other, '😃'.repeat(129))).rejects.toThrow()
        await expect(first.renamePage(named, other, '\ud800')).rejects.toThrow()
        expect(await first.read(named, 'content')).toEqual(await first.read(before, 'content'))
        expect(await first.read(named, page + '/ink')).toEqual(await first.read(before, page + '/ink'))
        first.close()
        const local = await open(disk)
        try {
            const reopened = await local.navigation(local.editorTip())
            expect(reopened).toMatchObject({ names: { [page]: label }, index: 1 })
            expect(reopened.camera(page).initial).toMatchObject(view)
            expect(reopened.camera(other).initial).toMatchObject(secondView)
            const written = await peer.saveText(peer.editorTip(), page, 'Ink')
            await peer.renamePage(written, other, 'Second')
            expect(await peer.syncEditor()).toEqual([])
            expect(await local.syncEditor()).toEqual([])
            const live = local.head(source.library)!
            expect(await local.pageNames(live)).toEqual({ [page]: label, [other]: 'Second' })
            expect(await local.text(live, page)).toBe('Ink')
            await local.publish(await local.stageRestore(source.library, live, root, page))
            await local.syncEditor()
            const restored = local.editorTip()
            expect(await local.text(restored, page)).toBe('')
            expect(await local.pageNames(restored)).toEqual({ [page]: label, [other]: 'Second' })
            const reordered = await local.saveOrder(restored, [other, page])
            expect(await local.pageNames(reordered)).toEqual({ [page]: label, [other]: 'Second' })
            const retired = await local.saveOrder(reordered, [other], { retire: page })
            await expect(local.renamePage(retired, page, label)).rejects.toThrow('Page is no longer')
            expect(await local.pageNames(retired)).toEqual({ [other]: 'Second' })
            expect(await local.pageNames(root)).toEqual({})
            // A newer native open supersedes this browser, even on the same native page.
            const head = local.head(source.library)!
            const content = await local.read(head, 'content')
            const doc = JSON.parse(new TextDecoder().decode(content))
            doc.cPages.lastOpened.timestamp = '1:9'
            const edit = new Changes()
            edit.put('content', content, encode(JSON.stringify(doc)))
            const changed = await local.stage(source.library, head, edit)
            await local.publish(changed)
            expect((await local.navigation(changed)).index).toBe(0)
            expect((await local.navigation(restored)).index).toBe(0)
        } finally { local.close() }
    } finally { first.close(); peer.close(); relay.stop() }
})

test('a shared template follows the notebook without replacing a peer’s ink', async () => {
    const relay = startCloud({ port: 0, testLocal: true })
    const endpoint = 'http://127.0.0.1:' + relay.port
    const { key } = relay.store.mintApiKey('owner', 'editor')
    const token = async () => key
    const library = await Library.create(endpoint, token, new MemoryStorage())
    const document = await library.createItem('notebook', 'Design')
    const root = await Notebook.open(JSON.parse(library.keyFile), token, new MemoryStorage(), undefined, 'online')
    try {
        const files = encode(JSON.stringify({ Grid: ['tablet', 'template', btoa('{"items":[]}')] }))
        const changes = new Changes()
        changes.put('templates', undefined, files)
        await root.publish(await root.stage(library.id, root.head(library.id)!, changes))
        await library.refresh()
        expect(await library.templates()).toEqual(files)
        const { book, tip, keyFile } = await library.open(document)
        const { book: other } = await Notebook.recover(keyFile, endpoint, token, new MemoryStorage())
        try {
            const page = (await book.pages(tip))[0]!
            expect(await book.setTemplate(tip, page, 'Blank')).toBe(tip)
            await expect(book.setTemplate(tip, page, '../bad')).rejects.toBeTruthy()
            const edit = await book.setTemplate(tip, page, 'Grid')
            expect(await book.read(edit, page + '/ink')).toEqual(await book.read(tip, page + '/ink'))
            await other.saveText(tip, page, 'Idea')
            await other.syncEditor()
            expect(await book.syncEditor()).toEqual([])
            expect(await book.text(book.editorTip(), page)).toBe('Idea')
            expect((await book.editorPage(page)).template).toBe('Grid')
        } finally { book.close(); other.close() }
    } finally { root.close(); library.close(); relay.stop() }
})

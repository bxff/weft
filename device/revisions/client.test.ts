import { inventory } from '../../apps/cloud/src/pack-store'
import { SyncPass, syncPass } from './transfer'
import { testDatabase } from '../../apps/cloud/test/postgres'
import { beforeAll, expect, spyOn, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { serveApiKey, localProof } from './examples/http'
import { Vault, Kind, merge_scene, parse_recovery_key } from '../target/revisions/weft_revisions.js'
import { crdtId, Pen, PenColor, RmDocument } from '../../packages/rm-format/src/index'
import { polylineToPoints } from '../../packages/rm-ink/src/points'
import { applyOps } from '../../packages/sync-engine/src/apply-ops'
import { OfflineSession } from '../../packages/sync-engine/src/offline-session'
import { startCloud } from '../../apps/cloud/src/server'
import { Changes, blankNotebook, Library, MemoryStorage, Notebook, init, newNotebookKey } from './client'

const encode = (s: string) => new TextEncoder().encode(s)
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
            const ref = (doc: RmDocument, id: ReturnType<typeof crdtId>) =>
                [doc.authorTable().get(id.part1),id.part2]
            expect(ref(merged,placed.rightId)).toEqual(ref(source,anchor.itemId))
            expect(ref(merged,placed.parentId)).toEqual(ref(source,anchor.parentId))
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

test('repair replays originals into open tabs even when the signed inventory stays the same', async () => {
    await using db = await testDatabase()
    const cloud = await startCloud({ db: db.url, port: 0, testLocal: true })
    try {
        const { key } = await cloud.store.mintApiKey('user', 'script')
        const profile = newNotebookKey('http://127.0.0.1:' + cloud.port)
        const page = crypto.randomUUID()
        const disk = new MemoryStorage()
        const open = (store = disk) => Notebook.open(profile, async () => key, store)
        const book = await open(), tab = await open(), witness = await open(new MemoryStorage())
        try {
            const root = await book.stage(profile.library, 'new', blankNotebook(crypto.randomUUID(), 'Repair', '', page))
            await book.publish(root)
            await book.pull()
            await book.editorPage(page)
            await tab.pull()
            await tab.editorPage(page)
            await witness.pull()
            await witness.main.verifyPeers()
            const path = (await disk.keys('v3/' + profile.library + '/save/'))[0]!
            const original = await disk.get(path)
            expect(original).toBeTruthy()
            for (const [damage, evict] of [[encode('{}'), false], [encode('bad body'), true]] as const) {
                const prepared = tab.editorRepair
                await book.main.cache.hold()
                await disk.set(path, damage)
                expect(await book.main.verifyPeers()).toBe('checked')
                expect(JSON.parse(new TextDecoder().decode((await disk.get(path))!))).toEqual(JSON.parse(new TextDecoder().decode(original!)))
                if (evict) {
                    expect(await book.main.prune()).toBeTrue()
                    expect(await disk.get(path)).toBeNull()
                    await tab.exchangeEditor()
                } else await tab.main.local()
                const next = tab.editorUpdate()!
                expect(next).toBeTruthy()
                await expect(tab.adoptEditor(tab.editorTip(), next, prepared)).rejects.toThrow('Page changed')
                for (const open of [book, tab]) {
                    const target = open.editorUpdate()!
                    expect(target).toBeTruthy()
                    await open.adoptEditor(open.editorTip(), target, open.editorRepair)
                    expect(open.editorUpdate()).toBeUndefined()
                    expect(open.main.disagreement).toBeFalse()
                }
            }
        } finally { book.close(); tab.close(); witness.close() }
    } finally { await cloud.stop() }
})

test('offline photo erases use each insert revision when a peer adds ink', async () => {
    await using db = await testDatabase()
    const cloud = await startCloud({ db: db.url, port: 0, testLocal: true })
    const { key } = (await cloud.store.mintApiKey('user', 'script'))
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
                    for (const photo of [first, second]) {
                        const path = page + '/' + photo.filename
                        expect(reader.fileFingerprint(head, path)).toMatch(/^[a-f0-9]{64}$/)
                        const stop = new AbortController()
                        stop.abort()
                        await expect(reader.read(head, path, stop.signal)).rejects.toMatchObject({ name: 'AbortError' })
                        expect(await reader.read(head, path)).toEqual(image)
                    }
                } finally { reader.close() }
            } finally { a.close(); b.close() }
        }
    } finally { await cloud.stop() }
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

test('checked recovery pins distinguish a local edit from a confirmed edit without reparsing the file', async () => {
    await using db = await testDatabase()
    const relay = await startCloud({ db: db.url, port: 0, testLocal: true })
    const url = 'http://127.0.0.1:' + relay.port
    const token = (await relay.store.mintApiKey('u', 'pins')).key
    const child = newNotebookKey(url), root = newNotebookKey(url)
    const book = await Notebook.open(child, async () => token, new MemoryStorage())
    try {
        const page = crypto.randomUUID()
        const first = await book.stage(child.library, 'new', blankNotebook(crypto.randomUUID(), 'Pins', '', page))
        await book.publish(first)
        const local = await book.saveText(first, page, 'Not uploaded yet')
        const missing = 'ff'.repeat(32)
        const both = [first, local].sort()
        type Pin = [string, string[]]
        const before: Pin = ['00'.repeat(16), [missing]], after: Pin = ['ff'.repeat(16), [missing]]
        const parse = (pins: Pin[], version = 3) =>
            parse_recovery_key(encode(JSON.stringify({ ...root, version, revision: first, pins })), url)
        function check(pins: Pin[], version = 3) {
            const key = parse(pins, version)
            try {
                const proof = { key, get file(): string { throw Error('Read the checked key instead') } }
                const expected = pins.find(([scope]) => scope === child.library)?.[1] ?? []
                expect(key.tips(child.library)).toEqual(expected)
                expect(book.coversProof(proof)).toBe(expected.every(id => book.hasRevision(id)))
                expect(book.coversProof(proof, true)).toBe(expected.every(id => book.main.confirmed(id)))
            } finally { key.free() }
        }
        expect(book.coversProof()).toBe(true)
        expect(book.main.confirmed(first)).toBe(true)
        expect(book.hasRevision(local)).toBe(true)
        expect(book.main.confirmed(local)).toBe(false)
        check([])
        check([before, after], 4)
        check([[child.library, [first]]])
        check([before, [child.library, both], after])
        check([[child.library, [first, missing]]], 4)
        expect(() => parse([[child.library, []]])).toThrow()
        await book.publish(local)
        expect(book.main.confirmed(local)).toBe(true)
        check([[child.library, both]], 4)
    } finally { book.close(); await relay.stop() }
})

test('closing a recovered library between notebooks stops verification before the next pin', async () => {
    await using db = await testDatabase()
    const relay = await startCloud({ db: db.url, port: 0, testLocal: true })
    const url = 'http://127.0.0.1:' + relay.port
    const { key } = await relay.store.mintApiKey('u', 'pins')
    const owner = await Library.create(url, async () => key, new MemoryStorage())
    try {
        await owner.createItem('notebook', 'First')
        await owner.createItem('notebook', 'Second')
        const loaded = await Library.recover(await owner.verifiedKeyFile(), url, async () => key, new MemoryStorage())
        const close = Notebook.prototype.close
        const first = spyOn(Notebook.prototype, 'close').mockImplementationOnce(function (this: Notebook) {
            close.call(this)
            loaded.close()
        })
        try { await expect(loaded.verifyPins()).rejects.toThrow('Library closed') }
        finally { first.mockRestore(); loaded.close() }
    } finally { owner.close(); await relay.stop() }
})

test('one local API key keeps saved child pins and checks authorization on every open', async () => {
    await using db = await testDatabase()
    const cloud = await startCloud({ db: db.url, port: 0, testLocal: true })
    const url = 'http://127.0.0.1:' + cloud.port
    const account = (await cloud.store.mintApiKey('u', 'local'))
    const token = async () => account.key
    const library = await Library.create(url, token, new MemoryStorage())
    try {
        const doc = await library.createItem('notebook', 'Script')
        const file = ' \n' + await library.verifiedKeyFile() + '\n'
        const loaded = await Library.recover(file, url, token, new MemoryStorage())
        expect(await loaded.verifyPins()).toBe(0)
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
            await cloud.store.revoke('u', 'apikey', account.id)
            expect((await request()).status).toBe(401)
            expect(await bridge()).not.toBe(0)
            await expect(Library.fromApiKey(key, url, new MemoryStorage())).rejects.toThrow()
        } finally { local.stop() }
    } finally {
        library.close()
        await cloud.stop()
    }
})

test('browser covers ignore old tablet packets, never renew or populate a notebook, and persist only ciphertext', async () => {
    await using db = await testDatabase()
    const relay = await startCloud({ db: db.url, port: 0, testLocal: true })
    const url = 'http://127.0.0.1:' + relay.port
    const token = (await relay.store.mintApiKey('u', 'test')).key, auth = async () => token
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
        const endpoint = url + '/api/encrypted/v3/' + library
        expect((await fetch(endpoint + '/cover', { method: 'PUT', body: new Uint8Array(packet), headers: {
            'x-device-token': (await relay.store.mintDeviceToken('u', 'tablet')), 'x-base-revision': tip,
            'x-weft-generation': '0', 'x-weft-directory': root.library + '/' + (await inventory(db.sql, 'u',root.library)).tag,
        } })).status).toBe(204)
        const disk = new MemoryStorage()
        const legacy = 'covers/' + endpoint + '/cover'
        await disk.set(legacy, packet)
        await disk.set('covers/', encode(JSON.stringify([[legacy, packet.length]])))
        const peer = await Library.recover(owner.keyFile, url, auth, disk)
        const signal = new AbortController().signal
        const target = (await peer.cover(doc, signal))!
        expect(target.cached).toBeUndefined()
        expect(target.local).toBe(false)
        const seen: string[] = []
        const monitor = interceptFetch(url => { seen.push(url); return undefined })
        try {
            const result = await target.draw('online', async ({ doc: page, source }, read) => {
                expect(page.readOnly).toBe(true)
                expect(source).toBeUndefined()
                await expect(read('../other.png')).rejects.toThrow('Invalid preview image')
                await expect(read('pdf')).rejects.toThrow('Invalid preview image')
                return image
            })
            expect(result?.image).toEqual(image)
            expect((await peer.cover(doc, signal))?.cached).toEqual(result!)
            expect(seen.some(url => url.endsWith('/read'))).toBe(true)
            expect(seen.some(url => /\/(?:cover|window|append|commit)$/.test(url))).toBe(false)
        } finally { monitor.mockRestore() }
        let attempts = 0
        const throttled = interceptFetch(() => {
            attempts++
            return new Response(null, { status: 429, headers: { 'retry-after': '1' } })
        })
        try {
            await expect(target.draw('online', async () => undefined)).rejects.toMatchObject({ status: 429 })
            expect(attempts).toBe(1)
        } finally { throttled.mockRestore() }
        const mock = interceptFetch(url => url === endpoint + '/read' ? interruptedResponse() : undefined)
        try {
            await expect(target.draw('online', async () => undefined)).rejects.toThrow()
            expect((await peer.cover(doc, signal))?.cached?.image).toEqual(image)
        } finally { mock.mockRestore() }
        expect(await disk.get(legacy)).toEqual(packet)
        const keys = await disk.keys('covers/page-1/')
        expect(keys).toHaveLength(1)
        expect(keys[0]).not.toContain(doc)
        expect(keys[0]).not.toContain(library)
        expect(Buffer.from((await disk.get(keys[0]!))!).includes(Buffer.from(image))).toBe(false)
        expect(await disk.keys('v3/' + library + '/')).toHaveLength(0)
        expect(await disk.keys('visited/')).toHaveLength(0)
        expect(await disk.keys('activity/')).toHaveLength(0)
        expect((await disk.keys('')).filter(k => k.endsWith('/view'))).toHaveLength(0)
        // Only a cold over-budget card uses the read-only fallback. The
        // account already had a tablet cover before the browser upgrade.
        const spare = new MemoryStorage()
        const cold = await Library.recover(owner.keyFile, url, auth, spare)
        try {
            const first = (await cold.cover(doc, signal))!
            const requests: string[] = []
            const watch = interceptFetch(url => { requests.push(url); return undefined })
            try {
                const fallback = await first.fallback()
                expect(fallback?.image).toEqual(image)
                expect((await cold.cover(doc, signal))?.cached).toEqual(fallback!)
                expect(requests).toEqual([endpoint + '/inventory', endpoint + '/cover'])
            } finally { watch.mockRestore() }
            const damaged = interceptFetch(url => url === endpoint + '/cover' ? new Response('damaged', {
                headers: { etag: '"' + Vault.id(packet) + '"', 'x-base-revision': tip },
            }) : undefined)
            try {
                const ignored = await (await cold.cover(doc, signal))!.fallback()
                expect(ignored).toEqual({ tag: tip, image: undefined })
            } finally { damaged.mockRestore() }
            const next = await owner.open(doc)
            try {
                const [page] = await next.book.pages(next.tip)
                await next.book.updateText(next.tip, page!, 'New version')
            } finally { next.book.close() }
            const changed = await (await cold.cover(doc, signal))!.fallback()
            expect(changed?.tag).not.toBe(tip)
            expect(changed?.image).toBeUndefined()
            expect((await cold.cover(doc, signal))?.cached).toEqual(changed!)
            expect(await spare.keys('v3/' + library + '/')).toHaveLength(0)
            expect(await spare.keys('visited/')).toHaveLength(0)
        } finally { cold.close() }
        // The same book ID can stop being eligible while a render is pending.
        const stale = (await peer.cover(doc, signal))!
        await peer.setSync(doc, false)
        expect(await peer.cover(doc, signal)).toBeUndefined()
        expect(await stale.draw('online', async () => image)).toBeUndefined()
        peer.close()
    } finally { owner.close(); await relay.stop() }
})

test('an offline edit, concurrent replacement, aborted tab and closed library fence late preview work', async () => {
    await using db = await testDatabase()
    const relay = await startCloud({ db: db.url, port: 0, testLocal: true })
    const url = 'http://127.0.0.1:' + relay.port
    const token = (await relay.store.mintApiKey('u', 'test')).key
    const disk = new MemoryStorage()
    const library = await Library.create(url, async () => token, disk)
    const image = await Bun.file('fixtures/test-photo.png').bytes()
    const signal = new AbortController().signal
    try {
        const doc = await library.createItem('notebook', 'Preview')
        const { book, tip } = await library.open(doc)
        const [page] = await book.pages(tip)
        const load = async () => (await library.cover(doc, signal))!
        try {
            const first = await load(), second = await load()
            expect(first.local).toBe(true)
            await first.draw('local', async () => image)
            // Both tasks started against an absent slot. The second response
            // may neither replace the first nor return its late blank result.
            expect((await second.draw('local', async () => undefined))?.image).toEqual(image)
            expect((await load()).cached?.image).toEqual(image)

            const interrupted = await load()
            const old = await interrupted.draw('local', async () => {
                await book.saveText(tip, page!, 'Pending browser text')
                return image
            })
            expect(old).toBeUndefined()
            const fresh = await load()
            expect(fresh.cached).toBeUndefined()
            const calls: string[] = []
            const trap = interceptFetch(url => { calls.push(url); return new Response(null, { status: 500 }) })
            try {
                expect(await fresh.draw('online', async () => image)).toBeUndefined()
                expect(await fresh.fallback()).toBeUndefined()
                const local = await fresh.draw('local', async ({ doc: data }) => {
                    expect(data.rootTextBlock?.text).toBeDefined()
                    return undefined
                })
                expect(local?.tag).toMatch(/^[0-9a-f]{64}$/)
                expect((await load()).cached).toEqual(local!)
                expect(calls).toEqual([])
            } finally { trap.mockRestore() }
            const stop = new AbortController()
            const card = (await library.cover(doc, stop.signal))!
            await expect(card.draw('local', async () => { stop.abort(); return image })).rejects.toThrow()
            expect((await load()).cached?.image).toBeUndefined()
            const paths = await disk.keys('covers/page-1/')
            const before = await disk.get(paths[0]!)
            const closing = await load()
            await expect(closing.draw('local', async () => { library.close(); return image })).rejects.toThrow()
            expect(await disk.get(paths[0]!)).toEqual(before)
        } finally { book.close() }
    } finally { library.close(); await relay.stop() }
})

test('a warm move uses one directory preflight, one conditional commit and one confirmed inventory', async () => {
    await using db = await testDatabase()
    const relay = await startCloud({ db: db.url, port: 0, testLocal: true })
    const url = 'http://127.0.0.1:' + relay.port
    const token = (await relay.store.mintApiKey('u', 'test')).key, auth = async () => token
    const library = await Library.create(url, auth, new MemoryStorage())
    try {
        const target = await library.createItem('folder', 'Archive')
        const folder = await library.createItem('folder', 'Parcel')
        const one = await library.createItem('notebook', 'One')
        const two = await library.createItem('notebook', 'Two')
        for (const ids of [[one], [folder], [two], [one, two, folder]]) {
            const batch = ids.length > 1
            const selected = library.list().filter(item => ids.includes(item.document))
            const paths: string[] = []
            const watch = interceptFetch(path => {
                if (/\/(inventory|commit|read|append)$/.test(path)) paths.push(path)
                return undefined
            })
            try { await library.moveItems(selected, batch ? target : '', batch ? '' : target) }
            finally { watch.mockRestore() }
            expect(paths.map(path => path.split('/').pop())).toEqual(['inventory', 'commit', 'inventory'])
            expect(paths[2]).toBe(paths[0])
            const peer = await Library.recover(library.keyFile, url, auth, new MemoryStorage())
            try {
                expect(library.directoryRevision).toBe(peer.directoryRevision)
                for (const id of ids) {
                    expect(peer.list().find(item => item.document === id)!.metadata.parent).toBe(batch ? '' : target)
                }
            } finally { peer.close() }
        }
    } finally { library.close(); await relay.stop() }
})

test('a missing receipt cannot install a proposed move, even with a successful HTTP response', async () => {
    await using db = await testDatabase()
    const relay = await startCloud({ db: db.url, port: 0, testLocal: true })
    const url = 'http://127.0.0.1:' + relay.port
    const token = (await relay.store.mintApiKey('u', 'test')).key, auth = async () => token
    const library = await Library.create(url, auth, new MemoryStorage())
    try {
        const target = await library.createItem('folder', 'Archive')
        const doc = await library.createItem('notebook', 'Draft')
        const item = library.list().find(row => row.document === doc)!
        const before = library.directoryRevision
        const intercept = interceptFetch(path => path.endsWith('/commit') ? Response.json({ ok: true }) : undefined)
        try {
            await expect(library.moveItems([item], '', target)).rejects.toThrow('Unconfirmed library update')
        } finally { intercept.mockRestore() }
        await library.refresh()
        expect(library.directoryRevision).toBe(before)
        expect(library.list().find(row => row.document === doc)).toEqual(item)
        const { book, tip } = await library.open(doc, 'local')
        try {
            expect((await book.pending()).length).toBe(0)
            expect(JSON.parse(new TextDecoder().decode(await book.read(tip, 'metadata'))).parent).toBe('')
        } finally { book.close() }
        await library.moveItems([item], '', target)
        expect(library.list().find(row => row.document === doc)?.metadata.parent).toBe(target)
    } finally { library.close(); await relay.stop() }
})

test('a move with unsent ink opens the child once and syncs it before the atomic listing change', async () => {
    await using db = await testDatabase()
    const relay = await startCloud({ db: db.url, port: 0, testLocal: true })
    const url = 'http://127.0.0.1:' + relay.port
    const token = (await relay.store.mintApiKey('u', 'test')).key, auth = async () => token
    const library = await Library.create(url, auth, new MemoryStorage())
    try {
        const target = await library.createItem('folder', 'Archive')
        const doc = await library.createItem('notebook', 'Draft')
        const item = library.list().find(row => row.document === doc)!
        const { book, tip } = await library.open(doc)
        const [page] = await book.pages(tip)
        try {
            await book.saveText(tip, page!, 'Local edit')
            expect(await book.pending()).toHaveLength(1)
        } finally { book.close() }
        const writes: string[] = []
        const opens = spyOn(library, 'open')
        const watch = interceptFetch(path => {
            if (/\/(commit|append)$/.test(path)) writes.push(path.split('/').pop()!)
            return undefined
        })
        try {
            await library.moveItems([item], '', target)
            expect(opens.mock.calls.map(([id]) => id)).toEqual([doc])
        } finally { watch.mockRestore(); opens.mockRestore() }
        expect(writes).toEqual(['append', 'commit'])
        const peer = await Library.recover(library.keyFile, url, auth, new MemoryStorage())
        try {
            expect(peer.list().find(row => row.document === doc)?.metadata.parent).toBe(target)
            const opened = await peer.open(doc)
            try { expect(await opened.book.text(opened.tip, page!)).toBe('Local edit') }
            finally { opened.book.close() }
        } finally { peer.close() }
    } finally { library.close(); await relay.stop() }
})

test('moving a stale card cannot upload offline ink after a second browser pauses the book', async () => {
    await using db = await testDatabase()
    const relay = await startCloud({ db: db.url, port: 0, testLocal: true })
    const url = 'http://127.0.0.1:' + relay.port
    const token = (await relay.store.mintApiKey('u', 'test')).key, auth = async () => token
    const library = await Library.create(url, auth, new MemoryStorage())
    try {
        const folder = await library.createItem('folder', 'Archive')
        const doc = await library.createItem('notebook', 'Draft')
        const prior = library.list().find(item => item.document === doc)!
        const peer = await Library.recover(library.keyFile, url, auth, new MemoryStorage())
        const { book, tip } = await library.open(doc)
        try {
            await book.saveText(tip, (await book.pages(tip))[0]!, 'Offline edit')
            const pending = await book.pending()
            expect(pending).toHaveLength(1)
            await peer.setSync(doc, false)
            const writes: string[] = []
            const observe = interceptFetch(path => {
                if (/\/(append|commit)$/.test(path)) writes.push(path)
                return undefined
            })
            try { await expect(library.moveItems([prior], '', folder)).rejects.toThrow() }
            finally { observe.mockRestore() }
            expect(writes).toEqual([])
            expect(await book.pending()).toEqual(pending)
            await peer.setSync(doc, true)
            const remote = await peer.open(doc)
            try { expect(remote.tip).toBe(tip) }
            finally { remote.book.close() }
        } finally { book.close(); peer.close() }
    } finally { library.close(); await relay.stop() }
})

test('a scripted move checks its reviewed directory again after a conditional retry', async () => {
    await using db = await testDatabase()
    const relay = await startCloud({ db: db.url, port: 0, testLocal: true })
    const url = 'http://127.0.0.1:' + relay.port
    const token = (await relay.store.mintApiKey('u', 'test')).key
    const auth = async () => token
    const library = await Library.create(url, auth, new MemoryStorage())
    try {
        const folder = await library.createItem('folder', 'Work')
        const doc = await library.createItem('notebook', 'Draft')
        const peer = await Library.recover(library.keyFile, url, auth, new MemoryStorage())
        const item = () => library.list(true).find(entry => entry.document === doc)!
        const reviewed = library.directoryRevision
        const refresh = library.refresh.bind(library)
        const race = spyOn(library, 'refresh').mockImplementationOnce(async signal => {
            const changed = await refresh(signal)
            await peer.createItem('folder', 'Concurrent')
            return changed
        })
        try {
            await expect(library.moveItems([item()], '', folder, reviewed)).rejects.toMatchObject({ status: 409 })
            expect(race.mock.calls.length).toBeGreaterThanOrEqual(2)
            await peer.refresh()
            expect(peer.list(true).find(entry => entry.document === doc)?.metadata.parent).toBe('')
            expect(peer.directoryRevision).not.toEqual(reviewed)
            expect(library.directoryRevision).toBe(peer.directoryRevision)
        } finally { race.mockRestore(); peer.close() }
        await library.moveItems([item()], '', folder, library.directoryRevision)
        expect(item().metadata.parent).toBe(folder)
    } finally { library.close(); await relay.stop() }
})

test('a competing move and a lost move reply never overwrite a reviewed folder', async () => {
    await using db = await testDatabase()
    const relay = await startCloud({ db: db.url, port: 0, testLocal: true })
    const url = 'http://127.0.0.1:' + relay.port
    const token = (await relay.store.mintApiKey('u', 'test')).key
    const auth = async () => token
    const library = await Library.create(url, auth, new MemoryStorage())
    try {
        const one = await library.createItem('folder', 'One')
        const two = await library.createItem('folder', 'Two')
        const doc = await library.createItem('notebook', 'Draft')
        const peer = await Library.recover(library.keyFile, url, auth, new MemoryStorage())
        const item = (lib: Library) => lib.list(true).find(entry => entry.document === doc)!
        const before = item(library), reviewed = library.directoryRevision
        try {
            await peer.moveItems([item(peer)], '', one)
            await expect(library.moveItems([before], '', two, reviewed)).rejects.toMatchObject({ status: 409 })
            expect(item(library).metadata.parent).toBe(one)
            const reviewedAgain = library.directoryRevision, moved = item(library)
            const send = fetch
            let writes = 0
            const drop = async (url: RequestInfo | URL, init?: RequestInit) => {
                const lose = String(url).endsWith('/commit') && ++writes === 1
                const response = await send(url, init)
                if (lose) {
                    expect(response.ok).toBe(true)
                    await response.body?.cancel()
                    throw new TypeError('Lost move reply')
                }
                return response
            }
            const lost = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(drop, { preconnect: send.preconnect }))
            try {
                await expect(library.moveItems([moved], one, two, reviewedAgain)).rejects.toThrow()
                await library.refresh()
                expect(item(library).metadata.parent).toBe(two)
                await expect(library.moveItems([moved], one, two, reviewedAgain)).rejects.toMatchObject({ status: 409 })
                await peer.refresh()
                expect(item(peer).metadata.parent).toBe(two)
                expect(peer.directoryRevision).toBe(library.directoryRevision)
                expect(writes).toBe(1)
            } finally { lost.mockRestore() }
        } finally { peer.close() }
    } finally { library.close(); await relay.stop() }
})

test('a move keeps only the pixels from the exact signed child and keeps that listing usable offline', async () => {
    await using db = await testDatabase()
    const relay = await startCloud({ db: db.url, port: 0, testLocal: true })
    const url = 'http://127.0.0.1:' + relay.port
    const token = (await relay.store.mintApiKey('u', 'test')).key
    const auth = async () => token
    const library = await Library.create(url, auth, new MemoryStorage())
    const signal = new AbortController().signal
    const image = await Bun.file('fixtures/test-photo.png').bytes()
    try {
        const folder = await library.createItem('folder', 'Archive')
        const doc = await library.createItem('notebook', 'Preview')
        const item = () => library.list().find(item => item.document === doc)!
        const load = async () => (await library.cover(doc, signal))!
        const before = await (await load()).draw('local', async () => image)
        expect(before?.image).toEqual(image)
        await library.moveItems([item()], '', folder)
        const moved = (await load()).cached
        if (!moved) throw Error('Cover was not carried through the move')
        expect(moved.image).toEqual(image)
        expect(moved.tag).not.toEqual(before?.tag)
        const local = await library.open(doc, 'local')
        try {
            expect(local.book.main.tag).toBe(moved.tag)
            const meta = JSON.parse(new TextDecoder().decode(await local.book.read(local.tip, 'metadata')))
            expect(meta.parent).toBe(folder)
        } finally { local.book.close() }

        // A new page save on a different device can keep the same directory.
        // The old pixels must not be relabelled as if they included this text.
        const other = await Library.recover(library.keyFile, url, auth, new MemoryStorage())
        try {
            const { book, tip } = await other.open(doc)
            try {
                await book.saveText(tip, (await book.pages(tip))[0]!, 'New text')
                expect(await book.syncEditor()).toEqual([])
            } finally { book.close() }
        } finally { other.close() }
        let proposals = 0
        const watch = interceptFetch(path => {
            if (path.endsWith('/commit')) proposals++
            return undefined
        })
        try { await library.moveItems([item()], folder, '') }
        finally { watch.mockRestore() }
        // The first conditional proposal carried the old child tag. Only
        // the second, based on the peer's new text, may change the listing.
        expect(proposals).toBe(2)
        const reopened = await library.open(doc, 'local')
        try {
            const { book, tip } = reopened
            expect(await book.text(tip, (await book.pages(tip))[0]!)).toBe('New text')
        } finally { reopened.book.close() }
        expect((await load()).cached).toBeUndefined()
        const visible = await (await load()).draw('local', async ({ doc }) => {
            expect(doc.rootTextBlock?.text).toBeDefined()
            return image
        })
        expect(visible?.tag).not.toBe(moved?.tag)
        expect(visible?.image).toEqual(image)
    } finally { library.close(); await relay.stop() }
})

test('a foreground visit renews Free once, even if the tab closed offline', async () => {
    await using db = await testDatabase()
    const relay = await startCloud({ db: db.url, port: 0, testLocal: true })
    let opens = 0, requests = 0, recalls = 0
    let held: string | undefined, lastVisit: number | undefined
    let windowOffline = false, full = false
    const proxy = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
        requests++
        const url = new URL(req.url)
        if (url.pathname.endsWith('/window')) {
            if (windowOffline) return new Response(null, { status: 502 })
            const { open, openedAt, request } = await req.json() as {
                open?: [string, string, string], openedAt?: number, request?: string
            }
            if (open) {
                if ((await inventory(db.sql, 'u', open[0])).tag !== open[2]) return new Response(null, { status: 409 })
                opens++
                lastVisit = openedAt
            }
            if (request) recalls++
            const status = held ? [[held, request ? 'requested' : 'tablet']] : []
            return Response.json({ status, free: true, limit: 1024 ** 3, paused: full, capacity: false })
        }
        if (full && (req.method === 'PUT' || url.pathname.endsWith('/commit') || url.pathname.endsWith('/append')))
            return Response.json({ reason: 'quota' }, { status: 507 })
        const res = await fetch('http://127.0.0.1:' + relay.port + url.pathname + url.search, req)
        const headers = new Headers(res.headers)
        headers.set('x-weft-window', '1')
        return new Response(res.body, { status: res.status, headers })
    } })
    const url = 'http://127.0.0.1:' + proxy.port
    const key = (await relay.store.mintApiKey('u', 'test')).key, token = async () => key
    const disk = new MemoryStorage()
    const owner = await Library.create(url, token, disk)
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
        // Opening online already includes the other writer's save. A
        // foreground open renews once even when there is nothing to pull.
        expect(await again.book.text(again.tip,(await again.book.pages(again.tip))[0]!)).toBe('updated')
        await owner.markOpened(doc, again.book)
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
        // The browser can be online while the cached child still has no
        // verified inventory. Its fallback tag is behind the other writer.
        const before = requests
        await owner.markOpened(doc, cached.book)
        expect(requests).toBe(before)
        expect(await disk.keys('visited/')).toHaveLength(1)
        // An older marker without its paired date cannot earn a new visit.
        await disk.delete(url + '/api/encrypted/' + cached.library + '/view')
        await owner.resumeEdits(new AbortController().signal, cached)
        expect(await disk.keys('visited/')).toHaveLength(0)
        expect(opens).toBe(1)
        await owner.markOpened(doc, cached.book, true)
        cached.book.close()
        await owner.refresh()
        const signal = new AbortController().signal
        // Losing the network keeps this read-only marker scheduled. A
        // cancelled pass or denied grant must not start a background loop.
        const cancelled = new AbortController()
        let attempts = 0
        const offline = interceptFetch(url => {
            if (!url.endsWith('/window')) return
            if (++attempts === 2) cancelled.abort(Error('Closed'))
            if (attempts === 3) return new Response(null, { status: 403 })
            throw new TypeError('Network disconnected')
        })
        try {
            expect(await owner.resumeEdits(signal, undefined, true)).toBe(1)
            await expect(owner.resumeEdits(cancelled.signal, undefined, true)).rejects.toThrow('Closed')
            expect(await owner.resumeEdits(signal, undefined, true)).toBe(0)
            expect(attempts).toBe(3)
            expect(await disk.keys('visited/')).toHaveLength(1)
        } finally { offline.mockRestore() }
        await owner.resumeEdits(signal)
        expect(opens).toBe(2)
        const viewed = await disk.get(url + '/api/encrypted/' + cached.library + '/view')
        expect(lastVisit).toBe(Number(new TextDecoder().decode(viewed!)))
        const done = requests
        await owner.resumeEdits(signal)
        expect(requests).toBe(done)

        // A late visit from another tab cannot request a held file or
        // restart its window when a tablet subsequently brings it back.
        const prior = await owner.open(doc, 'local')
        await owner.markOpened(doc, prior.book, true)
        prior.book.close()
        held = prior.library
        expect(await owner.resumeEdits(signal)).toBe(0)
        expect(recalls).toBe(0)
        expect(await disk.keys('visited/')).toHaveLength(0)
        held = undefined
        await owner.refresh()
        await owner.resumeEdits(signal)
        expect(opens).toBe(2)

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

        const writing = await owner.open(doc)
        await writing.book.saveText(writing.book.editorTip(), page, 'kept through recall')
        writing.book.close()
        held = writing.library
        expect(await owner.resumeEdits(signal)).toBe(1)
        expect(recalls).toBe(1)
        held = undefined
        expect(await owner.resumeEdits(signal)).toBe(0)
        const restored = await peer.open(doc)
        expect(await restored.book.text(restored.tip, page)).toBe('kept through recall')
        restored.book.close()
        peer.close()
    } finally { owner.close(); await relay.stop(); proxy.stop() }
})

test('folder Trash checks the directory revision and preserves independent child Trash', async () => {
    await using db = await testDatabase()
    const relay = await startCloud({ db: db.url, port: 0, testLocal: true })
    const url = 'http://127.0.0.1:' + relay.port
    const key = (await relay.store.mintApiKey('u', 'test')).key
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
        const prior = library.directoryRevision
        const peer = await Library.recover(await library.verifiedKeyFile(), url, async () => key, new MemoryStorage())
        try {
            const head = item(doc).listingRevision
            await peer.trashItem(doc, prior)
            await expect(library.createItem('folder', 'Too late', parent, undefined, prior)).rejects.toMatchObject({ status: 409 })
            await expect(library.trashItem(doc, prior)).rejects.toMatchObject({ status: 409 })
            expect(library.list().find(i => i.metadata.visibleName === 'Too late')).toBeUndefined()
            expect(item(doc).restoreRevision).toBe(library.directoryRevision)
            await library.restoreItem(doc, library.directoryRevision)
            await peer.refresh()
            expect(peer.list(true).find(i => i.document === doc)?.listingRevision).toBe(head)
        } finally { peer.close() }
    } finally { library.close(); await relay.stop() }
})

test('Trash checks the confirmed directory if a second writer changes the item before the reply', async () => {
    await using db = await testDatabase()
    const relay = await startCloud({ db: db.url, port: 0, testLocal: true })
    const url = 'http://127.0.0.1:' + relay.port
    const key = (await relay.store.mintApiKey('u', 'test')).key
    const auth = async () => key
    const owner = await Library.create(url, auth, new MemoryStorage())
    const folder = await owner.createItem('folder', 'Reports')
    const peer = await Library.recover(owner.keyFile, url, auth, new MemoryStorage())
    try {
        for (const counter of ['restore', 'trash', 'move', 'pause']) {
            const doc = await owner.createItem('notebook', 'Review ' + counter)
            const trashing = counter === 'restore'
            if (!trashing) await owner.trashItem(doc, owner.directoryRevision)
            const send = fetch
            let commits = 0
            const race = async (input: RequestInfo | URL, init?: RequestInit) => {
                const reply = await send(input, init)
                if (String(input).endsWith('/commit') && reply.ok && ++commits === 1) {
                    await peer.refresh()
                    if (trashing) await peer.restoreItem(doc, peer.directoryRevision)
                    else if (counter === 'pause') await peer.setSync(doc, false)
                    else if (counter === 'move') {
                        const item = peer.list(true).find(i => i.document === doc)!
                        await peer.moveItems([item], '', folder, peer.directoryRevision)
                    } else await peer.trashItem(doc, peer.directoryRevision)
                }
                return reply
            }
            const hold = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(race, { preconnect: send.preconnect }))
            try {
                const op = trashing ? owner.trashItem(doc, owner.directoryRevision) : owner.restoreItem(doc, owner.directoryRevision)
                await expect(op).rejects.toMatchObject({ status: 409 })
                expect(commits).toBe(2)
                expect(owner.directoryRevision).toBe(peer.directoryRevision)
                const confirmed = owner.list(true).find(i => i.document === doc)
                expect(confirmed?.metadata.parent).toBe(trashing ? '' : counter === 'move' ? folder : undefined)
            } finally { hold.mockRestore() }
        }
    } finally { peer.close(); owner.close(); await relay.stop() }
})

test('a native Trash cause still belongs to the tablet when an old Weft marker coexists', async () => {
    await using db = await testDatabase()
    const relay = await startCloud({ db: db.url, port: 0, testLocal: true })
    const url = 'http://127.0.0.1:' + relay.port
    const key = (await relay.store.mintApiKey('u', 'test')).key
    const auth = async () => key
    const owner = await Library.create(url, auth, new MemoryStorage())
    const root = await Notebook.open(JSON.parse(owner.keyFile), auth, new MemoryStorage(), undefined, 'online')
    try {
        const items = [{ deleted: true }, { parent: 'trash' }, {}, {}].map((cause, i) => ({
            document: '00000000-1111-4222-a333-44444444444' + i,
            metadata: JSON.stringify({ type: 'CollectionType', visibleName: 'Folder ' + i, parent: '', pinned: false, ...cause }),
            trashed_by: i === 0 ? ['legacy'] : i === 1 ? ['776566742d7765622d74726173682d31']
                : i === 2 ? ['01'.repeat(16)] : ['legacy', '02'.repeat(16)],
        }))
        const before = await root.read(owner.directoryRevision, 'directory')
        await root.commitDirectory(owner.directoryRevision, before, encode(JSON.stringify(items)))
        await owner.refresh()
        const revision = owner.directoryRevision
        expect(owner.list()).toHaveLength(items.length)
        for (const entry of owner.list()) {
            expect(entry.trashed).toBe(true)
            expect(entry.restoreRevision).toBeUndefined()
            await expect(owner.restoreItem(entry.document, revision)).rejects.toMatchObject({ status: 409 })
        }
        expect(owner.directoryRevision).toBe(revision)
    } finally { root.close(); owner.close(); await relay.stop() }
})

test('History offers the original sheet only when the same PDF page preceded its annotation', async () => {
    await using db = await testDatabase()
    const relay = await startCloud({ db: db.url, port: 0, testLocal: true })
    const key = (await relay.store.mintApiKey('u', 'paper')).key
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
                const expected=action === 'turn' ? [next, root] : [next]
                expect(history.versions.length).toBe(expected.length)
                expected.forEach((id,i)=>expect(book.sameVersion(id,history.versions[i])).toBe(true))
            } finally { book.close() }
        }
    } finally { await relay.stop() }
})

test('a PDF gains its first annotation without changing the source or following a replacement', async () => {
    await using db = await testDatabase()
    const relay = await startCloud({ db: db.url, port: 0, testLocal: true })
    const key = newNotebookKey('http://127.0.0.1:' + relay.port)
    const token = (await relay.store.mintApiKey('u', 'paper')).key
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
        expect((await a.editorHistory(page)).versions).toEqual([a.head(live)!])
        expect((await journal.commit(root, [])).revision).toBe(root)
        expect(await a.read(root, page + '/ink')).toBeUndefined()
        expect(journal.doc.serialize()).toEqual(RmDocument.empty(page).serialize())
        await b.pull()
        await b.saveOps(root, page, [canvasLabel('note')])
        const first = await a.saveText(root, page, 'First')
        await a.saveText(first, page, 'Second')
        expect(await a.syncEditor()).toEqual([])
        const echoCovered = async () => {
            const reply = await fetch(key.relay + '/api/encrypted/v3/' + live + '/inventory',
                { headers: { authorization: 'Bearer ' + token } })
            expect(reply.status).toBe(200)
            const { generation, tag } = await reply.json()
            return a.events('browser')[0]!.covers([generation, reply.headers.get('x-weft-revision'), tag].join('.'))
        }
        expect(await echoCovered()).toBe(true)
        expect(await b.syncEditor()).toEqual([])
        const tip = b.head(live)!
        expect((await b.page(tip, page)).overlay.shapes[0]?.shapeId).toBe('note')
        expect(await b.text(tip, page)).toBe('Second')
        expect(await b.text(first, page)).toBe('First')
        expect(await b.read(tip, 'pdf')).toEqual(pdf)
        expect((await b.page(tip, page)).source).toEqual(journal.source)
        expect(b.sameVersion(root,(await b.editorHistory(page)).versions.at(-1))).toBe(true)
        const blank = await b.restorePage(page, tip, root)
        await b.syncEditor()
        // A restore retains native erasures so an offline copy cannot
        // resurrect earlier text or ink. The visible page must be empty.
        expect(await b.text(blank,page)).toBe('')
        expect((await b.editorHistory(page)).matchesCurrent(root)).toBe(true)
        expect(await b.restorePage(page,blank,root)).toBe(blank)
        expect([...(await b.page(blank,page)).doc.tree().walk()].filter(([,item])=>item.kind==='line')).toEqual([])
        expect((await b.page(blank, page)).overlay.shapes).toEqual([])
        const back = await b.restorePage(page, blank, tip)
        await b.syncEditor()
        expect(await b.text(back, page)).toBe('Second')
        expect((await b.editorHistory(page)).matchesCurrent(tip)).toBe(true)
        expect(await b.restorePage(page,back,tip)).toBe(back)
        const update = new Changes()
        update.put('pdf', pdf, new Uint8Array([...pdf, 10]))
        const replacement = await b.stage(live, back, update)
        await b.publish(replacement)
        await b.syncEditor()
        expect(b.sameVersion(replacement,(await b.editorHistory(page)).versions[0])).toBe(true)
        const stale = await a.saveText(a.editorTip(), page, 'Offline')
        const held = await a.syncEditor()
        expect(held).toEqual([stale])
        expect(await echoCovered()).toBe(false)
        const preview = await a.editorHistory(page, held)
        expect(preview.separate).toEqual([stale])
        expect(preview.removed).toEqual([])
        expect(preview.versions).not.toContain(stale)
        expect((await a.editorHistory(note, held)).separate).toEqual([])
        await expect(a.restorePage(page, replacement, stale)).rejects.toThrow()
        expect(await a.text(stale, page)).toBe('Offline')
        expect(await a.text(replacement, page)).toBe('Second')
        await expect(b.restorePage(page, replacement, first)).rejects.toBe('The source document changed')
    } finally {
        a.close()
        b.close()
        await relay.stop()
        relay.store.close()
    }
})

test('a scripted library change checks the actual receipt after a peer rename, pin or pause', async () => {
    await using db = await testDatabase()
    const relay = await startCloud({ db: db.url, port: 0, testLocal: true })
    const url = 'http://127.0.0.1:' + relay.port
    const { key } = await relay.store.mintApiKey('owner', 'test')
    const auth = async () => key
    const owner = await Library.create(url, auth, new MemoryStorage())
    try {
        const doc = await owner.createItem('notebook', 'Draft')
        const peer = await Library.recover(owner.keyFile, url, auth, new MemoryStorage())
        const item = (lib: Library) => lib.list(true).find(row => row.document === doc)!
        try {
            for (const change of ['rename', 'pin', 'pause']) {
                const send = fetch
                let commits = 0
                const intercept = async (input: RequestInfo | URL, init?: RequestInit) => {
                    const response = await send(input, init)
                    if (String(input).endsWith('/commit') && response.ok && ++commits === 1) {
                        await peer.refresh()
                        if (change === 'pause') await peer.setSync(doc, false)
                        else await peer.updateItem(doc, item(peer).listingRevision, change === 'rename' ? { name: 'Second' } : { pinned: false })
                    }
                    return response
                }
                const held = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(intercept, { preconnect: send.preconnect }))
                try {
                    const patch = change === 'rename' ? { name: 'First' } : { pinned: true }
                    await expect(owner.updateItem(doc, item(owner).listingRevision, patch, owner.directoryRevision))
                        .rejects.toMatchObject({ status: 409 })
                    expect(commits).toBe(2)
                    expect(owner.directoryRevision).toBe(peer.directoryRevision)
                    expect(item(owner)).toEqual(item(peer))
                } finally { held.mockRestore() }
            }
        } finally { peer.close() }
    } finally { owner.close(); await relay.stop() }
})

test('a scripted page change cannot commit after another device pauses a notebook', async () => {
    await using db = await testDatabase()
    const relay = await startCloud({ db: db.url, port: 0, testLocal: true })
    const url = 'http://127.0.0.1:' + relay.port
    const { key } = await relay.store.mintApiKey('owner', 'test')
    const auth = async () => key
    const library = await Library.create(url, auth, new MemoryStorage())
    try {
        const doc = await library.createItem('notebook', 'Draft')
        const peer = await Library.recover(library.keyFile, url, auth, new MemoryStorage())
        const { book, tip } = await library.open(doc)
        try {
            const page = (await book.pages(tip))[0]!
            const extra = crypto.randomUUID()
            await peer.setSync(doc, false)
            await expect(book.updatePageOrder(tip, [page, extra], extra)).rejects.toMatchObject({ status: 409 })
            await expect(book.updatePageName(tip, page, 'Altered', 'exact')).rejects.toMatchObject({ status: 409 })
            expect(await book.pending()).toEqual([])
            await peer.setSync(doc, true)
            const verified = await peer.open(doc)
            try {
                expect(verified.tip).toBe(tip)
                expect(await verified.book.pages(tip)).toEqual([page])
                expect(await verified.book.pageNames(tip)).toEqual({})
            } finally { verified.book.close() }
        } finally { book.close(); peer.close() }
    } finally { library.close(); await relay.stop() }
})

test('a scripted rename racing a page insert commits only one change and queues neither', async () => {
    await using db = await testDatabase()
    const relay = await startCloud({ db: db.url, port: 0, testLocal: true })
    const url = 'http://127.0.0.1:' + relay.port
    const { key } = await relay.store.mintApiKey('owner', 'test')
    const token = async () => key
    const library = await Library.create(url, token, new MemoryStorage())
    try {
        const document = await library.createItem('notebook', 'Draft')
        const peer = await Library.recover(library.keyFile, url, token, new MemoryStorage())
        const first = await library.open(document)
        const second = await peer.open(document)
        try {
            const page = (await first.book.pages(first.tip))[0]!
            const extra = crypto.randomUUID()
            const results = await Promise.allSettled([
                first.book.updatePageName(first.tip, page, 'Revised', 'exact'),
                second.book.updatePageOrder(second.tip, [page, extra], extra),
            ])
            expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
            expect(results.find(r => r.status === 'rejected')?.reason).toMatchObject({ status: 409 })
            const renamed = results[0].status === 'fulfilled'
            for (const { book } of [first, second]) {
                expect(await book.pending()).toEqual([])
                await book.pull()
                const tip = book.editorTip()
                expect(await book.pages(tip)).toEqual(renamed ? [page] : [page, extra])
                expect(await book.pageNames(tip)).toEqual(renamed ? { [page]: 'Revised' } : {})
            }
        } finally { first.book.close(); second.book.close(); peer.close() }
    } finally { library.close(); await relay.stop() }
})

test('encrypted page names follow the page, independently of ink and native order', async () => {
    await using db = await testDatabase()
    const relay = await startCloud({ db: db.url, port: 0, testLocal: true })
    const origin = 'http://127.0.0.1:' + relay.port
    const { key } = (await relay.store.mintApiKey('owner', 'editor'))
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
        const [key] = (await disk.keys('')).filter(k => k.endsWith('/cameras'))
        expect(new TextDecoder().decode((await disk.get(key!))!)).not.toContain(page)
        expect((await peer.navigation(peer.editorTip())).camera(page).initial).toBeUndefined()
        const [slot] = (await disk.keys('')).filter(k => k.endsWith('/position'))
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
        const labelOnly = await first.editorHistory(page)
        expect(labelOnly.matchesCurrent(before)).toBe(true)
        expect(labelOnly.versions.length).toBe(1)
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
            await local.restorePage(page, live, root)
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
    } finally { first.close(); peer.close(); await relay.stop() }
})

test('a shared template follows the notebook without replacing a peer’s ink', async () => {
    await using db = await testDatabase()
    const relay = await startCloud({ db: db.url, port: 0, testLocal: true })
    const endpoint = 'http://127.0.0.1:' + relay.port
    const { key } = (await relay.store.mintApiKey('owner', 'editor'))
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
    } finally { root.close(); library.close(); await relay.stop() }
})

function canvasLabel(shapeId: string, kind: 'text' | 'arrow' = 'text', x = 10) {
    const points = polylineToPoints([{ x, y: 20 }, { x, y: 40 }], { width: 40 })
    return {
        type: 'upsert-shape' as const, parts: [{ partKey: 'glyph:0', strokes: [{ points, color: 'black' }] }],
        shape: { shapeId, kind, props: { text: 'I' }, x, y: 20, rotation: 0,
            renderRevision: 'I' + x, version: { ts: x / 10, actor: 'a' } },
    }
}

test('a warm notebook needs one read, authenticates inline saves and falls back to a plain relay', async () => {
    await using db = await testDatabase()
    const relay = await startCloud({ db: db.url, port: 0, testLocal: true })
    const key = newNotebookKey('http://127.0.0.1:' + relay.port)
    const token = (await relay.store.mintApiKey('u', 'paper')).key
    let progress = 0
    const a = await Notebook.open(key, async () => token, new MemoryStorage())
    const b = await Notebook.open(key, async () => token, new MemoryStorage(), undefined, 'local',
        { replayProgress: { transferred: () => { progress++ } } })
    const page = crypto.randomUUID(), stream = key.library
    const original = fetch
    const calls: string[] = []
    const hints: boolean[] = []
    let changed = false
    let mode: 'normal' | 'legacy' | 'bad' | 'rollback' | 'excess' | 'generation' | 'chunks' = 'normal'
    const inspect = async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = String(input).split('/').at(-1)!
        calls.push(path)
        if (path !== 'inventory') return original(input, init)
        const hinted = new Headers(init?.headers).has('x-weft-have')
        hints.push(hinted)
        if (mode === 'rollback' && hinted) throw new TypeError('Old relay rejected preflight')
        const response = await original(input, init)
        if (mode === 'normal') return response
        if (mode === 'chunks') {
            const bytes = new Uint8Array(await response.arrayBuffer())
            const body = new ReadableStream<Uint8Array>({
                start(controller) {
                    controller.enqueue(bytes.slice(0, 1))
                    controller.enqueue(bytes.slice(1))
                    controller.close()
                },
            })
            return new Response(body, { headers: response.headers })
        }
        const value = await response.json() as { generation: number; page?: { saves: { signature: string }[] } }
        if (mode === 'legacy' || mode === 'rollback') {
            delete value.page
            return Response.json(value)
        }
        if (mode === 'generation') value.generation++
        if (value.page?.saves[0]) {
            if (mode === 'bad') {
                value.page.saves[0].signature = '0'.repeat(128)
                changed = true
            }
            if (mode === 'excess') value.page.saves = Array(17).fill(value.page.saves[0])
        }
        return Response.json(value, { headers: { 'x-weft-inline': '1' } })
    }
    try {
        const path = 'http://127.0.0.1:' + relay.port + '/api/encrypted/v3/' + stream + '/inventory'
        const preflight = await fetch(path, { method: 'OPTIONS', headers: {
            origin: 'https://web.invalid', 'access-control-request-method': 'GET',
            'access-control-request-headers': 'authorization,x-weft-have',
        } })
        expect(preflight.status).toBe(204)
        expect(preflight.headers.get('access-control-allow-headers')).toContain('x-weft-have')
        expect(preflight.headers.get('access-control-max-age')).toBe('600')
        expect((await fetch(path, { headers: { 'x-weft-have': '[]' } })).status).toBe(401)
        const root = await a.stage(stream, 'new', blankNotebook(crypto.randomUUID(), 'Book', '', page))
        await a.publish(root)
        await b.pull()
        const one = await a.saveText(root, page, 'one')
        await a.syncEditor()
        const spy = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(inspect, { preconnect: original.preconnect }))
        try {
            mode = 'chunks'
            progress = 0
            await b.pull()
            expect(hints).toEqual([true])
            expect(progress).toBeGreaterThan(0)
            expect(calls).toEqual(['inventory'])
            expect(await b.text(b.head(stream)!, page)).toBe('one')
            const two = await a.saveText(one, page, 'two')
            await a.syncEditor()
            calls.length = 0
            mode = 'bad'
            await expect(b.pull()).rejects.toThrow()
            expect(changed).toBe(true)
            expect(calls).toEqual(['inventory'])
            expect(await b.text(b.head(stream)!, page)).toBe('one')
            mode = 'generation'
            await expect(b.pull()).rejects.toMatchObject({ status: 409 })
            expect(await b.text(b.head(stream)!, page)).toBe('one')
            mode = 'rollback'
            hints.length = 0
            await expect(b.pull()).rejects.toThrow()
            calls.length = 0
            await b.pull()
            expect(hints).toEqual([true, false])
            expect(calls).toEqual(['inventory', 'read'])
            expect(await b.text(b.head(stream)!, page)).toBe('two')
            expect(b.sameVersion(two, b.head(stream)!)).toBe(true)
            hints.length = 0
            mode = 'legacy'
            await b.pull()
            mode = 'normal'
            await b.pull()
            expect(hints).toEqual([false, false])
            await a.saveText(two, page, 'three')
            await a.syncEditor()
            mode = 'excess'
            calls.length = 0
            await b.pull()
            expect(hints.at(-1)).toBe(true)
            expect(calls).toEqual(['inventory', 'read'])
            expect(await b.text(b.head(stream)!, page)).toBe('three')
        } finally { spy.mockRestore() }
    } finally {
        a.close()
        b.close()
        await relay.stop()
    }
})

test('sync progress belongs to a single pass and cannot extend cancellation or the hard limit', async () => {
    const parent = new AbortController()
    const moving = new SyncPass(parent.signal, 1000, 150)
    const unrelated = new SyncPass(parent.signal, 45)
    const cancelled = new SyncPass(parent.signal, 1000)
    try {
        expect(syncPass(parent.signal)).toBeUndefined()
        expect(syncPass(moving.signal)).toBe(moving)
        const reading = moving.read(async progress => {
            expect(moving.receiving).toBe(false)
            progress()
            expect(moving.receiving).toBe(true)
            for (let i = 0; i < 40 && !moving.signal.aborted; i++) {
                await Bun.sleep(15)
                progress()
            }
            return 'late'
        })
        await expect(reading).rejects.toMatchObject({ name: 'TimeoutError' })
        expect(unrelated.expired).toBe(true)
        expect(moving.expired).toBe(true)
        expect(moving.receiving).toBe(false)
        const pending = cancelled.read(async progress => {
            progress()
            parent.abort()
            return 'cancelled'
        })
        await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
        expect(cancelled.expired).toBe(false)
    } finally {
        moving.close()
        cancelled.close()
        unrelated.close()
    }
    expect(syncPass(moving.signal)).toBeUndefined()
})

test('closing a failed pass also stops its pending readers without cancelling the parent', async () => {
    const parent = new AbortController()
    const pass = new SyncPass(parent.signal, 1000)
    const pending = pass.read(async progress => {
        progress()
        await new Promise<void>(resolve => pass.signal.addEventListener('abort', () => resolve(), { once: true }))
        return 'late'
    })
    expect(pass.receiving).toBe(true)
    pass.close()
    expect(pass.signal.aborted).toBe(true)
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(pass.expired).toBe(false)
    expect(parent.signal.aborted).toBe(false)
    expect(syncPass(pass.signal)).toBeUndefined()
})

test('a timed-out range resumes one signed save at a time and reopens with the complete history', async () => {
    await using db = await testDatabase()
    const relay = await startCloud({ db: db.url, port: 0, testLocal: true })
    const key = newNotebookKey('http://127.0.0.1:' + relay.port)
    const token = (await relay.store.mintApiKey('u', 'paper')).key
    const storage = new MemoryStorage()
    const writer = await Notebook.open(key, async () => token, new MemoryStorage())
    const reader = await Notebook.open(key, async () => token, storage, undefined, 'local')
    const id = crypto.randomUUID(), stream = key.library
    const sizes: number[] = []
    let closed = false
    try {
        let revision = await writer.stage(stream, 'new', blankNotebook(crypto.randomUUID(), 'Book', '', id))
        await writer.publish(revision)
        for (let i = 1; i <= 6; i++) revision = await writer.saveText(revision, id, 'edit ' + i)
        await writer.syncEditor()
        const original = fetch
        const intercept = async (input: RequestInfo | URL, init?: RequestInit) => {
            if (!String(input).endsWith('/' + stream + '/read')) return original(input, init)
            const { want } = JSON.parse(String(init?.body))
            let size = 0
            for (const { ranges } of want) for (const [a, b] of ranges) size += b - a + 1
            sizes.push(size)
            const response = await original(input, init)
            if (sizes.length !== 1) return response
            const body = new Uint8Array(await response.arrayBuffer())
            return new Response(new ReadableStream({
                start(controller) {
                    controller.enqueue(body.slice(0, 12))
                    const stop = init!.signal!
                    const fail = () => controller.error(stop.reason)
                    if (stop.aborted) fail()
                    else stop.addEventListener('abort', fail, { once: true })
                },
            }))
        }
        const spy = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(intercept, { preconnect: original.preconnect }))
        try {
            const first = new SyncPass(new AbortController().signal, 500)
            try {
                await expect(reader.pull(true, first.signal)).rejects.toMatchObject({ name: 'TimeoutError' })
                expect(first.expired).toBe(true)
            } finally { first.close() }
            expect(sizes).toEqual([7])
            const retry = new SyncPass(new AbortController().signal, 5000)
            try { await reader.pull(true, retry.signal) } finally { retry.close() }
            expect(sizes).toEqual([7, 1, 2, 4])
        } finally { spy.mockRestore() }
        const tip = writer.head(stream)!
        expect(reader.head(stream)).toBe(tip)
        expect(reader.main.log.versions()).toEqual(writer.main.log.versions())
        expect(await reader.text(tip, id)).toBe('edit 6')
        reader.close()
        closed = true
        const reopened = await Notebook.open(key, async () => token, storage, undefined, 'local')
        try {
            expect(reopened.head(stream)).toBe(tip)
            expect(reopened.main.log.versions()).toEqual(writer.main.log.versions())
            expect(await reopened.text(tip, id)).toBe('edit 6')
        } finally { reopened.close() }
    } finally {
        writer.close()
        if (!closed) reader.close()
        await relay.stop()
    }
})

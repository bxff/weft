import { afterAll, beforeAll, expect, test } from 'bun:test'
import { testDatabase } from '../../apps/cloud/test/postgres'
import { RmDocument, crdtId, Pen, PenColor } from '../../packages/rm-format/src/index'
import { polylineToPoints } from '../../packages/rm-ink/src/points'
import { MemoryStorage } from '../../packages/sync-engine/src/storage'
import { applyOps } from '../../packages/sync-engine/src/apply-ops'
import type { OverlayDocument } from '../../packages/sync-engine/src/types'
import { testLabel } from './branch-test-label'
import init, { document_pages, guest_assets, new_catalogue, revise_pages, set_template } from '../target/revisions/weft_revisions.js'
import { Branches, needsPage, type BranchLog, type ShareKey } from './branches'
import { Notebook, openSharedBranch } from './client'
import { ownerBranches } from './branch-log'
import { Stream, randomKey } from './stream'
import { validateSharedView } from './public-state'

// Keep one disposable cluster alive for this suite. Each case still gets
// a fresh database and its own isolated cloud.
let cluster: Awaited<ReturnType<typeof testDatabase>> | undefined
beforeAll(async () => {
    await init({ module_or_path: await Bun.file(new URL('../target/revisions/weft_revisions_bg.wasm', import.meta.url)).arrayBuffer() })
    cluster = await testDatabase()
}, 60_000)
afterAll(async () => { await cluster?.close() })

const page = crypto.randomUUID(), authorUuid = crypto.randomUUID()
const ink = page + '/ink', name = 'page-' + page + '/name'
const text = (s: string) => new TextEncoder().encode(s)
const encode = (value: unknown) => text(JSON.stringify(value))
const decode = (b?: Uint8Array) => new TextDecoder().decode(b)
const current = (stream: Stream, key: string) => stream.read(stream.version(), key)
const live = (doc: RmDocument) => doc.blocks.filter(block => block.type === 'sceneLineItem' && block.line)
const sheet = async (stream: Stream) => RmDocument.parse((await current(stream, ink))!)
function stroke(doc: RmDocument, x = 0, authorUuid = crypto.randomUUID()) {
    return doc.appendLine({
        kind: 'line', tool: Pen.MARKER_2, color: PenColor.BLACK, thicknessScale: 2, startingLength: 0,
        timestamp: crdtId(0, 1), moveId: null, points: polylineToPoints([{ x, y: 0 }, { x: x + 10, y: 10 }], { width: 40 }),
    }, { authorUuid })
}
const next = async (stream: Stream, x = 0) => {
    const doc = await sheet(stream)
    stroke(doc, x)
    return new Map([[ink, doc.serialize()]])
}

type Preview = Awaited<ReturnType<BranchLog['preview']>>['journal']
async function fixture(run: (f: {
    main: Stream; catalogue: Stream; branches: Branches; active(): Stream
    guest(link: ShareKey, store?: MemoryStorage): Stream
    legacyView(): Promise<ShareKey>
}) => Promise<void>) {
    await using db = await testDatabase()
    const names = ['WEFT_PASSWORD', 'CLERK_SECRET_KEY', 'WEFT_ACCOUNT_AUTHORIZED_ORIGIN']
    const before = names.map(name => process.env[name])
    try {
        const { startCloud } = await import('../../apps/cloud/src/server')
        for (const name of names) delete process.env[name]
        const password = process.env.WEFT_PASSWORD = randomKey()
        const cloud = await startCloud({ db: db.url, port: 0, testLocal: true })
        const sessions: Stream[] = []
        try {
            const relay = 'http://127.0.0.1:' + cloud.port
            const login = await fetch(relay + '/api/login', {
                method: 'POST', headers: { origin: relay, 'content-type': 'application/json' },
                body: JSON.stringify({ password }),
            })
            expect(login.status).toBe(200)
            const { token } = await login.json()
            class Local extends Stream {
                override async request(path: string, init: RequestInit = {}) {
                    const headers = new Headers(init.headers)
                    headers.set('origin', relay)
                    return super.request(path, { ...init, headers })
                }
            }
            const make = (...args: ConstructorParameters<typeof Stream>) => {
                const stream = new Local(...args)
                sessions.push(stream)
                return stream
            }
            const owner = { store: new MemoryStorage(), token: async () => token }
            const fresh = () => make({ library: randomKey().slice(0, 32), key: randomKey(), relay }, owner)
            const main = fresh(), catalogue = fresh()
            let active = main
            const opened = new Map<string, Stream>()
            const manager = ownerBranches(main, catalogue, () => active, async s => { active = s },
                async (s, v, id) => ({
                    doc: RmDocument.parse((await s.read(v, id + '/ink'))!), overlay: { shapes: [] },
                    revision: v, authorUuid, source: undefined, template: undefined,
                    commit: async () => { throw Error('Preview is read only') },
                } as Preview),
                async ({ stream, key }, shared, mode) => {
                    if (opened.has(stream)) return opened.get(stream)!
                    const s = make({ library: stream, key, relay }, { ...owner, shared, ...!shared && { lineage: main } })
                    await s.local()
                    if (mode !== 'fresh') await s.sync()
                    if (!shared && s.log.count()) s.log.link(main.log)
                    opened.set(stream, s)
                    return s
                })
            const guest = (link: ShareKey, store = new MemoryStorage()) =>
                make({ library: link.stream, key: link.key, relay }, { token: async () => link.token, guest: link.role, store })
            const [metadata, content] = JSON.parse(decode(new_catalogue(encode({
                name: 'Private title', parent: '', createdTime: Date.now(), orientation: 'portrait', pages: [{ id: page }],
            }))))
            await main.sync()
            await main.commit(new Map([
                ['content', encode(content)], ['metadata', encode(metadata)], ['document', text(crypto.randomUUID())],
                [ink, RmDocument.empty(authorUuid).serialize()], [name, text('Private page name')],
            ]))
            // Replay the pre-snapshot wire format and directory row. Old
            // live links must still receive owner updates and be revocable.
            async function legacyView() {
                const link: ShareKey = {
                    stream: randomKey().slice(0, 32), key: randomKey(), generation: 1,
                    role: 'view', token: 'weft_share_' + randomKey(),
                }
                const response = await main.request('/api/shares', {
                    method: 'POST', headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ stream: link.stream, role: link.role, tokenHash: Bun.SHA256.hash(link.token, 'hex') }),
                })
                expect(response.ok).toBeTrue()
                const target = await manager.open(link, true)
                const version = active.version()
                await manager.project({ stream: active, version, pin: active.pin(version), tag: active.tag }, target)
                const file = 'branch/' + active.scope
                const entry = JSON.parse(decode(await current(catalogue, file)))
                entry.links.push(link)
                await catalogue.commit(new Map([[file, encode(entry)]]))
                return link
            }
            await run({ main, catalogue, branches: new Branches(manager), active: () => active, guest, legacyView })
        } finally {
            for (const stream of sessions.reverse()) stream.close()
            await cloud.stop()
        }
    } finally {
        for (const [i, name] of names.entries()) {
            if (before[i] === undefined) delete process.env[name]
            else process.env[name] = before[i]
        }
    }
}

async function addSheet(stream: Stream) {
    const second = crypto.randomUUID()
    const content = revise_pages((await current(stream, 'content'))!, [page, second], crypto.randomUUID(), second)
    await stream.commit(new Map([
        ['content', content], [second + '/ink', RmDocument.empty(crypto.randomUUID()).serialize()],
    ]))
    return { second, label: 'page-' + second + '/name' }
}

async function removeSheet(stream: Stream, remove: string, keep: string) {
    const content = revise_pages((await current(stream, 'content'))!, [keep], crypto.randomUUID(), undefined, remove)
    await stream.commit(new Map([['content', content]]))
}

test('opposing removals require a surviving page and allow retaining both pages', () =>
    fixture(async ({ main, branches, active }) => {
        const { second } = await addSheet(main)
        await branches.create('Opposite deletions')
        await removeSheet(main, second, page)
        await removeSheet(active(), page, second)
        const review = await branches.review('merge')
        expect(review.pages.map(row => row.id).sort()).toEqual([page, second].sort())
        const choices = new Map<string, 'main' | 'branch'>()
        for (const row of review.pages) {
            expect(row.conflicts).toHaveLength(1)
            choices.set(row.conflicts[0]!.id, row.main ? 'branch' : 'main')
        }
        expect(needsPage(review.pages, choices)).toBeTrue()
        await expect(branches.apply(review, choices)).rejects.toThrow('Keep at least one page')
        for (const row of review.pages) choices.set(row.conflicts[0]!.id, row.main ? 'main' : 'branch')
        expect(needsPage(review.pages, choices)).toBeFalse()
        const preview = await branches.result(review, page, choices)
        try { expect(document_pages((await preview!.read('content'))!)).toEqual([page, second]) }
        finally { preview?.dispose?.() }
        await branches.apply(review, choices)
        expect(document_pages((await current(main, 'content'))!)).toEqual([page, second])
    }), 40_000)

test('keeping an edited page over a removal preserves the original order and ink', () =>
    fixture(async ({ main, branches, active }) => {
        const { second } = await addSheet(main)
        await branches.create('Delete first sheet')
        await main.commit(await next(main))
        await removeSheet(active(), page, second)
        const review = await branches.review('merge')
        expect(review.pages.map(row => row.id)).toEqual([page])
        const decisions = new Map(review.pages[0]!.conflicts.map(c => [c.id, 'main'] as const))
        await branches.apply(review, decisions)
        expect(document_pages((await current(main, 'content'))!)).toEqual([page, second])
        expect(live(await sheet(main))).toHaveLength(1)
    }), 40_000)

for (const action of ['merge', 'update'] as const) {
    for (const retiredOn of ['branch','main']) {
        test(action + ' checks marks against a reused page ID on ' + retiredOn, () =>
            fixture(async ({ main, branches, active }) => {
                await branches.create('Earlier sheet')
                const retiring = retiredOn === 'main' ? main : active()
                const writer = retiredOn === 'main' ? active() : main
                await retiring.commit(new Map([[ink,null]]))
                await retiring.commit(new Map([[ink,RmDocument.empty(page).serialize()]]))
                await writer.commit(await next(writer,42))
                const review = await branches.review(action)
                expect(review.pages.find(v => v.id === page)?.differentPaper).toBeTrue()
                await expect(branches.apply(review,new Map())).rejects.toThrow('Check annotations')
                await branches.apply(review,new Map(),new Set([page]))
            }), 40_000)
    }

    test(action + ' needs explicit confirmation before placing incoming marks over a changed PDF', () =>
        fixture(async ({ main, branches, active }) => {
            const [, content] = JSON.parse(decode(new_catalogue(encode({
                name: 'Plans', parent: '', createdTime: 0, orientation: 'portrait',
                pages: [{ id: page, fileIndex: 0 }], pdfPages: 1,
            }))))
            await main.commit(new Map([['content', encode(content)], ['pdf', text('First edition')]]))
            await branches.create('Annotations')
            const source = action === 'merge' ? active() : main
            const target = action === 'merge' ? main : active()
            await source.commit(await next(source))
            await target.commit(new Map([['pdf', text('Second edition')]]))
            const review = await branches.review(action)
            expect(review.pages[0]?.differentPaper).toBeTrue()
            const preview = await branches.result(review, page, new Map())
            try {
                expect(decode(await preview!.read('pdf'))).toBe('Second edition')
                expect(live(preview!.journal.doc)).toHaveLength(1)
            } finally { preview?.dispose?.() }
            review.pages[0]!.differentPaper = false
            await expect(branches.apply(review, new Map())).rejects.toThrow('Check annotations')
            expect(live(await sheet(target))).toHaveLength(0)
            await branches.apply(review, new Map(), new Set([page]))
            expect(live(await sheet(target))).toHaveLength(1)
            expect(decode(await current(target, 'pdf'))).toBe('Second edition')
        }), 40_000)

    test(action + ' reviews a field reset to its original value when its priority would overwrite a newer visible edit', () =>
        fixture(async ({ main, branches, active }) => {
            const { second, label } = await addSheet(main)
            await branches.create('One visible change')
            const source = action === 'merge' ? active() : main
            const target = action === 'merge' ? main : active()
            await target.commit(new Map([[name, text('Keep this')]]))
            await source.commit(new Map([[name, text('Temporary')]]))
            await source.commit(new Map([[name, text('Private page name')], [label, text('Publish this')]]))
            const review = await branches.review(action)
            expect(review.pages.map(p => p.id)).toEqual([page, second])
            const fields = review.pages.flatMap(p => p.conflicts)
            expect(fields.map(item => item.label)).toEqual(['Page name'])
            await expect(branches.apply(review, new Map())).rejects.toThrow('Resolve each conflict')
            const decisions = new Map([[fields[0]!.id, action === 'merge' ? 'main' as const : 'branch' as const]])
            const preview = await branches.result(review, second, decisions)
            try { expect(decode(await preview!.read(name))).toBe('Keep this') }
            finally { preview?.dispose?.() }
            await branches.apply(review, decisions)
            expect(decode(await current(target, name))).toBe('Keep this')
            expect(decode(await current(target, label))).toBe('Publish this')
        }), 40_000)
}

test('restoring a merged branch starts review from its previously published selection', () =>
    fixture(async ({ main, branches, active }) => {
        const { second, label } = await addSheet(main)
        const row = await branches.create('Publish twice')
        const draft = active()
        await draft.commit(new Map([[name, text('First draft')]]))
        await branches.apply(await branches.review('merge'), new Map())
        await main.commit(new Map([[name, text('Changed later')]]))
        await branches.restore(row.id)
        await branches.switch(row.id)
        expect((await branches.review('merge')).pages).toHaveLength(0)
        const update = await branches.review('update')
        expect(update.pages.map(p => p.id)).toEqual([page])
        expect(update.pages[0]!.conflicts).toHaveLength(0)
        await draft.commit(new Map([[label, text('Second draft')]]))
        const merge = await branches.review('merge')
        expect(merge.pages.map(p => p.id)).toEqual([second])
        await branches.apply(merge, new Map())
        expect(decode(await current(main, name))).toBe('Changed later')
        expect(decode(await current(main, label))).toBe('Second draft')
    }), 40_000)

test('review previews a real merged page, guards stale approvals and preserves both native authors', () =>
    fixture(async ({ main, active, branches }) => {
        const row = await branches.create('Draft')
        const draft = active()
        expect(row.id).toBe(draft.scope)
        expect((await branches.review('merge')).pages).toEqual([])
        await draft.commit(await next(draft, 50))
        await main.commit(await next(main, 100))
        const update = await branches.review('update')
        expect(update.pages.map(p => p.id)).toEqual([page])
        const preview = await branches.result(update, page, new Map())
        try { expect(live(preview!.journal.doc)).toHaveLength(2) }
        finally { preview?.dispose?.() }
        expect(live(await sheet(draft))).toHaveLength(1)
        await branches.apply(update, new Map())
        expect(live(await sheet(draft))).toHaveLength(2)
        expect(live(await sheet(main))).toHaveLength(1)
        const initial = await branches.review('merge')
        const mainPaper = set_template((await current(main, 'content'))!, page, 'Lines', crypto.randomUUID())
        const draftPaper = set_template((await current(draft, 'content'))!, page, 'Grid', crypto.randomUUID())
        await main.commit(new Map([[name, text('On Main')], ['content', mainPaper]]))
        await draft.commit(new Map([[name, text('On draft')], ['content', draftPaper]]))
        await expect(branches.apply(initial, new Map())).rejects.toMatchObject({ status: 412 })
        const merge = await branches.review('merge')
        const conflicts = merge.pages[0]!.conflicts
        expect(conflicts.map(item => item.label).sort()).toEqual(['Page name', 'Page template'])
        const choices = new Map(conflicts.map(item => [item.id, item.key === name ? 'branch' as const : 'main' as const]))
        const result = await branches.result(merge, page, choices)
        try {
            expect(decode(await result!.read(name))).toBe('On draft')
            expect(JSON.parse(decode(await result!.read('content'))).cPages.pages[0].template.value).toBe('Lines')
        } finally { result?.dispose?.() }
        await branches.apply(merge, choices)
        expect(active()).toBe(main)
        expect(decode(await current(main, name))).toBe('On draft')
        expect(JSON.parse(decode(await current(main, 'content'))).cPages.pages[0].template.value).toBe('Lines')
        expect(live(await sheet(main))).toHaveLength(2)
        const receipt = main.tag
        await branches.apply(merge, choices)
        expect(main.tag).toBe(receipt)
        expect((await branches.list())[0]?.state).toBe('merged')
    }), 40_000)

test('background recovery only submits active private branch saves without switching or projecting them', () =>
    fixture(async ({ main, active, branches, guest }) => {
        const earlier = await branches.create('Earlier')
        await branches.archive(earlier.id)
        const row = await branches.create('Local')
        const link = await branches.share('view')
        const viewer = guest(link)
        await viewer.sync()
        const prior = viewer.version(), draft = active()
        const change = await draft.edits(await next(draft))
        await draft.append(() => ({ batch: change() }))
        expect(await draft.cache.pending()).toHaveLength(1)
        await branches.switch()
        const pending = new Set([draft.scope, link.stream, earlier.id, crypto.randomUUID()])
        expect(await branches.resumePending(pending, new AbortController().signal)).toBe(3)
        expect(await draft.cache.pending()).toHaveLength(0)
        expect(active()).toBe(main)
        await viewer.sync()
        expect(viewer.version()).toBe(prior)
        await branches.switch(row.id)
        expect(live(await sheet(active()))).toHaveLength(1)
    }), 40_000)

test('lost grant and directory acknowledgements recover a single usable link, then merge closes it', () =>
    fixture(async ({ main, catalogue, active, branches, guest }) => {
        await branches.create('Retry')
        await active().commit(await next(active()))
        const request = main.request.bind(main), guarded = catalogue.guarded.bind(catalogue)
        let reservation = false, committed = false
        main.request = async (path, options) => {
            const reply = await request(path, options)
            if (!reservation && path === '/api/shares' && options?.method === 'POST') {
                reservation = true
                await reply.body?.cancel()
                throw Error('Lost reservation response')
            }
            return reply
        }
        catalogue.guarded = async (...args) => {
            await guarded(...args)
            if (!committed) {
                committed = true
                throw Error('Lost directory response')
            }
        }
        const invitation = await branches.share('view')
        expect(reservation && committed).toBeTrue()
        expect(await branches.link('view')).toEqual(invitation)
        const viewer = guest(invitation)
        await viewer.sync()
        expect(live(await sheet(viewer))).toHaveLength(1)
        await branches.apply(await branches.review('merge'), new Map())
        await expect(viewer.sync()).rejects.toThrow('Sign in again')
        expect((await branches.list())[0]!.links).toEqual([])
    }), 40_000)

test('a publication can omit private shape deletions while retaining public deletion history for undo', () =>
    fixture(async ({ active, branches, guest }) => {
        const overlay = page + '/overlay'
        const drawing = async (stream: Stream): Promise<OverlayDocument> =>
            JSON.parse(decode(await current(stream, overlay)) || '{"shapes":[]}')
        async function label(stream: Stream, id: string, ts: number) {
            const doc = await sheet(stream), object = await drawing(stream)
            const author = crypto.randomUUID()
            const mark = stroke(doc, ts * 20, author)
            object.shapes.push({
                ...testLabel(author, mark.itemId.part2), shapeId: id, version: { ts, actor: author },
                browserIndex: 'a' + ts,
            })
            await stream.commit(new Map([[ink, doc.serialize()], [overlay, encode(object)]]))
        }
        async function erase(stream: Stream, id: string, ts: number) {
            const doc = await sheet(stream), object = await drawing(stream)
            applyOps(doc, object, [{ type: 'remove-shape', shapeId: id, version: { ts, actor: crypto.randomUUID() } }],
                { authorUuid: crypto.randomUUID() })
            await stream.commit(new Map([[ink, doc.serialize()], [overlay, encode(object)]]))
        }
        await branches.create('Labels')
        const draft = active()
        await label(draft, 'shape:a', 1)
        await label(draft, 'shape:b', 2)
        const editor = guest(await branches.share('edit'))
        async function sync() {
            await branches.exchange(new AbortController().signal)
            await editor.sync()
            await validateSharedView(editor, editor.version())
        }
        await sync()
        expect((await drawing(editor)).shapes).toHaveLength(2)
        await erase(draft, 'shape:a', 3)
        await sync()
        expect((await drawing(editor)).shapes.map(s => s.shapeId)).toEqual(['shape:b'])
        expect((await drawing(editor)).tombstones?.['shape:a']).toBeUndefined()
        await erase(editor, 'shape:b', 4)
        await sync()
        expect((await drawing(editor)).tombstones?.['shape:b']?.ts).toBe(4)
        await label(editor, 'shape:b', 5)
        await sync()
        expect((await drawing(draft)).shapes.map(s => s.shapeId)).toEqual(['shape:b'])
        expect(live(await sheet(draft))).toHaveLength(1)
    }), 40_000)

test('single-version previews of Main and branches stay independent of edits, history and guest updates', () =>
    fixture(async ({ main, active, branches, guest }) => {
        await main.commit(await next(main, 10))
        const shown = main.version()
        await main.commit(await next(main, 20))
        const mainLink = await branches.share('view', shown)
        expect(active()).toBe(main)
        expect(await branches.list()).toEqual([])
        const editor = guest(await branches.share('edit', shown))
        expect(active()).not.toBe(main)
        const branchLink = await branches.share('view')
        const first = guest(mainLink), second = guest(branchLink)
        await editor.sync()
        expect(live(await sheet(editor))).toHaveLength(1)
        await editor.commit(await next(editor, 30))
        await branches.exchange(new AbortController().signal)
        expect(live(await sheet(active()))).toHaveLength(2)
        await active().commit(await next(active(), 40))
        await branches.exchange(new AbortController().signal)
        await editor.sync()
        expect(live(await sheet(editor))).toHaveLength(3)
        for (const reader of [first, second]) {
            await reader.sync()
            await validateSharedView(reader, reader.version())
            expect(reader.log.count()).toBe(1)
            expect(reader.keys().sort()).toEqual(['content', ink].sort())
            expect(live(await sheet(reader))).toHaveLength(1)
            await expect(reader.commit(await next(reader))).rejects.toThrow(/Read-only/)
        }
        await branches.archive(active().scope)
        await expect(second.sync()).rejects.toMatchObject({ status: 401 })
        await first.sync()
        expect(await branches.link('view')).toEqual(mainLink)
        await branches.revoke('view')
        await expect(first.sync()).rejects.toMatchObject({ status: 401 })
        expect(await branches.directory()).toMatchObject({ mainPreviewAt: undefined })
        expect(live(await sheet(main))).toHaveLength(2)
    }), 40_000)

test('owner page additions, moves and removals keep a legacy live audience catalogue readable', () =>
    fixture(async ({ active, branches, guest, legacyView }) => {
        await branches.create('Page order')
        const draft = active(), editor = guest(await branches.share('edit')), viewer = guest(await legacyView())
        async function verify(order: string[]) {
            await branches.exchange(new AbortController().signal)
            for (const reader of [editor, viewer]) {
                await reader.sync()
                await validateSharedView(reader, reader.version())
                expect(reader.log.pending()).toEqual([])
                expect(document_pages((await current(reader, 'content'))!)).toEqual(order)
            }
        }
        await verify([page])
        const { second } = await addSheet(draft)
        await verify([page, second])
        const moved = revise_pages((await current(draft, 'content'))!, [second, page], crypto.randomUUID())
        await draft.commit(new Map([['content', moved]]))
        await verify([second, page])
        await removeSheet(draft, page, second)
        await verify([second])
        for (const reader of [editor, viewer]) expect(reader.keys()).not.toContain(ink)
    }), 40_000)

for (const delivered of [true, false]) {
    test('an edit arriving ' + (delivered ? 'before' : 'after') + ' a page removal remains recoverable after revocation', () =>
        fixture(async ({ active, branches, guest, legacyView }) => {
            await branches.create('Page removed')
            const draft = active(), sync = () => branches.exchange(new AbortController().signal)
            const editor = guest(await branches.share('edit')), viewer = guest(await legacyView())
            const { second } = await addSheet(draft)
            const original = (await current(draft, 'content'))!
            await sync()
            await editor.sync()
            const edit = await editor.edits(await next(editor))
            await editor.append(() => ({ batch: edit() }))
            if (delivered) await editor.sync()
            await removeSheet(draft, page, second)
            await editor.sync()
            await expect(sync()).rejects.toMatchObject({ sharing: 'edit' })
            await branches.revoke('edit')
            await expect(editor.sync()).rejects.toMatchObject({ status: 401 })
            expect((await branches.list())[0]!.retained).toBe(1)
            await sync()
            await viewer.sync()
            expect(document_pages((await current(viewer, 'content'))!)).toEqual([second])
            await expect(branches.retryEdits()).rejects.toMatchObject({ sharing: 'edit' })
            await draft.commit(new Map([['content', original]]))
            await branches.retryEdits()
            expect((await branches.list())[0]!.retained).toBeUndefined()
            await sync()
            await viewer.sync()
            expect(document_pages((await current(viewer, 'content'))!)).toEqual([page, second])
            expect(live(await sheet(draft))).toHaveLength(1)
            expect(live(await sheet(viewer))).toHaveLength(1)
        }), 40_000)
}

test('linked guests sync through independent streams and the owner imports offline work exactly once', () =>
    fixture(async ({ main, active, branches, guest, legacyView }) => {
        await branches.create('Guest edits')
        const draft = active()
        await draft.commit(await next(draft, 10))
        const view = await legacyView()
        const edit = await branches.share('edit')
        const viewer = guest(view)
        const store = new MemoryStorage()
        const offline = guest(edit, store)
        for (const client of [viewer, offline]) {
            await client.sync()
            await validateSharedView(client, client.version())
            expect(client.keys().sort()).toEqual(['content', ink].sort())
            expect(live(await sheet(client))).toHaveLength(1)
        }
        await expect(viewer.commit(await next(viewer))).rejects.toThrow(/Read-only/)
        const change = await offline.edits(await next(offline, 20))
        await offline.append(() => ({ batch: change() }))
        offline.close()
        const editor = guest(edit, store)
        await editor.local()
        expect(live(await sheet(editor))).toHaveLength(2)
        await editor.sync()
        await validateSharedView(editor, editor.version())
        const exchange = () => branches.exchange(new AbortController().signal)
        await exchange()
        await viewer.sync()
        await validateSharedView(viewer, viewer.version())
        expect(live(await sheet(viewer))).toHaveLength(2)
        expect(live(await sheet(draft))).toHaveLength(2)
        expect(live(await sheet(main))).toHaveLength(0)
        const after = draft.tag
        await exchange()
        expect(draft.tag).toBe(after)
        const stale = await branches.review('merge')
        await editor.sync()
        await editor.commit(await next(editor, 30))
        await expect(branches.apply(stale, new Map())).rejects.toMatchObject({ status: 412 })
        const review = await branches.review('merge')
        await branches.apply(review, new Map())
        expect(live(await sheet(main))).toHaveLength(3)
        for (const client of [viewer, editor]) await expect(client.sync()).rejects.toMatchObject({ status: 401 })
    }), 40_000)

for (const exchanged of [true, false]) {
    test('a guest can erase a newly added image ' + (exchanged ? 'after' : 'before') + ' the owner first syncs it', () =>
        fixture(async ({ active, branches, guest, main }) => {
            await branches.create('Illustration')
            const draft = active()
            const editor = guest(await branches.share('edit'))
            const sync = () => branches.exchange(new AbortController().signal)
            const id = crypto.randomUUID(), filename = id + '.png'
            const pixel = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f8cfc0000003010100c9fe92ef0000000049454e44ae426082', 'hex')
            await editor.sync()
            const scene = await sheet(editor)
            applyOps(scene, { shapes: [] }, [{
                type: 'insert-image', assetUuid: id, filename,
                vertices: [-200, 300, 0, 0, 200, 300, 1, 0, 200, 600, 1, 1, -200, 600, 0, 1],
            }], { authorUuid })
            await editor.commit(new Map([[ink, scene.serialize()], [page + '/' + filename, new Uint8Array(pixel)]]))
            await validateSharedView(editor, editor.version())
            if (exchanged) {
                await sync()
                await editor.sync()
                expect(guest_assets((await current(draft, ink))!)).toEqual([filename])
            }
            const drawing = await sheet(editor)
            const item = drawing.blocks.find(b => b.type === 'sceneImageItem' && b.image)
            if (item?.type !== 'sceneImageItem') throw Error('Missing placement')
            expect(drawing.tombstone(item.itemId)).toBeTrue()
            await editor.commit(new Map([[ink, drawing.serialize()]]))
            await editor.commit(await next(editor, 100))
            await validateSharedView(editor, editor.version())
            await sync()
            await editor.sync()
            await validateSharedView(editor, editor.version())
            expect(editor.keys(editor.version())).not.toContain(page + '/' + filename)
            expect(live(await sheet(draft))).toHaveLength(1)
            expect(guest_assets((await current(draft, ink))!)).toEqual([])
            await branches.apply(await branches.review('merge'), new Map())
            expect(live(await sheet(main))).toHaveLength(1)
        }), 40_000)
}

test('an invalid public mutation cannot change private metadata or prevent revocation and later publication', () =>
    fixture(async ({ active, branches, guest, catalogue }) => {
        const row = await branches.create('Protected')
        const branch = active()
        await branch.commit(await next(branch))
        const original = branch.tag
        const edit = await branches.share('edit')
        const editor = guest(edit)
        await editor.sync()
        await validateSharedView(editor, editor.version())
        await editor.commit(new Map([[name, text('Unapproved name')]]))
        await expect(validateSharedView(editor, editor.version())).rejects.toMatchObject({ sharing: 'edit' })
        await expect(branches.exchange(new AbortController().signal)).rejects.toMatchObject({ sharing: 'edit' })
        await expect(branches.rotation(async () => { throw Error('Unexpected rotation') }))
            .rejects.toMatchObject({ pendingDocument: row.id })
        expect(branch.tag).toBe(original)
        expect(decode(await current(branch, name))).toBe('Private page name')
        const guard = catalogue.guarded.bind(catalogue)
        let interrupted = false
        catalogue.guarded = async (...args) => {
            if (!interrupted) {
                interrupted = true
                throw Error('Lost connection after access closed')
            }
            return guard(...args)
        }
        await branches.revoke('edit')
        expect(interrupted).toBeTrue()
        await expect(editor.sync()).rejects.toMatchObject({ status: 401 })
        expect((await branches.list())[0]).toMatchObject({ id: row.id, retained: 1, links: [] })
        const replacement = await branches.share('edit')
        expect(replacement.stream === edit.stream || replacement.key === edit.key || replacement.token === edit.token).toBeFalse()
        const authorized = guest(replacement)
        await authorized.sync()
        await authorized.commit(await next(authorized))
        await branches.revoke('edit')
        expect(live(await sheet(branch))).toHaveLength(2)
        const review = await branches.review('merge')
        await branches.apply(review, new Map())
        expect(live(await sheet(active()))).toHaveLength(2)
        expect(decode(await current(active(), name))).toBe('Private page name')
    }), 40_000)

test('a guest opening a link checks the current grant, including SDK callers with a supplied role', async () => {
    await fixture(async ({ main, branches }) => {
        const signal = AbortSignal.timeout(15_000)
        const link = await branches.share('view')
        const relay = main.relay
        const { book, share } = await Notebook.openInvitation(relay, link, signal)
        try {
            expect(share.role).toBe('view')
            expect((await book.navigation(book.editorTip())).pages).toEqual([page])
        } finally { book.close() }
        await expect(openSharedBranch(relay, { ...link, role: 'edit' }, signal)).rejects.toThrow('This link has changed')
        const reader = await openSharedBranch(relay, link, signal)
        reader.close()
        await branches.revoke('view')
        await expect(openSharedBranch(relay, link, signal)).rejects.toThrow('Access unavailable')
    })
})

test('a one-sheet guest receives a standalone save and no original sheet or history', () =>
    fixture(async ({ main, branches, guest }) => {
        await main.commit(await next(main, 10))
        const { second, label } = await addSheet(main)
        const focus = { id: second, number: 2, total: 2, only: true }
        await main.commit(new Map([[label, text('Unpublished heading')]]))
        const shown = main.version()
        await removeSheet(main, second, page)
        await expect(branches.share('edit', shown, focus)).rejects.toMatchObject({ status: 412 })
        expect(branches.current).toBeUndefined()
        await expect(branches.share('view', main.version(), focus)).rejects.toThrow()
        expect((await branches.directory()).mainPreviewAt).toBeUndefined()
        const invitation = await branches.share('view', shown, focus)
        expect((await branches.directory()).mainPreviewPage).toBe(2)
        expect((await branches.link('view')).focus).toEqual(focus)
        const reader = guest(invitation)
        await reader.sync()
        await validateSharedView(reader, reader.version())
        expect(reader.log.count()).toBe(1)
        expect(reader.keys(reader.version()).sort()).toEqual(['content', second + '/ink'].sort())
        const content = (await current(reader, 'content'))!
        expect(document_pages(content)).toEqual([second])
        expect(decode(content)).not.toContain(page)
        expect(decode(content)).not.toContain('Unpublished heading')
        await branches.revoke('view')
        expect((await branches.directory()).mainPreviewPage).toBeUndefined()
    }))

test('a one-page edit embed stays scoped after owner sync, reorder, page retirement and ID reuse', () =>
    fixture(async ({ branches, main, catalogue, active, guest }) => {
        const { second } = await addSheet(main)
        const link = await branches.share('edit', main.version(),
            { id: page, number: 1, total: 2, only: true, embed: 'edit' })
        const branch = active(), editor = guest(link)
        const signal = AbortSignal.timeout(35_000)
        const directoryKey = 'branch/' + branch.scope
        const entry = async () => JSON.parse(decode(await current(catalogue, directoryKey)))
        expect((await entry()).format).toBe(2)
        expect(link.lifetime).toBe(branch.log.page_lifetime(page))
        await editor.sync()
        expect(editor.keys().sort()).toEqual([ink, 'content'].sort())
        expect(document_pages((await current(editor, 'content'))!)).toEqual([page])
        const hidden = RmDocument.empty(crypto.randomUUID())
        stroke(hidden, 1000)
        const moved = revise_pages((await current(branch, 'content'))!, [second, page], crypto.randomUUID())
        await branch.commit(new Map([['content', moved], [second + '/ink', hidden.serialize()]]))
        await branches.exchange(signal)
        await editor.sync()
        expect(editor.log.count()).toBe(1)
        expect(editor.keys().sort()).toEqual([ink, 'content'].sort())
        await branch.commit(await next(branch, 50))
        await branches.exchange(signal)
        await editor.sync()
        expect(live(await sheet(editor))).toHaveLength(1)
        expect(document_pages((await current(editor, 'content'))!)).toEqual([page])
        await editor.commit(await next(editor, 70))
        await editor.sync()
        await branches.exchange(signal)
        expect(live(await sheet(branch))).toHaveLength(2)
        expect(live(await sheet(main))).toHaveLength(0)
        await removeSheet(branch, page, second)
        await expect(branches.exchange(signal)).rejects.toMatchObject({ sharing: 'page' })
        const retired = branch.log.page_lifetime(page)
        expect(retired).not.toBe(link.lifetime)
        await branch.commit(new Map([['content', moved], [ink, hidden.serialize()]]))
        expect(document_pages((await current(branch, 'content'))!)).toEqual([second, page])
        await expect(branches.exchange(signal)).rejects.toMatchObject({ sharing: 'page' })
        await editor.sync()
        expect(live(await sheet(editor))).toHaveLength(2)
        expect(editor.keys().sort()).toEqual([ink, 'content'].sort())
        await branches.revoke('edit')
        expect((await entry()).format).toBe(1)
        await expect(editor.sync()).rejects.toMatchObject({ status: 401 })
    }), 45_000)

test('a scoped guest save cannot land on a replacement page, even during recovery after revoke', () =>
    fixture(async ({ branches, main, catalogue, active, guest }) => {
        const { second } = await addSheet(main)
        const link = await branches.share('edit', main.version(),
            { id: page, number: 1, total: 2, only: true, embed: 'edit' })
        const branch = active(), editor = guest(link)
        const original = (await current(branch, 'content'))!
        await editor.sync()
        await editor.commit(await next(editor, 70))
        await editor.sync()
        // The former page disappears from the catalogue, even though
        // its ink file remains. Its UUID is later used for a new sheet.
        await removeSheet(branch, page, second)
        await branch.commit(new Map([['content', original]]))
        expect(document_pages((await current(branch, 'content'))!)).toEqual([page, second])
        expect(branch.log.page_lifetime(page)).not.toBe(link.lifetime)
        const before = branch.version()
        await expect(branches.exchange(AbortSignal.timeout(10_000))).rejects.toMatchObject({ paper: true })
        await branches.revoke('edit')
        await expect(editor.sync()).rejects.toMatchObject({ status: 401 })
        const entry = JSON.parse(decode(await current(catalogue, 'branch/' + branch.scope)))
        expect(entry.format).toBe(2)
        expect(entry.retained[0].binding).toEqual({ page, lifetime: link.lifetime })
        expect(entry.retained[0].token).toBeUndefined()
        await expect(branches.retryEdits()).rejects.toMatchObject({ paper: true })
        expect(branch.version()).toBe(before)
        expect(live(await sheet(main))).toHaveLength(0)
    }), 40_000)

test('a scoped guest cannot add ink to an unshared page even if its ID is known', () =>
    fixture(async ({ branches, main, active, guest }) => {
        const { second } = await addSheet(main)
        const link = await branches.share('edit', main.version(),
            { id: page, number: 1, total: 2, only: true, embed: 'edit' })
        const branch = active(), editor = guest(link)
        const before = await current(branch, second + '/ink')
        await editor.sync()
        const sheet = RmDocument.empty(crypto.randomUUID())
        stroke(sheet, 30)
        await editor.commit(new Map([[second + '/ink', sheet.serialize()]]))
        await editor.sync()
        await expect(branches.exchange(AbortSignal.timeout(10_000))).rejects.toMatchObject({ sharing: 'edit' })
        expect(await current(branch, second + '/ink')).toEqual(before)
        expect(await current(main, second + '/ink')).toEqual(before)
        await branches.revoke('edit')
        expect((await branches.list())[0]?.retained).toBe(1)
        await expect(editor.sync()).rejects.toMatchObject({ status: 401 })
    }), 40_000)

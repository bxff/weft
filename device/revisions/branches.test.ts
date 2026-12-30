import { beforeAll, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import init from '../target/revisions/weft_revisions.js'
import { changes } from './branch-review'
import { Branches, type BranchLog, type Frozen, type Guard, type Resolution } from './branches'
import type { Stream } from './stream'

beforeAll(async () => {
    await init({ module_or_path: await Bun.file(new URL('../target/revisions/weft_revisions_bg.wasm', import.meta.url)).arrayBuffer() })
})

const text = (s: string) => new TextEncoder().encode(s)
const encode = (input: unknown) => text(JSON.stringify(input))
const page = crypto.randomUUID(), second = crypto.randomUUID(), third = crypto.randomUUID()
const name = 'page-' + page + '/name', ink = page + '/ink', overlay = page + '/overlay'
const content = (ids: string[] = [page], template = 'Blank') => encode({
    fileType: 'notebook', formatVersion: 2, cPages: { pages: ids.map(id => ({
        id, idx: { value: id === page ? 'aa' : id === second ? 'ab' : 'ac' }, template: { value: template },
    })) },
})
const shape = (color = 'black', x = 0, opacity = 1) => encode({
    shapes: [{ shapeId: 'shape:a', kind: 'geo', props: { color }, x, y: 0, rotation: 0, opacity,
        rendered: [], renderRevision: 'projection', state: 'live', version: { ts: 1, actor: 'author' } }],
})
const key = () => crypto.randomUUID().replaceAll('-', '')
const initial = () => new Map([['content', content()], [ink, text('first page')], [overlay, shape()]])

// Immutable fixture snapshots stand in for the native log. The tests exercise
// owner orchestration, review and persistence, not a second merge algorithm.
class SnapshotStream {
    readonly log = { same_page_lifetime: () => true }
    versions = new Map<string, Map<string, Uint8Array>>()
    reads: string[] = []
    tag = ''
    constructor(public scope = key(), initial = new Map<string, Uint8Array>()) { this.store(initial) }
    store(values: Map<string, Uint8Array>) {
        this.tag = key() + key()
        this.versions.set(this.tag, new Map(values))
    }
    version() { return this.tag }
    pin(version = this.tag) { return JSON.stringify([this.scope, version]) }
    keys(version: string) { return Array.from(this.versions.get(version)!.keys()) }
    fingerprint(version: string, name: string) {
        const bytes = this.versions.get(version)!.get(name)
        return bytes && createHash('sha256').update(bytes).digest('hex')
    }
    async read(version: string, name: string) {
        this.reads.push(name)
        return this.versions.get(version)!.get(name)
    }
    exchanges = 0
    async sync(signal?: AbortSignal) { signal?.throwIfAborted(); this.exchanges++ }
    async local() {}
    async commit(updates: Map<string, Uint8Array | null>, options?: { guard?: Guard }) {
        if (options?.guard && options.guard.expected.find(s => s.stream === this.scope)?.tag !== this.tag)
            throw Error('Guard failed')
        const next = new Map(this.versions.get(this.tag))
        for (const [key, bytes] of updates) {
            if (!bytes) next.delete(key)
            else next.set(key, bytes)
        }
        this.store(next)
        return this.tag
    }
    freeze(): Frozen {
        return { stream: this as unknown as Stream, version: this.tag, pin: this.pin(), tag: this.tag }
    }
}

function fixture(liveView = false) {
    const main = new SnapshotStream(key(), initial()), catalogue = new SnapshotStream()
    const streams = new Map<string, SnapshotStream>([[main.scope, main], [catalogue.scope, catalogue]])
    const accepted: { action: string; decisions: Resolution[]; guard: Guard }[] = []
    const grants = new Map<string, { stream: string; generation: 1; role: string }>()
    const calls: unknown[] = []
    let lostReply = false
    const asStream = (stream: SnapshotStream) => stream as unknown as Stream
    const adapter: BranchLog = {
        main: asStream(main), current: asStream(main), catalogue: asStream(catalogue),
        async open({ stream }) {
            if (!streams.has(stream)) streams.set(stream, new SnapshotStream(stream))
            return asStream(streams.get(stream)!)
        },
        async switch(next) { this.current = next },
        async version(stream, pin) {
            const [scope, version] = JSON.parse(pin)
            expect(stream.scope).toBe(scope)
            return version
        },
        async fork(target, from) { streams.get(target.scope)!.store(main.versions.get(from.version)!) },
        inspect({ base, main, branch }, action) { return changes(base, main, branch, action) },
        async include(_, action, decisions, guard) {
            for (const input of guard.expected) expect(streams.get(input.stream)!.tag).toBe(input.tag)
            const { key, value } = guard.finalize!
            await catalogue.commit(new Map([[key, value]]), { guard })
            for (const stream of guard.revoke) grants.delete(stream)
            accepted.push({ action, decisions, guard })
            if (lostReply) throw Error('Reply interrupted')
        },
        async preview() { throw Error('Unexpected preview') },
        async result() { return undefined },
        async project(from, target, previewVersion) {
            streams.get(target.scope)!.store(streams.get(from.stream.scope)!.versions.get(previewVersion ?? from.version)!)
        },
        async receive() {},
    }
    adapter.main.request = async (path, init) => {
        expect(path).toBe('/api/shares')
        expect(init?.credentials).toBe('omit')
        expect(init?.redirect).toBe('error')
        const data = init?.body && JSON.parse(String(init.body))
        calls.push(data)
        if (init?.method === 'DELETE') {
            grants.delete(data.stream)
            return Response.json({ ok: true })
        }
        if (data?.list === true) return Response.json({ grants: Array.from(grants.values()) })
        const snapshot = data.role === 'view' && !liveView
        expect(Object.keys(data).sort()).toEqual(['pending', 'role', ...snapshot ? ['snapshot'] : [], 'stream', 'tokenHash'])
        if (snapshot) expect(data.snapshot).toBeTrue()
        grants.set(data.stream, { stream: data.stream, generation: 1, role: data.role })
        return Response.json(grants.get(data.stream))
    }
    const branches = new Branches(adapter)
    return { branches, main, catalogue, accepted, streams, adapter, grants, calls,
        loseReply() { lostReply = true },
        current() { return streams.get(adapter.current.scope)! },
    }
}

test('an empty prior catalogue means Main only, private draft metadata defaults at the reader', async () => {
    const { branches, main, catalogue } = fixture()
    expect(await branches.list()).toEqual([])
    const stream = key()
    const saved = { stream, key: key() + key(), base: main.pin(), name: 'Old draft' }
    const file = 'branch/' + stream
    await catalogue.commit(new Map([[file, encode(saved)]]))
    expect(await branches.list()).toEqual([{ id: stream, name: 'Old draft', state: 'active', activity: [], links: [] }])
    for (const invalid of [{ format: 2 }, { links: [saved] }, { state: ['active'] }, { activity: [{}] }, { key: '0' }]) {
        await catalogue.commit(new Map([[file, encode({ ...saved, ...invalid })]]))
        await expect(branches.list()).rejects.toThrow('Invalid branch directory')
    }
})

test('explicit embed selection survives reopening while old owner records stay ordinary links', async () => {
    const { branches, main, catalogue, adapter, grants } = fixture()
    const old = { id: page, number: 1, total: 1, only: true }
    const focus = { ...old, embed: 'snapshot' as const }
    await expect(branches.share('view', main.version(), { ...focus, embed: 'edit' })).rejects.toMatchObject({ status: 412 })
    await expect(branches.share('edit', main.version(), focus)).rejects.toMatchObject({ status: 412 })
    expect(grants.size).toBe(0)
    const invitation = await branches.share('view', main.version(), focus)
    expect(invitation.focus).toEqual(focus)
    const reopen = new Branches(adapter)
    expect(await reopen.link('view')).toEqual(invitation)
    expect((await reopen.directory()).mainEmbed).toBe('snapshot')
    const save = (value: unknown) => catalogue.commit(new Map([['preview/main', encode({
        format: 1, link: { ...invitation, focus: value },
    })]]))
    await save({ ...old, embed: true })
    expect((await reopen.link('view')).focus).toEqual(focus)
    await save({ ...old, embed: true, only: false })
    await expect(reopen.directory()).rejects.toThrow('Invalid branch directory')
    await save({ ...old, embed: 'true' })
    await expect(reopen.directory()).rejects.toThrow('Invalid branch directory')
    await save(old)
    expect((await reopen.link('view')).focus).toEqual(old)
    expect((await reopen.directory()).mainEmbed).toBeUndefined()
    await save(undefined)
    expect((await reopen.link('view')).focus).toBeUndefined()
    await reopen.create('Independent copy')
    await reopen.share('view', undefined, focus)
    expect((await reopen.list())[0]?.viewEmbed).toBe('snapshot')
    await reopen.revoke('view')
    expect((await reopen.list())[0]?.viewEmbed).toBeUndefined()
})

test('mutable embeds cannot fall back to legacy directory records or lose a page binding', async () => {
    const { branches, catalogue } = fixture()
    const focus = { id: page, number: 1, total: 1, only: true, embed: 'live' }
    const link = { stream: key(), token: 'weft_share_' + key() + key(), key: key() + key(),
        role: 'view', generation: 1, focus, lifetime: key() + key() }
    const save = (record: unknown) => catalogue.commit(new Map([['preview/main', encode(record)]]))
    await save({ format: 2, link })
    expect((await branches.directory()).mainEmbed).toBe('live')
    for (const invalid of [
        { format: 1, link }, { format: 2, link: { ...link, lifetime: undefined } },
        { format: 2, link: { ...link, focus: { ...focus, only: false } } },
        { format: 2, link: { ...link, focus: { ...focus, embed: 'edit' } } },
        { format: 2, link: { ...link, snapshot: 123 } },
    ]) {
        await save(invalid)
        await expect(branches.directory()).rejects.toThrow('Invalid branch directory')
    }
    await save({ format: 2, link: { ...link, lifetime: undefined, focus: { ...focus, only: false } } })
    expect((await branches.directory()).mainPreviewPage).toBeUndefined()
    const draft = { name: 'Recovered', base: 'base', stream: key(), key: key() + key() }
    const old = { stream: key(), key: key() + key() }
    const pending = { ...old, binding: { page, lifetime: link.lifetime } }
    for (const [format, retained, valid] of [[1, old, true], [2, pending, true], [1, pending, false],
        [2, { ...old, binding: { page } }, false], [2, old, false]] as const) {
        await catalogue.commit(new Map([['branch/' + draft.stream, encode({ ...draft, format, retained: [retained] })]]))
        if (valid) expect((await branches.list())[0]?.retained).toBe(1)
        else await expect(branches.list()).rejects.toThrow('Invalid branch directory')
    }
})

test('an open Main discovers a live embed created by another owner session and retries failed updates', async () => {
    const { branches, main, catalogue, adapter, streams } = fixture(true)
    const signal = AbortSignal.timeout(5000)
    await branches.publishMain(signal)
    await branches.publishMain(signal)
    expect(catalogue.exchanges).toBe(1)
    const other = new Branches(adapter)
    const invitation = await other.share('view', main.version(), { id: page, number: 1, total: 1, only: false, embed: 'live' })
    const audience = streams.get(invitation.stream)!
    const first = audience.version()
    await main.commit(new Map([[ink, text('later')]]))
    const publish = adapter.project
    adapter.project = async () => { throw Error('Interrupted while publishing') }
    await expect(branches.publishMain(signal)).rejects.toMatchObject({ sharing: 'embed' })
    expect(audience.version()).toBe(first)
    adapter.project = publish
    await branches.publishMain(signal)
    const second = audience.version()
    expect(second).not.toBe(first)
    await branches.publishMain(signal)
    expect(audience.version()).toBe(second)
    await other.revoke('view')
    await main.commit(new Map([[ink, text('private')]]))
    await branches.publishMain(signal)
    expect(audience.version()).toBe(second)
})

test('create freezes a selected Main version and branch lifecycle never rewrites Main', async () => {
    const { branches, current, main, adapter } = fixture()
    const selected = main.version()
    await main.commit(new Map([[ink, text('late arrival')]]))
    const mainTip = main.version()
    const { id } = await branches.create('   Mock-up ', selected)
    expect(branches.current).toBe(id)
    expect(await current().read(current().version(), ink)).toEqual(text('first page'))
    for (const input of ['   ', 'main', 'MAIN', 'mOcK-uP', 'abc\0', 'a'.repeat(81)]) {
        await expect(branches.create(input)).rejects.toThrow()
    }
    await branches.rename(id, 'New cover')
    await branches.archive(id)
    expect(branches.current).toBeUndefined()
    expect(main.version()).toBe(mainTip)
    await expect(branches.switch(id)).rejects.toThrow()
    await branches.restore(id)
    const reopened = new Branches(adapter)
    await reopened.switch(id, true)
    expect(reopened.current).toBe(id)
    const [item] = await reopened.list(true)
    expect(item!.name).toBe('New cover')
    expect(item!.activity.map(e => e.kind)).toEqual(['restored', 'archived', 'renamed', 'created'])
})

test('three-way review identifies changed pages and distinct field choices without reading ink', async () => {
    const base = new SnapshotStream(key(), initial())
    const main = new SnapshotStream(key(), initial())
    const branch = new SnapshotStream(key(), initial())
    await main.commit(new Map([[overlay, shape('red', 7)], [name, text('Label A')], [ink, text('main ink')]]))
    await branch.commit(new Map([[overlay, shape('blue', 0, 0.5)], [name, text('Label B')], [ink, text('branch ink')],
        ['content', content([page, second])], [second + '/ink', text('page two')]]))
    const rows = await changes(base.freeze(), main.freeze(), branch.freeze())
    expect(rows.map(row => [row.id, row.name, row.kind])).toEqual([[page, 'Label B', 'changed'], [second, 'Page 2', 'added']])
    const conflicts = rows[0]!.conflicts
    expect(rows[0]!.details?.sort()).toEqual(['Ink and text', 'Page name', 'Shapes'])
    expect(conflicts.find(c => c.key === overlay)).toMatchObject({
        path: ['shapes', 'shape:a', 'props'], label: 'geo · color', main: 'red', branch: 'blue',
    })
    expect(conflicts.find(c => c.key === name)).toMatchObject({ path: [], main: 'Label A', branch: 'Label B' })
    expect(conflicts).toHaveLength(2)
    expect(rows[1]!.conflicts).toEqual([])
    for (const view of [base, main, branch]) expect(view.reads).not.toContain(ink)
    const updates = await changes(base.freeze(), main.freeze(), branch.freeze(), 'update')
    expect(updates.map(row => row.id)).toEqual([page])
})

test('removed pages and shape deletion conflicts retain their specific identities', async () => {
    const files = initial()
    files.set('content', content([page, second]))
    const original = new SnapshotStream(key(), files)
    const a = new SnapshotStream(key(), files), b = new SnapshotStream(key(), files)
    await a.commit(new Map([[ink, text('still writing')]]))
    await b.commit(new Map([['content', content([second, third])]]))
    const review = await changes(original.freeze(), a.freeze(), b.freeze())
    expect(review.find(row => row.id === page)).toMatchObject({
        kind: 'removed', main: true, branch: false,
        conflicts: [{ path: ['cPages', 'pages', page, 'deleted'], main: 'Keep page', branch: 'Remove page' }],
    })
    const update = await changes(original.freeze(), a.freeze(), b.freeze(), 'update')
    expect(update[0]!.conflicts[0]!.path).toEqual(['cPages', 'pages', page, 'deleted'])
    await a.commit(new Map([[overlay, shape('brown')]]))
    await b.commit(new Map([['content', content([page, second])], [overlay, encode({ shapes: [] })]]))
    const changed = await changes(original.freeze(), a.freeze(), b.freeze())
    expect(changed[0]!.conflicts[0]!.path).toEqual(['shapes', 'shape:a'])
})

test('independent fields combine, divergent templates and transforms require decisions', async () => {
    const before = new SnapshotStream(key(), initial())
    const main = new SnapshotStream(key(), initial()), branch = new SnapshotStream(key(), initial())
    await main.commit(new Map([[overlay, shape('red', 9)], ['content', content([page], 'Grid')]]))
    await branch.commit(new Map([[overlay, shape('black', 2)], ['content', content([page], 'Lines')]]))
    const [row] = await changes(before.freeze(), main.freeze(), branch.freeze())
    expect(row!.conflicts.map(c => c.path)).toEqual([['cPages', 'pages', page, 'template'], ['shapes', 'shape:a', 'pose']])
    await branch.commit(new Map([[overlay, shape('black', 0, 0.5)], ['content', content()]]))
    expect((await changes(before.freeze(), main.freeze(), branch.freeze()))[0]!.conflicts).toEqual([])
    await branch.commit(new Map([[overlay, text('{ "shapes": [null] }')]]))
    await expect(changes(before.freeze(), main.freeze(), branch.freeze())).rejects.toThrow('Invalid page overlay')
})

test('legacy PDFs compare sparse annotations without loading the background resource', async () => {
    const source = new Map([['content', encode({ fileType: 'pdf', pages: [page, second] })], ['pdf', text('source document')]])
    const before = new SnapshotStream(key(), source)
    const branch = new SnapshotStream(key(), source)
    await branch.commit(new Map([[second + '/ink', text('handwriting')]]))
    const rows = await changes(before.freeze(), before.freeze(), branch.freeze())
    expect(rows).toEqual([{ id: second, name: 'Page 2', kind: 'changed', details: ['Ink and text'], main: true, branch: true, conflicts: [] }])
    expect(branch.reads).not.toContain('pdf')
    const remapped = new SnapshotStream(key(), new Map(source).set('content',
        encode({ fileType: 'pdf', pages: [page, second], redirectionPageMap: [1, 0] })))
    expect((await changes(before.freeze(), remapped.freeze(), branch.freeze()))[0]!.differentPaper).toBeTrue()
    const rotated = new SnapshotStream(key(), new Map(source).set('content',
        encode({ fileType: 'pdf', pages: [page, second], orientation: 'landscape' })))
    expect((await changes(before.freeze(), rotated.freeze(), branch.freeze()))[0]!.differentPaper).toBeTrue()
    const epub = new SnapshotStream(key(), new Map(source).set('epub', text('new source')))
    expect((await changes(before.freeze(), epub.freeze(), branch.freeze()))[0]!.differentPaper).toBeTrue()
})

test('review descriptions distinguish incoming changes from edits already on the destination', async () => {
    const base = new SnapshotStream(key(), initial())
    const main = new SnapshotStream(key(), initial()), branch = new SnapshotStream(key(), initial())
    const image = page + '/photo.png'
    await main.commit(new Map([[name, text('Renamed')], ['content', content([page], 'Grid')]]))
    await branch.commit(new Map([[image, text('photo')], [ink, text('new ink')]]))
    const merge = await changes(base.freeze(), main.freeze(), branch.freeze())
    const update = await changes(base.freeze(), main.freeze(), branch.freeze(), 'update')
    expect(merge[0]!.details?.sort()).toEqual(['Images', 'Ink and text'])
    expect(update[0]!.details?.sort()).toEqual(['Background', 'Page name'])
    for (const stream of [base, main, branch]) {
        expect(stream.reads).not.toContain(image)
        expect(stream.reads).not.toContain(ink)
    }
})

test('changed inputs, missing resolutions and changed retries never apply an unreviewed selection', async () => {
    const { branches, main, current, accepted, loseReply } = fixture()
    await branches.create('Ideas')
    await current().commit(new Map([[name, text('Branch name')]]))
    const old = await branches.review('merge')
    await main.commit(new Map([[name, text('Main name')]]))
    await expect(branches.apply(old, new Map())).rejects.toMatchObject({ status: 412 })
    const review = await branches.review('merge')
    const conflict = review.pages[0]!.conflicts[0]!
    await expect(branches.apply(review, new Map())).rejects.toThrow('Resolve each conflict')
    expect(accepted).toHaveLength(0)
    loseReply()
    await branches.apply(review, new Map([[conflict.id, 'branch']]))
    await branches.apply(review, new Map([[conflict.id, 'branch']]))
    await expect(branches.apply(review, new Map([[conflict.id, 'main']]))).rejects.toMatchObject({ status: 412 })
    expect(accepted).toHaveLength(1)
    expect(accepted[0]!.decisions).toEqual([{ key: name, path: [], choice: 'branch' }])
    expect(branches.current).toBeUndefined()
    expect((await branches.list())[0]!.state).toBe('merged')
})

test('update advances the basis once and retains independent branch work', async () => {
    const { branches, main, current, accepted } = fixture()
    const { id } = await branches.create('Independent')
    await main.commit(new Map([[name, text('Update')]]))
    await current().commit(new Map([[ink, text('retained')]]))
    const update = await branches.review('update')
    await branches.apply(update, new Map())
    await branches.apply(update, new Map())
    expect(accepted).toHaveLength(1)
    expect(accepted[0]!.action).toBe('update')
    expect(branches.current).toBe(id)
    expect((await branches.review('update')).pages).toEqual([])
    expect(await current().read(current().version(), ink)).toEqual(text('retained'))
})

test('Main previews pin the displayed version without a private branch, rotate and revoke independently', async () => {
    const { branches, main, catalogue, adapter, streams, calls, grants } = fixture()
    const shown = main.version()
    await main.commit(new Map([[ink, text('private later version')]]))
    const view = await branches.share('view', shown)
    expect(branches.current).toBeUndefined()
    expect(await branches.list()).toEqual([])
    expect((await branches.directory()).mainPreviewAt).toBeNumber()
    const reader = streams.get(view.stream)!
    expect(await reader.read(reader.version(), ink)).toEqual(text('first page'))
    await main.commit(new Map([[ink, text('private latest version')]]))
    await branches.exchange(new AbortController().signal)
    expect(await reader.read(reader.version(), ink)).toEqual(text('first page'))
    expect(await new Branches(adapter).link('view')).toEqual(view)
    await expect(branches.link('edit')).rejects.toMatchObject({ status: 412 })
    await expect(branches.share('view')).rejects.toMatchObject({ status: 412 })
    const summary = JSON.stringify([calls, await branches.directory()])
    for (const secret of [view.token, view.key, shown]) expect(summary).not.toContain(secret)
    await branches.revoke('view')
    expect(grants.has(view.stream)).toBeFalse()
    expect((await branches.directory()).mainPreviewAt).toBeUndefined()
    const fresh = await branches.share('view')
    expect(fresh.key).not.toBe(view.key)
    const rotation = await branches.rotation(async () => { throw Error('Main has no editable branches') })
    expect(rotation.revoke).toEqual([fresh.stream])
    await catalogue.commit(rotation.updates)
    expect((await branches.directory()).mainPreviewAt).toBeUndefined()
})

test('a stale sharing dialog cannot reveal or revoke a replacement link on Main or a branch', async () => {
    for (const access of ['view', 'edit'] as const) {
        const { branches, adapter, grants } = fixture()
        await branches.share(access)
        const displayed = await branches.directory()
        const otherTab = new Branches(adapter)
        await otherTab.revoke(access)
        const next = await otherTab.share(access)
        await expect(branches.link(access, displayed.revision)).rejects.toMatchObject({ status: 412 })
        await expect(branches.revoke(access, displayed.revision)).rejects.toMatchObject({ status: 412 })
        expect(grants.has(next.stream)).toBeTrue()
        const refreshed = await branches.directory()
        expect(await branches.link(access, refreshed.revision)).toEqual(next)
        await branches.revoke(access, refreshed.revision)
        expect(grants.has(next.stream)).toBeFalse()
    }
})

test('preview metadata rejects malformed dates, edit credentials, legacy Main links and reused keys', async () => {
    const { branches, catalogue } = fixture()
    const view = await branches.share('view')
    const branch = await branches.create('Draft')
    const row = JSON.parse(new TextDecoder().decode(await catalogue.read(catalogue.version(), 'branch/' + branch.id)))
    for (const link of [{ ...view, snapshot: -1 }, { ...view, snapshot: '1' }, { ...view, snapshot: undefined },
        { ...view, role: 'edit' }, { ...view, key: row.key }, { ...view, stream: row.stream }]) {
        await catalogue.commit(new Map([['preview/main', encode({ format: 1, link })]]))
        await expect(branches.directory()).rejects.toThrow('Invalid branch directory')
    }
    await catalogue.commit(new Map([['preview/main', null]]))
    for (const link of [{ ...view, snapshot: null }, { ...view, role: 'edit' }]) {
        await catalogue.commit(new Map([['branch/' + branch.id, encode({ ...row, links: [link] })]]))
        await expect(branches.list()).rejects.toThrow('Invalid branch directory')
    }
})

test('edit sharing from Main chooses a unique branch and keeps failed invitations private and retriable', async () => {
    const { branches, main, current, adapter, grants } = fixture()
    const previous = await branches.create('SHARED edits')
    await branches.archive(previous.id)
    const shown = main.version()
    await main.commit(new Map([[ink, text('unseen change')]]))
    const publish = adapter.project
    adapter.project = async () => { throw Error('Missing paper') }
    await expect(branches.share('edit', shown)).rejects.toThrow('Missing paper')
    const draft = branches.current
    expect(draft).toBeDefined()
    expect(grants.size).toBe(0)
    expect((await branches.list()).find(row => row.id === draft)).toMatchObject({ name: 'Shared edits 2', links: [] })
    expect(await current().read(current().version(), ink)).toEqual(text('first page'))
    adapter.project = publish
    await branches.share('edit')
    expect(branches.current).toBe(draft)
    expect((await branches.list())).toHaveLength(2)
    expect(grants.size).toBe(1)
    expect(await main.read(main.version(), ink)).toEqual(text('unseen change'))
})

test('fresh view and edit audiences never receive owner secrets and are both closed on merge', async () => {
    const { branches, current, calls, streams, grants, accepted } = fixture()
    await branches.create('Share me')
    await current().commit(new Map([[ink, text('new ink')]]))
    const view = await branches.share('view')
    const edit = await branches.share('edit')
    expect(new Set([view.key, view.token, edit.token, edit.key]).size).toBe(4)
    expect(new Set([view.stream, edit.stream, current().scope]).size).toBe(3)
    expect(await branches.link('view')).toEqual(view)
    const state = JSON.stringify([calls, await branches.list()])
    for (const secret of [view.key, view.token, edit.key, edit.token]) expect(state).not.toContain(secret)
    await expect(branches.share('view')).rejects.toThrow()
    const old = await branches.review('merge')
    await streams.get(edit.stream)!.commit(new Map([[ink, text('late change')]]))
    await expect(branches.apply(old, new Map())).rejects.toMatchObject({ status: 412 })
    expect(grants.size).toBe(2)
    await branches.revoke('view')
    expect(grants.has(view.stream)).toBeFalse()
    const fresh = await branches.share('view')
    expect(fresh.key).not.toBe(view.key)
    expect(fresh.stream).not.toBe(view.stream)
    expect(fresh.token).not.toBe(view.token)
    const review = await branches.review('merge')
    await branches.apply(review, new Map())
    expect(accepted[0]!.guard.revoke.sort()).toEqual([edit.stream, fresh.stream].sort())
    expect(grants.size).toBe(0)
    await branches.restore(review.branch.id)
    expect((await branches.list())[0]!.links).toEqual([])
})

test('rotation covers even an empty directory and prepares private and archived keys without publishing them', async () => {
    const { branches, catalogue, grants, streams } = fixture()
    const rotate = async (_: Stream, old: string) => old + '.' + key() + key() + key() + key()
    const empty = await branches.rotation(rotate)
    expect(empty.updates.size).toBe(0)
    expect(empty.expected).toEqual([{ stream: catalogue.scope, tag: catalogue.tag }])
    const archived = await branches.create('Archived')
    await branches.archive(archived.id)
    const working = await branches.create('Working')
    const view = await branches.share('view')
    const edit = await branches.share('edit')
    const prior = catalogue.version()
    const prepared = await branches.rotation(rotate)
    expect(prepared.version).toBe(prior)
    expect(prepared.updates.size).toBe(2)
    expect(prepared.streams.map(item => item.scope).sort()).toEqual([working.id, archived.id].sort())
    expect(prepared.revoke.sort()).toEqual([edit.stream, view.stream].sort())
    expect(prepared.expected.map(input => input.stream).sort())
        .toEqual([archived.id, working.id, edit.stream, catalogue.scope].sort())
    for (const input of prepared.expected) expect(input.tag).toBe(streams.get(input.stream)!.tag)
    expect(catalogue.version()).toBe(prior)
    expect(grants.size).toBe(2)
    await expect(branches.rotation(async (_, old) => old)).rejects.toThrow(/directory/)
    await expect(branches.rotation(async (_, old) => old + '.' + key() + key() + edit.key)).rejects.toThrow(/directory/)
    await catalogue.commit(prepared.updates)
    expect((await branches.list()).map(row => [row.name, row.links, row.state]).sort()).toEqual([
        ['Archived', [], 'archived'], ['Working', [], 'active'],
    ])
    const repeat = await branches.rotation(rotate)
    expect(repeat.updates.size).toBe(2)
    await expect(branches.rotation(async (_, old) => old + '.' + key() + key() + old.slice(0, 64)))
        .rejects.toThrow(/directory/)
})

test('a revoked link cannot block the private branch when verification is temporarily unavailable', async () => {
    const { adapter, branches, grants, catalogue } = fixture()
    const draft = await branches.create('Recovery')
    const edit = await branches.share('edit')
    adapter.receive = async () => { throw Error('Interrupted') }
    await branches.revoke('edit')
    expect(grants.size).toBe(0)
    const [summary] = await branches.list()
    expect(summary?.links).toEqual([])
    expect(summary?.retained).toBe(1)
    const saved = await catalogue.read(catalogue.version(), 'branch/' + draft.id)
    expect(new TextDecoder().decode(saved)).not.toContain(edit.token)
    await expect(branches.retryEdits()).rejects.toMatchObject({ sharing: 'edit' })
    adapter.receive = async shared => { expect(shared.scope).toBe(edit.stream) }
    await branches.retryEdits()
    expect((await branches.list())[0]?.retained).toBeUndefined()
})

test('creating a new audience uses the guarded publication receipts without resyncing empty streams', async () => {
    for (const permission of ['view', 'edit'] as const) {
        const { branches, main, catalogue, current, streams } = fixture()
        const share = await branches.share(permission, main.version())
        expect(main.exchanges).toBe(1)
        expect(catalogue.exchanges).toBe(1)
        expect(streams.get(share.stream)!.exchanges).toBe(0)
        if (permission === 'edit') expect(current().exchanges).toBe(0)
    }
})

test('a switch during share preparation does not publish the newly selected book', async () => {
    const { branches, main, adapter, grants } = fixture()
    const { id } = await branches.create('Private draft')
    await branches.switch()
    main.sync = async () => { await branches.switch(id, true) }
    await expect(branches.share('view')).rejects.toMatchObject({ status: 412 })
    expect(adapter.current.scope).toBe(id)
    expect(grants.size).toBe(0)
})

test('auto-creating an edit branch cannot take the editor back from a newer selection', async () => {
    const { branches, main, grants } = fixture()
    const { id } = await branches.create('Other draft')
    await branches.switch()
    main.sync = async () => { await branches.switch(id, true) }
    await expect(branches.share('edit')).rejects.toMatchObject({ status: 412 })
    expect(branches.current).toBe(id)
    expect(grants.size).toBe(0)
    expect(await branches.list()).toHaveLength(1)
})

test('a switch or revoke during the directory read-back prevents disclosure', async () => {
    for (const action of ['switch', 'revoke']) {
        const { branches, catalogue, adapter } = fixture()
        await branches.create('Private')
        const commit = catalogue.commit.bind(catalogue)
        catalogue.commit = async (...args) => {
            const saved = await commit(...args)
            catalogue.commit = commit
            if (action === 'switch') await branches.switch(undefined, true)
            else await new Branches(adapter).revoke('view')
            return saved
        }
        await expect(branches.share('view')).rejects.toMatchObject({ status: 412 })
        if (action === 'switch') expect(branches.current).toBeUndefined()
        else await expect(branches.link('view')).rejects.toMatchObject({ status: 412 })
    }
})

test('showing an existing link stays bound to the active stream while listing grants', async () => {
    const { branches, adapter } = fixture()
    await branches.create('A')
    await branches.share('view')
    const request = adapter.main.request.bind(adapter.main)
    adapter.main.request = async (path, init) => {
        const response = await request(path, init)
        await branches.switch(undefined, true)
        return response
    }
    await expect(branches.link('view')).rejects.toMatchObject({ status: 412 })
})

test('creating a link from an outdated branch picker cannot publish a renamed selection', async () => {
    for (const access of ['edit', 'view'] as const) {
        const { branches, adapter, grants } = fixture()
        const { id } = await branches.create('Review')
        const displayed = await branches.directory()
        await new Branches(adapter).rename(id, 'Other plans')
        await expect(branches.share(access, undefined, undefined, displayed.revision)).rejects.toMatchObject({ status: 412 })
        expect(grants.size).toBe(0)
        await branches.switch()
        await expect(branches.share(access, undefined, undefined, displayed.revision)).rejects.toMatchObject({ status: 412 })
        expect(branches.current).toBeUndefined()
        expect(grants.size).toBe(0)
    }
})

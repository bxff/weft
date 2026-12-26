import { beforeAll, expect, test } from 'bun:test'
import { RmDocument, crdtId, Pen, PenColor } from '../../packages/rm-format/src/index'
import { polylineToPoints } from '../../packages/rm-ink/src/points'
import { MemoryStorage } from '../../packages/sync-engine/src/storage'
import init, { new_catalogue, revise_pages } from '../target/revisions/weft_revisions.js'
import { Branches, type Guard } from './branches'
import { ownerBranches } from './branch-log'
import type { Sealed } from './browser'
import { Stream, randomKey } from './stream'

beforeAll(async () => {
    await init({ module_or_path: await Bun.file(new URL('../target/revisions/weft_revisions_bg.wasm', import.meta.url)).arrayBuffer() })
})

const page = crypto.randomUUID(), second = crypto.randomUUID(), ink = page + '/ink'
const bytes = (text: string) => new TextEncoder().encode(text)
const encode = (value: unknown) => bytes(JSON.stringify(value))
const decode = (raw: Uint8Array) => JSON.parse(new TextDecoder().decode(raw))
const read = async (stream: Stream, key: string) => (await stream.read(stream.version(), key))!
const sheet = async (stream: Stream) => RmDocument.parse(await read(stream, ink))
async function lines(stream: Stream) {
    return (await sheet(stream)).blocks.flatMap(b => b.type === 'sceneLineItem' && b.line
        ? [Math.round(b.line.points[0]!.x)] : []).sort((a, b) => a - b)
}

// Use separate encrypted caches. Only the transport and PDF renderer are
// replaced. Owner operations still travel through signed projections,
// explicit review, guest import, revocation and retained-link recovery.
async function deliver(to: Stream, proposal: Sealed) {
    await to.cache.receive([proposal.save], proposal.objects)
    await to.local()
}
class Local extends Stream {
    override async request(path: string, init: RequestInit = {}) {
        if (path !== '/api/shares') throw Error('Unexpected request')
        return Response.json({ ...JSON.parse(String(init.body)), generation: 1 })
    }
    override async sync() { await this.local() }
    override async guarded(proposal: Sealed, guard: Guard) {
        await deliver(this, proposal)
        if (guard.finalize) {
            const { stream, key, value } = guard.finalize
            await stream.commit(new Map([[key, value]]))
        }
    }
}

function setup() {
    const streams: Local[] = []
    const relay = 'https://example.invalid'
    function make(library = randomKey().slice(0, 32), key = randomKey(), role?: 'owner' | 'guest' | 'draft'): Local {
        const stream = new Local({ library, key, relay }, {
            store: new MemoryStorage(), token: async () => { throw Error('No network') },
            shared: role === 'owner', ...role === 'guest' && { guest: 'edit' },
            ...role === 'draft' && { lineage: main },
        })
        streams.push(stream)
        return stream
    }
    const main = make(), catalogue = make()
    let current: Stream = main
    const owner = ownerBranches(main, catalogue, () => current, async stream => { current = stream },
        async () => { throw Error('Preview not requested') },
        async ({ stream, key }, shared) => streams.find(s => s.scope === stream) ??
            make(stream, key, shared ? 'owner' : 'draft'))
    return { streams, make, main, owner }
}

async function draw(editor: Stream, x: number) {
    const doc = await sheet(editor)
    doc.appendLine({
        kind: 'line', tool: Pen.MARKER_2, color: PenColor.BLACK, thicknessScale: 2, startingLength: 0,
        timestamp: crdtId(0, 1), moveId: null, points: polylineToPoints([{ x, y: 0 }, { x: x + 10, y: 10 }], { width: 40 }),
    }, { authorUuid: crypto.randomUUID() })
    return editor.propose((await editor.edits(new Map([[ink, doc.serialize()]])))(), 'edit')
}

for (const change of ['document', 'sheet', 'zoom', 'orientation', 'edition', 'EPUB to PDF']) for (const published of [false, true]) {
    const book = change === 'edition' || change === 'EPUB to PDF'
    test('keep offline annotations on their paper (' + change + ', ' + (published ? 'after' : 'before') + ' publication)', async () => {
        const { streams, make, main, owner } = setup()
        const publications: Sealed[] = []
        owner.project = async ({ stream }, shared) => {
            const files = new Map<string, Uint8Array>()
            for (const key of ['content', 'pdf', ink]) files.set(key, await read(stream, key))
            // The reader receives the printed paper, never the EPUB archive.
            if (book) files.set('content', encode({ ...decode(files.get('content')!), fileType: 'pdf' }))
            const batch = (await shared.edits(files))()
            stream.log.projection(batch)
            const proposal = await shared.propose(batch, 'project')
            publications.push(proposal)
            await deliver(shared, proposal)
        }
        const branches = new Branches(owner)
        try {
            const [, content] = decode(new_catalogue(encode({
                name: 'Plans', parent: '', createdTime: 0, orientation: 'portrait', pdfPages: 2,
                pages: [{ id: page, fileIndex: 0 }, { id: second, fileIndex: 1 }],
            })))
            if (book) content.fileType = 'epub'
            const original = new Map([['content', encode(content)], ['pdf', bytes('A')]])
            if (book) original.set('epub', bytes('first edition'))
            await main.commit(new Map([...original, [ink, RmDocument.empty(crypto.randomUUID()).serialize()]]))
            await branches.create('Annotations')
            const draft = owner.current
            const link = await branches.share('edit')
            const shared = await owner.open(link, true)
            const editor = make(link.stream, link.key, 'guest')
            async function edit(x: number) {
                for (const proposal of publications) await deliver(editor, proposal)
                const proposal = await draw(editor, x)
                await deliver(editor, proposal)
                return proposal
            }
            const offline = await edit(37)
            if (change === 'sheet') {
                for (const p of content.cPages.pages) p.redir = { value: 1 - p.redir.value, timestamp: '1:9' }
            }
            if (change === 'zoom') content.customZoomScale = 2
            if (change === 'orientation') content.orientation = 'landscape'
            if (change === 'EPUB to PDF')
                await main.commit(new Map([['epub', null], ['content', encode({ ...content, fileType: 'pdf' })]]))
            else await main.commit(new Map([change === 'document' ? ['pdf', bytes('B')]
                : change === 'edition' ? ['epub', bytes('replacement with the same PDF')] : ['content', encode(content)]]))
            await branches.apply(await branches.review('update'), new Map(), new Set([page, second]))
            const exchange = () => branches.exchange(new AbortController().signal)
            if (book) expect(draft.log.current_projection(shared.log)).toBeFalse()
            if (published) await exchange()
            await deliver(shared, offline)
            const withheld = { sharing: 'edit', paper: true }
            await expect(exchange()).rejects.toMatchObject(withheld)
            expect(await lines(draft)).toEqual([])
            if (published) {
                await deliver(shared, await edit(74))
                await expect(exchange()).rejects.toMatchObject(withheld)
                expect(await lines(draft)).toEqual([74])
            }
            const stable = draft.version()
            await expect(branches.review('merge')).rejects.toMatchObject(withheld)
            expect(draft.version()).toBe(stable)
            expect(draft.log.guest_edits(shared.log, shared.version())).toEqual([offline.save.commitment])
            await branches.revoke('edit')
            expect((await branches.list())[0]!.retained).toBe(1)
            await expect(branches.retryEdits()).rejects.toMatchObject(withheld)
            if (change === 'sheet') {
                for (const p of content.cPages.pages) p.redir = { value: 1 - p.redir.value, timestamp: '1:10' }
                original.set('content', encode(content))
            }
            await draft.commit(original)
            await branches.retryEdits()
            expect((await branches.list())[0]!.retained).toBeUndefined()
            expect(await lines(draft)).toEqual(published ? [37, 74] : [37])
            expect(draft.log.guest_edits(shared.log, shared.version())).toEqual([])
            expect(await lines(main)).toEqual([])
        } finally {
            for (const stream of streams) stream.close()
        }
    })
}

for (const publishRemoval of [false, true]) {
    test('a reused page ID needs a new observation even with identical ink, published removal = ' + publishRemoval, async () => {
        const { streams, make, main, owner } = setup()
        const branches = new Branches(owner)
        try {
            const [, content] = decode(new_catalogue(encode({
                name: 'Plans', parent: '', createdTime: 0, orientation: 'portrait',
                pages: [{ id: page }, { id: second }],
            })))
            const blank = RmDocument.empty(crypto.randomUUID()).serialize()
            await main.commit(new Map([['content', encode(content)], [ink, blank], [second + '/ink', blank]]))
            await branches.create('Reused page')
            const draft = owner.current, link = await branches.share('edit')
            const shared = await owner.open(link, true)
            const exchange = () => branches.exchange(new AbortController().signal)
            async function editor() {
                const s = make(link.stream, link.key, 'guest')
                for (const save of await shared.cache.saved()) await s.cache.receive([save], await shared.objects(save.objects))
                await s.local()
                return s
            }
            const older = await editor()
            const before = shared.version()
            const less = revise_pages(encode(content), [second], crypto.randomUUID(), undefined, page)
            await draft.commit(new Map([['content', less], [ink, null]]))
            if (publishRemoval) await exchange()
            await draft.commit(new Map([['content', encode(content)], [ink, blank]]))
            await exchange()
            const after = shared.version()
            expect(after).not.toBe(before)
            expect(draft.log.current_projection(shared.log)).toBeTrue()
            await exchange()
            expect(shared.version()).toBe(after)
            const fresh = await draw(await editor(), 45)
            // A subsequent physical replacement on another page does
            // not invalidate this editor's exact observation of page one.
            await draft.commit(new Map([[second + '/ink', null]]))
            await draft.commit(new Map([[second + '/ink', blank]]))
            // The old editor can save later than the new editor. Its clock
            // cannot establish that it saw the replacement.
            const stale = await draw(older, 31)
            await deliver(shared, stale)
            await deliver(shared, fresh)
            await expect(exchange()).rejects.toMatchObject({ sharing: 'edit', paper: true })
            expect(await lines(draft)).toEqual([45])
            expect(draft.log.guest_edits(shared.log, shared.version())).toEqual([stale.save.commitment])
            await branches.revoke('edit')
            expect((await branches.list())[0]!.retained).toBe(1)
            await expect(branches.retryEdits()).rejects.toMatchObject({ sharing: 'edit', paper: true })
            expect(await lines(draft)).toEqual([45])
        } finally {
            for (const stream of streams) stream.close()
        }
    })
}

import { afterEach, beforeAll, expect, spyOn, test } from 'bun:test'
import { RmDocument } from '../../packages/rm-format/src/index'
import { polylineToPoints } from '../../packages/rm-ink/src/points'
import type { PageJournal } from '../../packages/sync-engine/src/offline-session'
import { sameBytes } from '../../packages/sync-engine/src/storage'
import { auditOverlay } from '../../packages/sync-engine/test/audit-overlay'
import { new_catalogue } from '../target/revisions/weft_revisions.js'
import { EditSet, init, MemoryStorage, newNotebookKey, Notebook, type NotebookKey } from './client'

beforeAll(async () => {
    await init({ module_or_path: await Bun.file(new URL('../target/revisions/weft_revisions_bg.wasm', import.meta.url)).arrayBuffer() })
})

const opened: Notebook[] = []
afterEach(() => { for (const book of opened.splice(0)) book.close() })
const relay = 'https://example.invalid'
const open = async (key: NotebookKey, disk = new MemoryStorage()) => {
    const book = await Notebook.open(key, async () => { throw Error('Offline') }, disk, undefined, 'local', { generation: 1 })
    opened.push(book)
    return book
}
async function start(initial: Uint8Array | undefined, ...pages: string[]) {
    const key = newNotebookKey(relay), book = await open(key)
    const ink = initial ?? RmDocument.empty(await book.main.cache.author()).serialize()
    const seed = new EditSet()
    const json = (value: unknown) => new TextEncoder().encode(JSON.stringify(value))
    const [metadata, content] = JSON.parse(new TextDecoder().decode(new_catalogue(json({
        name: 'Signed edits', parent: '', createdTime: 1000, pages: pages.map(id => ({ id })),
    }))))
    seed.put('document', undefined, new TextEncoder().encode(crypto.randomUUID()))
    seed.put('metadata', undefined, json(metadata))
    seed.put('content', undefined, json(content))
    for (const page of pages) seed.put(page + '/ink', undefined, ink)
    await book.stage(key.library, 'new', seed)
    return { book, key }
}

// Carry only the encrypted saves and their declared objects to a cold reader.
async function coldReader(key: NotebookKey, source: Notebook) {
    const disk = new MemoryStorage(), receiver = await open(key, disk)
    const saves = await source.main.cache.saved()
    await receiver.main.cache.receive(saves, await source.main.objects(saves.flatMap(s => s.objects), undefined, false))
    receiver.close()
    return open(key, disk)
}

function label(i: number, x = 20 * i) {
    const points = polylineToPoints([{ x, y: 10 }, { x, y: 40 }], { width: 4 })
    return {
        type: 'upsert-shape' as const, paint: { before: null, rank: 0 },
        parts: [{ partKey: 'glyph:0', strokes: [{ points, color: 'black' }] }],
        shape: { shapeId: 'shape:label' + i, kind: 'text' as const, x, y: 10, rotation: 0, props: { text: 'I' },
            browserIndex: 'a' + i, renderRevision: 'I' + x, version: { ts: i, actor: 'a' } },
    }
}

// Observe the actual full-page encodes and the proposal crossing into WASM.
// Neither spy supplies bytes or changes the result of the signed save.
async function save(book: Notebook, page: string, journal: PageJournal, op: ReturnType<typeof label>) {
    const ink = page + '/ink', parent = book.editorTip()
    const before = (await book.read(parent, ink))!
    const encode = spyOn(RmDocument.prototype, 'serialize')
    const put = spyOn(EditSet.prototype, 'put')
    try {
        const saved = await journal.commit(parent, [op])
        const writes = put.mock.calls.filter(([key]) => key === ink)
        expect(writes).toHaveLength(1)
        const [, base, proposal] = writes[0]!
        expect(sameBytes(base!, before)).toBeTrue()
        const accepted = (await book.read(saved.revision, ink))!
        const encoded = encode.mock.results.filter(r => r.type === 'return').map(r => r.value)
        expect(encoded.some(bytes => sameBytes(bytes, proposal!))).toBeTrue()
        const previousEncodes = encoded.filter(bytes => sameBytes(bytes, before)).length
        return { ...saved, previousEncodes, accepted, identical: sameBytes(accepted, proposal!) }
    } finally {
        put.mockRestore()
        encode.mockRestore()
    }
}

test.serial('signed Mako pastes reuse only the exact accepted page and survive a cold replay', async () => {
    const original = await Bun.file(new URL('../../fixtures/mako-p1.rm', import.meta.url)).bytes()
    const page = crypto.randomUUID(), { book, key } = await start(original, page)
    const journal = await book.editorPage(page)
    const first = await save(book, page, journal, label(1))
    expect(first.previousEncodes).toBe(1)
    // The initial signed replay orders the author table and inserts after a
    // compact erase. Its proposal must not certify this different parent.
    expect(first.identical).toBeFalse()
    expect(sameBytes(first.doc.serialize(), first.accepted)).toBeTrue()
    const second = await save(book, page, journal, label(2))
    expect(second.identical).toBeTrue()
    expect(second.previousEncodes).toBe(1)
    expect(sameBytes(second.doc.serialize(), second.accepted)).toBeTrue()
    second.doc.blocks.splice(0)
    second.overlay.shapes.splice(0)
    const third = await save(book, page, journal, label(3))
    expect(third.previousEncodes).toBe(0)
    expect(third.identical).toBeTrue()
    expect(sameBytes(third.doc.serialize(), third.accepted)).toBeTrue()
    const reader = await coldReader(key, book)
    const reopened = await reader.editorPage(page)
    expect(sameBytes(reopened.doc.serialize(), third.accepted)).toBeTrue()
    expect(reopened.overlay).toEqual(third.overlay)
    expect(reopened.overlay.shapes.map(s => s.shapeId).sort()).toEqual([1, 2, 3].map(i => label(i).shape.shapeId))
    expect(auditOverlay(reopened.doc, reopened.overlay)).toEqual([])
    const old = RmDocument.parse(original), clock = old.maxClock()
    // The first replay can renumber file-local author slots. Compare all
    // existing visible lines by stable identity in their original paint order.
    const pens = (doc: RmDocument) => {
        const authors = doc.authorTable()
        return [...doc.tree().walk()].flatMap(([id, line]) => line.kind === 'line' && id.part2 <= clock
            ? [[authors.get(id.part1), id.part2, line.tool, line.color, line.points]] : [])
    }
    expect(pens(reopened.doc)).toEqual(pens(old))
    expect([...reopened.doc.tree().walk()].length).toBe([...old.tree().walk()].length + 3)
})

test.serial('equal-length signed parents with one different coordinate cannot share a round-trip check', async () => {
    const a = crypto.randomUUID(), b = crypto.randomUUID()
    const { book, key } = await start(undefined, a, b)
    const first = await save(book, a, await book.editorPage(a), label(1, 20))
    const second = await save(book, b, await book.editorPage(b), label(1, 21))
    expect(second.identical).toBeTrue()
    expect(first.accepted.length).toBe(second.accepted.length)
    expect(sameBytes(first.accepted, second.accepted)).toBeFalse()
    const next = await save(book, a, await book.editorPage(a), label(2))
    expect(next.previousEncodes).toBe(1)
    const reader = await coldReader(key, book)
    for (const [page, expected] of [[a, [20, 40]], [b, [21]]] as const) {
        const { doc, overlay } = await reader.editorPage(page)
        expect([...doc.tree().walk()].flatMap(([, line]) => line.kind === 'line' ? [line.points[0]!.x] : [])).toEqual(expected)
        expect(auditOverlay(doc, overlay)).toEqual([])
    }
})

test.serial('switching to a signed fork with identical bytes resets editor reuse and rejects stale journals', async () => {
    const page = crypto.randomUUID(), { book } = await start(undefined, page)
    const main = await book.editorPage(page), first = await save(book, page, main, label(1))
    expect(first.identical).toBeTrue()
    const branches = await book.branchLog(), key = newNotebookKey(relay)
    const draft = await branches.open({ stream: key.library, key: key.key }, false, 'fresh')
    const fork = draft.prepare(book.main.log.fork(first.revision), 'branch')
    await draft.cache.receive([fork.save], fork.objects)
    await draft.local()
    draft.log.link(book.main.log)
    await branches.switch(draft, book.main)
    const branch = await book.editorPage(page)
    expect(sameBytes(branch.doc.serialize(), first.accepted)).toBeTrue()
    await expect(main.commit(first.revision, [label(2)])).rejects.toThrow('Read-only page')
    const next = await save(book, page, branch, label(3))
    expect(next.previousEncodes).toBe(1)
    expect(next.overlay.shapes.map(s => s.shapeId)).toEqual(['shape:label1', 'shape:label3'])
    await branches.switch(book.main, draft)
    expect(sameBytes((await book.editorPage(page)).doc.serialize(), first.accepted)).toBeTrue()
})

import { afterEach, beforeAll, expect, spyOn, test } from 'bun:test'
import { END_MARKER, HEADER_V6, Pen, PenColor, RmDocument, createRootText, crdtIdKey, deleteText, insertText, rootTextCharPositions, type RmBlock, writeBlocks } from '../../packages/rm-format/src/index'
import * as codec from '../../packages/rm-format/src/blocks'
import { widthPage } from '../../packages/rm-format/test/column-fixtures'
import { polylineToPoints } from '../../packages/rm-ink/src/points'
import type { LocalOp } from '../../packages/sync-engine/src/apply-ops'
import type { PageJournal } from '../../packages/sync-engine/src/offline-session'
import { pageText } from '../../packages/sync-engine/src/page-text'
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
async function save(book: Notebook, page: string, journal: PageJournal, op: LocalOp) {
    const ink = page + '/ink', parent = book.editorTip()
    const before = (await book.read(parent, ink))!
    const encode = spyOn(RmDocument.prototype, 'serialize')
    const decode = spyOn(RmDocument, 'parse')
    const body = spyOn(codec, 'readBodyFrames')
    const put = spyOn(EditSet.prototype, 'put')
    try {
        const saved = await journal.commit(parent, [op])
        const writes = put.mock.calls.filter(([key]) => key === ink)
        expect(writes).toHaveLength(1)
        const [, base, proposal] = writes[0]!
        expect(sameBytes(base!, before)).toBeTrue()
        const accepted = (await book.read(saved.revision, ink))!
        const encoded = encode.mock.results.filter(r => r.type === 'return').map(r => r.value)
        const proposalEncodes = encoded.filter(bytes => sameBytes(bytes, proposal!)).length
        expect(proposalEncodes).toBeGreaterThan(0)
        const previousEncodes = encoded.filter(bytes => sameBytes(bytes, before)).length
        const decoded = decode.mock.calls.map(([bytes]) => bytes.byteLength)
            .concat(body.mock.calls.map(([bytes]) => bytes.byteLength))
        return { ...saved, previousEncodes, proposalEncodes, accepted, decoded, identical: sameBytes(accepted, proposal!) }
    } finally {
        body.mockRestore()
        decode.mockRestore()
        put.mockRestore()
        encode.mockRestore()
    }
}

test.serial('signed Mako pastes reuse only the exact accepted page and survive a cold replay', async () => {
    const original = await Bun.file(new URL('../../fixtures/mako-p1.rm', import.meta.url)).bytes()
    const page = crypto.randomUUID(), { book, key } = await start(original, page)
    const journal = await book.editorPage(page)
    // Opening displays the entire page. While editing, keep the original
    // samples packed through serialization, verification and acceptance.
    const unread = (doc: RmDocument) => doc.blocks.filter(b => b.type === 'sceneLineItem' &&
        b.line && Object.getOwnPropertyDescriptor(b.line, 'points')?.get).length
    expect(unread(journal.doc)).toBe(0)
    const first = await save(book, page, journal, label(1))
    expect(first.previousEncodes).toBe(1)
    expect(first.proposalEncodes).toBe(2)
    // The initial signed replay orders the author table and inserts after a
    // compact erase. Its proposal must not certify this different parent.
    expect(first.identical).toBeFalse()
    expect(sameBytes(first.doc.serialize(), first.accepted)).toBeTrue()
    const second = await save(book, page, journal, label(2))
    expect(second.identical).toBeTrue()
    expect(second.previousEncodes).toBe(1)
    expect(second.proposalEncodes).toBe(1)
    expect(sameBytes(second.doc.serialize(), second.accepted)).toBeTrue()
    expect(unread(second.doc)).toBeGreaterThanOrEqual(3287)
    const oldLine = second.doc.blocks.find(b => b.type === 'sceneLineItem' && b.line)
    if (oldLine?.type !== 'sceneLineItem') throw Error('Missing native pen')
    oldLine.line!.points[0]!.x += 123
    expect(Object.getOwnPropertyDescriptor(oldLine.line!, 'points')?.writable).toBeTrue()
    second.doc.blocks.splice(0)
    second.overlay.shapes.splice(0)
    const third = await save(book, page, journal, label(3))
    expect(third.previousEncodes).toBe(0)
    expect(third.proposalEncodes).toBe(1)
    expect(third.identical).toBeTrue()
    // The page is still decoded from the selected signed parent every
    // time. A small append must not decode the whole proposal as well.
    expect(third.decoded.filter(n => n >= original.length)).toEqual([second.accepted.length])
    expect(third.decoded).toEqual([second.accepted.length, third.accepted.length - second.accepted.length])
    expect(third.doc.blocks).toEqual(RmDocument.parse(third.accepted).blocks)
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

test.serial('native typing rechecks the changed column and preserves all surrounding ink on a cold reader', async () => {
    const page = crypto.randomUUID(), { book, key } = await start(undefined, page)
    const journal = await book.editorPage(page)
    const pen = await save(book, page, journal, label(1))
    expect(pen.identical).toBeTrue()
    const first = await save(book, page, journal, {
        type: 'edit-root-text', create: {}, inserts: [{ afterKey: null, text: 'One' }],
    })
    expect([first.previousEncodes, first.proposalEncodes]).toEqual([0, 1])
    const column = first.doc.rootTextBlock!.text
    const afterKey = crdtIdKey(rootTextCharPositions(column).at(-1)!.id)
    const x = column.posX
    column.posX += 100
    const next = await save(book, page, journal, {
        type: 'edit-root-text', inserts: [{ afterKey, text: ' 🦆' }],
    })
    // The first replay can move a new column ahead of its scene items.
    expect(next.previousEncodes).toBe(first.identical ? 0 : 1)
    expect(next.proposalEncodes).toBe(1)
    expect(next.doc.rootTextBlock!.text.posX).toBe(x)
    expect(sameBytes(next.doc.serialize(), next.accepted)).toBeTrue()
    const reader = await coldReader(key, book), opened = await reader.editorPage(page)
    expect(pageText(opened.doc)).toBe('One 🦆')
    expect(sameBytes(opened.doc.serialize(), next.accepted)).toBeTrue()
    expect(opened.overlay).toEqual(pen.overlay)
    expect(auditOverlay(opened.doc, opened.overlay)).toEqual([])
})

test.serial('an overlay-only edit preserves a registered column, optional frame and signed photo byte for byte', async () => {
    const page = crypto.randomUUID(), ink = page + '/ink'
    // Both the legacy width and nested unknown fields must survive, even
    // though the editor displays the registered width.
    const original = RmDocument.parse(widthPage(crypto.randomUUID(), 700, 101, 1, 'A🖋'))
    const root = writeBlocks([original.rootTextBlock!])
    const optional: RmBlock = {
        type: 'raw', blockType: 221, version: { min: 0, current: 1 }, headerExtension: Uint8Array.of(5, 8),
        extraData: new Uint8Array(), parseError: null, data: root.subarray(HEADER_V6.length),
    }
    original.blocks.push(optional)
    const { book, key } = await start(original.serialize(), page)
    const journal = await book.editorPage(page)
    const assetUuid = crypto.randomUUID(), filename = assetUuid + '.png'
    const file = await Bun.file(new URL('../../fixtures/test-photo.png', import.meta.url)).bytes()
    await journal.commit(journal.revision, [{
        type: 'insert-image', assetUuid, filename, file,
        vertices: [0, 0, 0, 0, 80, 0, 1, 0, 80, 60, 1, 1, 0, 60, 0, 1],
    }])
    const pen = await save(book, page, journal, label(1))
    const before = pen.accepted
    expect(pen.doc.serialize()).toEqual(before)
    const frames = spyOn(EditSet, 'changed_frames')
    const put = spyOn(EditSet.prototype, 'put')
    try {
        const saved = await journal.commit(pen.revision, [{
            type: 'set-opacity', shapeId: label(1).shape.shapeId, opacity: 0.5, version: { ts: 2, actor: 'a' },
        }])
        expect(saved.revision).not.toBe(pen.revision)
        expect(put.mock.calls.some(([name]) => name === ink)).toBeFalse()
        expect(put.mock.calls.some(([name]) => name === page + '/overlay')).toBeTrue()
        const n = saved.doc.blocks.length
        expect(frames.mock.results[0]?.value).toEqual(Uint32Array.of(n, n, before.length, before.length, n))
        expect(saved.doc.serialize()).toEqual(before)
        expect(await book.read(saved.revision, ink)).toEqual(before)
    } finally {
        put.mockRestore()
        frames.mockRestore()
    }
    const reader = await coldReader(key, book), reopened = await reader.editorPage(page)
    expect(reopened.doc.serialize()).toEqual(before)
    expect(reopened.overlay.shapes).toHaveLength(1)
    expect(reopened.overlay.shapes[0]!.opacity).toBe(0.5)
    expect(auditOverlay(reopened.doc, reopened.overlay)).toEqual([])
    expect(pageText(reopened.doc)).toBe('A🖋')
    expect(reopened.doc.rootTextBlock!.text.width).toBe(700)
    expect(writeBlocks(reopened.doc.blocks.filter(b => b.type === 'rootText' || b.type === 'raw')))
        .toEqual(writeBlocks([original.rootTextBlock!, optional]))
    expect(reopened.doc.blocks.filter(b => b.type === 'sceneImageInfo')).toHaveLength(1)
    expect([...reopened.doc.tree().walk()].flatMap(([, v]) => v.kind === 'image' ? [v.filename] : [])).toEqual([filename])
    expect(await reader.read(reopened.revision, page + '/' + filename)).toEqual(file)
})

test('changed frames include interior edits and stop only at a complete identical suffix', () => {
    const authorUuid = crypto.randomUUID(), doc = RmDocument.empty(authorUuid)
    const base = [...doc.blocks]
    const pen = (i: number) => doc.appendLine({
        kind: 'line', tool: Pen.FINELINER_1, color: PenColor.BLACK, thicknessScale: 2, startingLength: 0,
        timestamp: END_MARKER, moveId: null, points: label(i).parts[0]!.strokes[0]!.points,
    }, { authorUuid })
    const a = pen(1), b = pen(2)
    // An opaque optional frame can itself contain complete pen bytes.
    const suffix: RmBlock = {
        type: 'raw', blockType: 221, version: { min: 0, current: 1 }, headerExtension: Uint8Array.of(5, 8),
        extraData: new Uint8Array(), parseError: null, data: writeBlocks([a]).subarray(HEADER_V6.length),
    }
    const view = (blocks: RmBlock[]) => {
        const bytes = writeBlocks(blocks)
        const buf = new Uint8Array(bytes.length + 5).fill(255)
        buf.set(bytes, 3)
        return buf.subarray(3, -2)
    }
    const before = view([...base, a, b, suffix])
    const check = (rows: RmBlock[], first: number, last: number) => {
        const bytes = view(rows)
        const span = EditSet.changed_frames(before, bytes)!
        expect(Array.from(span)).toEqual([first, last, writeBlocks(rows.slice(0, first)).length,
            writeBlocks(rows.slice(0, last)).length, rows.length])
        const decoded = RmDocument.parse(bytes)
        expect(codec.readBodyFrames(bytes.subarray(span[2], span[3]), RmDocument.parse(before).blocks))
            .toEqual(decoded.blocks.slice(first, last))
        expect(writeBlocks(decoded.blocks.slice(first, last)).subarray(HEADER_V6.length))
            .toEqual(bytes.subarray(span[2], span[3]))
    }
    const i = base.length
    check([...base, a, b, suffix], i + 3, i + 3)
    check([...base, b, suffix], i, i)
    check([...base, a, suffix, b, suffix], i + 1, i + 2)
    check([...base, a, { ...b, leftId: END_MARKER }, suffix], i + 1, i + 2)
    check([...base, { ...a, headerExtension: Uint8Array.of(5, 9) }, b, suffix], i, i + 1)
    check([...base, { ...a, rightId: b.itemId }, b, { ...suffix, data: writeBlocks([a, b]) }], i, i + 3)
    const scan = (...blocks: RmBlock[]) => EditSet.changed_frames(before, view(blocks))
    expect(scan(base[0]!, a, ...base.slice(1), b, suffix)).toBeUndefined()
    expect(scan(...base, { ...a, version: { min: 3, current: 3 } }, b, suffix)).toBeUndefined()
    expect(EditSet.changed_frames(before, before.subarray(0, -1))).toBeUndefined()
    expect(EditSet.changed_frames(before.subarray(0, -1), before)).toBeUndefined()
    // Late author registrations can affect earlier text even if the root
    // and the rest of the page would match byte for byte.
    const registry = base.find(row => row.type === 'authorIds')!
    const late = { ...registry, authors: new Map([[2, crypto.randomUUID()]]) }
    expect(scan(...base, a, b, late, suffix)).toBeUndefined()
    expect(EditSet.changed_frames(view([...base, a, b, late, suffix]), before)).toBeUndefined()
    registry.authors.set(1, crypto.randomUUID())
    expect(scan(...base, a, b, suffix)).toBeUndefined()
})

test('consolidating repeated text roots preserves authors, erasures and unchanged frames on both sides', () => {
    const first = 'f1111111-abcd-4321-8888-000000000001'
    const second = 'a2222222-ef01-4321-9999-000000000002'
    const doc = RmDocument.empty(first)
    createRootText(doc, { width: 680 })
    const id = insertText(doc, null, 'A', { authorUuid: first })
    insertText(doc, id, 'B', { authorUuid: second })
    const other = RmDocument.empty(first)
    createRootText(other, { width: 690 })
    doc.blocks.push(other.rootTextBlock!)
    doc.appendLine({
        kind: 'line', tool: Pen.FINELINER_1, color: PenColor.BLACK, thicknessScale: 2, startingLength: 0,
        timestamp: END_MARKER, moveId: null, points: label(2).parts[0]!.strokes[0]!.points,
    }, { authorUuid: second })
    const before = doc.serialize()
    const parent = RmDocument.parse(before)
    const draft = parent.forkForInkEdits()
    deleteText(draft, [id])
    insertText(draft, null, 'C', { authorUuid: second })
    const after = draft.serialize()
    const span = EditSet.changed_frames(before, after)!
    const full = RmDocument.parse(after)
    expect(full.blocks.length).toBe(parent.blocks.length - 1)
    expect(span[0]).toBeGreaterThan(0)
    expect(span[1]).toBeLessThan(full.blocks.length)
    const rows = codec.readBodyFrames(after.subarray(span[2], span[3]), parent.blocks)
    expect(rows).toEqual(full.blocks.slice(span[0], span[1]))
    expect(parent.serialize()).toEqual(before)
    const roots = rows.filter(b => b.type === 'rootText')
    expect(roots).toHaveLength(1)
    expect(roots[0]!.text.items.authors).toEqual(parent.authorTable())
    const combined = [...parent.blocks.slice(0, span[0]), ...rows, ...parent.blocks.slice(span[1]! - full.blocks.length)]
    expect(writeBlocks(combined)).toEqual(after)
    expect(pageText(RmDocument.parse(writeBlocks(combined)))).toBe(pageText(full))
})

for (const field of ['pen', 'column']) for (const full of [true, false]) test.serial(
    'a misdecoded ' + field + ' cannot enter the signed log via ' + (full ? 'full page' : 'changed frames'), async () => {
    const page = crypto.randomUUID(), { book, key } = await start(undefined, page)
    const journal = await book.editorPage(page)
    const { accepted, revision } = await save(book, page, journal, label(1))
    const saves = await book.main.cache.saved()
    const parse = RmDocument.parse
    let changed = 0
    const op: LocalOp = field === 'pen' ? label(2) : {
        type: 'edit-root-text', create: {}, inserts: [{ afterKey: null, text: 'column' }],
    }
    const change = (block: RmBlock) => {
        if (field === 'pen' && block.type === 'sceneLineItem' && block.line) block.line.points[0]!.x += 7
        else if (field === 'column' && block.type === 'rootText') block.text.posX += 7
        else throw Error('Expected the new ' + field + ' frame')
        changed++
    }
    const scan = EditSet.changed_frames, body = codec.readBodyFrames
    const forceFull = full && spyOn(EditSet, 'changed_frames').mockReturnValue(undefined)
    const decoder = spyOn(RmDocument, 'parse').mockImplementation((...[bytes, options]: Parameters<typeof parse>) => {
        const doc = parse(bytes, options)
        const span = bytes instanceof Uint8Array && bytes.length > accepted.length && scan(accepted, bytes)
        if (span) change(doc.blocks[span[0]!]!)
        return doc
    })
    const fragment = spyOn(codec, 'readBodyFrames').mockImplementation((bytes, parent) => {
        const result = body(bytes, parent)
        change(result[0]!)
        return result
    })
    try {
        await expect(journal.commit(revision, [op])).rejects.toThrow('Native page did not round-trip')
        expect(fragment.mock.calls.length).toBe(full ? 0 : 1)
    } finally {
        if (forceFull) forceFull.mockRestore()
        fragment.mockRestore()
        decoder.mockRestore()
    }
    expect(changed).toBe(1)
    expect(book.editorTip()).toBe(revision)
    expect(await book.main.cache.saved()).toEqual(saves)
    const reader = await coldReader(key, book)
    expect(sameBytes((await reader.editorPage(page)).doc.serialize(), accepted)).toBeTrue()
})

test.serial('writer replacement discards the entire first edit draft, including text, ink and registry rows', async () => {
    const page = crypto.randomUUID(), { book, key } = await start(undefined, page)
    const journal = await book.editorPage(page)
    await save(book, page, journal, label(1))
    const text = await save(book, page, journal, {
        type: 'edit-root-text', create: {}, inserts: [{ afterKey: null, text: 'one' }],
    })
    const last = crdtIdKey(rootTextCharPositions(text.doc.rootTextBlock!.text).at(-1)!.id)
    const file = await Bun.file(new URL('../../fixtures/test-photo.png', import.meta.url)).bytes()
    const photo = (assetUuid: string): LocalOp => ({
        type: 'insert-image', assetUuid, filename: assetUuid + '.png', file,
        vertices: [0, 0, 0, 0, 80, 0, 1, 0, 80, 60, 1, 1, 0, 60, 0, 1],
    })
    const a = crypto.randomUUID(), b = crypto.randomUUID()
    await journal.commit(text.revision, [photo(a)])
    const prior = await book.main.cache.saved()
    const author = await book.main.cache.author()
    // A restored profile can discover an obsolete save counter only at
    // signing time, after applying and round-tripping every operation.
    const seal = spyOn(book.main.log, 'prepare').mockImplementationOnce(() => {
        throw 'Writer reused a save number'
    })
    try {
        const saved = await journal.commit(book.editorTip(), [
            photo(b), label(2), { type: 'edit-root-text', inserts: [{ afterKey: last, text: ' two' }] },
        ])
        expect(seal.mock.calls.length).toBe(2)
        expect(await book.main.cache.author()).not.toBe(author)
        expect(await book.main.cache.saved()).toHaveLength(prior.length + 1)
        expect(pageText(saved.doc)).toBe('one two')
        expect(saved.doc.blocks.flatMap(row => row.type === 'sceneImageInfo' ? row.images.map(i => i.uuid) : []).sort())
            .toEqual([a, b].sort())
        expect(saved.overlay.shapes.map(s => s.shapeId).sort()).toEqual(['shape:label1', 'shape:label2'])
        const bytes = await book.read(saved.revision, page + '/ink')
        expect(saved.doc.serialize()).toEqual(bytes!)
        const reader = await coldReader(key, book)
        const reopened = await reader.editorPage(page)
        expect(reopened.doc.blocks).toEqual(RmDocument.parse(bytes!).blocks)
        expect(reopened.doc.serialize()).toEqual(bytes!)
        expect(reopened.overlay).toEqual(saved.overlay)
        expect(auditOverlay(reopened.doc, reopened.overlay)).toEqual([])
    } finally {
        seal.mockRestore()
    }
})

test.serial('a text insertion joining a pen batch during the read is applied once across a writer retry', async () => {
    const page = crypto.randomUUID(), { book, key } = await start(undefined, page)
    const journal = await book.editorPage(page)
    const text = await save(book, page, journal, {
        type: 'edit-root-text', create: {}, inserts: [{ afterKey: null, text: 'one' }],
    })
    const last = crdtIdKey(rootTextCharPositions(text.doc.rootTextBlock!.text).at(-1)!.id)
    const pending: LocalOp[] = [label(1)]
    const seal = spyOn(book.main.log, 'prepare').mockImplementationOnce(() => {
        throw 'Writer reused a save number'
    })
    try {
        const saved = await journal.commit(text.revision, pending, undefined, {
            durable: false, finish() {},
            end(stage) {
                if (stage === 'readPage') {
                    pending.push({ type: 'edit-root-text', inserts: [{ afterKey: last, text: ' two' }] })
                }
            },
        })
        expect(seal.mock.calls.length).toBe(2)
        expect(pageText(saved.doc)).toBe('one two')
        const reader = await coldReader(key, book)
        const opened = await reader.editorPage(page)
        expect(pageText(opened.doc)).toBe('one two')
        expect(saved.doc.serialize()).toEqual(opened.doc.serialize())
        expect(auditOverlay(opened.doc, opened.overlay)).toEqual([])
    } finally {
        seal.mockRestore()
    }
})

test.serial('a late text command must satisfy the same layout limit as one queued before the read', async () => {
    const page = crypto.randomUUID(), doc = RmDocument.empty(page)
    createRootText(doc)
    insertText(doc, null, 'x', { authorUuid: page })
    const run = doc.rootTextBlock!.textItems[0]!
    run.value = null
    run.deletedLength = 131070
    const { book } = await start(doc.serialize(), page)
    const journal = await book.editorPage(page), saves = await book.main.cache.saved()
    const text: LocalOp = { type: 'edit-root-text', inserts: [{ afterKey: null, text: 'abc' }] }
    for (const late of [false, true]) {
        const ops: LocalOp[] = [label(1)]
        if (!late) ops.push(text)
        await expect(journal.commit(journal.revision, ops, undefined, {
            durable: false, finish() {},
            end(stage) {
                if (late && stage === 'readPage') ops.push(text)
            },
        })).rejects.toMatchObject({ status: 413 })
        expect(book.editorTip()).toBe(journal.revision)
        expect(await book.main.cache.saved()).toEqual(saves)
    }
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
        expect([...doc.tree().walk()].flatMap(([, line]) => line.kind === 'line' ? [line.points[0]!.x] : [])).toEqual([...expected])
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

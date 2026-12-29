import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { startCloud } from '../../apps/cloud/src/server'
import { testDatabase } from '../../apps/cloud/test/postgres'
import { onePagePdf } from '../../e2e/pdf-fixture'
import {
    createRootText, insertText, lww, writeBlocks, crdtId, crdtIdKey, linearizeRootText,
    ANCHOR_TEXT_END, DataStream, ParagraphStyle, Pen, PenColor, RmDocument, rootTextCharPositions,
} from '../../packages/rm-format/src/index'
import { polylineToPoints } from '../../packages/rm-ink/src/points'
import { pageText, parseTextPage } from '../../packages/sync-engine/src/page-text'
import { itemRefKey, type OverlayDocument, type OverlayShape } from '../../packages/sync-engine/src/types'
import { OfflineSession } from '../../packages/sync-engine/src/offline-session'
import { auditOverlay } from '../../packages/sync-engine/test/audit-overlay'
import { new_catalogue, Vault } from '../target/revisions/weft_revisions.js'
import { EditSet, blankNotebook, MemoryStorage, Notebook, init, newNotebookKey, type NotebookKey } from './client'
import { randomKey } from './stream'

let db: Awaited<ReturnType<typeof testDatabase>>
let cloud: Awaited<ReturnType<typeof startCloud>>
let relay: string, token: string
const clients: Notebook[] = []

beforeAll(async () => {
    await init({ module_or_path: await Bun.file(new URL('../target/revisions/weft_revisions_bg.wasm', import.meta.url)).arrayBuffer() })
    db = await testDatabase()
    const vars = ['WEFT_PASSWORD', 'CLERK_SECRET_KEY', 'WEFT_ACCOUNT_AUTHORIZED_ORIGIN']
    const before = vars.map(key => process.env[key])
    try {
        for (const key of vars) delete process.env[key]
        const password = process.env.WEFT_PASSWORD = randomKey()
        cloud = await startCloud({ db: db.url, port: 0, testLocal: true })
        relay = 'http://127.0.0.1:' + cloud.port
        const login = await fetch(relay + '/api/login', {
            method: 'POST', headers: { origin: relay, 'content-type': 'application/json' },
            body: JSON.stringify({ password }),
        })
        expect(login.status).toBe(200)
        token = (await login.json()).token
    } finally {
        for (const [i, key] of vars.entries()) {
            if (before[i] === undefined) delete process.env[key]
            else process.env[key] = before[i]
        }
    }
})

afterEach(() => {
    for (const client of clients.splice(0)) client.close()
})

afterAll(async () => {
    try { await cloud?.stop() }
    finally { await db?.close() }
})

async function notebook(profile: NotebookKey, store = new MemoryStorage(), mode: 'online' | 'local' = 'local') {
    const book = await Notebook.open(profile, async () => token, store, undefined, mode)
    clients.push(book)
    return book
}

const encode = (s: string) => new TextEncoder().encode(s)
const draw = (doc: RmDocument, x: number, authorUuid: string = crypto.randomUUID()) => doc.appendLine({
    kind: 'line', tool: Pen.FINELINER_2, color: PenColor.BLACK, timestamp: crdtId(0, 0),
    moveId: null, thicknessScale: 2, startingLength: 0,
    points: [{ x, y: 0, speed: 0, width: 20, direction: 0, pressure: 128 }],
}, { authorUuid })

function canvasLabel(shapeId: string, kind: 'text' | 'arrow' = 'text', x = 10) {
    const points = polylineToPoints([{ x, y: 20 }, { x, y: 40 }], { width: 40 })
    return {
        type: 'upsert-shape' as const, parts: [{ partKey: 'glyph:0', strokes: [{ points, color: 'black' }] }],
        shape: { shapeId, kind, props: { text: 'I' }, x, y: 20, rotation: 0,
            renderRevision: 'I' + x, version: { ts: x / 10, actor: 'a' } },
    }
}

// Native author slots can be renumbered after a concurrent browser save.
// Compare every visible stroke by portable identity without collapsing duplicates.
function pdfStrokes(doc: RmDocument) {
    const authors = doc.authorTable()
    return [...doc.tree().walk()].flatMap(([id, line]) => line.kind === 'line' ? [{
        ref: itemRefKey({ authorUuid: authors.get(id.part1)!, clock: id.part2 }),
        tool: line.tool, color: line.color, points: line.points,
    }] : []).sort((a, b) => a.ref.localeCompare(b.ref))
}

for (const layout of ['ink', 'add sheet', 'upgrade and add sheet']) for (const first of ['browser', 'native']) {
    const addSheet = layout !== 'ink'
    test(`PDF browser label and native ${layout} converge with ${first} published first`, async () => {
        const profile = newNotebookKey(relay), live = profile.library
        const open = () => notebook(profile, new MemoryStorage(), 'online')
        const document = crypto.randomUUID(), page = crypto.randomUUID(), note = crypto.randomUUID()
        const ink = page + '/ink', pdf = onePagePdf(600, 800)
        const json = (value: unknown) => encode(JSON.stringify(value))
        const decode = (bytes?: Uint8Array) => JSON.parse(new TextDecoder().decode(bytes))
        const [meta, content] = decode(new_catalogue(json({
            name: 'Proofs', parent: '', createdTime: 1000, pdfPages: 1, pages: [{ id: page, fileIndex: 0 }],
        })))
        const author = crypto.randomUUID(), initial = RmDocument.empty(author)
        draw(initial, 12, author)
        const old = draw(initial, 30, author)
        old.line!.tool = Pen.PENCIL_2
        const original = initial.serialize(), seed = new EditSet()
        seed.put('document', undefined, encode(document))
        seed.put('metadata', undefined, json(meta))
        // The desktop app still imports PDFs with the original page array.
        // Adding a note sheet on a tablet converts that array to cPages.
        const before = json(layout === 'upgrade and add sheet' ? {
            fileType: 'pdf', formatVersion: 1, originalPageCount: 1, pageCount: 1,
            pages: [page], redirectionPageMap: [0], coverPageNumber: 0,
        } : content)
        seed.put('content', undefined, before)
        seed.put('pdf', undefined, pdf)
        seed.put(ink, undefined, original)
        const sender = await notebook(profile)
        const root = await sender.stage(live, 'new', seed)
        await sender.publish(root)

        // Both clients finish their local edits before either publishes.
        const browser = await open(), native = await open()
        for (const book of [browser, native]) expect(await book.read(root, ink)).toEqual(original)
        const label = canvasLabel('shape:proof', 'text', 60)
        const web = await browser.saveOps(root, page, [label])
        const binding = (await browser.page(web, page)).overlay
        const edited = RmDocument.parse(original), changes = new EditSet()
        const mark = draw(edited, 90)
        mark.line!.color = PenColor.BLUE
        mark.line!.points = polylineToPoints([{ x: 90, y: 12 }, { x: 110, y: 30 }], { width: 16, pressure: 160 })
        const extra = RmDocument.empty(author)
        draw(extra, 120, author)
        if (addSheet) {
            expect(edited.tombstone(old.itemId)).toBe(true)
            const cPages = { ...content.cPages, lastOpened: { timestamp: '1:5', value: note },
                pages: [...content.cPages.pages, { id: note, idx: { timestamp: '1:3', value: 'bb' },
                    template: { timestamp: '1:4', value: 'Blank' } }] }
            changes.put('content', before, json({ ...content, cPages, pageCount: 2 }))
            changes.put('metadata', json(meta), json({ ...meta, pinned: true, lastOpened: '2000', lastOpenedPage: 1 }))
            changes.put(note + '/ink', undefined, extra.serialize())
        }
        changes.put(ink, original, edited.serialize())
        const pen = await native.stage(live, root, changes)
        const writes = [[browser, web], [native, pen]] as const
        for (const [book, id] of writes) expect(await book.pending()).toEqual([id])
        for (const [book, id] of first === 'browser' ? writes : [...writes].reverse()) await book.publish(id)

        // Compare the merged page to the independent native file and the
        // browser operation that supplied the projected stroke.
        const checkPage = async (book: Notebook, op: typeof label, saved: typeof binding) => {
            const expected = [...pdfStrokes(edited), {
                ref: itemRefKey(saved.shapes[0]!.rendered[0]!.items[0]!), tool: Pen.MARKER_2,
                color: PenColor.BLACK, points: op.parts[0]!.strokes[0]!.points,
            }].sort((a, b) => a.ref.localeCompare(b.ref))
            const tip = book.editorTip()
            expect(await book.read(tip, 'document')).toEqual(encode(document))
            expect(await book.read(tip, 'pdf')).toEqual(new Uint8Array(pdf))
            expect(await book.navigation(tip)).toMatchObject({
                title: 'Proofs', pages: addSheet ? [page, note] : [page], index: addSheet ? 1 : 0,
            })
            expect(decode(await book.read(tip, 'metadata'))).toMatchObject({
                pinned: addSheet, lastOpened: addSheet ? '2000' : '1000', lastOpenedPage: addSheet ? 1 : 0,
            })
            expect(decode(await book.read(tip, 'content')).cPages.lastOpened.value).toBe(addSheet ? note : page)
            if (addSheet) {
                expect(await book.read(tip, note + '/ink')).toEqual(extra.serialize())
                expect((await book.page(tip, note)).source?.fileIndex).toBeNull()
            }
            const { doc, overlay, source } = await book.page(tip, page)
            expect(overlay.shapes).toHaveLength(1)
            expect(overlay.shapes[0]!.rendered).toHaveLength(1)
            expect(overlay.shapes[0]!.rendered[0]!.items).toHaveLength(1)
            expect(source).toMatchObject({ docType: 'pdf', fileIndex: 0, pdfId: Vault.id(pdf) })
            expect(pdfStrokes(doc)).toEqual(expected)
            expect(overlay.shapes).toMatchObject([{ shapeId: op.shape.shapeId, x: op.shape.x, state: 'live', props: { text: 'I' } }])
            expect(overlay).toEqual(saved)
            expect(auditOverlay(doc, overlay)).toEqual([])
        }
        const fresh = await open(), head = fresh.head(live)!
        expect(await fresh.read(root, ink)).toEqual(original)
        expect(pdfStrokes(edited)).toHaveLength(addSheet ? 2 : 3)
        expect(fresh.main.log.includes(web, pen)).toBe(false)
        expect(fresh.main.log.includes(pen, web)).toBe(false)
        for (const book of [fresh, browser, native]) {
            expect(await book.syncEditor()).toEqual([])
            const tip = book.editorTip()
            expect(tip).toBe(head)
            for (const id of [root, web, pen]) expect(book.main.confirmed(id)).toBe(true)
            await checkPage(book, label, binding)
            expect((await book.editorHistory(page)).separate).toEqual([])
            expect(await book.saveOps(tip, page, [label])).toBe(tip)
            expect(await book.syncEditor()).toEqual([])
            expect(book.head(live)).toBe(head)
            expect(book.main.log.count()).toBe(3)
            expect(await book.pending()).toEqual([])
        }

        // Re-edit the recovered object. Its projection must replace exactly
        // the previous glyph, without changing an independent native stroke.
        const moved = canvasLabel(label.shape.shapeId, 'text', 160)
        const revision = await fresh.saveOps(head, page, [moved])
        const updated = (await fresh.page(revision, page)).overlay
        await fresh.publish(revision)
        for (const book of [native, await open()]) {
            expect(await book.syncEditor()).toEqual([])
            const tip = book.editorTip()
            expect(book.sameVersion(tip, revision)).toBe(true)
            expect(book.main.confirmed(revision)).toBe(true)
            expect(book.main.log.includes(web, revision)).toBe(true)
            expect(book.main.log.includes(pen, revision)).toBe(true)
            await checkPage(book, moved, updated)
            expect((await book.editorHistory(page)).separate).toEqual([])
            expect(await book.saveOps(tip, page, [moved])).toBe(tip)
            expect(await book.syncEditor()).toEqual([])
            expect(book.head(live)).toBe(tip)
            expect(book.main.log.count()).toBe(4)
            expect(await book.pending()).toEqual([])
        }
    })
}

// An older tablet continued one pen erase beyond the 48-bit clock limit.
// Build the exceptional rows directly since the current writer forbids those IDs.
function signedEraseFixture() {
    const author = crypto.randomUUID(), doc = RmDocument.empty(author)
    createRootText(doc)
    const layer = doc.blocks.find(b => b.type === 'treeNode' && b.nodeId.part2 === 11)!
    if (layer.type !== 'treeNode') throw Error('Missing layer')
    const stamp = crdtId(1, 19)
    layer.anchorId = lww(stamp, ANCHOR_TEXT_END)
    layer.anchorType = lww(stamp, 2)
    layer.anchorThreshold = lww(stamp, 0)
    layer.anchorOriginX = lww(stamp, -464)
    doc.reserveThrough(49)
    const erased = draw(doc, 0)
    erased.line = null
    erased.deletedLength = 1
    const { part1: slot, part2: left } = erased.itemId
    for (let i = 0; i < 48; i++) {
        const data = new DataStream(), clock = 2 ** 48 + i
        data.writeUint8(0x1f)
        data.writeCrdtId(erased.parentId)
        data.writeBytes(Uint8Array.of(0x2f, slot))
        data.writeVaruint(clock)
        data.writeBytes(Uint8Array.of(0x3f, slot))
        data.writeVaruint(i ? clock - 1 : left)
        data.writeBytes(Uint8Array.of(0x4f, 0, 0, 0x54, 1, 0, 0, 0))
        doc.blocks.push({ type: 'raw', blockType: 5, data: data.getBytes(), parseError: null,
            version: erased.version, extraData: new Uint8Array() })
    }
    draw(doc, 42, author)
    return doc.serialize()
}

for (const kind of ['updateText', 'saveText', 'column', 'photo']) test(kind + ' on signed retained erasures preserves the original', async () => {
    const profile = newNotebookKey(relay), book = await notebook(profile)
    const page = crypto.randomUUID(), ink = page + '/ink', original = signedEraseFixture()
    const seed = new EditSet()
    seed.put('content', undefined, encode(JSON.stringify({ fileType: 'notebook', formatVersion: 2,
        cPages: { pages: [{ id: page, idx: { value: 'aa' } }] } })))
    seed.put(ink, undefined, original)
    const root = await book.stage(profile.library, 'new', seed)
    await book.publish(root)
    const assetUuid = crypto.randomUUID(), filename = assetUuid + '.png'
    const photo = await Bun.file('fixtures/test-photo.png').bytes()
    if (kind === 'updateText') expect((await book.updateText(root, page, 'Hello')).text).toBe('Hello')
    else if (kind === 'saveText') await book.saveText(root, page, 'Hello')
    else if (kind === 'column') {
        await book.saveOps(root, page, [{ type: 'edit-root-text', inserts: [{ afterKey: null, text: 'Hello' }] }])
    } else {
        const journal = await book.editorPage(page)
        await journal.commit(journal.revision, [{ type: 'insert-image', assetUuid, filename,
            vertices: [0, 0, 0, 0, 80, 0, 1, 0, 80, 60, 1, 1, 0, 60, 0, 1] }], photo)
    }
    expect(await book.syncEditor()).toEqual([])
    await book.saveOps(book.editorTip(), page, [canvasLabel('later')])
    expect(await book.syncEditor()).toEqual([])
    const peer = await notebook(profile, new MemoryStorage(), 'online')
    const tip = peer.editorTip(), { doc, overlay } = await peer.page(tip, page)
    // The signed save ID travels with the log. A source browser’s temporary view of it may not.
    expect(await peer.read(root, ink)).toEqual(original)
    expect(doc.blocks.some(b => b.type === 'raw' && b.blockType === 5)).toBe(false)
    expect(doc.blocks.some(b => b.type === 'sceneLineItem' && b.deletedLength === 1)).toBe(true)
    expect(doc.blocks.some(b => b.type === 'sceneLineItem' && b.line?.points[0]?.x === 42)).toBe(true)
    if (kind === 'photo') {
        expect(doc.blocks.some(b => b.type === 'sceneImageItem' && b.image)).toBe(true)
        expect(await peer.read(tip, page + '/' + filename)).toEqual(photo)
    } else expect(pageText(doc)).toBe('Hello')
    expect(overlay.shapes.map(s => s.shapeId)).toEqual(['later'])
    expect(auditOverlay(doc, overlay)).toEqual([])
})

test('a canvas paste saves images, shared placements and their bindings in one revision', async () => {
    const profile = newNotebookKey(relay), book = await notebook(profile), page = crypto.randomUUID()
    const root = await book.stage(profile.library, 'new', blankNotebook(crypto.randomUUID(), 'Diagram', '', page))
    await book.publish(root)
    const journal = await book.editorPage(page)
    const file = await Bun.file('fixtures/test-photo.png').bytes()
    const image = (editorId: string, x: number, assetUuid = crypto.randomUUID()) => ({
        type: 'insert-image' as const, editorId, assetUuid, filename: assetUuid + '.png', file,
        vertices: [x, 0, 0, 0, x + 58, 0, 1, 0, x + 58, 96, 1, 1, x, 96, 0, 1],
    })
    const first = image('shape:first', 10), second = image('shape:second', 110, first.assetUuid)
    const third = image('shape:third', 210)
    const group = {
        type: 'upsert-shape' as const, parts: [],
        shape: { ...canvasLabel('shape:group').shape, kind: 'group' as const, props: {} },
        inkChildren: [{ shapeId: first.editorId, index: 'a1' }, { shapeId: second.editorId, index: 'a2' }],
    }
    const arrow = { ...canvasLabel('shape:arrow', 'arrow'), inkTargets: [{ shapeId: second.editorId }] }
    const { file: _, ...missing } = third
    for (const invalid of [missing, { ...third, file: file.slice(0, 20) },
        { ...second, file: new Uint8Array([1]) }, { ...third, filename: first.filename }]) {
        await expect(journal.commit(root, [first, arrow, invalid])).rejects.toThrow('Invalid image placement')
        expect(book.editorTip()).toBe(root)
        expect(await book.pending()).toEqual([])
    }
    // Only the editor journal accepts embedded files.
    await expect(book.saveOps(root, page, [first])).rejects.toThrow('Invalid image placement')
    const saved = await journal.commit(root, [first, second, third, group, arrow])
    expect(await book.pending()).toEqual([saved.revision])
    const ids = [first, second, third].map(op => saved.nativeIds!.get(op)!)
    expect(new Set(ids.map(itemRefKey)).size).toBe(3)
    await expect(journal.commit(saved.revision, [first])).rejects.toThrow('Invalid image placement')
    await book.publish(saved.revision)
    const peer = await notebook(profile, new MemoryStorage(), 'online')
    const tip = peer.editorTip(), { doc, overlay } = await peer.page(tip, page)
    for (const { filename } of [first, third]) expect(await peer.read(tip, page + '/' + filename)).toEqual(file)
    const photos = [...doc.tree().walk()].flatMap(([, item]) => item.kind === 'image' ? [item] : [])
    expect(photos.map(p => p.filename)).toEqual([first.filename, second.filename, third.filename])
    expect(photos.map(p => p.vertices)).toEqual([first.vertices, second.vertices, third.vertices])
    expect(overlay.shapes.find(s => s.kind === 'group')?.inkChildren).toEqual(
        group.inkChildren.map((child, i) => ({ ...child, item: ids[i]! })))
    expect(overlay.shapes.find(s => s.kind === 'arrow')?.inkTargets).toEqual([{ shapeId: second.editorId, item: ids[1]! }])
    expect(auditOverlay(doc, overlay)).toEqual([])
})

// This fixture has no paragraph styles or width edits. Adding an ink
// writer can reorder the native author table. Compare the complete compact
// text block after mapping the item IDs back to the slots it started with.
function textBytes(doc: RmDocument, original: RmDocument) {
    const root = doc.rootTextBlock!
    const from = doc.authorTable()
    const slots = new Map([...original.authorTable()].map(([slot, uuid]) => [uuid, slot]))
    const id = (value: typeof root.blockId) => {
        if (!value.part1) return value
        const slot = slots.get(from.get(value.part1)!)
        if (!slot) throw Error('The text changed author')
        return crdtId(slot, value.part2)
    }
    const textItems = root.textItems.map(item => ({
        ...item, itemId: id(item.itemId), leftId: id(item.leftId), rightId: id(item.rightId),
    }))
    return writeBlocks([{ ...root, blockId: id(root.blockId), textItems }])
}

test('the next text edit uses the materialized author slots of the preceding save', async () => {
    const profile = newNotebookKey(relay), book = await notebook(profile)
    const page = crypto.randomUUID()
    // The journal writer will sort ahead of this first native author.
    const doc = RmDocument.empty('ffffffff-ffff-4fff-bfff-ffffffffffff')
    const seed = new EditSet()
    seed.put('content', undefined, encode(JSON.stringify({ fileType: 'notebook', formatVersion: 2,
        cPages: { pages: [{ id: page, idx: { value: 'aa' } }] } })))
    seed.put(page + '/ink', undefined, doc.serialize())
    const root = await book.stage(profile.library, 'new', seed)
    await book.publish(root)
    const journal = await book.editorPage(page)
    const first = await journal.commit(journal.revision, [{
        type: 'edit-root-text', create: {}, inserts: [{ afterKey: null, text: 'Start' }],
    }])
    const saved = await book.page(first.revision, page)
    const last = rootTextCharPositions(first.doc.rootTextBlock!.text).at(-1)!.id
    const second = await journal.commit(first.revision, [{
        type: 'edit-root-text', inserts: [{ afterKey: crdtIdKey(last), text: 'ABC' }],
    }])
    expect(pageText(second.doc)).toBe('StartABC')
    expect(first.doc.authorTable()).toEqual(saved.doc.authorTable())
    expect(writeBlocks([first.doc.rootTextBlock!])).toEqual(writeBlocks([saved.doc.rootTextBlock!]))
    expect(pageText((await book.page(second.revision, page)).doc)).toBe('StartABC')
})

test('ink survives a merge beyond the native text layout budget without expanding deleted runs', async () => {
    const credential = newNotebookKey(relay)
    const open = () => notebook(credential)
    const a = await open(), b = await open()
    try {
        const page = crypto.randomUUID(), live = credential.library
        const doc = RmDocument.empty(page)
        createRootText(doc)
        insertText(doc, null, 'x', { authorUuid: page })
        const run = doc.rootTextBlock!.textItems[0]!
        run.value = null
        run.deletedLength = 131070
        const seed = new EditSet()
        seed.put('content', undefined, encode(JSON.stringify({ fileType: 'notebook', formatVersion: 2,
            cPages: { pages: [{ id: page, idx: { value: 'aa' } }] } })))
        seed.put(page + '/ink', undefined, doc.serialize())
        const root = await a.stage(live, 'new', seed)
        await a.publish(root)
        await b.pull()
        for (const [book, text] of [[a, 'AA'], [b, 'BB']] as const)
            await book.saveOps(book.editorTip(), page, [{ type: 'edit-root-text', inserts: [{ afterKey: null, text }] }])
        await a.syncEditor(live)
        await b.syncEditor(live)
        await a.pull()
        const c = await open()
        try {
            await c.pull()
            const session = new OfflineSession(await c.editorPage(page), () => {})
            const original = session.document
            const text = writeBlocks([original.rootTextBlock!])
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
                expect(textBytes(doc, original)).toEqual(text)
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
    } finally { a.close(); b.close() }
})

test('a failed canvas move keeps the selected ink when another tab takes its provisional clocks', async () => {
    for (const peer of [false, true]) {
        const profile = newNotebookKey(relay)
        const page = crypto.randomUUID(), disk = new MemoryStorage()
        const open = () => notebook(profile, disk)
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
            const save = disk.update
            disk.update = async () => { throw Error('Full') }
            await expect(session.apply([{ type: 'transform-ink', items }], () => {
                selected = items.map(item => session.nativeTarget(item)!)
            })).rejects.toThrow('Full')
            disk.update = save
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
})

test('offline tabs append independent canvas shapes to one durable editor', async () => {
    const profile = newNotebookKey(relay)
    const disk = new MemoryStorage(), page = crypto.randomUUID()
    const open = (store = disk) => notebook(profile, store)
    const a = await open()
    const root = await a.stage(profile.library, 'new', blankNotebook(crypto.randomUUID(), 'Tabs', '', page))
    await a.publish(root)
    const b = await open()
    const first = await a.editorPage(page), second = await b.editorPage(page)
    const x = await first.commit(root, [canvasLabel('one')])
    expect(b.editorTip()).toBe(second.revision)
    let patches = 0
    const session = new OfflineSession(second, () => { patches++ })
    await session.apply([canvasLabel('two', 'arrow')])
    expect(patches).toBe(0)
    expect(session.currentOverlay.shapes.map(s => s.shapeId)).toEqual(['two'])
    await expect(second.commit(second.revision, [canvasLabel('two')])).rejects.toThrow('Page changed')
    await session.apply([canvasLabel('three')])
    const next = await first.commit(x.revision, [canvasLabel('four')])
    expect(b.editorAuthor).toBe(first.authorUuid)
    expect(next.overlay.shapes.map(s => s.rendered[0]!.items[0]!.authorUuid)).toEqual([first.authorUuid, first.authorUuid])
    await session.disposeAndDrainLocalWrites()
    a.close()
    b.close()
    const reopened = await open()
    expect(reopened.hasRevision(next.revision)).toBe(true)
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
    expect(left.currentOverlay.shapes.map(s => s.shapeId)).toContain('last')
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
    expect(sixth.overlay.shapes.map(s => s.shapeId)).toContain('six')
    await waiting.syncEditor()
    await reopened.syncEditor()
    expect((await waiting.page(waiting.editorTip(), page)).overlay.shapes.map(s => s.shapeId).sort())
        .toEqual([...ids, 'five', 'six'].sort())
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
    expect(held).toEqual([])
    expect((await waiting.page(late.revision, page)).overlay.shapes.some(s => s.shapeId === 'late')).toBe(true)
    expect((await waiting.page(waiting.editorTip(), page)).overlay.shapes.map(s => s.shapeId)).toEqual(['late'])
    await waiting.saveOps(waiting.editorTip(), page, [canvasLabel('after')])
    await waiting.syncEditor()
    await fresh.syncEditor()
    expect((await fresh.page(fresh.editorTip(), page)).overlay.shapes.map(s => s.shapeId).sort()).toEqual(['after', 'late'])
    waiting.close()
    fresh.close()
    reopened.close()
})

for (const gesture of ['erase', 'move']) for (const [initial, change] of [
    ['loose', 'unrelated'], ['loose', 'claim'], ['detached', 'release'],
    ['detached', 'same version'], ['detached', 'claim'], ['detached', 'different owner'],
] as const) test(`delayed ${gesture} of ${initial} ink after a peer edit (${change})`, async () => {
    const profile = newNotebookKey(relay), page = crypto.randomUUID()
    const fresh = () => notebook(profile, new MemoryStorage(), 'online')
    const peer = await notebook(profile)
    const root = await peer.stage(profile.library, 'new', blankNotebook(crypto.randomUUID(), 'Ink', '', page))
    const seed = await peer.saveOps(root, page, [canvasLabel('a'), canvasLabel('b', 'text', 30)])
    const { overlay } = await peer.page(seed, page)
    const first = overlay.shapes.find(s => s.shapeId === 'a')!
    const other = overlay.shapes.find(s => s.shapeId === 'b')!
    const ref = first.rendered[0]!.items[0]!
    const detached = { ...first, state: 'detached' as const }
    const owners = (shapes: OverlayShape[]) => shapes.map(({ shapeId, state, rendered }) => ({
        shapeId, state, items: rendered.flatMap(part => part.items.map(itemRefKey)),
    })).sort((a, b) => a.shapeId.localeCompare(b.shapeId))

    // Change ownership without touching the native file. Keep deletion stamps
    // across a later claim, just as a browser does when recreating a shape.
    async function publish(shapes: OverlayShape[]) {
        const parent = peer.editorTip(), key = page + '/overlay'
        const prior = await peer.read(parent, key)
        const { shapes: old, tombstones = {} }: OverlayDocument = JSON.parse(new TextDecoder().decode(prior))
        for (const { shapeId } of old) {
            if (!shapes.some(s => s.shapeId === shapeId)) tombstones[shapeId] = { ts: 10, actor: 'a' }
        }
        const edits = new EditSet()
        edits.put(key, prior, encode(JSON.stringify({ shapes, tombstones })))
        const id = await peer.saveEdit(parent, edits)
        await peer.publish(id)
        return id
    }

    const start = initial === 'loose' ? [] : [detached]
    await publish(start)
    const editor = await fresh(), journal = await editor.editorPage(page)
    expect(owners(journal.overlay.shapes)).toEqual(owners(start))
    const version = { ts: 11, actor: 'a' }
    const shapes = change === 'release' ? [] : [{ ...other, version }]
    if (change === 'same version') shapes.push(first)
    if (change === 'claim') shapes.push({ ...first, version })
    if (change === 'different owner') shapes.push({ ...first, version, shapeId: 'peer' })
    const theirs = await publish(shapes)
    const peerView = await peer.page(theirs, page)
    expect(peerView.doc.serialize()).toEqual(journal.doc.serialize())
    expect(owners(peerView.overlay.shapes)).toEqual(owners(change === 'same version' ? [detached, other] : shapes))

    expect(editor.hasRevision(theirs)).toBe(false)
    await editor.pull()
    expect(editor.hasRevision(theirs)).toBe(true)
    expect(editor.editorTip()).toBe(journal.revision)
    const ours = await journal.commit(journal.revision, [gesture === 'erase'
        ? { type: 'remove-ink', items: [ref] }
        : { type: 'transform-ink', items: [{ ref, points: [], translation: { x: 13, y: 0 } }] }])
    const before = pdfStrokes(journal.doc), after = pdfStrokes(ours.doc)
    const touched = before.find(s => s.ref === itemRefKey(ref))!
    const untouched = before.find(s => s.ref !== touched.ref)!
    expect(before).toHaveLength(2)
    expect(untouched.ref).toBe(itemRefKey(other.rendered[0]!.items[0]!))
    expect(after.filter(s => s.ref === untouched.ref)).toEqual([untouched])
    const changed = after.filter(s => s.ref !== untouched.ref)
    if (gesture === 'erase') expect(changed).toEqual([])
    else {
        expect(changed).toEqual([{ ...touched, ref: expect.any(String), points: touched.points.map(p => ({ ...p, x: p.x + 13 })) }])
        expect(changed[0]!.ref).not.toBe(touched.ref)
    }
    expect(ours.overlay.shapes).toEqual([])
    const held = await editor.syncEditor()
    const reader = await fresh()
    expect(new Set(await reader.syncEditor())).toEqual(new Set(held))
    const savedPeer = await reader.page(theirs, page), savedGesture = await reader.page(ours.revision, page)
    expect(pdfStrokes(savedPeer.doc)).toEqual(before)
    expect(owners(savedPeer.overlay.shapes)).toEqual(owners(peerView.overlay.shapes))
    expect(pdfStrokes(savedGesture.doc)).toEqual(after)
    expect(savedGesture.overlay.shapes).toEqual([])
    if (change === 'different owner' || (initial === 'loose' && change === 'claim')) {
        expect(held).toContain(theirs)
        if (change === 'different owner') expect(held).toContain(ours.revision)
    } else {
        expect(held).toEqual([])
        const merged = await reader.page(reader.editorTip(), page)
        expect(pdfStrokes(merged.doc)).toEqual(after)
        expect(owners(merged.overlay.shapes)).toEqual(owners(change === 'release' ? [] : [other]))
        expect(auditOverlay(merged.doc, merged.overlay)).toEqual([])
    }
})

test('a detached label follows a multi-selection erase and a peer erase in either order', async () => {
    for (const first of [true, false]) {
        const profile = newNotebookKey(relay)
        const open = () => notebook(profile, new MemoryStorage(), 'online')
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
})

test('a tablet drag, a new label and an opacity change agree in any delivery order', async () => {
    for (const order of ['012', '021', '102', '120', '201', '210']) {
        const profile = newNotebookKey(relay)
        const open = () => notebook(profile, new MemoryStorage(), 'online')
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
})

for (const reconnect of ['first', 'second', 'restart']) test('offline moves of one label survive reconnect via ' + reconnect, async () => {
    const profile = newNotebookKey(relay)
    const disk = new MemoryStorage(), page = crypto.randomUUID()
    const open = (store = disk) => notebook(profile, store, 'online')
    const move = (x: number, shapeId = 'label') => canvasLabel(shapeId, 'text', x)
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
    expect(await disk.keys('v3/send/')).toEqual([])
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
})

test('a restored writer retries the paste once from pristine bytes and a no-op preserves the page', async () => {
    const key = newNotebookKey(relay), disk = new MemoryStorage(), page = crypto.randomUUID()
    const book = await notebook(key, disk)
    const root = await book.stage(key.library, 'new', blankNotebook(crypto.randomUUID(), 'Notebook', '', page))
    const writerKey = 'v3/' + key.library + '/writer'
    const initial = await disk.get(writerKey)
    expect(initial).not.toBeNull()
    const journal = await book.editorPage(page)
    const paste = (x: number) => ({ type: 'paste-ink' as const, source: draw(RmDocument.empty(page), x).line! })
    const first = await journal.commit(root, [paste(10)])
    const before = first.doc.serialize()
    await disk.set(writerKey, initial!)
    const marks = [paste(20), paste(30)]
    const second = await journal.commit(first.revision, marks)
    expect(first.doc.serialize()).toEqual(before)
    expect(second.nativeIds?.size).toBe(2)
    const lines = second.doc.blocks.flatMap(b => b.type === 'sceneLineItem' && b.line ? [b.line] : [])
    expect(lines.map(line => line.points[0]!.x)).toEqual([10, 20, 30])
    const read = await book.page(second.revision, page)
    expect(second.doc.serialize()).toEqual(read.doc.serialize())
    const pending = await book.main.cache.pending()
    expect(new Set(pending.map(row => row.writer)).size).toBe(2)
    const same = await journal.commit(second.revision, [])
    expect(same.revision).toBe(second.revision)
    expect(same.doc.serialize()).toEqual(read.doc.serialize())
    expect(same.overlay).toEqual(read.overlay)
    expect(await book.main.cache.pending()).toEqual(pending)
})

import { beforeAll, expect, spyOn, test } from 'bun:test'
import { startCloud } from '../../apps/cloud/src/server'
import { testDatabase } from '../../apps/cloud/test/postgres'
import { polylineToPoints } from '../../packages/rm-ink/src/points'
import { new_catalogue } from '../target/revisions/weft_revisions.js'
import { RmDocument } from '../../packages/rm-format/src/index'
import { selectedPage } from './covers'
import { type BookSource } from './import-book'
import { EditSet, init, Library, MemoryStorage, type Notebook } from './client'

beforeAll(async () => {
    await init({ module_or_path: await Bun.file(new URL('../target/revisions/weft_revisions_bg.wasm', import.meta.url)).arrayBuffer() })
})

const encode = (data: unknown) => new TextEncoder().encode(JSON.stringify(data))
const decode = (bytes: Uint8Array | undefined) => JSON.parse(new TextDecoder().decode(bytes))
const uuid = () => crypto.randomUUID()
const listing = (lib: Library, id: string) => lib.list().find(entry => entry.document === id)!
const label = (shapeId = 'caption', x = 40) => ({
    type: 'upsert-shape' as const, parts: [{ partKey: 'glyph:0', strokes: [{
        points: polylineToPoints([{ x, y: 20 }, { x, y: 40 }], { width: 40 }), color: 'black',
    }] }],
    shape: { shapeId, kind: 'text' as const, props: { text: 'I' }, x, y: 20, rotation: 0,
        renderRevision: 'I' + x, version: { ts: x, actor: 'a' } },
})

async function fixture() {
    const db = await testDatabase()
    const cloud = await startCloud({ db: db.url, port: 0, testLocal: true })
    const { key } = await cloud.store.mintApiKey('owner', 'editor')
    const relay = 'http://127.0.0.1:' + cloud.port
    const token = async () => key
    const lib = await Library.create(relay, token, new MemoryStorage())
    const clients: { close(): void }[] = [lib]
    const track = <T extends { close(): void }>(item: T) => { clients.push(item); return item }
    const open = async (id: string, library = lib) => track((await library.open(id)).book)
    const peer = async () => track(await Library.recover(lib.keyFile, relay, token, new MemoryStorage()))
    const copy = (id: string, name = 'Copy', target: string = uuid()) => lib.duplicateItem(id, listing(lib, id).listingRevision, name, target)
    return { lib, open, copy, peer, track, async [Symbol.asyncDispose]() {
        for (const client of clients.reverse()) client.close()
        await cloud.stop()
        await db.close()
    } }
}

async function edit(book: Notebook, fields: [string, Uint8Array][]) {
    const tip = book.editorTip()
    const changes = new EditSet()
    for (const [key, data] of fields) changes.put(key, await book.read(tip, key), data)
    await book.publish(await book.stage(book.main.scope, tip, changes))
    await book.syncEditor()
}

async function insertPhoto(book: Notebook, page: string) {
    const assetUuid = uuid(), filename = assetUuid + '.png'
    const image = await Bun.file('fixtures/test-photo.png').bytes()
    const journal = await book.editorPage(page)
    await journal.commit(journal.revision, [{ type: 'insert-image', assetUuid, filename,
        vertices: [0, 0, 0, 0, 80, 0, 1, 0, 80, 60, 1, 1, 0, 60, 0, 1] }], image)
    return { filename, image }
}

test('a duplicate keeps current live pages and editable shapes, with private read-only history at the fork', async () => {
    await using f = await fixture()
    const { lib } = f
    const folder = await lib.createItem('folder', 'Design')
    const id = await lib.createItem('notebook', 'Original', folder)
    const book = await f.open(id)
    const [p] = await book.pages(book.editorTip()) as [string]
    const other = uuid(), retired = uuid()
    await book.saveOrder(book.editorTip(), [p, retired], { add: retired })
    await book.saveText(book.editorTip(), retired, 'Retired page')
    await book.saveOrder(book.editorTip(), [p], { retire: retired })
    await book.saveOrder(book.editorTip(), [other, p], { add: other })
    await book.renamePage(book.editorTip(), p, 'Overview')
    await book.setTemplate(book.editorTip(), p, 'Grid')
    await book.saveText(book.editorTip(), other, 'Private earlier version')
    await book.saveText(book.editorTip(), other, 'Current')
    await book.saveOps(book.editorTip(), p, [label('deleted')])
    await book.saveOps(book.editorTip(), p, [{ type: 'remove-shape', shapeId: 'deleted', version: { ts: 80, actor: 'a' } }, label()])
    const { image, filename } = await insertPhoto(book, p)
    expect(await book.syncEditor()).toEqual([])
    const before = book.main.version()
    const copy = await f.copy(id)
    const copyBook = await f.open(copy)
    const initial = copyBook.editorTip()
    expect(copyBook.main.scope).not.toBe(book.main.scope)
    expect(copyBook.trace()).toHaveLength(1)
    expect(listing(lib, copy).metadata.parent).toBe(folder)
    const [first, second] = await copyBook.pages(initial) as [string, string]
    expect(await copyBook.pages(initial)).toHaveLength(2)
    expect([first, second].some(v => [p, other, retired].includes(v))).toBeFalse()
    expect(await copyBook.text(initial, first)).toBe('Current')
    expect(await copyBook.pageNames(initial)).toEqual({ [second]: 'Overview' })
    const copied = await copyBook.page(initial, second)
    expect(copied.template).toBe('Grid')
    expect(copied.overlay.shapes).toEqual((await book.page(before, p)).overlay.shapes)
    expect(copied.overlay.tombstones).toBeUndefined()
    expect(await copyBook.read(initial, second + '/' + filename)).toEqual(image)
    expect(await copyBook.read(initial, retired + '/ink')).toBeUndefined()
    expect(new TextDecoder().decode(await copyBook.read(initial, 'origin/point'))).not.toContain(id)
    await book.pull()
    expect(book.main.version()).toBe(before)

    await copyBook.saveText(initial, first, 'Copy only')
    await copyBook.saveOps(copyBook.editorTip(), second, [label('caption', 120)])
    expect(await copyBook.syncEditor()).toEqual([])
    await book.saveText(book.editorTip(), other, 'Later original')
    expect(await book.syncEditor()).toEqual([])
    const scope = copyBook.main.scope
    await lib.moveItems([listing(lib, copy)], folder, '')
    await lib.updateItem(id, listing(lib, id).listingRevision, { name: 'Renamed' })
    const peer = await f.peer()
    const reopened = await f.open(copy, peer)
    const tip = reopened.editorTip()
    expect(reopened.main.scope).toBe(scope)
    expect((await reopened.page(tip, second)).overlay.shapes[0]!.x).toBe(120)
    expect((await book.page(book.editorTip(), p)).overlay.shapes[0]!.x).toBe(40)
    expect(await reopened.text(tip, first)).toBe('Copy only')
    expect(await book.text(book.editorTip(), other)).toBe('Later original')
    const link = await peer.originalHistory(copy, reopened, tip, first)
    expect(link?.document).toBe(id)
    const original = await link!.open()
    f.track(original.book)
    expect(original.page).toBe(other)
    expect(original.history.parent).toBe(before)
    expect(await Promise.all(original.history.versions.map(v => original.book.text(v, other))))
        .toEqual(['Current', 'Private earlier version', ''])
    await expect(original.book.saveText(original.history.parent, other, 'Write')).rejects.toThrow('Read only')
    await peer.setSync(id, false)
    await expect(link!.open()).rejects.toMatchObject({ status: 423 })
    expect(await reopened.text(tip, first)).toBe('Copy only')
})

test('a checkpoint keeps local moves small without turning an offline paper read into a download', async () => {
    await using f = await fixture()
    const file = new Blob(['%PDF-1.7', new Uint8Array(2 << 20)])
    const id = await f.lib.importPdf('Archive', '', uuid(), file, 1)
    const source = await f.open(id)
    expect(source.main.log.reduced()).toBe(true)
    expect(await source.main.prune()).toBe(true)
    source.close()
    const requests: string[] = []
    const original = globalThis.fetch
    const track = spyOn(globalThis, 'fetch').mockImplementation((async (request, options) => {
        if (String(request).includes('/objects/') && options?.method !== 'PUT') requests.push(String(request))
        return original(request, options)
    }) as typeof fetch)
    try {
        const { book, tip } = await f.lib.open(id, 'local')
        try {
            expect(decode(await book.read(tip, 'metadata')).visibleName).toBe('Archive')
            await expect(book.read(tip, 'pdf')).rejects.toThrow('Reconnect to open this document')
            await expect(f.lib.open(id, { pdf: 'local' })).rejects.toThrow('Reconnect to open this document')
            expect(requests).toHaveLength(0)
            await book.main.pull()
            expect(await book.read(tip, 'pdf')).toEqual(new Uint8Array(await file.arrayBuffer()))
            expect(requests.length).toBeGreaterThan(0)
        } finally { book.close() }
    } finally { track.mockRestore() }
})

test('a PDF copy preserves sparse and redirected sheets, zoom, tags, original bytes and annotations', async () => {
    await using f = await fixture()
    const pdf = new Blob(['%PDF-1.7', new Uint8Array(48 << 10)])
    const id = await f.lib.importPdf('Draft', '', uuid(), pdf, 3, true)
    const book = await f.open(id)
    const [p, q, r] = await book.pages(book.editorTip()) as [string, string, string]
    const content = decode(await book.read(book.editorTip(), 'content'))
    content.cPages.pages[0].redir.value = 2
    content.cPages.pages[2].redir.value = 0
    Object.assign(content, { customZoomCenterX: 3, customZoomPageWidth: 100, customZoomPageHeight: 200,
        tags: ['Tag'], pageTags: [{ pageId: q, name: 'Sheet' }] })
    await edit(book, [['content', encode(content)]])
    await book.saveOps(book.editorTip(), p, [label()])
    await book.renamePage(book.editorTip(), r, 'Last')
    expect(await book.syncEditor()).toEqual([])
    const duplicate = await f.copy(id)
    const copy = await f.open(duplicate, await f.peer())
    const tip = copy.editorTip()
    const pages = await copy.pages(tip)
    expect(pages).toHaveLength(3)
    expect(pages.some(page => [p, q, r].includes(page))).toBeFalse()
    expect(await copy.read(tip, 'pdf')).toEqual(new Uint8Array(await pdf.arrayBuffer()))
    expect((await copy.pdfPages(tip)).map(row => row.fileIndex)).toEqual([2, 1, 0])
    expect(await copy.pageNames(tip)).toEqual({ [pages[2]!]: 'Last' })
    expect(await copy.read(tip, pages[1]! + '/ink')).toBeUndefined()
    const data = await copy.page(tip, pages[0]!)
    expect(data.source?.zoom).toEqual({ centerX: 3, pageWidth: 100, pageHeight: 200 })
    expect(data.overlay.shapes).toHaveLength(1)
    expect(decode(await copy.read(tip, 'content'))).toMatchObject({
        orientation: 'landscape', tags: ['Tag'], pageTags: [{ pageId: pages[1], name: 'Sheet' }],
    })
})

test('tablet PDF recovery compares the actual PDF and image bytes and never rewrites native files', async () => {
    await using f = await fixture()
    const { lib } = f
    const create = (paper = 'One') => lib.importPdf('Same name', '', uuid(), new Blob(['%PDF-1.7 ' + paper]), 3)
    const id = await create()
    const book = await f.open(id)
    const [page] = await book.pages(book.editorTip()) as [string]
    await book.saveOps(book.editorTip(), page, [label()])
    const { filename, image } = await insertPhoto(book, page)
    expect(await book.syncEditor()).toEqual([])
    const native = (await book.read(book.editorTip(), page + '/ink'))!
    async function tablet(paper = 'One', photo = image) {
        const target = await create(paper)
        const copy = await f.open(target)
        const [sheet] = await copy.pages(copy.editorTip()) as [string]
        await edit(copy, [[sheet + '/ink', native], [sheet + '/' + filename, photo]])
        return { target, copy, sheet }
    }
    const wrongPaper = await tablet('Other')
    await expect(lib.recoverShapes(id, wrongPaper.target)).rejects.toMatchObject({ status: 422 })
    const different = image.slice()
    different[45] = different[45]! ^ 1
    const wrongImage = await tablet('One', different)
    await expect(lib.recoverShapes(id, wrongImage.target)).rejects.toMatchObject({ status: 422 })

    const { target, copy, sheet } = await tablet()
    const match = await lib.recoverShapes(id, target)
    expect(match).toMatchObject({ shapes: 1, pages: 3 })
    expect(await copy.read(copy.editorTip(), 'origin/point')).toBeUndefined()
    expect(await copy.read(copy.editorTip(), sheet + '/overlay')).toBeUndefined()
    await expect(lib.recoverShapes(id, target, { ...match, shapes: 2 })).rejects.toMatchObject({ status: 409 })
    await lib.recoverShapes(id, target, match)
    await lib.recoverShapes(id, target, match)
    await expect(lib.recoverShapes(id, target)).rejects.toMatchObject({ status: 422 })
    await copy.pull()
    const head = copy.main.version()
    expect(copy.trace()).toHaveLength(3)
    expect(await copy.read(head, sheet + '/ink')).toEqual(native)
    expect(await copy.read(head, sheet + '/' + filename)).toEqual(image)
    expect((await copy.page(head, sheet)).overlay.shapes).toEqual((await book.page(book.editorTip(), page)).overlay.shapes)
    const earlier = await (await lib.originalHistory(target, copy, head, sheet))!.open()
    f.track(earlier.book)
    expect(earlier.page).toBe(page)
    expect(earlier.history.parent).toBe(match.source)
})

test('tablet recovery requires unambiguous pages and refuses changed originals and copies', async () => {
    await using f = await fixture()
    const { lib } = f
    const source = await lib.createItem('notebook', 'Original')
    const book = await f.open(source)
    const [page] = await book.pages(book.editorTip()) as [string]
    await book.saveOps(book.editorTip(), page, [label()])
    await book.syncEditor()
    const ink = (await book.read(book.editorTip(), page + '/ink'))!
    const target = await lib.importPage('Original', '', uuid(), new Blob([ink.slice()]))
    const clone = await f.open(target)
    const [sheet] = await clone.pages(clone.editorTip()) as [string]
    const first = await lib.recoverShapes(source, target)
    await book.setTemplate(book.editorTip(), page, 'Grid')
    await book.syncEditor()
    await expect(lib.recoverShapes(source, target, first)).rejects.toMatchObject({ status: 409 })
    await expect(lib.recoverShapes(source, target)).rejects.toMatchObject({ status: 422 })
    await clone.setTemplate(clone.editorTip(), sheet, 'Grid')
    await clone.syncEditor()
    const approved = await lib.recoverShapes(source, target)
    await clone.renamePage(clone.editorTip(), sheet, 'New page name')
    await clone.syncEditor()
    await expect(lib.recoverShapes(source, target, approved)).rejects.toMatchObject({ status: 409 })
    for (const [b, id] of [[book, page], [clone, sheet]] as const) {
        const second = uuid()
        await b.saveOrder(b.editorTip(), [id, second], { add: second })
        await b.setTemplate(b.editorTip(), second, 'Grid')
        await edit(b, [[second + '/ink', ink]])
    }
    await expect(lib.recoverShapes(source, target)).rejects.toMatchObject({ status: 422 })
    await clone.pull()
    expect(await clone.read(clone.main.version(), 'origin/point')).toBeUndefined()
    expect(await clone.read(clone.main.version(), sheet + '/overlay')).toBeUndefined()
})

test('duplicate rejects unsynced or stale sources, verifies ID collisions and retries a lost reply exactly once', async () => {
    await using f = await fixture()
    const { lib } = f
    const id = await lib.createItem('notebook', 'Notes')
    const original = await f.open(id)
    const [page] = await original.pages(original.editorTip()) as [string]
    const previous = listing(lib, id)
    await original.saveText(original.editorTip(), page, 'Unsynced')
    await expect(f.copy(id)).rejects.toMatchObject({ status: 409 })
    expect(lib.list()).toHaveLength(1)
    expect(await original.pending()).toHaveLength(1)
    await original.syncEditor()
    await lib.updateItem(id, previous.listingRevision, { name: 'Renamed' })
    await expect(lib.duplicateItem(id, previous.listingRevision, 'Copy')).rejects.toMatchObject({ status: 409 })

    const target = uuid(), real = fetch
    let writes = 0
    const intercept = async (url: RequestInfo | URL, init?: RequestInit) => {
        const response = await real(url, init)
        if (String(url).endsWith('/commit') && response.ok && ++writes === 1) {
            await response.body?.cancel()
            throw new TypeError('Lost commit reply')
        }
        return response
    }
    const mock = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(intercept, { preconnect: real.preconnect }))
    try {
        await expect(f.copy(id, 'Copy', target)).rejects.toBeTruthy()
        expect(await f.copy(id, 'Copy', target)).toBe(target)
        expect(writes).toBe(1)
        await expect(f.copy(id, 'Another', target)).rejects.toThrow('Document ID already in use')
        await expect(f.copy(id, 'Copy', id)).rejects.toThrow('Invalid duplicate')
    } finally { mock.mockRestore() }
    expect(lib.list()).toHaveLength(2)
    const copy = await f.open(target)
    expect(copy.trace()).toHaveLength(1)
})

test('a retry after a dropped commit cannot silently switch the staged source revision', async () => {
    await using f = await fixture()
    const source = await f.lib.createItem('notebook', 'Pen edits')
    const original = await f.open(source)
    const [page] = await original.pages(original.editorTip())
    const target = uuid(), real = fetch
    const intercept = async (url: RequestInfo | URL, init?: RequestInit) => {
        if (String(url).endsWith('/commit')) throw new TypeError('Not delivered')
        return real(url, init)
    }
    const mock = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(intercept, { preconnect: real.preconnect }))
    try { await expect(f.copy(source, 'Copy', target)).rejects.toBeTruthy() }
    finally { mock.mockRestore() }
    const revision = listing(f.lib, source).listingRevision
    await original.saveText(original.editorTip(), page!, 'Newer text')
    await original.syncEditor()
    expect(listing(f.lib, source).listingRevision).toBe(revision)
    await expect(f.copy(source, 'Copy', target)).rejects.toMatchObject({ status: 409 })
    expect(f.lib.list()).toHaveLength(1)
    expect(await f.copy(source)).not.toBe(target)
})

test('each generation pins its own parent and the tablet sidecar must match', async () => {
    await using f = await fixture()
    const { lib } = f
    const source = await lib.createItem('notebook', 'Ideas')
    const book = await f.open(source)
    const [page] = await book.pages(book.editorTip()) as [string]
    await book.setTemplate(book.editorTip(), page, 'Grid')
    await book.saveOps(book.editorTip(), page, [label()])
    await edit(book, [['pagedata', new TextEncoder().encode('Grid\n')]])
    const originalTip = book.main.version()
    const ink = (await book.read(originalTip, page + '/ink'))!
    const tablet = await lib.importPage('Tablet', '', uuid(), new Blob([ink.slice()]))
    const imported = await f.open(tablet)
    const [sheet] = await imported.pages(imported.editorTip()) as [string]
    await imported.setTemplate(imported.editorTip(), sheet, 'Grid')
    await edit(imported, [['pagedata', new TextEncoder().encode('Lines\n')]])
    await expect(lib.recoverShapes(source, tablet)).rejects.toMatchObject({ status: 422 })

    const first = await f.copy(source)
    const a = await f.open(first)
    const [one] = await a.pages(a.editorTip()) as [string]
    expect(new TextDecoder().decode(await a.read(a.editorTip(), 'pagedata'))).toBe('Grid\n')
    await a.saveOps(a.editorTip(), one, [label('caption', 80)])
    await a.syncEditor()
    const second = await f.copy(first, 'Copy 2')
    const b = await f.open(second)
    const [two] = await b.pages(b.editorTip()) as [string]
    const marker = (await b.read(b.editorTip(), 'origin/point'))!
    expect(() => b.main.log.open_local('duplicate/' + b.main.scope, marker)).toThrow()
    const recent = await (await lib.originalHistory(second, b, b.editorTip(), two))!.open()
    f.track(recent.book)
    expect(recent.document).toBe(first)
    expect(recent.history.parent).toBe(a.main.version())
    const earlier = await (await lib.originalHistory(first, recent.book, recent.history.parent, recent.page))!.open()
    f.track(earlier.book)
    expect(earlier.document).toBe(source)
    expect(earlier.history.parent).toBe(originalTip)
    expect(earlier.page).toBe(page)
    expect(await lib.originalHistory(source, earlier.book, originalTip, page)).toBeUndefined()
    const added = uuid()
    await b.saveOrder(b.editorTip(), [two, added], { add: added })
    expect(await lib.originalHistory(second, b, b.editorTip(), added)).toBeUndefined()
    const beforeRemoval = (await b.read(b.editorTip(), 'content'))!
    const oldInk = (await b.read(b.editorTip(), two + '/ink'))!
    await b.saveOrder(b.editorTip(), [added], { retire: two })
    // A new physical page can reuse the same ID, paper and native bytes.
    await edit(b, [['content', beforeRemoval], [two + '/ink', oldInk]])
    expect(await b.pages(b.main.version())).toContain(two)
    expect(await lib.originalHistory(second, b, b.main.version(), two)).toBeUndefined()
})

test('a concurrent tablet edit between checking and committing cannot receive a stale overlay', async () => {
    await using f = await fixture()
    const { lib } = f
    const source = await lib.createItem('notebook', 'Ideas')
    const book = await f.open(source)
    const [page] = await book.pages(book.editorTip()) as [string]
    await book.saveOps(book.editorTip(), page, [label()])
    await book.syncEditor()
    const ink = (await book.read(book.editorTip(), page + '/ink'))!
    const target = await lib.importPage('Tablet', '', uuid(), new Blob([ink.slice()]))
    const sibling = await f.open(target, await f.peer())
    const [sheet] = await sibling.pages(sibling.editorTip()) as [string]
    const approved = await lib.recoverShapes(source, target)
    const real = fetch
    let intercepted = false
    const intercept = async (url: RequestInfo | URL, init?: RequestInit) => {
        // Recovery uses the same guarded single-notebook write as a script.
        if (!intercepted && String(url).endsWith('/append') && new Headers(init?.headers).has('if-match')) {
            intercepted = true
            await sibling.saveText(sibling.editorTip(), sheet, 'Tablet wins')
            await sibling.syncEditor()
        }
        return real(url, init)
    }
    const mock = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(intercept, { preconnect: real.preconnect }))
    try { await expect(lib.recoverShapes(source, target, approved)).rejects.toMatchObject({ status: 409 }) }
    finally { mock.mockRestore() }
    expect(intercepted).toBeTrue()
    const fresh = await f.open(target)
    expect(await fresh.pending()).toEqual([])
    expect(await fresh.text(fresh.editorTip(), sheet)).toBe('Tablet wins')
    expect(await fresh.read(fresh.editorTip(), 'origin/point')).toBeUndefined()
    expect(await fresh.read(fresh.editorTip(), sheet + '/overlay')).toBeUndefined()
})

test('archive copies remap page tags and the automatic cover without carrying a retired sheet', async () => {
    await using f = await fixture()
    const old = uuid(), target = uuid(), one = uuid(), two = uuid(), retired = uuid()
    const [metadata, content] = decode(new_catalogue(encode({
        name: 'Old', parent: '', createdTime: Date.now(),
        pages: [{ id: one, template: 'Lines' }, { id: two, template: 'Blank' }],
    })))
    delete content.coverPageNumber
    content.cPages.lastOpened.value = two
    content.fontName = 'Book serif'
    content.pageTags = [{ pageId: two, name: 'Work' }, { pageId: retired, name: 'Draft' }]
    const ink = RmDocument.empty(uuid()).serialize()
    const members = new Map([
        [old + '.metadata', encode(metadata)],
        [old + '.content', encode(content)],
        [old + '.pagedata', new TextEncoder().encode('Lines\nGrid\nBlank\n')],
        [old + '/' + one + '.rm', ink],
        [old + '/' + two + '.rm', ink],
    ])
    const source: BookSource = {
        type: 'rmdoc', imageSize: async () => { throw Error('Unexpected image') },
        archive: {
            names: new Set(members.keys()), read: async key => members.get(key)!,
            pdfSheets: async () => { throw Error('Unexpected PDF') },
        },
    }
    const input = () => new Blob([...members.values()].map(value => value.slice()))
    await f.lib.importBook('New', '', target, input(), source)
    const next = await f.peer()
    expect(await next.importBook('New', '', target, input(), source)).toBe(target)
    const book = await f.open(target, next)
    const tip = book.editorTip()
    const pages = await book.pages(tip)
    expect(pages).toHaveLength(2)
    expect([one, two, retired].some(id => pages.includes(id))).toBe(false)
    const copy = decode(await book.read(tip, 'content'))
    expect(copy.pageTags).toEqual([{ pageId: pages[1], name: 'Work' }])
    expect(selectedPage(pages, copy, {})).toBe(pages[1])
    const duplicate = await f.open(await f.copy(target))
    const fresh = duplicate.editorTip()
    const sheets = await duplicate.pages(fresh)
    const layout = decode(await duplicate.read(fresh, 'content'))
    expect(layout.fontName).toBe('Book serif')
    expect(selectedPage(sheets, layout, {})).toBe(sheets[1])
    expect(decode(await duplicate.read(fresh, 'metadata')).lastOpenedPage).toBe(1)
    expect(new TextDecoder().decode(await book.read(tip, 'pagedata'))).toBe('Lines\nBlank\n')
    content.coverPageNumber = 0
    members.set(old + '.content', encode(content))
    await expect(next.importBook('New', '', target, input(), source)).rejects.toThrow('Document ID already in use')
    expect(await book.pages(tip)).toEqual(pages)
})

test('a duplicated book keeps the source EPUB, printed PDF and editable overlay without a new layout', async () => {
    await using f = await fixture()
    const original = new Blob(['unmodified source'])
    const pdf = new TextEncoder().encode('%PDF-1.7\nPaper')
    const create = (file: Blob) => f.lib.importBook('Reader', '', uuid(), file, { type: 'epub', pdf, count: 2 })
    const id = await create(original)
    const book = await f.open(id)
    const [, page] = await book.pages(book.editorTip()) as [string, string]
    await book.saveOps(book.editorTip(), page, [label()])
    expect(await book.syncEditor()).toEqual([])
    const copy = await f.copy(id)
    const peer = await f.peer()
    expect(listing(peer, copy).kind).toBe('epub')
    const reader = await f.open(copy, peer)
    const tip = reader.editorTip()
    const [blank, annotated] = await reader.pages(tip) as [string, string]
    expect(annotated).not.toBe(page)
    expect(decode(await reader.read(tip, 'content')).fileType).toBe('epub')
    expect(await reader.read(tip, 'epub')).toEqual(new Uint8Array(await original.arrayBuffer()))
    expect(await reader.read(tip, 'pdf')).toEqual(pdf)
    expect(await reader.read(tip, blank + '/ink')).toBeUndefined()
    const sheet = await reader.page(tip, annotated)
    expect(sheet.source).toMatchObject({ docType: 'epub', fileIndex: 1 })
    expect(sheet.overlay.shapes).toHaveLength(1)

    const ink = (await book.read(book.editorTip(), page + '/ink'))!
    async function paired(file: Blob) {
        const target = await create(file)
        const tablet = await f.open(target)
        const [, leaf] = await tablet.pages(tablet.editorTip()) as [string, string]
        await edit(tablet, [[leaf + '/ink', ink]])
        return target
    }
    await expect(f.lib.recoverShapes(id, await paired(new Blob(['different book'])))).rejects.toMatchObject({ status: 422 })
    const target = await paired(original)
    const checked = await f.lib.recoverShapes(id, target)
    expect(checked).toMatchObject({ shapes: 1, pages: 2 })
    await f.lib.recoverShapes(id, target, checked)
})

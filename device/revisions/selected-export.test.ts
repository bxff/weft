import { beforeAll, expect, spyOn, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { startCloud } from '../../apps/cloud/src/server'
import { testDatabase } from '../../apps/cloud/test/postgres'
import { onePagePdf } from '../../e2e/pdf-fixture'
import { zip } from '../../fixtures/archive'
import { crdtId, Pen, PenColor, RmDocument } from '../../packages/rm-format/src/index'
import { polylineToPoints } from '../../packages/rm-ink/src/points'
import { PDF_INK_PER_PT } from '../../packages/rm-ink/src/sheet'
import { applyOps } from '../../packages/sync-engine/src/apply-ops'
import { init, Library, MemoryStorage } from './client'
import { approveCopy, importSelected, type MockPermission } from './examples/selected-export'

beforeAll(async () => {
    await init({ module_or_path: await Bun.file(new URL('../target/revisions/weft_revisions_bg.wasm', import.meta.url)).arrayBuffer() })
})

const source = crypto.randomUUID()
const page = crypto.randomUUID()
const ink = RmDocument.empty(page).serialize()
function notebook(title: string, corrupt = false) {
    return new File([Uint8Array.from(zip([
        [source + '.metadata', JSON.stringify({ type: 'DocumentType', visibleName: title, parent: '' })],
        [source + '.content', JSON.stringify({ formatVersion: 1, fileType: 'notebook', pages: [page] })],
        [source + '/' + page + '.rm', ink],
    ], corrupt))], 'Export.rmdoc')
}

const width = 432, height = 576
const pdf = new Uint8Array(onePagePdf(width, height, 64 << 10))
// One red RGB pixel, as in public-state.test.ts.
const png = Uint8Array.fromHex('89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f8cfc0000003010100c9fe92ef0000000049454e44ae426082')
const assetUuid = crypto.randomUUID(), filename = assetUuid + '.png'
const vertices = [-200, 300, 0, 0, 100, 300, 1, 0, 100, 600, 1, 1, -200, 600, 0, 1]
const points = polylineToPoints([{ x: -60, y: 120 }, { x: 30, y: 190 }], { width: 20, pressure: 160 })
const authorUuid = crypto.randomUUID(), drawing = RmDocument.empty(authorUuid)
drawing.appendLine({
    kind: 'line', tool: Pen.FINELINER_2, color: PenColor.BLUE, points,
    timestamp: crdtId(0, 0), moveId: null, thicknessScale: 2, startingLength: 0,
}, { authorUuid })
applyOps(drawing, { shapes: [] }, [{ type: 'insert-image', assetUuid, filename, vertices }], { authorUuid })
const annotated = drawing.serialize()

function expectDrawing(doc: RmDocument) {
    const items = [...doc.tree().walk()].map(([, item]) => item)
    expect(items.filter(i => i.kind === 'image')).toMatchObject([{ filename, vertices }])
    expect(items.filter(i => i.kind === 'line')).toMatchObject([{ tool: Pen.FINELINER_2, color: PenColor.BLUE, points }])
}

function paper(photo: Uint8Array | null = png, background: Uint8Array = pdf) {
    const path = source + '/' + page
    const members: [string, Uint8Array | string][] = [
        [source + '.metadata', JSON.stringify({ type: 'DocumentType', visibleName: 'Source title', parent: '' })],
        [source + '.content', JSON.stringify({ formatVersion: 1, fileType: 'pdf', pages: [page], originalPageCount: 1 })],
        [source + '.pdf', background], [path + '.rm', annotated],
    ]
    if (photo) members.push([path + '/' + filename, photo])
    return new File([Uint8Array.from(zip(members))], 'Illustrated.rmdoc')
}

// Exact fixture recognizers only. Exercise both a worker taking ownership
// of its input and a decoder overwriting its scratch buffer.
const inspectors = {
    async pdfSheets(bytes: Uint8Array) {
        expect(arguments.length).toBe(1)
        if (!Buffer.from(bytes).equals(pdf) || !(bytes.buffer instanceof ArrayBuffer)) throw Error('Unknown PDF')
        bytes.buffer.transfer()
        return [{ width: width * PDF_INK_PER_PT, height: height * PDF_INK_PER_PT }]
    },
    async imageSize(bytes: Uint8Array) {
        expect(arguments.length).toBe(1)
        if (!Buffer.from(bytes).equals(png)) throw Error('Unknown image')
        bytes.fill(0)
        return { width: 1, height: 1 }
    },
}

async function selected(file: File, revision = 'one') {
    const controller = new AbortController()
    let reads = 0
    const permission: MockPermission = {
        scope: 'selected-export', expires: Date.now() + 600_000, signal: controller.signal,
        version: { account: 'local-a', source, revision, bytes: file.size,
            sha256: createHash('sha256').update(new Uint8Array(await file.arrayBuffer())).digest('hex') },
        async read(...args: unknown[]) {
            // The provider receives no destination, Weft credentials or key.
            expect(args).toEqual([])
            reads++
            return file
        },
    }
    return { permission, controller, reads: () => reads }
}

async function destination() {
    const db = await testDatabase()
    const cloud = await startCloud({ db: db.url, port: 0, testLocal: true })
    const { key } = await cloud.store.mintApiKey('owner', 'editor')
    const relay = 'http://127.0.0.1:' + cloud.port
    const token = async () => key
    const library = await Library.create(relay, token, new MemoryStorage())
    const clients = [library]
    return { library, async restart() {
        const peer = await Library.recover(library.keyFile, relay, token, new MemoryStorage())
        clients.push(peer)
        return peer
    }, async [Symbol.asyncDispose]() {
        clients.forEach(l => l.close())
        await cloud.stop()
        await db.close()
    } }
}

test('an approved export survives a lost commit reply, restart, and edits without a second copy', async () => {
    await using f = await destination()
    const file = notebook('Original')
    const grant = await selected(file)
    const request = approveCopy(f.library, grant.permission, 'Imported')
    // A mutable source must not get another opportunity to supply bytes
    // between checking this snapshot, parsing the ZIP and hashing the request.
    const provide = grant.permission.read
    let reads = 0
    grant.permission.read = async () => {
        const offered = await provide()
        const bytes = await offered.arrayBuffer()
        return new class extends File {
            override async arrayBuffer() {
                reads++
                return bytes
            }
            override slice(): Blob { throw Error('Reopened mutable source') }
        }([bytes], offered.name)
    }
    const retry = JSON.stringify(request) // In-memory simulation of a protected local retry record.
    expect(request.document).not.toBe(source)
    const real = fetch
    let commits = 0
    const intercept = async (url: RequestInfo | URL, init?: RequestInit) => {
        const response = await real(url, init)
        if (String(url).endsWith('/api/encrypted/v3/commit') && response.ok && ++commits === 1) {
            await response.body?.cancel()
            throw new TypeError('Lost commit reply')
        }
        return response
    }
    const mock = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(intercept, { preconnect: real.preconnect }))
    try {
        await expect(importSelected(f.library, grant.permission, request)).rejects.toBeTruthy()
        expect(commits).toBe(1)
        const next = await f.restart()
        expect(await importSelected(next, grant.permission, JSON.parse(retry))).toBe(request.document)
        expect(commits).toBe(1)
        expect(next.list().map(e => e.document)).toEqual([request.document])
        const { book } = await next.open(request.document)
        let edited: Uint8Array
        let sheet: string
        try {
            const tip = book.editorTip()
            sheet = (await book.pages(tip))[0]!
            expect(sheet).not.toBe(page)
            expect(await book.read(tip, sheet + '/ink')).toEqual(ink)
            await book.saveText(tip, sheet, 'Independent Weft edit')
            await book.syncEditor()
            edited = (await book.read(book.editorTip(), sheet + '/ink'))!
            expect(edited).not.toEqual(ink)
            expect(await book.pending()).toEqual([])
        } finally { book.close() }
        const again = await f.restart()
        const before = commits
        expect(await importSelected(again, grant.permission, JSON.parse(retry))).toBe(request.document)
        expect(commits).toBe(before)
        const reopened = (await again.open(request.document)).book
        try {
            await reopened.syncEditor()
            expect(await reopened.read(reopened.editorTip(), sheet + '/ink')).toEqual(edited)
        } finally { reopened.close() }
        expect(grant.reads()).toBe(3)
        expect(reads).toBe(3)
        const changed = await selected(notebook('Changed'), 'two')
        await expect(importSelected(again, changed.permission, request)).rejects.toThrow('Review this version')
        expect(changed.reads()).toBe(0)
        const separate = approveCopy(again, changed.permission, 'Reviewed second copy')
        expect(await importSelected(again, changed.permission, separate)).toBe(separate.document)
        expect(new Set(again.list().map(e => e.document))).toEqual(new Set([request.document, separate.document]))
        expect(createHash('sha256').update(new Uint8Array(await file.arrayBuffer())).digest('hex')).toBe(request.sha256)
    } finally { mock.mockRestore() }
})

test('a selected PDF preserves its original paper, native stroke and linked image through edit and retry', async () => {
    await using f = await destination()
    const folder = await f.library.createItem('folder', 'Copies')
    const file = paper()
    const grant = await selected(file)
    const request = approveCopy(f.library, grant.permission, 'Reviewed copy', folder)
    const retry = JSON.stringify(request)
    expect(request.document).not.toBe(source)
    const real = fetch
    let uploads = 0, commits = 0
    const intercept = (url: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === 'PUT' && String(url).includes('/objects/')) uploads++
        if (String(url).endsWith('/api/encrypted/v3/commit')) commits++
        return real(url, init)
    }
    const mock = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(intercept, { preconnect: real.preconnect }))
    try {
        expect(await importSelected(f.library, grant.permission, request, inspectors)).toBe(request.document)
        expect(uploads).toBeGreaterThan(0)
        expect(commits).toBe(1)
        const next = await f.restart()
        const entries = next.list().filter(e => e.kind !== 'folder')
        expect(entries).toMatchObject([{ document: request.document, kind: 'pdf',
            metadata: { visibleName: request.name, parent: folder } }])
        const { book } = await next.open(request.document)
        let sheet: string
        let edited: string
        try {
            const tip = book.editorTip()
            sheet = (await book.pages(tip))[0]!
            expect(sheet).not.toBe(page)
            expect(await book.navigation(tip)).toMatchObject({ title: request.name, pages: [sheet] })
            expect(await book.read(tip, 'document')).toEqual(new TextEncoder().encode(request.document))
            expect(await book.read(tip, 'pdf')).toEqual(pdf)
            expect(await book.read(tip, sheet + '/' + filename)).toEqual(png)
            expect(await book.read(tip, sheet + '/ink')).toEqual(annotated)
            const { doc, source: background } = await book.page(tip, sheet)
            expect(background).toMatchObject({ docType: 'pdf', fileIndex: 0 })
            expectDrawing(doc)
            await book.saveText(tip, sheet, 'Later edit')
            expect(await book.syncEditor()).toEqual([])
            edited = book.editorTip()
            expect(edited).not.toBe(tip)
        } finally { book.close() }
        const again = await f.restart()
        const before = { uploads, commits }
        // An existing import receipt must not bypass a fresh review. Cross
        // the original expiry during the last inspection, without sleeping.
        const clock = spyOn(Date, 'now')
        try {
            await expect(importSelected(again, grant.permission, JSON.parse(retry), {
                ...inspectors,
                async imageSize(bytes) {
                    const size = await inspectors.imageSize(bytes)
                    clock.mockReturnValue(grant.permission.expires)
                    return size
                },
            })).rejects.toThrow('Choose a complete')
        } finally { clock.mockRestore() }
        const renewed = await selected(file)
        expect(await importSelected(again, renewed.permission, JSON.parse(retry), inspectors)).toBe(request.document)
        expect({ uploads, commits }).toEqual(before)
        expect(grant.reads()).toBe(2)
        expect(renewed.reads()).toBe(1)
        expect(again.list().filter(e => e.kind !== 'folder').map(e => e.document)).toEqual([request.document])
        const reopened = (await again.open(request.document)).book
        try {
            const tip = reopened.editorTip()
            expect(reopened.sameVersion(edited, tip)).toBeTrue()
            expect(await reopened.text(tip, sheet)).toBe('Later edit')
            expectDrawing((await reopened.page(tip, sheet)).doc)
            expect(await reopened.read(tip, 'pdf')).toEqual(pdf)
            expect(await reopened.read(tip, sheet + '/' + filename)).toEqual(png)
        } finally { reopened.close() }
    } finally { mock.mockRestore() }
})

test('missing inspectors, unreadable paper and missing or substituted assets publish nothing', async () => {
    await using f = await destination()
    const { library } = f
    const { permission } = await selected(paper())
    const plan = approveCopy(library, permission, 'Illustrated')
    // Callbacks attached to the grant itself cannot opt in to inspection.
    const offered = { ...permission, ...inspectors }
    await expect(importSelected(library, offered, plan)).rejects.toThrow()
    for (const local of [
        { pdfSheets: inspectors.pdfSheets },
        { ...inspectors, pdfSheets: async () => undefined },
        { ...inspectors, pdfSheets: async () => [{ width: NaN, height: 100 }] },
        { ...inspectors, imageSize: async () => ({ width: 0, height: 1 }) },
    ]) await expect(importSelected(library, offered, plan, local)).rejects.toThrow()
    const wrong = png.slice()
    wrong[42] = wrong[42]! ^ 1 // Still passes the PNG envelope check.
    for (const [file, error] of [
        [paper(null), 'A photo is missing'],
        [paper(png.slice(0, -1)), 'A photo in this export is unreadable'],
        [paper(wrong), 'Choose a complete'],
        [paper(png, onePagePdf(120, 120)), 'Choose a complete'],
    ] as const) {
        const bad = await selected(file)
        const approved = approveCopy(library, bad.permission, 'Damaged')
        await expect(importSelected(library, bad.permission, approved, inspectors)).rejects.toThrow(error)
    }
    const next = await f.restart()
    expect(next.list()).toEqual([])
    expect(await importSelected(next, permission, plan, inspectors)).toBe(plan.document)
})

test('revocation or review changes during inspection also stop a restored request', async () => {
    await using f = await destination()
    const file = paper()
    const { permission } = await selected(file)
    const plan = approveCopy(f.library, permission, 'Illustrated')
    const retry = JSON.stringify(plan)
    for (const fault of ['abort PDF', 'abort image', 'replace signal', 'extend', 'scope', 'revision', 'destination', 'title']) {
        const grant = await selected(file)
        const current = grant.permission
        const replay = JSON.parse(retry)
        let inspected = ''
        await expect(importSelected(f.library, current, replay, {
            async pdfSheets(bytes) {
                const sheets = await inspectors.pdfSheets(bytes)
                inspected = 'pdf'
                if (fault === 'abort PDF') grant.controller.abort()
                return sheets
            },
            async imageSize(bytes) {
                const size = await inspectors.imageSize(bytes)
                inspected = 'image'
                // No further member reads follow this inspection.
                switch (fault) {
                    case 'abort image': grant.controller.abort(); break
                    case 'replace signal': grant.controller.abort(); current.signal = new AbortController().signal; break
                    case 'extend': current.expires += 60_000; break
                    case 'scope': current.scope = 'none'; break
                    case 'revision': current.version = { ...current.version, revision: 'two' }; break
                    case 'destination': replay.document = crypto.randomUUID(); break
                    case 'title': replay.name = 'Unreviewed'; break
                }
                return size
            },
        })).rejects.toThrow()
        expect(inspected).toBe(fault === 'abort PDF' ? 'pdf' : 'image')
    }
    const next = await f.restart()
    expect(next.list()).toEqual([])
    expect(await importSelected(next, permission, JSON.parse(retry), inspectors)).toBe(plan.document)
})

test('a changed grant or export cannot be silently substituted for the approved selection', async () => {
    await using f = await destination()
    const file = notebook('Private')
    const grant = await selected(file)
    const { permission } = grant
    const plan = approveCopy(f.library, permission, 'Selected')
    for (const bytes of [0, -1, 0.5, Number.NaN, (128 << 20) + 1]) {
        const oversized = { ...permission, version: { ...permission.version, bytes } }
        expect(() => approveCopy(f.library, oversized, 'Invalid')).toThrow('Review this version')
    }
    for (const denied of [
        { ...permission, scope: 'none' as const },
        { ...permission, expires: Date.now() - 1 },
        { ...permission, signal: AbortSignal.abort() },
        ...[{ account: 'another' }, { source: 'another' }, { revision: 'another' },
            { bytes: 0 }, { bytes: (128 << 20) + 1 }, { sha256: '00'.repeat(32) }]
            .map(change => ({ ...permission, version: { ...permission.version, ...change } })),
    ]) {
        await expect(importSelected(f.library, denied, plan)).rejects.toBeTruthy()
    }
    await expect(importSelected(f.library, permission, { ...plan, library: 'wrong' })).rejects.toThrow('Different Weft library')
    expect(grant.reads()).toBe(0)
    const swapped = new Uint8Array(await file.arrayBuffer())
    swapped[0] = swapped[0]! ^ 1
    await expect(importSelected(f.library, { ...permission, read: async () =>
        new File([swapped], file.name) }, plan)).rejects.toThrow('Export bytes changed')
    const short = new class extends File {
        override async arrayBuffer() { return new ArrayBuffer(1) }
    }([await file.arrayBuffer()], file.name)
    await expect(importSelected(f.library, { ...permission, read: async () => short }, plan))
        .rejects.toThrow('Incomplete export')
    const wrongType = new File([await file.arrayBuffer()], 'flat.pdf')
    expect(wrongType.name).toBe('flat.pdf')
    await expect(importSelected(f.library, { ...permission, read: async () => wrongType }, plan))
        .rejects.toThrow('Expected the selected notebook')
    const broken = await selected(notebook('Corrupt', true))
    await expect(importSelected(f.library, broken.permission, approveCopy(f.library, broken.permission, 'Broken'))).rejects.toBeTruthy()
    const during = await selected(file)
    const changing = during.permission
    changing.read = async () => {
        changing.version = { ...changing.version, revision: 'newer' }
        return file
    }
    await expect(importSelected(f.library, changing, plan)).rejects.toThrow('Review this version')
    const replay = { ...plan }
    const relocate = async () => { replay.parent = crypto.randomUUID(); return file }
    await expect(importSelected(f.library, { ...permission, read: relocate }, replay)).rejects.toThrow('Review this copy')
    permission.read = async () => {
        grant.controller.abort()
        return file
    }
    await expect(importSelected(f.library, permission, plan)).rejects.toBeTruthy()
    expect((await f.restart()).list()).toEqual([])
})

test('revocation while reading archive members and a preexisting destination preserve the original', async () => {
    await using f = await destination()
    const file = paper()
    const { library } = f
    const renewed = await selected(file)
    const plan = approveCopy(library, renewed.permission, 'Selected')
    const create = library.importBook.bind(library)
    for (const [boundary, expected] of [
        ['.metadata', []], ['.pdf', []], ['.png', ['pdf']], ['inspection', ['pdf', 'image']],
    ] satisfies [string, string[]][]) {
        const grant = await selected(file)
        let lastRead = ''
        const inspected: string[] = []
        const intercept = spyOn(library, 'importBook').mockImplementation(async (name, parent, id, file, source) => {
            if (source.type !== 'rmdoc') throw Error('Expected archive')
            const read = source.archive.read
            source.archive.read = async (key, limit) => {
                const member = await read(key, limit)
                lastRead = key
                if (key.endsWith(boundary)) grant.controller.abort()
                return member
            }
            if (boundary === 'inspection') {
                const inspect = source.imageSize
                source.imageSize = async image => {
                    const size = await inspect(image)
                    grant.controller.abort() // Before Weft reads the snapshot for its request hash.
                    return size
                }
            }
            return create(name, parent, id, file, source)
        })
        try {
            await expect(importSelected(library, grant.permission, plan, {
                pdfSheets(bytes) { inspected.push('pdf'); return inspectors.pdfSheets(bytes) },
                imageSize(bytes) { inspected.push('image'); return inspectors.imageSize(bytes) },
            })).rejects.toThrow()
            expect(lastRead.endsWith(boundary === 'inspection' ? '.png' : boundary)).toBeTrue()
            expect(inspected).toEqual(expected)
        } finally { intercept.mockRestore() }
    }
    expect(library.list()).toEqual([])
    const document = await library.createItem('notebook', 'Existing')
    const original = (await library.open(document)).book
    const tip = original.editorTip()
    const pages = await original.pages(tip)
    original.close()
    await expect(importSelected(library, renewed.permission, { ...plan, document }, inspectors)).rejects.toThrow('Document ID already in use')
    const peer = await f.restart()
    expect(peer.list().map(e => e.document)).toEqual([document])
    const book = (await peer.open(document)).book
    try {
        expect(book.editorTip()).toBe(tip)
        expect(await book.pages(book.editorTip())).toEqual(pages)
    } finally { book.close() }
})

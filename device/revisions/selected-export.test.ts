import { beforeAll, expect, spyOn, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { startCloud } from '../../apps/cloud/src/server'
import { testDatabase } from '../../apps/cloud/test/postgres'
import { zip } from '../../fixtures/archive'
import { RmDocument } from '../../packages/rm-format/src/index'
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
    permission.read = async () => {
        grant.controller.abort()
        return file
    }
    await expect(importSelected(f.library, permission, plan)).rejects.toBeTruthy()
    expect((await f.restart()).list()).toEqual([])
})

test('revocation while reading archive members and a preexisting destination preserve the original', async () => {
    await using f = await destination()
    const file = notebook('Private')
    const { library } = f
    const grant = await selected(file)
    const plan = approveCopy(library, grant.permission, 'Selected')
    const create = library.importBook.bind(library)
    let reads = 0
    const intercept = spyOn(library, 'importBook').mockImplementation(async (name, parent, id, file, source) => {
        if (source.type !== 'rmdoc') throw Error('Expected archive')
        const read = source.archive.read
        source.archive.read = async (key, limit) => {
            const member = await read(key, limit)
            reads++
            grant.controller.abort()
            return member
        }
        return create(name, parent, id, file, source)
    })
    try {
        await expect(importSelected(library, grant.permission, plan)).rejects.toBeTruthy()
        expect(reads).toBe(1)
    } finally { intercept.mockRestore() }
    expect(library.list()).toEqual([])
    const document = await library.createItem('notebook', 'Existing')
    const original = (await library.open(document)).book
    const tip = original.editorTip()
    const pages = await original.pages(tip)
    original.close()
    const renewed = await selected(file)
    await expect(importSelected(library, renewed.permission, { ...plan, document })).rejects.toThrow('Document ID already in use')
    const peer = await f.restart()
    expect(peer.list().map(e => e.document)).toEqual([document])
    const book = (await peer.open(document)).book
    try {
        expect(book.editorTip()).toBe(tip)
        expect(await book.pages(book.editorTip())).toEqual(pages)
    } finally { book.close() }
})

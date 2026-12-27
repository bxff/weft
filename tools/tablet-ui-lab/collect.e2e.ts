// Explicitly invoked desktop exercise. Only generated credentials, directories
// and a random loopback origin. No D-Bus, devices or production library.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { startCloud } from '../../apps/cloud/src/server'
import { testDatabase } from '../../apps/cloud/test/postgres'
import { inArchive } from '../../apps/web/src/lib/book-archive'
import { Library, MemoryStorage } from '../../device/revisions/client'
import init, { document_pages, new_catalogue } from '../../device/target/revisions/weft_revisions.js'
import { crdtId, Pen, PenColor, RmDocument } from '../../packages/rm-format/src/index'
import { visitBlockIds } from '../../packages/rm-format/src/blocks'
import { Collection, selectedPages, type Host } from './collect'

const id = () => crypto.randomUUID()
const encode = (x: unknown) => Buffer.from(JSON.stringify(x))
const decode = (x: Uint8Array) => JSON.parse(new TextDecoder().decode(x))
const catalogue = (name: string, pages: string[]) => decode(new_catalogue(encode({
    name, parent: '', createdTime: Date.now(), pages: pages.map(id => ({ id })),
})))

function mark(x: number, previous = RmDocument.empty(id()).serialize()) {
    const doc = RmDocument.parse(previous)
    doc.appendLine({
        kind: 'line', tool: Pen.FINELINER_2, color: PenColor.BLACK, timestamp: crdtId(0, 0),
        moveId: null, thicknessScale: 2, startingLength: 0,
        points: [x, x + 12].map(x => ({ x, y: 120, speed: 0, width: 72, direction: 0, pressure: 158 })),
    }, { authorUuid: id() })
    return doc.serialize()
}

// Only the later, multi-author edit can be re-indexed on capture. Preserve
// every clock and resolve every non-system reference to the original UUID.
// The test generates exactly one authoritative table per page.
function editedAsExpected(expected: Uint8Array, observed: Uint8Array) {
    const doc = RmDocument.parse(expected, { strictFraming: true })
    const tables = doc.blocks.filter(b => b.type === 'authorIds')
    const actual = RmDocument.parse(observed, { strictFraming: true }).blocks.filter(b => b.type === 'authorIds')
    assert.equal(tables.length, 1)
    assert.equal(actual.length, 1)
    const from = tables[0]!.authors, to = actual[0]!.authors
    const slots = new Map([...to].map(([slot, uuid]) => [uuid, slot]))
    if (from.has(0) || to.has(0) || slots.size !== to.size ||
        from.size !== to.size || new Set(from.values()).size !== from.size ||
        [...from.values()].some(uuid => !slots.has(uuid))) return false
    visitBlockIds(doc.blocks, ref => {
        if (!ref.part1) return
        const slot = slots.get(from.get(ref.part1)!)
        assert(slot)
        Object.assign(ref, { part1: slot })
    })
    tables[0]!.authors = new Map(to)
    return Buffer.from(observed).equals(doc.serialize())
}

// Put only the approved page bytes into a fresh rmdoc. Never copy user
// metadata, tags, thumbnails, paths, unrelated pages or prior revisions.
async function detached(root: string, title: string, copies: Uint8Array[]) {
    const doc = id(), pages = copies.map(id)
    const [metadata, content] = catalogue(title, pages)
    const folder = mkdtempSync(join(root, 'archive-'))
    mkdirSync(join(folder, doc))
    writeFileSync(join(folder, doc + '.metadata'), encode(metadata))
    writeFileSync(join(folder, doc + '.content'), encode(content))
    copies.forEach((ink, i) => writeFileSync(join(folder, doc, pages[i] + '.rm'), ink))
    const zip = Bun.spawn(['zip', '-0', '-X', '-q', '-r', '-', doc, doc + '.metadata', doc + '.content'], {
        cwd: folder, env: { PATH: '/usr/bin:/bin', HOME: root }, stdout: 'pipe', stderr: 'ignore',
    })
    const file = await new Response(zip.stdout).blob()
    assert.equal(await zip.exited, 0)
    return file
}

async function exercise(root: string, daemon: string) {
    const live = join(root, 'store'), templates = join(root, 'templates'), config = join(root, 'profile')
    mkdirSync(live)
    mkdirSync(templates)
    let child: ReturnType<typeof start> | undefined
    function start() {
        assert(!child)
        return Bun.spawn([daemon, '--no-dbus', '--port', '0', '--xochitl-dir', live, '--templates-dir', templates,
            '--cloud-config', config], {
            cwd: root, env: { HOME: root, PATH: '/usr/bin:/bin' }, stdout: 'ignore', stderr: 'ignore',
        })
    }
    async function stop() {
        child?.kill()
        await child?.exited
        child = undefined
    }
    async function until(label: string, check: () => boolean | Promise<boolean>) {
        const deadline = performance.now() + 45_000
        do {
            assert(child && child.exitCode == null, 'rmsyncd stopped before ' + label)
            if (await check()) return
            await Bun.sleep(100)
        } while (performance.now() < deadline)
        throw Error('Timed out waiting for ' + label)
    }

    await using db = await testDatabase()
    const cloud = await startCloud({ db: db.url, port: 0, testLocal: true })
    const clients: Library[] = []
    try {
        const api = (await cloud.store.mintApiKey('lab', 'test')).key
        const token = await cloud.store.mintDeviceToken('lab', 'test')
        const relay = 'http://127.0.0.1:' + cloud.port
        const library = await Library.create(relay, async () => api, new MemoryStorage())
        clients.push(library)
        writeFileSync(config, encode(library.tabletProfile(token)), { mode: 0o600 })

        const source = id(), first = id(), second = id(), third = id()
        const pages = [first, second, third], marks = [100, 200, 300].map(x => mark(x))
        const folder = join(live, source)
        const [metadata, content] = catalogue('Field notes', pages)
        mkdirSync(folder)
        pages.forEach((p, i) => writeFileSync(join(folder, p + '.rm'), marks[i]!))
        const localSave = () => {
            writeFileSync(folder + '.content', encode(content))
            writeFileSync(folder + '.metadata', encode({ ...metadata, lastModified: String(Date.now()) }))
        }
        content.tags = [{ name: 'Collect', timestamp: Date.now() }]
        localSave()
        child = start()
        const current = async () => {
            await library.refresh()
            return library.list(true).find(item => item.document === source && !item.availability)
        }
        await until('first notebook', async () => !!await current())
        await stop()

        const destination = id(), title = 'Collected pages'
        let attempts = 0
        const host: Host = {
            async snapshot() {
                const listing = await current()
                assert(listing && listing.kind === 'notebook')
                const { book, tip } = await library.open(source)
                try {
                    const content = await book.read(tip, 'content')
                    assert(content)
                    return { library: library.id, document: source, content, revision: JSON.stringify([listing.listingRevision, tip]) }
                } finally { book.close() }
            },
            async read(revision, page) {
                const { book, tip } = await library.open(source)
                try {
                    assert.equal(tip, JSON.parse(revision)[1])
                    const ink = await book.read(tip, page + '/ink')
                    assert(ink)
                    const overlay = await book.read(tip, page + '/overlay')
                    return { ink, ...(overlay && { overlay }) }
                } finally { book.close() }
            },
            async prepare(copies, ready) {
                const file = await detached(root, title, copies)
                const unsupported = async () => { throw Error('Unexpected media') }
                return inArchive(file, new AbortController().signal, archive => ready(async () => {
                    assert(!library.list().some(e => e.document === destination))
                    attempts++
                    const created = await library.importBook(title, '', destination, file, {
                        type: 'rmdoc', archive: { ...archive, pdfSheets: unsupported }, imageSize: unsupported,
                    })
                    assert.equal(created, destination)
                    throw Error('Injected loss of reply after commit')
                }))
            },
        }
        const owner = new Collection()
        owner.observe('lab-a/tags-v2', true, library.id, source)
        assert.equal(await owner.review(host), undefined)
        console.log('File tag alone selected nothing')

        // Simulate exactly the metadata boundary, in reverse selection order.
        // No claim that a specific tablet build writes this representation.
        content.pageTags = [third, second, first].map(pageId => ({
            pageId, name: pageId === second ? 'Collect later' : 'Collect', timestamp: Date.now(),
        }))
        localSave()
        child = start()
        await until('page tags', async () => selectedPages((await host.snapshot()).content).length === 2)
        owner.observe('lab-a/tags-v2', true, library.id, source)
        const review = await owner.review(host)
        assert.deepEqual(review?.positions, [1, 3])
        assert(review)
        assert.equal(attempts, 0)
        await assert.rejects(review.confirm(), /Injected loss of reply/)
        await assert.rejects(review.confirm(), /Unavailable/)
        assert.equal(attempts, 1)
        assert.equal(await owner.review(host), undefined)

        const target = join(live, destination)
        await until('new local notebook', () => existsSync(target + '.metadata') &&
            existsSync(target + '.content') && existsSync(target) &&
            readdirSync(target).filter(name => name.endsWith('.rm')).length === 2)
        await stop()
        const saved = readFileSync(target + '.content')
        const fresh = document_pages(saved)
        assert.equal(fresh.length, 2)
        assert.equal(new Set([...pages, ...fresh]).size, 5)
        assert.deepEqual(decode(saved).pageTags ?? [], [])
        assert.deepEqual(decode(saved).tags, [])
        const copied = fresh.map(p => join(target, p + '.rm'))
        const exact = [marks[0]!, marks[2]!]
        const verifyDisk = (edited = false) => {
            assert.deepEqual(readdirSync(live).filter(n => n.endsWith('.metadata')).sort(),
                [source + '.metadata', destination + '.metadata'].sort())
            pages.forEach((p, i) => assert(readFileSync(join(folder, p + '.rm')).equals(marks[i]!)))
            copied.forEach((path, i) => {
                const actual = readFileSync(path)
                assert(edited && !i ? editedAsExpected(exact[i]!, actual) : actual.equals(exact[i]!))
            })
            assert.deepEqual(decode(readFileSync(folder + '.content')).pageTags, content.pageTags)
        }
        verifyDisk()
        console.log('Only pages 1 and 3 materialized in order under new IDs. Source unchanged. One attempt despite lost reply.')

        // No optional service left. A normal pen edit to the copy still syncs.
        exact[0] = mark(400, exact[0])
        writeFileSync(copied[0]!, exact[0])
        const copyMeta = decode(readFileSync(target + '.metadata'))
        writeFileSync(target + '.metadata', encode({ ...copyMeta, lastModified: String(Date.now()) }))
        child = start()
        const recovered = await Library.recover(library.keyFile, relay, async () => api, new MemoryStorage())
        clients.push(recovered)
        await until('ordinary edit after extension failure', async () => {
            await recovered.refresh()
            const { book, tip } = await recovered.open(destination)
            try {
                const ink = await book.read(tip, fresh[0] + '/ink')
                return !!ink && editedAsExpected(exact[0]!, ink)
            } finally { book.close() }
        })
        await stop()
        assert.equal(recovered.list().length, 2)
        for (const [doc, ids, bytes] of [[source, pages, marks], [destination, fresh, exact]] as const) {
            const { book, tip } = await recovered.open(doc)
            try {
                assert.deepEqual(await book.pages(tip), ids)
                for (const [i, p] of ids.entries()) {
                    const ink = await book.read(tip, p + '/ink')
                    assert(ink)
                    if (doc === destination && !i) assert(editedAsExpected(bytes[i]!, ink))
                    else assert(Buffer.from(ink).equals(bytes[i]!))
                }
            } finally { book.close() }
        }
        verifyDisk(true)
        console.log('Fresh SDK client verified every page. A later edit synced to the copy alone.')
    } finally {
        await stop()
        for (const client of clients) client.close()
        await cloud.stop()
    }
}

if (import.meta.main) {
    const daemon = resolve(process.env.WEFT_RMSYNCD ?? 'device/target/release/rmsyncd')
    assert(existsSync(daemon), 'Build the local companion first')
    await init({ module_or_path: await Bun.file(new URL('../../device/target/revisions/weft_revisions_bg.wasm', import.meta.url)).arrayBuffer() })
    const root = mkdtempSync(join(tmpdir(), 'weft-collect-'))
    try { await exercise(root, daemon) }
    finally { rmSync(root, { recursive: true, force: true }) }
}

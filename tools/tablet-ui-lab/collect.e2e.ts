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
import {
    createRootText, crdtId, insertText, ParagraphStyle, Pen, PenColor, RmDocument, setParagraphStyle,
} from '../../packages/rm-format/src/index'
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

// The guide has file tags only. Its page can never become a match just
// because a user wants the labels available in the stock picker.
const guideLabels = ['Collect', 'Compare drafts']
function guidePage() {
    const authorUuid = id()
    const doc = RmDocument.empty(authorUuid)
    createRootText(doc)
    insertText(doc, null, [
        'Page actions',
        '',
        'Open Page overview in Fieldwork. Hold one page, then tap the others you want.',
        '',
        'Choose More, then Tag. Pick Collect and close the menu.',
        '',
        'Tap Collect above the thumbnails to see your pages. They stay in this notebook.',
        '',
        'Compare drafts gives you a second group to filter. Both work offline.',
        '',
        'Only the separate Weft lab can create a copy after review. A tag alone never sends your pages.',
    ].join('\n'), { authorUuid })
    setParagraphStyle(doc, crdtId(0, 0), ParagraphStyle.HEADING, { authorUuid })
    return doc.serialize()
}

// Never carry over source tags, thumbnails, paths or prior revisions.
async function detached(root: string, title: string, copies: Uint8Array[], labels: string[] = []) {
    const doc = id(), pages = copies.map(id)
    const [metadata, content] = catalogue(title, pages)
    content.tags = labels.map(name => ({ name, timestamp: Date.now() }))
    const folder = mkdtempSync(join(root, 'archive-'))
    mkdirSync(join(folder, doc))
    writeFileSync(join(folder, doc + '.metadata'), encode(metadata))
    writeFileSync(join(folder, doc + '.content'), encode(content))
    copies.forEach((ink, i) => writeFileSync(join(folder, doc, pages[i] + '.rm'), ink))
    return archive(folder, doc, pages)
}

// Include only the named synthetic pages, never the store, profile or relay.
async function archive(folder: string, doc: string, pages: string[]) {
    for (const name of [doc, ...pages]) assert.match(name, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/)
    const files = [doc + '.metadata', doc + '.content', ...pages.map(p => doc + '/' + p + '.rm')]
    const zip = Bun.spawn(['zip', '-0', '-X', '-q', '-', ...files], {
        cwd: folder, env: { PATH: '/usr/bin:/bin', HOME: folder }, stdout: 'pipe', stderr: 'ignore',
    })
    const file = await new Response(zip.stdout).blob()
    assert.equal(await zip.exited, 0)
    return file
}

type Scenario = 'synthetic' | '3.29.1.0' | '3.28.0.172'

// The two stock saves have the same three page IDs. Read only known
// members of the test fixture. No external paths, uploads or live accounts.
async function fieldwork(version: Exclude<Scenario, 'synthetic'>) {
    const source = 'b25a8505-9751-4fd5-98f9-8817eef2271b'
    const pages = [
        'c9bc3729-0744-4bf9-9ed4-2137204920d7',
        '53a20a9f-5d7a-4f7b-b537-482267e3aa39',
        '0b739d44-36a3-44be-a25b-d79ee4d871b7',
    ]
    if (version === '3.28.0.172') {
        const bytes = readFileSync(new URL('./stock/3.28.0.172.rmdoc', import.meta.url))
        assert.equal(new Bun.CryptoHasher('sha256').update(bytes).digest('hex'),
            '150de031306c3a51528d23913124c8c30ed942129ff21dda0394d84fe26440e6')
        return inArchive(new Blob([bytes]), new AbortController().signal, async zip => {
            const ink = pages.map(p => source + '/' + p + '.rm')
            assert.deepEqual(zip.names, new Set([source + '.metadata', source + '.content', ...ink]))
            const metadata = await zip.read(source + '.metadata', 1024)
            const content = await zip.read(source + '.content', 4096)
            const marks = await Promise.all(ink.map(path => zip.read(path, 4096)))
            assert.deepEqual(document_pages(content), pages)
            return { source, pages, metadata, content, marks }
        })
    }
    const sample = (file: string) => readFileSync(new URL('./stock/' + file, import.meta.url))
    const content = sample('3.29.1.0.content')
    assert.deepEqual(document_pages(content), pages)
    return { source, pages, content, metadata: sample('Fieldwork.metadata'), marks: pages.map(p => sample(p + '.rm')) }
}

async function exercise(root: string, daemon: string, scenario: Scenario) {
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

        const capture = scenario === 'synthetic' ? undefined : await fieldwork(scenario)
        const source = capture?.source ?? id()
        const pages = capture?.pages ?? [id(), id(), id()]
        const marks: Uint8Array[] = capture?.marks ?? [100, 200, 300].map(x => mark(x))
        const folder = join(live, source)
        const [metadata, content] = capture ? [decode(capture.metadata), decode(capture.content)] : catalogue('Field notes', pages)
        mkdirSync(folder)
        pages.forEach((p, i) => writeFileSync(join(folder, p + '.rm'), marks[i]!))
        const localSave = () => {
            writeFileSync(folder + '.content', encode(content))
            writeFileSync(folder + '.metadata', encode({ ...metadata, lastModified: String(Date.now()) }))
        }
        const current = async () => {
            await library.refresh()
            return library.list(true).find(item => item.document === source && !item.availability)
        }

        const destination = id(), title = 'Collected pages'
        const unsupported = async () => { throw Error('Unexpected media') }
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
        if (capture) {
            writeFileSync(folder + '.content', capture.content)
            writeFileSync(folder + '.metadata', capture.metadata)
            console.log('Replaying the unmodified Fieldwork save from emulated Xochitl', scenario)
        } else {
            content.tags = [{ name: 'Collect', timestamp: Date.now() }]
            localSave()
            child = start()
            await until('first notebook', async () => !!await current())
            await stop()
            owner.observe('lab-a/tags-v2', true, library.id, source)
            assert.equal(await owner.review(host), undefined)
            console.log('File tag alone selected nothing')
            content.pageTags = pages.toReversed().map(pageId => ({
                pageId, name: pageId === pages[1] ? 'Collect later' : 'Collect', timestamp: Date.now(),
            }))
            localSave()
        }
        child = start()
        await until('source listing', async () => !!await current())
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
        const verifySource = () => {
            pages.forEach((p, i) => assert(readFileSync(join(folder, p + '.rm')).equals(marks[i]!)))
            const savedContent = readFileSync(folder + '.content')
            assert.deepEqual(decode(savedContent).pageTags, content.pageTags)
            if (capture) {
                assert(savedContent.equals(capture.content))
                assert(readFileSync(folder + '.metadata').equals(capture.metadata))
            }
        }
        const verifyDisk = (edited = false) => {
            verifySource()
            assert.deepEqual(readdirSync(live).filter(n => n.endsWith('.metadata')).sort(),
                [source + '.metadata', destination + '.metadata'].sort())
            copied.forEach((path, i) => {
                const actual = readFileSync(path)
                assert(edited && !i ? editedAsExpected(exact[i]!, actual) : actual.equals(exact[i]!))
            })
        }
        verifyDisk()
        const withGuide = scenario === '3.28.0.172'
        const unedited = withGuide && process.argv.includes('--samples') ? await archive(live, destination, fresh) : undefined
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
        if (withGuide) {
            const guide = id(), name = 'Action guide', page = guidePage()
            const file = await detached(root, name, [page], guideLabels)
            await inArchive(file, new AbortController().signal, archive => library.importBook(name, '', guide, file, {
                type: 'rmdoc', archive: { ...archive, pdfSheets: unsupported }, imageSize: unsupported,
            }))
            child = start()
            const dir = join(live, guide)
            await until('guide notebook', () => existsSync(dir + '.metadata') && existsSync(dir + '.content') &&
                existsSync(dir) && readdirSync(dir).some(f => f.endsWith('.rm')))
            await stop()
            const raw = readFileSync(dir + '.content')
            const ids = document_pages(raw)
            assert.equal(ids.length, 1)
            assert.equal(new Set([...pages, ...fresh, ...ids]).size, 6)
            assert.deepEqual(decode(raw).tags.map((t: { name: string }) => t.name).sort(), guideLabels)
            assert.deepEqual(selectedPages(raw), [])
            assert(readFileSync(join(dir, ids[0]! + '.rm')).equals(page))
            verifySource()
            console.log('Guide arrived with both file tags, zero selected pages and unchanged text.')
            if (unedited) {
                const savedGuide = await archive(live, guide, ids)
                const output = mkdtempSync(join(tmpdir(), 'weft-synthetic-notebooks-'))
                await Bun.write(join(output, name + '.rmdoc'), savedGuide)
                await Bun.write(join(output, title + '.rmdoc'), unedited)
                console.log('Disposable notebook fixtures', output)
            }
        }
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
    for (const scenario of ['synthetic', '3.29.1.0', '3.28.0.172'] as const) {
        const root = mkdtempSync(join(tmpdir(), 'weft-collect-'))
        try { await exercise(root, daemon, scenario) }
        finally { rmSync(root, { recursive: true, force: true }) }
    }
}

// Only invoked by e2e/v3.ts against the test's isolated self-hosted relay.
import { crc32 } from 'node:zlib'
import { init, Library, MemoryStorage, Changes } from '../device/revisions/client'
import { Vault, Kind, revise_pages, ClientLog } from '../device/target/revisions/weft_revisions.js'
import { crdtId, createRootText, insertText, Pen, PenColor } from '../packages/rm-format/src'
import { OfflineSession } from '../packages/sync-engine/src/offline-session'
import { RefResolver } from '../packages/sync-engine/src/refs'
import { itemRefKey } from '../packages/sync-engine/src/types'
import { colorPagesPdf } from './pdf-fixture'
import { saveThroughReader } from './page-resave'

const [action, origin, file, ...offsets] = process.argv.slice(2)
if (!origin || !file || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw Error('Expected a disposable local relay')
const { sync, directory } = await Bun.file(file).json()
if (sync.relay !== origin) throw Error('Fixture relay mismatch')
await init({ module_or_path: await Bun.file('device/target/revisions/weft_revisions_bg.wasm').arrayBuffer() })
const { token } = await (await fetch(origin + '/api/login', { method: 'POST', redirect: 'error',
    body: JSON.stringify({ password: 'browser-fixture' }) })).json()
const root = directory.library
const key = JSON.stringify({ version: 2, relay: origin, library: root, key: directory.key, revision: directory.from })
const owner = await Library.recover(key, origin, async () => token, new MemoryStorage())
const encoder = new TextEncoder()
const endpoint = (stream: string) => origin + '/api/encrypted/v3/' + stream
const headers = { 'x-device-token': sync.token }
async function inventory(stream: string): Promise<{ generation: number; tag: string }> {
    const response = await fetch(endpoint(stream) + '/inventory', { headers, redirect: 'error' })
    if (!response.ok) throw Error('Could not read fixture inventory')
    return response.json()
}

async function seedCover(name: string, photo = false, parent = '') {
    const id = await owner.createItem('notebook', name, parent)
    const { book, tip, library } = await owner.open(id)
    try {
        const [page] = await book.pages(tip)
        if (photo) {
            const journal = await book.editorPage(page!)
            const session = new OfflineSession(journal, () => {})
            const assetUuid = crypto.randomUUID()
            await session.insertJournalImage({ type: 'insert-image', assetUuid, filename: assetUuid + '.png',
                vertices: [0, 0, 0, 0, 800, 0, 1, 0, 800, 600, 1, 1, 0, 600, 0, 1] },
                await Bun.file('fixtures/test-photo.png').bytes())
            await session.disposeAndDrainLocalWrites()
            await book.syncEditor()
        } else await book.updateText(tip, page!, 'Notebook ' + name + ' has typed text.')
        return library
    } finally { book.close() }
}

async function postStatus() {
    await owner.add(['', 'trash'].map(parent => ({ document: crypto.randomUUID(),
        metadata: JSON.stringify({ type: 'CollectionType', parent, visibleName: parent ? 'Old' : 'Fieldwork' }) })))
    const vault = Vault.from_hex(root, directory.key)
    try {
        const body = vault.seal(Kind.TabletStatus, Uint8Array.of(3, 0, 0, 0, 242, 0, 0, 0, 16))
        const response = await fetch(endpoint(root) + '/status', { method: 'PUT', body: new Uint8Array(body), redirect: 'error',
            headers: { ...headers, 'x-weft-generation': String((await inventory(root)).generation) } })
        if (response.status !== 204) throw Error('Could not send tablet status')
        // Additional reports come from a second synthetic device in the browser test.
        for (const status of [Uint8Array.of(0x11, 0, 0, 0, 12, 0, 0, 0, 0), Uint8Array.of(3, 0, 0, 0, 0, 0, 0, 0, 1),
            Uint8Array.of(0, 0, 0, 0, 3, 0, 0, 0, 1), new Uint8Array(9), Uint8Array.of(1, 0, 0, 0, 0, 0, 0, 0, 0)]) {
            console.log(Buffer.from(vault.seal(Kind.TabletStatus, status)).toString('hex'))
        }
    } finally { vault.free() }
}

async function seedSearch() {
    const folder = await owner.createItem('folder', 'Course notes')
    const id = await owner.createItem('notebook', 'Trip plans', folder)
    const { library, book, tip } = await owner.open(id)
    try {
        const [first] = await book.pages(tip)
        const second = crypto.randomUUID()
        const before = await book.read(tip, 'content')
        const content = JSON.parse(new TextDecoder().decode(revise_pages(before!, [first!, second], crypto.randomUUID(), second)))
        content.tags = [{ name: 'Travel', timestamp: 123 }]
        content.pageTags = [{ pageId: second, name: 'Exam review' }, { pageId: crypto.randomUUID(), name: 'Retired' }]
        const changes = new Changes()
        changes.put('content', before, encoder.encode(JSON.stringify(content)))
        changes.put(second + '/ink', undefined, (await book.read(tip, first + '/ink'))!)
        const next = await book.stage(library, tip, changes)
        await book.publish(next)
        await book.updateText(next, second, 'Caribbean sailing')
        return id + '/' + second
    } finally { book.close() }
}

async function editPastedDiagram() {
    const document = crypto.randomUUID()
    await owner.importPage('Diagrams', '', document, Bun.file('fixtures/diagram-before.rm'))
    const { library, book, tip } = await owner.open(document)
    try {
        const [page] = await book.pages(tip)
        const bind = new Changes()
        bind.put(page + '/overlay', undefined, await Bun.file('fixtures/diagram-overlay.json').bytes())
        const base = await book.stage(library, tip, bind)
        await book.publish(base)
        // The next revision contains only the physical tablet's native file.
        const key = page + '/ink', edit = new Changes()
        edit.put(key, await book.read(base, key), await Bun.file('fixtures/diagram-after.rm').bytes())
        const revision = await book.stage(library, base, edit)
        await book.publish(revision)
        console.log(Bun.SHA256.hash((await book.read(revision, key))!, 'hex'))
    } finally { book.close() }
}

// Two image placements can have one filename and new editor IDs on
// each open. Check the portable native target, never a transient SDK ID.
async function photoArrow() {
    const { book, tip, library } = await owner.open(owner.list().find(i => i.kind === 'notebook')!.document)
    try {
        const [page] = await book.pages(tip)
        const { doc, overlay } = await book.page(tip, page!)
        const arrow = overlay.shapes.find(s => s.kind === 'arrow' && s.inkTargets?.length)
        const target = arrow?.inkTargets?.[0]?.item
        if (!arrow || arrow.state !== 'live' || !target) throw Error('Missing live photo link')
        if (action === 'erase-photo-arrow') {
            const marks = arrow.rendered.flatMap(part => part.items)
            if (marks.length < 2) throw Error('Missing arrow strokes')
            const id = new RefResolver(doc).toId(marks[0]!)
            if (!id || !doc.tombstone(id)) throw Error('Missing native stroke')
            const key = page + '/ink', edit = new Changes()
            edit.put(key, await book.read(tip, key), doc.serialize())
            await book.publish(await book.stage(library, tip, edit))
        }
        console.log(itemRefKey(target))
    } finally { book.close() }
}

// A tablet can compress a whole label and its pen strokes into one
// erase, then write a separate tombstone after the range and before an
// older, already erased pen. Preserve those two native origins verbatim.
async function erasePage() {
    const { book, tip, library } = await owner.open(owner.list().find(i => i.kind === 'notebook')!.document)
    try {
        const [page] = await book.pages(tip)
        const { doc, overlay } = await book.page(tip, page!)
        const lines = doc.blocks.filter(b => b.type === 'sceneLineItem')
        const old = lines.find(line => line.deletedLength === 1)
        const marks = lines.filter(line => line.line)
        const first = marks[0], last = marks.at(-1)
        if (!old || !first || !last || !overlay.shapes.some(s => s.kind === 'text') ||
            !marks.every((mark, i) => mark.itemId.part1 === first.itemId.part1 &&
                mark.itemId.part2 === first.itemId.part2 + i)) throw Error('Expected a single run of browser ink')
        const itemId = doc.nextId(doc.authorTable().get(old.itemId.part1)!)
        // Emulate an older writer that could encode the native erase but
        // could not project it into the overlay. In both capture inputs
        // only, make the unchanged predecessor live. This leaves the
        // native delta identical while making local projection fail.
        // The real signed parent still has its original deleted row.
        const prior = { ...old }
        if (action === 'erase-page-native-only') {
            old.line = first.line
            old.deletedLength = 0
        }
        const before = doc.serialize()
        if (!doc.tombstone(first.itemId)) throw Error('Missing label stroke')
        first.deletedLength = marks.length
        first.rightId = last.rightId
        for (const mark of marks.slice(1)) doc.blocks.splice(doc.blocks.indexOf(mark), 1)
        doc.blocks.push({ ...prior, itemId, leftId: last.itemId, rightId: old.itemId })
        const changes = new Changes(), key = page + '/ink'
        changes.put(key, before, doc.serialize())
        const revision = await book.stage(library, tip, changes)
        const changed = book.main.log.changed(revision)
        if (!changed.includes(key) || changed.includes(page + '/overlay') !== (action === 'erase-page'))
            throw Error('Unexpected tablet erase receipt')
        await book.publish(revision)
    } finally { book.close() }
}

async function eraseLabel() {
    const { book, tip, library } = await owner.open(owner.list().find(i => i.kind === 'notebook')!.document)
    try {
        const [page] = await book.pages(tip)
        const { doc, overlay } = await book.page(tip, page!)
        const label = overlay.shapes.find(s => s.state === 'live' && (s.kind === 'text' || s.kind === 'geo'))
        const prefix = label?.kind === 'geo' ? 'label:glyph:' : 'glyph:'
        const glyphs = action === 'pierce-label' ? ['1'] : offsets
        const items = glyphs.map(offset => {
            const strokes = label?.rendered.find(part => part.partKey === prefix + offset)?.items
            if (!strokes?.length) throw Error('Missing label glyph at ' + offset)
            return action === 'pierce-label' ? strokes.slice(0, 1) : strokes
        })
        if (!items.length) throw Error('Expected at least one glyph')
        const key = page + '/ink'
        const before = (await book.read(tip, key))!, refs = new RefResolver(doc)
        for (const item of items.flat()) {
            const id = refs.toId(item)
            if (!id || !doc.tombstone(id)) throw Error('Missing native stroke')
        }
        // Write only the native page. The binding must follow the tablet erase.
        const changes = new Changes()
        changes.put(key, before, saveThroughReader(doc.serialize(), action === 'pierce-label'))
        const revision = await book.stage(library, tip, changes)
        await book.publish(revision)
        // Compare the downloaded file with the materialized revision, which
        // can renumber author slots while applying the native tombstones.
        const digest = async (id: string) => Bun.SHA256.hash((await book.read(id, key))!, 'hex')
        const erased = Object.fromEntries(glyphs.map((offset, i) => [offset, items[i]!.map(itemRefKey)]))
        console.log(JSON.stringify({ before: await digest(tip), after: await digest(revision), erased }))
    } finally { book.close() }
}

async function addLaterPhoto() {
    const item = owner.list().find(i => i.kind === 'notebook')!
    const { book, tip } = await owner.open(item.document)
    try {
        const [, second] = await book.pages(tip)
        const { doc } = await book.page(tip, second!)
        const [name] = doc.blocks.flatMap(block => block.type === 'sceneImageInfo'
            ? block.images.map(photo => photo.filename.value) : [])
        const image = await book.read(tip, second + '/' + name)
        if (!image || image.length <= 32 << 10) throw Error('Expected an external photo')
        const session = new OfflineSession(await book.editorPage(second!), () => {})
        const assetUuid = crypto.randomUUID()
        await session.insertJournalImage({ type: 'insert-image', assetUuid, filename: assetUuid + '.png',
            vertices: [0, 0, 0, 0, 800, 0, 1, 0, 800, 600, 1, 1, 0, 600, 0, 1] }, image)
        await session.disposeAndDrainLocalWrites()
        await book.syncEditor()
    } finally { book.close() }
}

// Recreate the on-disk tag from the last release in this disposable
// profile. Only the epoch digest and the sealed fixture leave the process.
async function priorPreview(epoch: string, oversized: boolean) {
    if (!/^[a-f0-9]{64}$/.test(epoch)) throw Error('Expected a fixture epoch')
    const item = owner.list().find(item => item.kind !== 'folder')!
    const { library, keyFile, book } = await owner.open(item.document)
    book.close()
    const { revision } = JSON.parse(keyFile)
    const listing = JSON.stringify([revision, item.listingRevision === revision ? null : item.listingRevision])
    const id = (...args: unknown[]) => Vault.id(encoder.encode(JSON.stringify(args)))
    const path = 'covers/page-1/' + id(origin, root, String(owner.generation), item.document, library)
    const binding = path + '/' + id(listing, epoch) + '/preview-4' + (item.kind === 'pdf' ? '/paper-2' : '')
    const vault = Vault.from_hex(root, directory.key)
    const log = new ClientLog(vault)
    try {
        const { tag } = await inventory(library)
        const bytes = encoder.encode(tag + (oversized ? '\x02' : ''))
        console.log(JSON.stringify({ path, packet: Array.from(log.seal_local(binding, bytes)) }))
    } finally { log.free(); vault.free() }
}

// Prior browser releases could store a tablet PNG without a renderer ID.
async function priorRaster() {
    const item = owner.list().find(item => item.kind === 'notebook')!
    const { library, book, keyFile } = await owner.open(item.document)
    book.close()
    const vault = Vault.from_hex(library, JSON.parse(keyFile).key)
    try {
        const { tag, generation } = await inventory(library)
        let image = await Bun.file('fixtures/test-photo.png').bytes()
        if (action === 'old-browser-raster') {
            const proof = Vault.id(encoder.encode(JSON.stringify(['sheet-3', tag])))
            const marker = Buffer.from('wfSt' + proof)
            const chunk = Buffer.alloc(marker.length + 8)
            chunk.writeUInt32BE(64)
            marker.copy(chunk, 4)
            chunk.writeUInt32BE(crc32(marker), chunk.length - 4)
            image = new Uint8Array(Buffer.concat([image.subarray(0, 33), chunk, image.subarray(33)]))
        }
        const response = await fetch(endpoint(library) + '/browser-cover', {
            method: 'PUT', body: new Uint8Array(vault.seal(Kind.Cover, image)), redirect: 'error',
            headers: { origin, authorization: 'Bearer ' + token, 'x-weft-generation': String(generation),
                'x-base-revision': tag, 'x-weft-directory': root + '/' + (await inventory(root)).tag },
        })
        if (!response.ok) throw Error('Could not store the old cover, status ' + response.status)
    } finally { vault.free() }
}

async function nativeReviewPage() {
    const { book, tip } = await owner.open(owner.list().find(item => item.kind === 'notebook')!.document)
    try {
        const [page] = await book.pages(tip)
        const { doc } = await book.page(tip, page!)
        const authorUuid = crypto.randomUUID()
        if (action === 'eraser-strokes') {
            for (const tool of [Pen.ERASER, Pen.ERASER_AREA]) doc.appendLine({
                kind: 'line', tool, color: PenColor.BLACK, timestamp: crdtId(0, 0),
                moveId: null, thicknessScale: 2, startingLength: 0,
                points: [{ x: 30, y: 50, speed: 0, width: 20, direction: 0, pressure: 128 }],
            }, { authorUuid })
        } else {
            // A short visible word can have a long history of deleted characters.
            if (!doc.rootTextBlock) createRootText(doc)
            const word = insertText(doc, null, 'Sign', { authorUuid })
            doc.rootTextBlock!.textItems.push({
                itemId: crdtId(word.part1, word.part2 + 4), leftId: crdtId(word.part1, word.part2 + 3),
                rightId: crdtId(0, 0), deletedLength: 131_072, value: null,
            })
        }
        await book.main.commit(new Map([[page + '/ink', doc.serialize()]]))
    } finally { book.close() }
}

async function replacePaper() {
    const item = owner.list().find(item => item.kind === 'pdf')
    if (!item) throw Error('Expected a PDF in this fixture')
    const { book } = await owner.open(item.document)
    try {
        await book.main.commit(new Map([['pdf', new Uint8Array(colorPagesPdf([action === 'blank-paper' ? '1 1 1' : '0 1 0']))]]))
    } finally { book.close() }
}

async function removeTag() {
    const { book, tip, library } = await owner.open(owner.list().find(i => i.kind === 'notebook')!.document)
    try {
        const before = await book.read(tip, 'content')
        const content = JSON.parse(new TextDecoder().decode(before))
        content.pageTags = []
        const changes = new Changes()
        changes.put('content', before, encoder.encode(JSON.stringify(content)))
        await book.publish(await book.stage(library, tip, changes))
    } finally { book.close() }
}

try {
    switch (action) {
        case 'covers':
            for (const name of ['A', 'B', 'C', 'D']) console.log(await seedCover(name))
            break
        case 'nested-covers': {
            const folder = await owner.createItem('folder', 'Fieldwork')
            const trash = await owner.createItem('folder', 'Old work')
            console.log(await seedCover('Field notes', false, folder))
            console.log(await seedCover('Off', false, folder))
            console.log(await seedCover('Removed', false, trash))
            const item = (name: string) => owner.list().find(i => i.metadata.visibleName === name)!
            await owner.setSync(item('Off').document, false)
            await owner.trashFolder(trash, item('Old work').listingRevision)
            break
        }
        case 'photo': console.log(await seedCover('Photo', true)); break
        case 'redirect-cover':
        case 'note-cover': {
            const item = owner.list().find(item => item.kind === 'pdf')!
            const { book, tip } = await owner.open(item.document)
            try {
                const content = JSON.parse(new TextDecoder().decode(await book.read(tip, 'content')))
                const [, second, third] = content.cPages.pages
                content.coverPageNumber = 1
                if (action === 'redirect-cover') {
                    const old = second.redir
                    second.redir = third.redir
                    third.redir = old
                } else second.redir = { timestamp: '0:31', value: -1 }
                await book.main.commit(new Map([['content', encoder.encode(JSON.stringify(content))]]))
            } finally { book.close() }
            break
        }
        case 'cover-scope': {
            const { library, book } = await owner.open(owner.list().find(i => i.kind !== 'folder')!.document)
            book.close()
            console.log(library)
            break
        }
        case 'prior-tag':
        case 'oversized-tag': await priorPreview(offsets[0]!, action === 'oversized-tag'); break
        case 'old-browser-raster':
        case 'prior-raster': await priorRaster(); break
        case 'later-photo': await addLaterPhoto(); break
        case 'eraser-strokes':
        case 'large-text-history': await nativeReviewPage(); break
        case 'blank-paper':
        case 'replace-paper': await replacePaper(); break
        case 'status': await postStatus(); break
        case 'search': console.log(await seedSearch()); break
        case 'photo-arrow-target':
        case 'erase-photo-arrow': await photoArrow(); break
        case 'edit-pasted-diagram': await editPastedDiagram(); break
        case 'erase-page-native-only':
        case 'erase-page': await erasePage(); break
        case 'erase-glyphs':
        case 'pierce-label': await eraseLabel(); break
        case 'untag': await removeTag(); break
        default: throw Error('Unknown tablet fixture')
    }
} finally { owner.close() }

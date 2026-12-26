// Only invoked by e2e/v3.ts against the test's isolated self-hosted relay.
import { init, Library, MemoryStorage, Changes } from '../device/revisions/client'
import { Vault, Kind, revise_pages } from '../device/target/revisions/weft_revisions.js'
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
        case 'blank-paper':
        case 'replace-paper': await replacePaper(); break
        case 'status': await postStatus(); break
        case 'search': console.log(await seedSearch()); break
        case 'erase-glyphs':
        case 'pierce-label': await eraseLabel(); break
        case 'untag': await removeTag(); break
        default: throw Error('Unknown tablet fixture')
    }
} finally { owner.close() }

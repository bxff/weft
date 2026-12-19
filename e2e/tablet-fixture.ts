// Only invoked by e2e/v3.ts against the test's isolated self-hosted relay.
import { init, Library, MemoryStorage, Changes } from '../device/revisions/client'
import { Vault, Kind, revise_pages } from '../device/target/revisions/weft_revisions.js'
import { RefResolver } from '../packages/sync-engine/src/refs'
import { colorPagesPdf } from './pdf-fixture'

const [action, origin, file] = process.argv.slice(2)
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

async function publishCover(id: string) {
    const { library, book, keyFile } = await owner.open(id)
    book.close()
    const vault = Vault.from_hex(library, JSON.parse(keyFile).key)
    try {
        const image = action === 'replace-cover' ? 'apps/web/static/icons/weft-192.png' : 'fixtures/test-photo.png'
        const body = vault.seal(Kind.Cover, await Bun.file(image).bytes())
        const [listing, item] = await Promise.all([inventory(root), inventory(library)])
        const result = await fetch(endpoint(library) + '/cover', { method: 'PUT', body: new Uint8Array(body), redirect: 'error',
            headers: { ...headers, 'x-weft-generation': String(item.generation), 'x-base-revision': item.tag,
                'x-weft-directory': root + '/' + listing.tag } })
        if (result.status !== 204) throw Error('Could not upload cover (' + result.status + ')')
        return library
    } finally { vault.free() }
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
        for (const status of [Uint8Array.of(0x11, 0, 0, 0, 12, 0, 0, 0, 0), Uint8Array.of(3, 0, 0, 0, 0, 0, 0, 0, 1)]) {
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

async function eraseLabel(suffix: boolean) {
    const { book, tip, library } = await owner.open(owner.list().find(i => i.kind === 'notebook')!.document)
    try {
        const [page] = await book.pages(tip)
        const { doc, overlay } = await book.page(tip, page!)
        const label = overlay.shapes.find(s => s.kind === 'text' && s.state === 'live')
        const glyphs = label?.rendered.filter(part => part.partKey.startsWith('glyph:'))
        const items = suffix ? glyphs?.at(-1)?.items : glyphs?.[1]?.items.slice(0, 1)
        if (!items?.length) throw Error('Expected a live label')
        const before = doc.serialize(), refs = new RefResolver(doc)
        for (const item of items) {
            const id = refs.toId(item)
            if (!id || !doc.tombstone(id)) throw Error('Missing native stroke')
        }
        // Write only the native page. The binding must follow the tablet erase.
        const changes = new Changes()
        changes.put(page + '/ink', before, doc.serialize())
        await book.publish(await book.stage(library, tip, changes))
    } finally { book.close() }
}

async function replacePaper() {
    const item = owner.list().find(item => item.kind === 'pdf')
    if (!item) throw Error('Expected a PDF in this fixture')
    const { book } = await owner.open(item.document)
    try {
        await book.main.commit(new Map([['pdf', new Uint8Array(colorPagesPdf(['0 1 0']))]]))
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
            for (const name of ['A', 'B', 'C', 'D']) await publishCover(await owner.createItem('notebook', name))
            break
        case 'one-cover': console.log(await publishCover(await owner.createItem('notebook', 'A'))); break
        case 'redraw-cover':
        case 'replace-cover': await publishCover(owner.list().find(i => i.kind === 'notebook')!.document); break
        case 'replace-paper': await replacePaper(); break
        case 'status': await postStatus(); break
        case 'search': console.log(await seedSearch()); break
        case 'erase-suffix': await eraseLabel(true); break
        case 'pierce-label': await eraseLabel(false); break
        case 'untag': await removeTag(); break
        default: throw Error('Unknown tablet fixture')
    }
} finally { owner.close() }

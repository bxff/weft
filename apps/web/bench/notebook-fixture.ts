// Native synthetic ink only. Never open a user library or connect a real tablet.
import { Changes, init, Library, MemoryStorage } from '../../../device/revisions/client'
import { revise_pages } from '../../../device/target/revisions/weft_revisions.js'
import { RmDocument } from '../../../packages/rm-format/src'
import { notebookInkLines, type FixturePens, type FixtureStyle } from './notebook-geometry'
export { pageMarker } from './notebook-geometry'

const author = '3214b7bb-ad43-419f-94cb-d6d81a2ab118'
const id = (n: number) => '384749a3-d545-48d4-8305-' + n.toString(16).padStart(12, '0')

function ink(page: number, count: number, points: number, style: FixtureStyle, profile: FixturePens) {
    const doc = RmDocument.empty(author)
    doc.appendLines(notebookInkLines(page, count, points, style, profile), { authorUuid: author })
    return doc.serialize()
}

export async function seedBenchmarkNotebook(origin: string, key: string, name: string,
    sizes: number[], points: number, style: FixtureStyle, profile: FixturePens) {
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw Error('Expected a disposable local relay')
    await init({ module_or_path: await Bun.file('device/target/revisions/weft_revisions_bg.wasm').arrayBuffer() })
    const login = await fetch(origin + '/api/login', {
        method: 'POST', body: JSON.stringify({ password: 'browser-fixture' }), redirect: 'error',
    })
    if (!login.ok) throw Error('Fixture login failed')
    const { token } = await login.json()
    const owner = await Library.recover(key, origin, async () => token, new MemoryStorage())
    try {
        const document = await owner.createItem('notebook', name)
        const { book, tip, library } = await owner.open(document)
        try {
            const first = (await book.pages(tip))[0]!
            const pages = [first, ...sizes.slice(1).map((_, i) => id(i + 1))]
            const original = (await book.read(tip, 'content'))!
            let content = original, parent = tip, encodedBytes = 0
            for (let i = 1; i < pages.length; i++) content = revise_pages(content, pages.slice(0, i + 1), author, pages[i]!)
            // A single oversized commit conflates relay limits with page rendering.
            // Publish each dense page by itself; batch ordinary pages under a byte budget.
            let batch = new Changes(), batchBytes = 0, batchPages = 0
            batch.put('content', original, content)
            async function flush() {
                // stage consumes the edit set.
                parent = await book.stage(library, parent, batch)
                await book.publish(parent)
                batch = new Changes()
                batchBytes = 0
                batchPages = 0
            }
            for (const [i, page] of pages.entries()) {
                const bytes = ink(i, sizes[i]!, points, style, profile)
                if (batchPages && batchBytes + bytes.byteLength > 3 * 1024 ** 2) await flush()
                batch.put(page + '/ink', i === 0 ? (await book.read(tip, page + '/ink')) ?? undefined : undefined, bytes)
                batchBytes += bytes.byteLength
                batchPages++
                encodedBytes += bytes.byteLength
            }
            if (batchPages) await flush()
            batch.free()
            const persisted = await book.pages(parent)
            if (persisted.length !== pages.length || persisted.some((p, i) => p !== pages[i])) {
                throw Error('The published native page order differs from the fixture')
            }
            return { pages, encodedBytes }
        } finally {
            book.close()
        }
    } finally {
        owner.close()
    }
}

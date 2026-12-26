import { EditSet, IdbStorage, Notebook, init, newNotebookKey } from '../device/revisions/client'
import { RmDocument, crdtId, Pen, PenColor } from '../packages/rm-format/src/index'
import { sameBytes } from '../packages/sync-engine/src/storage'
import { exhaustWriter } from './browser-stream'

const line = (x: number) => ({
    kind: 'line' as const, tool: Pen.FINELINER_2, color: PenColor.BLACK, timestamp: crdtId(0, 0),
    moveId: null, thicknessScale: 2, startingLength: 0,
    points: Array.from({ length: 28 }, (_, y) => ({ x, y, speed: 0, width: 20, direction: 0, pressure: 128 })),
})
const paste = (x: number) => ({ type: 'paste-ink' as const, source: line(x) })

export async function denseSave() {
    await init({ module_or_path: '/__save.wasm' })
    const key = newNotebookKey(location.origin)
    const page = crypto.randomUUID()
    const disk = () => new IdbStorage('weft-encrypted/' + key.library)
    const open = (store = disk()) => Notebook.open(key, async () => { throw Error('Offline') }, store,
        undefined, 'local', { generation: 1 })
    const store = disk()
    const book = await open(store)
    // About 715 KiB of native ink, enough to trigger a draft before opening the writer.
    const doc = RmDocument.empty(page)
    doc.appendLines(Array.from({ length: 1600 }, (_, i) => line(i % 800)), { authorUuid: page })
    const seed = new EditSet()
    seed.put('content', undefined, new TextEncoder().encode(JSON.stringify({
        fileType: 'notebook', formatVersion: 2, cPages: { pages: [{ id: page, idx: { value: 'aa' } }] },
    })))
    seed.put(page + '/ink', undefined, doc.serialize())
    const root = await book.stage(key.library, 'new', seed)
    const journal = await book.editorPage(page)

    // Interleave a second session after the draft and before the writer transaction.
    const cache = book.main.cache
    const native = 'v3/native/' + key.library
    const read = cache.draftClock.bind(cache)
    const append = cache.append.bind(cache)
    let drafts = 0
    cache.draftClock = async id => { drafts++; return read(id) }
    let intervene: (() => Promise<void>) | undefined
    cache.append = async (seal, ...args) => {
        await intervene?.()
        return append(seal, ...args)
    }

    // Change only the author, leaving the reserved page clock at zero.
    intervene = () => store.delete(native)
    const first = paste(900)
    const saved = await journal.commit(root, [first])
    const author = await cache.author()
    intervene = undefined

    const before = await store.get(native)
    const pending = await book.pending()
    const mark = paste(920)
    const finish = exhaustWriter(key.library)
    try {
        await journal.commit(saved.revision, [mark])
        throw Error('Accepted an aborted save')
    } catch (error) {
        if (!(error instanceof DOMException && error.name === 'QuotaExceededError')) throw error
    } finally { finish() }
    const rolledBack = book.editorTip() === saved.revision && sameBytes(before, await store.get(native))
        && JSON.stringify(await book.pending()) === JSON.stringify(pending)

    // The retry loses the clock race to another editor with the same author.
    const other = await open()
    const rival = await other.editorPage(page)
    let competing = 0
    intervene = async () => {
        const stroke = paste(910)
        const result = await rival.commit(rival.revision, [stroke])
        competing = result.nativeIds!.get(stroke)!.clock
    }
    const retry = await journal.commit(saved.revision, [mark])
    book.close()
    other.close()

    const recovered = await open()
    const view = await recovered.editorPage(page)
    await view.commit(view.revision, [paste(930)])
    recovered.close()
    const fresh = await open()
    const { doc: persisted } = await fresh.editorPage(page)
    const authors = persisted.authorTable()
    const lines = persisted.blocks.flatMap(b => b.type === 'sceneLineItem' && b.line ? [b] : [])
    const marks = lines.filter(b => b.line!.points[0]!.x >= 900)
    const queued = (await fresh.pending()).length
    fresh.close()
    return { drafts, rolledBack, queued, count: lines.length, marks: marks.map(b => b.line!.points[0]!.x).sort(),
        bound: marks.every(b => authors.get(b.itemId.part1) === author),
        replaced: author !== journal.authorUuid && saved.nativeIds?.get(first)?.authorUuid === author,
        advanced: competing > 0 && retry.nativeIds!.get(mark)!.clock > competing }
}

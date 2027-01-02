import { beforeAll, expect, test } from 'bun:test'
import { DataStream, END_MARKER, Pen, PenColor, RmDocument } from '../../../packages/rm-format/src/index'
import { OfflineSession, pageText, type LocalOp } from '../../../packages/sync-engine/src/index'
import { listenTimings, type LocalTiming } from '../../../packages/sync-engine/src/local-timing'
import init from '../../../device/target/revisions/weft_revisions.js'
import { polylineToPoints } from '../../../packages/rm-ink/src/points'
import { draftJournal, openPage } from '../../web/mac/editor'
import { pageIds } from '../../web/mac/page'
import { scene, stroke } from './mac-scene'

beforeAll(async () => {
    const path = new URL('../../../device/target/revisions/weft_revisions_bg.wasm', import.meta.url)
    await init({ module_or_path: await Bun.file(path).arrayBuffer() })
})

const json = (value: unknown) => new TextEncoder().encode(JSON.stringify(value))
const page = crypto.randomUUID()
const sheet = crypto.randomUUID()
const content = json({ fileType: 'notebook', formatVersion: 2, cPages: { pages: [{ id: page, idx: { value: 'aa' } }] } })
const points = polylineToPoints([{ x: 12, y: 15 }, { x: 20, y: 50 }], { width: 20 })
const label: LocalOp = {
    type: 'upsert-shape',
    shape: {
        shapeId: 'shape:demo', kind: 'text', props: { text: 'I' }, x: 10, y: 20, rotation: 0,
        renderRevision: 'I', version: { ts: 1, actor: 'demo' },
    },
    parts: [{ partKey: 'glyph:0', strokes: [{ points, color: 'black' }] }],
}

function fixture(): Parameters<typeof openPage>[0] {
    const input: Parameters<typeof openPage>[0] = {
        doc: crypto.randomUUID(), page, content, ink: new Uint8Array(), overlay: new Uint8Array(),
        signal: new AbortController().signal,
        async save(ink, overlay) {
            input.ink = ink.slice()
            input.overlay = overlay.slice()
        },
        async asset() { throw Error('Unexpected asset request') },
        status() {},
    }
    return input
}

test('Mac drafts preserve native edits, a projected label and device text together after reopening', async () => {
    const input = fixture()
    const authorUuid = crypto.randomUUID()
    const original = RmDocument.empty(authorUuid)
    const mark = original.appendLine({
        kind: 'line', tool: Pen.FINELINER_2, color: PenColor.BLUE, points,
        timestamp: END_MARKER, moveId: null, thicknessScale: 1, startingLength: 0,
    }, { authorUuid })
    input.ink = original.serialize()
    const first = await openPage(input)
    expect(first.preview).toBe(false)
    const session = new OfflineSession(first.journal, () => {})
    await session.apply([{
        type: 'transform-ink',
        items: [{ ref: { authorUuid, clock: mark.itemId.part2 }, points: points.map(p => ({ ...p, x: p.x + 8 })) }],
    }, label])
    await session.apply([{ type: 'edit-root-text', create: {}, inserts: [{ afterKey: null, text: 'Demo' }] }])
    await session.disposeAndDrainLocalWrites()

    const next = await openPage(input)
    expect(next.journal.authorUuid).not.toBe(first.journal.authorUuid)
    expect(pageText(next.journal.doc)).toBe('Demo')
    expect(next.journal.overlay.shapes).toMatchObject([{ shapeId: 'shape:demo', props: { text: 'I' }, state: 'live' }])
    const lines = (doc: RmDocument) => [...doc.tree().walk()].flatMap(([, item]) => item.kind === 'line' ? [item] : [])
    expect(lines(next.journal.doc)).toHaveLength(2)
    const active = new OfflineSession(next.journal, () => {})
    await active.apply([{ type: 'remove-shape', shapeId: 'shape:demo', version: { ts: 2, actor: 'demo' } }])
    const final = (await openPage(input)).journal
    expect(final.overlay.shapes).toHaveLength(0)
    expect(lines(final.doc)).toMatchObject([{ color: PenColor.BLUE, points: [{ x: 20 }, { x: 28 }] }])
    expect(pageText(final.doc)).toBe('Demo')
})

test('failed writes retain the original pair for retry, and a stale parent cannot overwrite it', async () => {
    const input = fixture()
    const save = input.save
    const notices: unknown[] = []
    input.status = value => notices.push(value)
    let attempts = 0
    input.save = async (ink, overlay) => {
        if (++attempts === 1) throw Error('Draft changed in another tab')
        await save(ink, overlay)
    }
    const opened = await openPage(input)
    const { journal } = opened
    const session = new OfflineSession(journal, () => {})
    opened.pendingShapes?.(true)
    await expect(session.apply([label])).rejects.toThrow('another tab')
    opened.status({ error: 'Couldn’t save edits.' })
    opened.pendingShapes?.(false)
    expect(notices.at(-1)).toEqual({ error: 'Draft changed in another tab' })
    expect(input.ink.length + input.overlay.length).toBe(0)
    expect(journal.overlay.shapes).toHaveLength(0)
    await session.savePending()
    expect(notices.slice(-2)).toEqual(['saving', 'saved'])
    expect(draftJournal(input).overlay.shapes).toHaveLength(1)
    await expect(journal.commit(journal.revision, [label])).rejects.toThrow('draft has changed')
    expect(attempts).toBe(2)
})

test('draft timing waits for the actual save and distinguishes write and post-save errors', async () => {
    const input = fixture()
    const save = input.save
    const rows: LocalTiming[] = []
    const stop = listenTimings(row => rows.push(row))
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    try {
        let reject = true
        input.save = async (ink, overlay) => {
            entered.resolve()
            await release.promise
            if (reject) throw Error('Blocked draft')
            await save(ink, overlay)
        }
        const { journal } = await openPage(input)
        const session = new OfflineSession(journal, () => {})
        const writing = session.apply([label])
        await entered.promise
        expect(rows).toHaveLength(0)
        release.resolve()
        await expect(writing).rejects.toThrow('Blocked draft')
        reject = false
        await session.savePending()
        await expect(session.apply([{ type: 'remove-shape', shapeId: 'shape:demo', version: { ts: 2, actor: 'demo' } }],
            () => { throw Error('Canvas detached') })).rejects.toThrow('Canvas detached')
        expect(rows.map(r => r.result)).toEqual(['failed', 'saved', 'savedBeforeError'])
        expect(rows[1]?.stages.map(([stage]) => stage))
            .toEqual(['localQueue', 'readDraft', 'applyChanges', 'checkDraft', 'writeDraft', 'rebind'])
        expect(draftJournal(input).overlay.shapes).toHaveLength(0)
    } finally {
        release.resolve()
        stop()
    }
})

test('reading legacy ink uses a temporary projection and keeps the original bytes read-only', async () => {
    const old = new DataStream()
    old.writeBytes(new TextEncoder().encode('reMarkable .lines file, version=5          '))
    old.writeUint32(1)
    old.writeUint32(1)
    old.writeUint32(2)
    old.writeUint32(0)
    old.writeFloat64(1.5)
    old.writeFloat32(0.25)
    old.writeUint32(2)
    for (const p of points) {
        for (const value of [p.x, p.y, 10, Math.PI, 2.5, 0.5]) old.writeFloat32(value)
    }
    const input = fixture()
    input.ink = old.getBytes()
    const bytes = input.ink.slice()
    const preview = await openPage(input)
    expect(preview.preview).toBe(true)
    expect([...preview.journal.doc.tree().walk()].some(([, mark]) => mark.kind === 'line')).toBe(true)
    await expect(preview.journal.commit(preview.journal.revision, [label])).rejects.toThrow('read-only')
    expect(await preview.asset('ink')).toEqual(bytes)
})

test('existing native photo bytes load on demand and an obsolete request never installs', async () => {
    const filename = crypto.randomUUID() + '.png'
    const data = Uint8Array.fromBase64('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=')
    const requests: string[] = []
    const cancel = new AbortController()
    const page = await openPage({ ...fixture(), async asset(name) {
        requests.push(name)
        if (requests.length === 2) cancel.abort()
        return data
    } })
    expect(requests).toHaveLength(0)
    expect(await page.asset(filename)).toEqual(data)
    await expect(page.asset(filename, cancel.signal)).rejects.toThrow()
    expect(requests).toEqual([filename, filename])
})

test('an unreadable page list gives a recovery step before opening any drawing', async () => {
    const bad = json({ fileType: 'notebook', formatVersion: 2, cPages: { pages: [{ id: page, idx: { value: 'a1' } }] } })
    await expect(pageIds(bad)).rejects.toThrow('run Check sync and refresh')
})

test('Rust page order excludes retired IDs and a PDF note sheet never loads a printed background', async () => {
    const input = fixture()
    const retired = crypto.randomUUID()
    input.content = json({ fileType: 'pdf', formatVersion: 2, cPages: { pages: [
        { id: sheet, idx: { value: 'bb' } },
        { id: retired, idx: { value: 'ab' }, deleted: { value: 1 } },
        { id: page, idx: { value: 'aa' }, redir: { value: 3 } },
    ] } })
    expect(await pageIds(input.content)).toEqual([page, sheet])
    const requested: string[] = []
    input.asset = async name => { requested.push(name); return undefined }
    const note = await openPage({ ...input, page: sheet })
    expect(note.journal.source?.fileIndex).toBeNull()
    expect(note.preview).toBe(false)
    await expect(openPage({ ...input, page: retired })).rejects.toThrow('page list changed')
    expect(requested).toEqual([])
    const warnings: unknown[] = []
    const printed = await openPage({ ...input, status: message => warnings.push(message) })
    expect(printed.journal.source?.fileIndex).toBe(3)
    expect(printed.preview).toBe(true)
    expect(requested).toEqual(['pdf'])
    expect(warnings).toMatchObject([{ error: expect.stringContaining('PDF background') }])
    await expect(printed.journal.commit(printed.journal.revision, [label])).rejects.toThrow('read-only')
})

test('no drafts for missing image files, invalid overlays, or writes after navigation', async () => {
    const input = fixture()
    const lifetime = new AbortController()
    const journal = draftJournal({ ...input, signal: lifetime.signal })
    const image: LocalOp = { type: 'insert-image', assetUuid: crypto.randomUUID(), filename: 'demo.png', vertices: [] }
    await expect(journal.commit(journal.revision, [image])).rejects.toThrow('separate photo file')
    await expect(journal.commit(journal.revision, [label], new Uint8Array([1]))).rejects.toThrow('separate photo file')
    lifetime.abort()
    await expect(journal.commit(journal.revision, [label])).rejects.toThrow()
    await expect(openPage({ ...input, overlay: json({ shapes: [{}] }) })).rejects.toThrow('Invalid Mac draft')
    expect(input.ink.length + input.overlay.length).toBe(0)
})

test('Mac photo lock survives movement, mixed erasure, reorder and undo without stranding the next pen', async () => {
    const input = fixture()
    const { next, overlay, authorUuid, marks, local } = scene(2, 2)
    input.ink = next
    input.overlay = Buffer.from(overlay, 'base64')
    const opened = await openPage(input)
    expect(opened.lockNativePhotos).toBe(true)
    const { journal } = opened
    const image = local.blocks.find(b => b.type === 'sceneImageItem')!
    const item = { authorUuid, clock: image.itemId.part2 }
    const ops: LocalOp[] = [
        { type: 'move-image', item, vertices: [20,0,0,0,140,0,1,0,140,90,1,1,20,90,0,1] },
        { type: 'remove-ink', items: [item, { authorUuid, clock: marks[0]!.itemId.part2 }] },
        { type: 'set-ink-index', item, paint: { before: null, rank: 1 } },
        { type: 'move-image', item, vertices: [0,0,0,0,120,0,1,0,120,90,1,1,0,90,0,1] },
    ]
    for (const op of ops) {
        await expect(journal.commit(journal.revision, [op])).rejects.toThrow()
        expect(Buffer.from(input.ink)).toEqual(next)
        expect(Buffer.from(input.overlay).toString('base64')).toBe(overlay)
    }
    const saved = await journal.commit(journal.revision, [{ type: 'paste-ink', source: stroke(23) }])
    expect(saved.overlay.shapes[0]?.state).toBe('live')
    expect([...saved.doc.tree().walk()].filter(([, x]) => x.kind === 'image')).toHaveLength(1)
    expect([...saved.doc.tree().walk()].filter(([, x]) => x.kind === 'line')).toHaveLength(5)
})

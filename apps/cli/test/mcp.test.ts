import { expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { decode } from 'fast-png'
import { colorPagesPdf } from '../../../e2e/pdf-fixture'
import { startCloud } from '../../cloud/src/server'
import { testDatabase } from '../../cloud/test/postgres'
import { init, Library, MemoryStorage } from '../../../device/revisions/client'
import { polylineToPoints } from '../../../packages/rm-ink/src/points'
import { parseTextPage } from '../../../packages/sync-engine/src/page-text'
import { applyOps } from '../../../packages/sync-engine/src/apply-ops'
import { changes, edits } from '../src/ink'
import { render, scene } from '../src/scene'
import { Pen, PenColor, RmDocument } from '../../../packages/rm-format/src/index'
import { RefResolver } from '../../../packages/sync-engine/src/refs'

const runtime = process.env.WEFT_TEST_CLI ? 'node' : process.execPath
const childEnv = { PATH: process.env.PATH! }
const cli = process.env.WEFT_TEST_CLI ?? join(import.meta.dir, '../src/cli.ts')

function stdio(url: string, file: string, account: { key: string }) {
    const env = { ...childEnv, WEFT_RELAY: url, WEFT_API_KEY_FILE: file }
    async function tool(name: string, args: Record<string, unknown>, config: Record<string, string> = env, write = false) {
        const proc = Bun.spawn([runtime, cli, 'tool', ...(write ? ['--write'] : []), name], {
            env: config, stdin: new Blob([JSON.stringify(args)]), stdout: 'pipe',
        })
        const output = await new Response(proc.stdout).json()
        expect(await proc.exited).toBe(0)
        return output
    }
    const clients: Client[] = []
    async function connect(write: boolean, scope?: string) {
        const client = new Client({ name: 'ink-test', version: '1' })
        clients.push(client)
        await client.connect(new StdioClientTransport({
            command: runtime, args: [cli, 'mcp', ...(write ? ['--write'] : [])],
            env: { ...env, ...(scope && { WEFT_DOCUMENT_ID: scope }) },
        }))
        const { tools } = await client.listTools()
        if (write && !scope) {
            const published = await Bun.file(new URL('../../web/static/mcp/tools.json', import.meta.url)).json()
            expect(tools).toEqual(published)
            for (const name of ['create_notebook', 'create_folder']) {
                expect(tools.find(t => t.name === name)?.inputSchema).toMatchObject({
                    allOf: [{ if: { required: ['parent'], properties: { parent: { minLength: 1 } } },
                        then: { required: ['directoryRevision'] } }],
                })
            }
            const shell = Bun.spawn([runtime, cli, 'tool', '--write'], { env: childEnv, stdout: 'pipe' })
            const entries: { name: string }[] = await new Response(shell.stdout).json()
            expect(await shell.exited).toBe(0)
            expect(entries.map(t => t.name).sort()).toEqual(tools.map(t => t.name).filter(name => name !== 'apply_preview').sort())
        }
        const names = tools.map(t => t.name)
        const call = async (name: string, args: Record<string, unknown>, error = false) => {
            const result = await client.callTool({ name, arguments: args })
            const first = result.content[0]
            if (first?.type !== 'text') throw Error('Expected tool metadata')
            if (error) {
                expect(result.isError).toBe(true)
                expect(first.text).not.toContain(account.key)
                expect(first.text).not.toContain('internal server error')
                let text = first.text
                try {
                    const parsed = JSON.parse(text)
                    if (typeof parsed === 'string') text = parsed
                } catch { /* plain text error */ }
                return { error: text }
            }
            if (result.isError) throw Error(first.text)
            const image = result.content[1]
            if (image?.type === 'image') expect(image.mimeType).toBe('image/png')
            return { ...JSON.parse(first.text), ...(image?.type === 'image' && { png: image.data }) }
        }
        return { names, call }
    }
    return { env, tool, clients, connect }
}

test('private canvas cancellation checks the reviewed revision without publishing ink or history', async () => {
    await init({ module_or_path: await Bun.file(new URL('../../../device/target/revisions/weft_revisions_bg.wasm', import.meta.url)).arrayBuffer() })
    await using db = await testDatabase()
    const relay = await startCloud({ db: db.url, port: 0, testLocal: true })
    const url = 'http://127.0.0.1:' + relay.port
    const account = await relay.store.mintApiKey('u', 'mcp')
    const root = mkdtempSync(join(tmpdir(), 'weft-canvas-'))
    const file = join(root, 'key')
    const { env, tool, clients, connect } = stdio(url, file, account)
    const library = await Library.create(url, async () => account.key, new MemoryStorage())
    try {
        const document = await library.createItem('notebook', 'Canvas')
        writeFileSync(file, library.apiKey(account.key), { mode: 0o600 })
        const { call } = await connect(true, document)
        const peer = await connect(false)
        const { items, revision } = await call('list_pages', { document })
        const target = { document, page: items[0].page }
        const address = { ...target, revision }
        const viewport = { x: 0, y: 0, width: 280, height: 180, scale: 1 }
        const page = await peer.call('read_page', target)
        const history = await peer.call('page_history', target)
        const blank = await peer.call('render_ink', { ...target, viewport })
        const layer = page.layers[0].id
        const card = { op: 'add', kind: 'box', layer, id: 'a', at: { x: 10, y: 24 }, w: 180, h: 80, text: 'Draft' }
        const folded = [card, { op: 'rename', target: 'a', text: 'Final' },
            { op: 'place', subject: 'a', at: { x: 30, y: 20 }, color: 'blue' },
            { op: 'resize', target: 'a', w: 200, h: 100 }]
        const cancel = { op: 'remove', targets: [{ created: 'last' }] }
        const plan = { ...address, ops: [...folded, cancel] }
        const receipt = { revision, created: [], moved: {}, shapes: [], removedShapes: [] }
        const usage = async () => (await db.sql`SELECT sum(n)::int AS entries,
            sum(octet_length(evidence)+octet_length(metadata)+octet_length(bodies))::int AS bytes,
            (SELECT count(*)::int FROM pack_writers) AS writers,
            (SELECT count(*)::int FROM pack_objects) AS objects,
            (SELECT coalesce(sum(octet_length(bytes)), 0)::int FROM pack_objects) AS object_bytes FROM pack_runs`)[0]
        const before = await usage()
        const first = await call('preview_ops', { ...plan, viewport })
        const second = await call('preview_ops', { ...plan, viewport })
        expect(first).toMatchObject({ revision, created: 0, moved: 0, shapes: [], removedShapes: [], png: blank.png })
        expect(second.png).toBe(first.png)
        const accept = (previewId: string, stale = false) => call('apply_preview', { ...address, previewId }, stale)
        await accept(first.previewId, true)
        expect(await accept(second.previewId)).toEqual(receipt)
        await accept(second.previewId, true)
        expect(await call('apply_ops', plan)).toEqual(receipt)
        expect((await tool('preview_ops', { ...plan, viewport })).png).toBe(blank.png)
        expect(await tool('apply_ops', plan, env, true)).toEqual(receipt)
        await call('apply_ops', { ...address, ops: [{ ...card, opacity: 0 }, cancel] }, true)
        await call('apply_ops', { ...address, ops: [card, cancel, card] }, true)
        await call('apply_ops', { ...plan, document: crypto.randomUUID() }, true)
        expect(await peer.call('read_page', target)).toEqual(page)
        expect(await peer.call('page_history', target)).toEqual(history)
        const afterCancel = await usage()
        expect(afterCancel).toEqual(before)

        // Split the same work at the publication boundary. The first accepted
        // shape is observable and its deletion must stay in the page history.
        const stale = await call('preview_ops', { ...plan, viewport })
        const add = await call('apply_ops', { ...address, ops: folded })
        expect(add.shapes).toHaveLength(1)
        const [shapeId] = add.shapes
        const visible = await peer.call('read_page', target)
        expect(visible.shapes.items[0].x).toBeCloseTo(30)
        expect(visible.shapes.items).toMatchObject([{ shapeId, y: 20, fields: { text: 'Final', color: 'blue', w: 200, h: 100 } }])
        const afterAdd = await usage()
        expect(afterAdd.entries).toBeGreaterThan(before.entries)
        // The SDK must also check an empty batch against the exact parent
        // after pulling a peer's edit, even if there is nothing to append.
        const { book, tip } = await library.open(document)
        try {
            expect(tip).toBe(add.revision)
            await expect(book.updateInk(revision, target.page, [])).rejects.toMatchObject({ status: 409 })
            expect((await book.updateInk(tip, target.page, [])).revision).toBe(tip)
            expect(await book.pending()).toEqual([])
        } finally { book.close() }
        expect((await accept(stale.previewId, true)).error).toContain('Revision changed')
        for (const operation of ['apply_ops', 'preview_ops'])
            expect((await call(operation, plan, true)).error).toContain('Revision changed')
        expect(await usage()).toEqual(afterAdd)
        const remove = await call('apply_ops', { ...target, revision: add.revision, ops: [{ op: 'remove', targets: [shapeId] }] })
        expect(remove.removedShapes).toEqual([shapeId])
        expect((await peer.call('read_page', target)).shapes.total).toBe(0)
        expect((await peer.call('page_history', target)).items.slice(0, 2)).toEqual([{ id: remove.revision }, { id: add.revision }])
        expect((await peer.call('read_page', { ...target, source: add.revision })).shapes).toEqual(visible.shapes)
        const afterRemove = await usage()
        expect(afterRemove.entries).toBeGreaterThan(afterAdd.entries)
        expect(visible.strokes.items).toHaveLength(visible.strokes.total)
        if (process.env.WEFT_CANVAS_STATS) console.info('canvas publication measurements', { before, afterCancel, afterAdd, afterRemove,
            strokes: visible.strokes.total, samples: visible.strokes.items.reduce((n: number, s: { samples: number }) => n + s.samples, 0) })

        const draw = { type: 'draw', layer, brush: 'fineliner', pressure: 1, thicknessScale: 1, color: 'black',
            strokes: [{ points: [[5, 5], [30, 30]] }, { points: [[5, 10], [50, 50]] }] }
        const mixed = { ...target, revision: remove.revision, ops: [card, cancel, draw,
            { ...card, id: 'b', kind: 'shape', geo: 'cloud', dash: 'draw' }] }
        await call('apply_ops', { ...mixed, ops: [draw, { ...card, layer: 'missing' }, cancel] }, true)
        const preview = await call('preview_ops', { ...mixed, viewport })
        expect(preview.shapes).toHaveLength(1)
        expect(preview.created).toBe(2)
        const independent = await peer.call('preview_ops', { ...mixed, viewport })
        expect(independent.png).toBe(preview.png)
        expect(independent.shapes).toEqual(preview.shapes)
        const result = await call('apply_preview', { ...target, revision: remove.revision, previewId: preview.previewId })
        expect(result.shapes).toEqual(preview.shapes)
        expect(result.created).toHaveLength(2)
        expect((await peer.call('render_ink', { ...target, viewport })).png).toBe(preview.png)
        await call('apply_ops', mixed, true)
        const reviewed = { ...target, revision: result.revision }
        const noChange = await call('preview_ops', { ...plan, ...reviewed, viewport })
        const current = await usage()
        await relay.store.revoke('u', 'apikey', account.id)
        await call('apply_preview', { ...reviewed, previewId: noChange.previewId }, true)
        await call('apply_ops', { ...plan, ...reviewed }, true)
        expect(await usage()).toEqual(current)
    } finally {
        await Promise.all(clients.map(c => c.close()))
        library.close()
        await relay.stop()
        rmSync(root, { recursive: true, force: true })
    }
}, 180000)

test('encrypted native ink and text survive MCP preview, save, history and a fresh SDK open', async () => {
    await init({ module_or_path: await Bun.file(new URL('../../../device/target/revisions/weft_revisions_bg.wasm', import.meta.url)).arrayBuffer() })
    await using db = await testDatabase()
    const relay = await startCloud({ db: db.url, port: 0, testLocal: true })
    const url = 'http://127.0.0.1:' + relay.port
    const account = await relay.store.mintApiKey('u', 'mcp')
    const root = mkdtempSync(join(tmpdir(), 'weft-mcp-'))
    const file = join(root, 'key')
    const { env, tool, clients, connect } = stdio(url, file, account)
    const token = async () => account.key
    const library = await Library.create(url, token, new MemoryStorage())
    try {
        const other = await library.createItem('notebook', 'Private')
        const loaded = await Library.recover(await library.verifiedKeyFile(), url, token, new MemoryStorage())
        const key = loaded.apiKey(account.key)
        const profile = loaded.tabletProfile('che_' + '9'.repeat(64))
        const profileFile = join(root, 'tablet.json')
        writeFileSync(profileFile, JSON.stringify(profile), { mode: 0o600 })
        const setup = Bun.spawnSync([runtime, cli, 'setup', '--host', 'root@127.0.0.1',
            '--profile', profileFile, '--dry-run'], { env: childEnv })
        expect(setup.exitCode).toBe(0)
        const plan = setup.stdout.toString() + setup.stderr.toString()
        expect(plan).toContain('stage cloud config')
        expect(plan).not.toContain(profile.directory.key)
        expect(plan).not.toContain(profile.sync.token)
        loaded.close()
        writeFileSync(file, key + '\n', { mode: 0o600 })
        const libraryTools = ['create_notebook', 'create_folder', 'move_item', 'rename_item', 'set_pinned',
            'move_to_trash', 'list_trash', 'restore_item']
        const pageTools = ['apply_ops', 'apply_preview', 'restore_page', 'replace_text', 'add_page', 'move_page', 'rename_page']
        const reader = await connect(false)
        expect(reader.names).toHaveLength(8)
        expect(reader.names).toContain('preview_ops')
        const writer = await connect(true)
        expect(writer.names).toHaveLength(23)
        for (const name of [...libraryTools, ...pageTools]) {
            expect(reader.names).not.toContain(name)
            expect(writer.names).toContain(name)
        }
        const { document } = await writer.call('create_notebook', { name: 'Sketch' })
        const folder = await library.createItem('folder', 'Archive', '', 'AAAAAAAA-1111-2222-3333-444444444444')
        const child = await library.createItem('folder', 'Child', folder)
        const listing = () => writer.call('list_documents', {})
        const reviewedDirectory = async () => (await listing()).directoryRevision
        const move = (document: string, from: string, parent: string, directoryRevision: string, fail = false) =>
            writer.call('move_item', { document, from, parent, directoryRevision }, fail)
        const stale = { error: 'Item or folder changed. Check list_documents and try again.' }
        const unknown = { error: 'Unknown item. Check list_documents.' }
        expect(await reader.call('list_documents', {})).not.toHaveProperty('directoryRevision')
        const beforeRename = await reviewedDirectory()
        expect(beforeRename).toMatch(/^[a-f0-9]{64}$/)
        await library.updateItem(folder, library.list().find(d => d.document === folder)!.listingRevision, { name: 'Work' })
        expect(await move(document, '', folder, beforeRename, true)).toEqual(stale)
        const beforeMove = await reviewedDirectory()
        expect(await move(document, child, folder, beforeMove, true)).toEqual(stale)
        await writer.call('move_item', { document, parent: folder }, true)
        expect(await move(document, '', folder, beforeMove)).toEqual({ document, parent: folder })
        // If the reply never reaches the caller, a retry must not move it again.
        expect(await move(document, '', folder, beforeMove, true)).toEqual(stale)
        expect(await move(document, '', child, beforeMove, true)).toEqual(stale)
        expect((await writer.call('list_documents', { query: 'Sketch' })).items)
            .toEqual([expect.objectContaining({ document, parent: folder })])
        await move(document, folder, '', await reviewedDirectory())
        expect((await writer.call('list_documents', { query: 'Sketch' })).items)
            .toEqual([expect.objectContaining({ document, parent: '' })])
        const base = await reviewedDirectory()
        expect(await move(document, '', '', base)).toEqual({ document, parent: '' })
        expect(await move(crypto.randomUUID(), '', '', base, true)).toEqual(unknown)
        for (const parent of [crypto.randomUUID(), other])
            expect(await move(document, '', parent, base, true)).toEqual({ error: 'Choose a folder from list_documents.' })
        for (const parent of [folder, child])
            expect(await move(folder, '', parent, base, true)).toEqual({ error: 'Cannot move a folder into itself or a child folder.' })
        expect(await reviewedDirectory()).toBe(base)
        await move(child, folder, '', base)
        expect((await writer.call('list_documents', { query: 'Child' })).items)
            .toEqual([expect.objectContaining({ document: child, parent: '' })])
        await library.refresh()
        await library.trashFolder(child, library.list().find(d => d.document === child)!.listingRevision)
        expect(await move(child, '', folder, await reviewedDirectory(), true)).toEqual(unknown)
        expect(await move(document, '', child, await reviewedDirectory(), true)).toEqual({ error: 'Choose a folder from list_documents.' })
        // Exercise directory writes over stdio and reopen the same encrypted
        // directory through an independent SDK client after restoring each item.
        const makeFolder = (name: string, parent = '', directoryRevision?: string, fail = false) =>
            writer.call('create_folder', { name, parent, directoryRevision }, fail)
        const trash = (document: string, from: string, directoryRevision: string, fail = false) =>
            writer.call('move_to_trash', { document, from, directoryRevision }, fail)
        const restore = (document: string, directoryRevision: string, fail = false) =>
            writer.call('restore_item', { document, directoryRevision }, fail)
        const bin = () => writer.call('list_trash', {})
        expect(await makeFolder('Draft', folder, undefined, true)).toHaveProperty('error')
        expect(await makeFolder('Draft', folder, base, true)).toEqual(stale)
        expect(await makeFolder('Draft', other, await reviewedDirectory(), true))
            .toEqual({ error: 'Choose a folder from list_documents.' })
        const { document: work } = await writer.call('create_folder', { name: 'Projects' })
        const { document: draft } = await makeFolder('Draft', work, await reviewedDirectory())
        const { document: minutes } = await writer.call('create_notebook', {
            name: 'Minutes', parent: draft, directoryRevision: await reviewedDirectory(),
        })
        await library.refresh()
        const item = (id: string) => library.list().find(i => i.document === id)!
        expect(item(draft).metadata.parent).toBe(work)
        expect(item(minutes).metadata.parent).toBe(draft)
        const before = item(minutes).listingRevision
        const twin = await writer.call('create_notebook', { name: 'Minutes' })
        await trash(twin.document, '', await reviewedDirectory())
        const beforeTrash = await reviewedDirectory()
        expect(await trash(minutes, work, beforeTrash, true)).toEqual(stale)
        expect(await trash(minutes, draft, base, true)).toEqual(stale)
        expect(await trash(minutes, draft, beforeTrash)).toEqual({ document: minutes, trashed: true })
        const afterBook = await bin()
        expect(afterBook.items).toContainEqual({ name: 'Minutes', document: minutes, kind: 'notebook', restorable: true, parent: draft })
        expect(afterBook.items).toContainEqual({ name: 'Minutes', document: twin.document, kind: 'notebook', restorable: true, parent: '' })
        await trash(work, '', afterBook.directoryRevision)
        const afterFolder = await bin()
        expect(afterFolder.items).toContainEqual({ name: 'Projects', document: work, kind: 'folder', restorable: true, parent: '' })
        expect(afterFolder.items).not.toContainEqual(expect.objectContaining({ document: minutes }))
        expect((await writer.call('list_documents', { query: 'Minutes' })).total).toBe(0)
        expect(await restore(work, afterBook.directoryRevision, true)).toHaveProperty('error')
        expect(await restore(minutes, afterFolder.directoryRevision, true)).toHaveProperty('error')
        expect(await restore(draft, afterFolder.directoryRevision, true)).toHaveProperty('error')
        expect(await restore(work, afterFolder.directoryRevision)).toEqual({ document: work, parent: '' })
        await library.refresh()
        expect(item(draft).trashed).toBeUndefined()
        expect(item(minutes).trashed).toBe(true)
        expect(await restore(minutes, (await bin()).directoryRevision)).toEqual({ document: minutes, parent: draft })
        await library.refresh()
        expect(item(twin.document).trashed).toBe(true)
        expect(item(minutes).listingRevision).toBe(before)
        expect(item(minutes).trashed).toBeUndefined()
        expect(item(minutes).metadata.parent).toBe(draft)
        expect((await writer.call('list_trash', { limit: 1 })).items).toHaveLength(1)
        expect(writer.names).not.toContain('delete_item')

        const { names, call } = await connect(true, document)
        expect(names).toHaveLength(15)
        for (const name of libraryTools) expect(names).not.toContain(name)
        for (const name of pageTools) expect(names).toContain(name)
        expect(await call('list_documents', {})).not.toHaveProperty('directoryRevision')
        expect((await call('list_documents', {})).items.map((i: { document: string }) => i.document)).toEqual([document])
        await call('list_pages', { document: other }, true)
        const { items, revision } = await call('list_pages', { document })
        const target = { document, page: items[0].page }
        const start = await call('read_page', target)
        const layer = start.layers[0].id
        const first = { x: 20, y: 20, width: 14, pressure: 99, speed: 23, direction: 14 }
        const stroke = { brush: 'fineliner', color: 'blue', thicknessScale: 1.2, startingLength: 0.5,
            points: [first, { x: 80, y: 80, width: 16, speed: 65535, direction: 255, pressure: 0 }] }
        const raw = { type: 'raw', layer, strokes: [stroke] }
        const draw = { ...target, revision, ops: [raw] }
        const viewport = { x: 0, y: 0, width: 120, height: 120, scale: 1 }
        await reader.call('render_ink', { ...draw, viewport }, true)
        await reader.call('preview_ops', { ...target, ops: [raw], viewport }, true)
        const preview = await reader.call('preview_ops', { ...draw, viewport })
        expect(decode(Buffer.from(preview.png, 'base64')).data.some(n => n === 0)).toBe(true)
        expect((await call('read_page', target)).revision).toBe(revision)
        await call('apply_ops', { ...draw, ops: [{ ...raw, layer: 'missing' }] }, true)
        await call('apply_ops', { ...draw, ops: [{ ...raw, strokes: [stroke, { ...stroke, points: [first, { ...first, width: -1 }] }] }] }, true)
        const saved = await call('apply_ops', draw)
        expect(saved.revision).not.toBe(revision)
        await call('apply_ops', draw, true)
        await reader.call('preview_ops', { ...draw, viewport }, true)
        expect((await call('render_ink', { ...target, viewport })).png).toBe(preview.png)
        const { strokes, geometry } = await call('read_page', target)
        expect(geometry.bounds).toMatchObject({ left: -936, right: 936 })
        const full = await call('render_ink', target)
        expect(full.viewport).toEqual(geometry.defaultViewport)
        expect(full.bounds).toEqual(geometry.bounds)
        expect(strokes.total).toBe(1)
        const ids = [strokes.items[0].id]
        expect(saved.created).toEqual(ids)
        expect(saved.moved).toEqual({})
        await call('apply_ops', { ...target, revision: saved.revision,
            ops: [{ type: 'erase', ids: [...ids, ...ids] }] }, true)
        const detail = await call('read_page', { ...target, strokeId: ids[0], limit: 1 })
        expect(detail.items[0]).toEqual(stroke.points[0])
        expect(detail.next).toBe(1)
        const rest = await call('read_page', { ...target, strokeId: ids[0], revision: detail.revision, offset: detail.next })
        expect([...detail.items, ...rest.items]).toEqual(stroke.points)
        const { brush, color, thicknessScale, startingLength } = detail.stroke
        const copy = { brush, color, thicknessScale, startingLength, points: [...detail.items, ...rest.items] }
        expect(copy).toEqual(stroke)
        await reader.call('preview_ops', { ...target, revision: detail.revision, ops: [{ ...raw, strokes: [copy] }] })
        const text = await call('replace_text', { ...target, revision: saved.revision, text: 'Robot studies' })
        const fresh = await Library.fromApiKey(key, url, new MemoryStorage())
        const { book, tip } = await fresh.open(document)
        try {
            expect(tip).toBe(text.revision)
            // The same scoped MCP process drew the ink and set the text.
            // A new reader should see its two saves under a single writer.
            const have = JSON.parse(book.main.log.have()) as { ranges: number[][] }[]
            expect(have.map(row => row.ranges)).toContainEqual([[1, 2]])
            expect(await book.text(tip, target.page)).toBe('Robot studies')
            const data = await book.page(tip, target.page)
            const line = [...data.doc.tree().walk()].find(([, item]) => item.kind === 'line')?.[1]
            if (line?.kind !== 'line') throw Error('Missing native ink')
            expect(line.tool).toBe(Pen.FINELINER_2)
            expect(line.color).toBe(PenColor.BLUE)
            expect(line.points[0]).toEqual(first)
            // The script API must reject an obsolete parent even if the
            // requested text already matches the current draft.
            await expect(book.updateText(saved.revision, target.page, 'Robot studies', 'exact'))
                .rejects.toMatchObject({ status: 409 })
            await expect(book.updateInk(saved.revision, target.page, [
                { type: 'create-layer', label: 'Rejected' },
            ])).rejects.toMatchObject({ status: 409 })
            expect(await book.pending()).toEqual([])
        } finally { book.close(); fresh.close() }
        const edit = (revision: string, operation: unknown, error = false) =>
            call('apply_ops', { ...target, revision, ops: [operation] }, error)
        const moved = await edit(text.revision, { type: 'move', ids, dx: 2, dy: -3 })
        const after = (await call('read_page', target)).strokes.items[0]
        expect(after.bounds.left).toBe(22)
        expect(moved.moved).toEqual({ [ids[0]]: after.id })
        const hide = { type: 'visibility', layer, visible: false }
        for (const ops of [[hide, raw], [raw, hide], [hide, { type: 'erase', ids: [after.id] }]]) {
            await call('apply_ops', { ...target, revision: moved.revision, ops }, true)
        }
        const hidden = await edit(moved.revision, { type: 'visibility', layer, visible: false })
        await edit(hidden.revision, raw, true)
        const shown = await edit(hidden.revision, { type: 'visibility', layer, visible: true })
        const erased = await edit(shown.revision, { type: 'erase', ids: [after.id] })
        const blank = await call('read_page', target)
        expect(blank.strokes.total).toBe(0)

        // The new layer and the pressure-sensitive curve must commit together.
        const add = { type: 'add_layer', name: 'Detail' }
        const curve = {
            start: [20, 80], cubics: [[[20, 20], [100, 20], [100, 80]]],
            pressureProfile: [[0, 0.2], [0.5, 1], [1, 0.4]],
            tiltXProfile: [[0, 0], [0.5, 1], [1, 0]],
        }
        const pencil = { type: 'draw', layer: '$new', brush: 'pencil', color: 'red', thicknessScale: 2, tiltY: 0, strokes: [curve] }
        const sketch = { ...target, revision: erased.revision, ops: [add, pencil] }
        const crop = { ...sketch, viewport }
        const proposed = await reader.call('preview_ops', crop)
        expect((await tool('preview_ops', crop)).png).toBe(proposed.png)
        expect(proposed.complete).toBe(false)
        expect(proposed.warnings).toContain('Native typed text omitted.')
        expect(decode(Buffer.from(proposed.png, 'base64')).data.some(n => n < 255)).toBe(true)
        await call('apply_ops', { ...sketch, unexpected: true }, true)
        await call('apply_ops', { ...sketch, ops: [add, { ...pencil, strokes: [{ ...curve, tilt: 5 }] }] }, true)
        await call('apply_ops', { ...sketch, ops: [...sketch.ops, { ...raw, layer: 'missing' }] }, true)
        const long = { ...pencil, strokes: [{ points: [[0, 0], [100000, 0]] }] }
        await call('apply_ops', { ...sketch, ops: [add, pencil, long] }, true)
        expect(await reader.call('read_page', target)).toEqual(blank)

        expect(proposed.previewId).toBeUndefined()
        const previous = await call('preview_ops', crop)
        const current = await call('preview_ops', crop)
        expect(current.png).toEqual(proposed.png)
        const accept = { ...target, revision: erased.revision, previewId: current.previewId }
        await writer.call('apply_preview', accept, true)
        await call('apply_preview', { ...accept, previewId: previous.previewId }, true)
        await call('apply_preview', { ...accept, page: crypto.randomUUID() }, true)
        const added = await call('apply_preview', accept)
        await call('apply_preview', accept, true)
        expect(added.created).toHaveLength(1)
        const pageView = await reader.call('read_page', target)
        expect(pageView.layers).toHaveLength(2)
        const detailLayer = pageView.layers.find((l: { name: string }) => l.name === 'Detail')
        expect(pageView.strokes.items).toEqual([expect.objectContaining({
            id: added.created[0], layer: detailLayer.id, brush: 'pencil', color: 'red', editable: true,
        })])
        const samples = await reader.call('read_page', { ...target, strokeId: added.created[0], limit: 200 })
        expect(samples.items[0]).toMatchObject({ x: 20, y: 80, pressure: 51, width: 18 })
        const middle = samples.items.find((p: {x: number}) => p.x === 60)
        expect(middle.y).toBe(35)
        expect(middle.pressure).toBeGreaterThan(180)
        expect(middle.pressure).toBeLessThan(255)
        expect(middle.width).toBeGreaterThan(140)
        expect(samples.items.at(-1)).toMatchObject({ x: 100, y: 80, direction: 62 })
        expect((await reader.call('render_ink', { ...target, viewport })).png).toBe(proposed.png)
        const history = await call('page_history', target)
        expect(history.items.slice(0, 2)).toEqual([{ id: added.revision }, { id: erased.revision }])
        expect(history.items).toContainEqual({ id: text.revision })
        await call('page_history', { ...target, revision: erased.revision, offset: 1 }, true)
        expect((await call('page_history', { ...target, revision: history.revision, offset: 1, limit: 1 })).items)
            .toEqual([{ id: erased.revision }])
        const historical = { ...target, revision: history.revision, source: text.revision }
        const previousPage = await reader.call('read_page', historical)
        expect(previousPage.revision).toBe(text.revision)
        expect(previousPage.strokes.total).toBe(1)
        expect((await tool('read_text', historical)).text).toBe('Robot studies')
        expect((await reader.call('render_ink', { ...historical, viewport: { x: 0, y: 0, width: 120, height: 120, scale: 1 } })).png).toBe(preview.png)
        await reader.call('read_page', { ...historical, source: history.revision }, true)
        await reader.call('read_text', { ...historical, revision: text.revision }, true)
        await reader.call('render_ink', { ...historical, source: 'a'.repeat(64) }, true)
        expect((await call('read_page', target)).revision).toBe(history.revision)
        await call('restore_page', { ...target, revision: added.revision, source: added.revision }, true)
        await call('restore_page', { ...target, revision: added.revision, source: text.revision })
        const restored = await call('read_page', target)
        expect(restored.layers).toHaveLength(1)
        expect(restored.strokes.total).toBe(1)
        expect(restored.strokes.items[0].brush).toBe('fineliner')
        expect((await tool('read_text', target)).text).toBe('Robot studies')
        // Older editor records have no opacity, coordinateSpace or per-field versions.
        await library.refresh()
        const legacy = await library.open(other)
        const page = (await legacy.book.pages(legacy.tip))[0]!
        try {
            await legacy.book.saveOps(legacy.tip, page, [{
                type: 'upsert-shape', shape: { shapeId: 'label', kind: 'text', props: { text: 'I' },
                    x: 10, y: 20, rotation: 0, renderRevision: 'I', version: { ts: 1, actor: 'a' } },
                parts: [{ partKey: 'glyph:0', strokes: [{ color: 'black',
                    points: polylineToPoints([{ x: 10, y: 20 }, { x: 10, y: 40 }], { width: 40 }) }] }],
            }])
            expect(await legacy.book.syncEditor()).toEqual([])
        } finally { legacy.book.close() }
        const old = { document: other, page }
        const prior = await writer.call('read_page', old)
        const projected = prior.strokes.items[0]
        expect(projected.editable).toBe(false)
        expect(projected.shapeId).toBe('label')
        expect(prior.shapes.items[0].strokeIds).toEqual([projected.id])
        await writer.call('apply_ops', { ...old, revision: prior.revision,
            ops: [{ type: 'erase', ids: [projected.id] }] }, true)
        const brushes = ['fineliner', 'ballpoint', 'pencil', 'mechanicalPencil', 'marker',
            'highlighter', 'shader', 'paintbrush', 'calligraphy']
        await reader.call('get_brushes', { unexpected: true }, true)
        const guide = await reader.call('get_brushes', {})
        expect(guide).toEqual(await Bun.file(new URL('../../web/static/mcp/brushes.json', import.meta.url)).json())
        expect(guide.brushes.map((b: { brush: string }) => b.brush).sort()).toEqual([...brushes].sort())
        expect(await tool('get_brushes', {}, childEnv)).toEqual(guide)
        const batch = { ...old, revision: prior.revision, ops: brushes.map((brush, i) => ({
            type: 'draw', layer: prior.layers[0].id, brush, pressure: 0.75, thicknessScale: 2,
            color: brush === 'highlighter' ? 'yellow' : 'black',
            ...(['marker', 'paintbrush', 'calligraphy', 'pencil'].includes(brush) && { tiltX: 0.6, tiltY: 0 }),
            ...(brush === 'paintbrush' && { zoom: 1 }),
            ...(brush === 'calligraphy' && { rightHandMode: true, rotationDegrees: 0 }),
            strokes: [{ points: [[20 + i * 4, 20], [80 + i * 4, 80]] }],
        })) }
        const proof = await reader.call('preview_ops', { ...batch, viewport })
        expect(proof.omitted).toBe(0)
        await call('apply_ops', batch, true)
        const receipt = await writer.call('apply_ops', batch)
        const result = await reader.call('read_page', old)
        expect(result.shapes).toEqual(prior.shapes)
        expect(result.strokes.items).toContainEqual(projected)
        const marks = result.strokes.items.filter((s: { editable: boolean }) => s.editable)
        expect(marks.map((s: { id: string }) => s.id).sort()).toEqual(receipt.created.sort())
        expect(marks.map((s: { brush: string }) => s.brush).sort()).toEqual(brushes.sort())
        expect((await reader.call('render_ink', { ...old, viewport })).png).toBe(proof.png)
        // Mix a tldraw object and tablet samples, then reopen on an independent reader.
        const object = { type: 'create_shape', kind: 'geo', layer, x: 10, y: 8, w: 100, h: 85, text: 'A' }
        const drawing = { ...target, revision: restored.revision }
        const outlined = { ...drawing, viewport, ops: [{ ...object, geo: 'cloud', dash: 'draw' }] }
        const standalone = await tool('preview_ops', outlined)
        const again = await reader.call('preview_ops', outlined)
        expect(again.shapes).toEqual(standalone.shapes)
        expect(again.png).toEqual(standalone.png)
        const mixed = await call('preview_ops', { ...drawing, viewport, ops: [object, { type: 'draw', layer,
            brush: 'pencil', color: 'black', thicknessScale: 2, tiltX: 0, tiltY: 0, strokes: [{ points: [{ x: 10, y: 10, pressure: 0.1 }, { x: 88, y: 18, pressure: 1 }] }] }] })
        const created = await call('apply_preview', { ...drawing, previewId: mixed.previewId })
        expect(created.shapes).toEqual(mixed.shapes)
        expect((await reader.call('render_ink', { ...target, viewport })).png).toEqual(mixed.png)
        const shapeId = created.shapes[0]
        const record = (await reader.call('read_page', target)).shapes.items[0]
        expect(record).toMatchObject({ editable: true, shapeId, fields: { text: 'A' } })
        const mod = { type: 'update_shape', shapeId, text: 'B', color: 'red' }
        await call('apply_ops', { ...drawing, ops: [mod] }, true)
        const updated = await call('apply_ops', { ...target, revision: created.revision, ops: [mod] })
        expect((await reader.call('read_page', target)).shapes.items[0].fields.text).toBe('B')
        const deleted = await call('apply_ops', { ...target, revision: updated.revision, ops: [{ type: 'delete_shape', shapeId }] })
        expect((await reader.call('read_page', target)).shapes.total).toBe(0)

        expect(reader.names).not.toContain('preview_handwriting')
        expect((await reader.call('read_page', target)).revision).toBe(deleted.revision)
        const highlight = { ...stroke, brush: 'highlighter', color: 'custom', argb: 0xffaaff00,
            points: [{ ...first, x: 20.125, width: 120 }, { ...first, x: 75, width: 120 }] }
        const custom = { ...target, revision: deleted.revision, ops: [{ ...raw, strokes: [highlight] }] }
        const colored = await call('preview_ops', { ...custom, viewport })
        const pasted = await call('apply_preview', { ...target, revision: deleted.revision, previewId: colored.previewId })
        expect((await reader.call('render_ink', { ...target, viewport })).png).toEqual(colored.png)
        const shifted = await edit(pasted.revision, { type: 'move', ids: pasted.created, dx: 1, dy: 0 })
        const shiftedId = shifted.moved[pasted.created[0]]
        const mark = await reader.call('read_page', { ...target, strokeId: shiftedId })
        expect(mark.stroke).toMatchObject({ color: 'custom', argb: highlight.argb, editable: true })
        expect(mark.items[0]).toEqual({ ...highlight.points[0], x: 21.125 })
        const cleared = await edit(shifted.revision, { type: 'erase', ids: [shiftedId] })
        const diagram = { ...target, revision: cleared.revision, ops: [
            { op: 'add', kind: 'box', layer, id: 'a', at: { x: 0, y: 100 }, w: 200, h: 110, text: 'Hi' },
            { op: 'duplicate', subject: 'a', id: 'b', at: { x: 220, y: 100 }, text: 'Yo' },
            { op: 'restyle', targets: ['a', 'b'], color: 'blue' },
        ] }
        const diagramPreview = await reader.call('preview_ops', { ...diagram, viewport })
        expect(diagramPreview.shapes).toHaveLength(2)
        await call('apply_ops', { ...diagram, ops: [...diagram.ops, { op: 'remove', targets: ['missing'] }] }, true)
        expect((await reader.call('read_page', target)).revision).toBe(cleared.revision)
        const diagramSaved = await call('apply_ops', diagram)
        const objects = (await reader.call('read_page', target)).shapes.items
        expect(objects).toHaveLength(2)
        for (const [i, text] of ['Hi', 'Yo'].entries()) {
            expect(objects[i]).toMatchObject({ editable: true, shapeId: diagramSaved.shapes[i], fields: { text, color: 'blue' } })
        }
        // Concurrent script approvals for one parent must not be merged
        // or picked up by a later editor retry.
        const clients = await Promise.all([0, 1].map(async () => {
            const client = await Library.fromApiKey(key, url, new MemoryStorage())
            return { client, ...await client.open(document) }
        }))
        try {
            const results = await Promise.allSettled(clients.map(({ book, tip }, i) =>
                book.updateText(tip, target.page, 'Draft ' + i, 'exact')))
            expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
            expect(results.find(r => r.status === 'rejected')?.reason).toMatchObject({ status: 409 })
            const winner = results.findIndex(r => r.status === 'fulfilled')
            for (const { book, library: scope } of clients) {
                expect(await book.pending()).toEqual([])
                await book.pull()
                expect(await book.text(book.head(scope)!, target.page)).toBe('Draft ' + winner)
            }
        } finally {
            for (const { book, client } of clients) { book.close(); client.close() }
        }
        const rename = (document: string, name: string, directoryRevision: string, fail = false) =>
            writer.call('rename_item', { document, name, directoryRevision }, fail)
        const priorDirectory = await reviewedDirectory()
        expect(await rename(document, '\u0085Sketchbook', priorDirectory)).toEqual({ document, name: 'Sketchbook' })
        await rename(document, 'Stale name', priorDirectory, true)
        await writer.call('set_pinned', { document, pinned: true, directoryRevision: priorDirectory }, true)
        await writer.call('set_pinned', { document, pinned: true, directoryRevision: await reviewedDirectory() })
        expect((await reader.call('list_documents', { query: 'Sketchbook' })).items)
            .toEqual([expect.objectContaining({ document, pinned: true })])
        await writer.call('set_pinned', { document, pinned: false, directoryRevision: await reviewedDirectory() })
        await rename(folder, 'Reference', await reviewedDirectory())
        expect((await listing()).items).toContainEqual(expect.objectContaining({ document: folder, name: 'Reference' }))
        expect((await listing()).items).toContainEqual(expect.objectContaining({ document, pinned: false }))
        await rename(child, 'Hidden', await reviewedDirectory(), true)
        await rename(document, ' ', await reviewedDirectory(), true)

        const initial = await call('list_pages', { document })
        const append = { document, revision: initial.revision }
        await call('add_page', { ...append, document: other }, true)
        await call('add_page', { ...append, after: crypto.randomUUID() }, true)
        const last = await call('add_page', append)
        await call('add_page', append, true)
        const inserted = await call('add_page', { document, revision: last.revision, after: target.page })
        const selected = { document, ...inserted }
        await call('rename_page', { ...selected, name: ' ' }, true)
        await call('rename_page', { ...selected, name: 'a'.repeat(257) }, true)
        const named = await tool('rename_page', { ...selected, name: 'Notes' }, env, true)
        expect((await tool('list_pages', { document })).items.map((v: { page: string }) => v.page))
            .toEqual([target.page, inserted.page, last.page])
        await call('move_page', { ...selected, after: null }, true)
        await call('move_page', { ...named, document, after: inserted.page }, true)
        const firstPage = await call('move_page', { ...named, document, after: null })
        expect((await call('move_page', { ...firstPage, document, after: null })).revision).toBe(firstPage.revision)
        await call('rename_page', { ...selected, name: 'Stale' }, true)
        expect((await reader.call('list_pages', { document })).items[0]).toEqual({ page: inserted.page, name: 'Notes' })
        expect((await reader.call('read_page', { document, page: inserted.page })).strokes.total).toBe(0)
        const revised = await call('replace_text', { document, ...firstPage, text: 'New page' })
        await call('move_page', { document, revision: revised.revision, page: inserted.page, after: last.page })
        for (const name of ['read_page', 'render_ink', 'read_text']) {
            expect((await call(name, { ...target, source: revised.revision }, true)).error)
                .toBe('Choose an earlier version of this page from page_history.')
        }
        expect((await tool('list_pages', { document })).items.map((v: { page: string }) => v.page))
            .toEqual([target.page, last.page, inserted.page])
        expect((await tool('read_text', { document, page: inserted.page })).text).toBe('New page')
        expect((await tool('read_text', target)).text).toMatch(/^Draft /)
        await library.refresh()
        const pdf = crypto.randomUUID()
        await library.importPdf('Reference', '', pdf, new Blob([Uint8Array.from(colorPagesPdf(['1 0 0', '0 0 1']))]), 2)
        const beforePdf = await writer.call('list_pages', { document: pdf })
        const pdfInput = { document: pdf, revision: beforePdf.revision, after: beforePdf.items[1].page }
        for (const [action, args] of [
            ['add_page', pdfInput], ['move_page', { ...pdfInput, page: beforePdf.items[0].page }],
        ] as const) {
            expect((await writer.call(action, args, true)).error).toBe('Only notebooks support adding or moving pages.')
        }
        expect(await writer.call('list_pages', { document: pdf })).toEqual(beforePdf)
        await relay.store.revoke('u', 'apikey', account.id)
        await call('list_documents', {}, true)
    } finally {
        await Promise.all(clients.map(c => c.close()))
        library.close()
        await relay.stop()
        rmSync(root, { recursive: true, force: true })
    }
}, 90000)

test('native pages saved before MCP keep existing ink and omit nested marks from editing', async () => {
    async function read(name: string) {
        const bytes = await Bun.file(join(import.meta.dir, '../../../fixtures', name)).bytes()
        return { doc: parseTextPage(bytes, true), overlay: { shapes: [] }, template: undefined, source: undefined }
    }
    const page = await read('ferrari-bridge-real-page.rm')
    const original = scene(page)
    expect(original.strokes).toHaveLength(7)
    const ops = edits(original, [{ type: 'raw', layer: original.layers[0]!.id, strokes: [
        { brush: 'ballpoint', color: 'black', thicknessScale: 2, startingLength: 0, points: [
            { x: 0, y: 10, pressure: 128, direction: 32, width: 12, speed: 0 },
            { x: 30, y: 40, pressure: 128, direction: 32, width: 12, speed: 170 },
        ] },
    ] }])
    applyOps(page.doc, page.overlay, ops, { authorUuid: crypto.randomUUID() })
    const saved = scene({ ...page, doc: parseTextPage(page.doc.serialize(), true) })
    expect(saved.strokes).toHaveLength(8)
    for (const stroke of original.strokes) expect(saved.strokes).toContainEqual(stroke)
    const copy = await read('ferrari-bridge-real-page.rm')
    const imported = original.strokes.find(s => s.ref?.clock === 36)!
    const move = edits(scene(copy), [{ type: 'move', ids: [imported.id], dx: 1, dy: 0 }])
    const applied = applyOps(copy.doc, copy.overlay, move, { authorUuid: crypto.randomUUID() })
    const { moved } = changes(copy.doc, move, applied)
    const translated = scene(copy).strokes.find(s => s.id === moved[imported.id])!
    expect(translated.line.points).toEqual(imported.line.points.map(p => ({ ...p, x: Math.fround(p.x + 1) })))
    const crop = { x: -556.9003295898438, y: 2170.043701171875, width: 512, height: 512, scale: 2 }
    expect(render(copy, crop).png).toBe(render({ ...copy, doc: parseTextPage(copy.doc.serialize(), true) }, crop).png)
    const old = page.doc.findLineItem(new RefResolver(page.doc).toId(original.strokes[0]!.ref!)!)
    if (old?.type !== 'sceneLineItem' || !old.line) throw Error('Missing native fixture line')
    old.version = { min: 1, current: 1 }
    Object.assign(old.line.points[0]!, { width: 4.5, pressure: 127.5, speed: 1.5, direction: -63.75 })
    const legacy = scene({ ...page, doc: parseTextPage(page.doc.serialize(), true) })
    const ids = [original.strokes[0]!.id]
    expect(legacy.strokes.find(s => s.id === ids[0])?.editable).toBe(false)
    expect(() => edits(legacy, [{ type: 'move', ids, dx: 5, dy: 0 }])).toThrow()
    expect(() => edits(original, [{ type: 'move', ids, dx: 0, dy: 0 }])).toThrow()
    expect(() => edits(original, [{ type: 'add_layer', name: '\ud800' }])).toThrow()
    const nested = await read('mako-p1.rm')
    const view = scene(nested)
    expect(view.strokes).toHaveLength(0)
    expect(render(nested, { x: 0, y: 0, width: 64, height: 64, scale: 1 }).omitted).toBe(720)
})

test('offline CLI rejects unexpected fields for an empty tool schema', () => {
    const child = Bun.spawnSync([runtime, cli, 'tool', 'get_brushes'], {
        env: childEnv, stdin: Buffer.from(JSON.stringify({ unexpected: true })),
    })
    expect(child.exitCode).toBe(1)
    expect(child.stdout.length).toBe(0)
})

test('MCP rejects invalid scope, shared key files and stdin keys before serving', () => {
    const dir = mkdtempSync(join(tmpdir(), 'weft-config-'))
    try {
        const file = join(dir, 'key')
        writeFileSync(file, 'never-print-this')
        chmodSync(file, 0o644)
        function reject(config: Record<string, string>, message: string) {
            const child = Bun.spawnSync([runtime, cli, 'mcp'], {
                env: { ...childEnv, WEFT_RELAY: 'http://127.0.0.1', WEFT_API_KEY_FILE: file, ...config }, stdin: 'ignore',
            })
            expect(child.exitCode).toBe(1)
            expect(child.stdout.length).toBe(0)
            expect(child.stderr.toString()).toContain(message)
            expect(child.stderr.toString()).not.toContain('never-print-this')
        }
        reject({ WEFT_DOCUMENT_ID: '' }, 'Invalid WEFT_DOCUMENT_ID')
        reject({ WEFT_API_KEY_FILE: '-' }, 'private WEFT_API_KEY_FILE')
        reject({}, 'private API key file')
    } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('shader previews retain coverage and opaque alpha on fractional crops', () => {
    const page = { doc: RmDocument.empty(crypto.randomUUID()), overlay: { shapes: [] }, template: undefined, source: undefined }
    const view = scene(page)
    const ops = edits(view, [{ type: 'raw', layer: view.layers[0]!.id, strokes: [
        { brush: 'shader', color: 'black', thicknessScale: 1, startingLength: 0, points: [
            { x: 20, y: 20, width: 48, pressure: 128, direction: 32, speed: 0 },
            { x: 80, y: 80, width: 48, pressure: 128, direction: 32, speed: 339 },
        ] },
    ] }])
    applyOps(page.doc, page.overlay, ops, { authorUuid: crypto.randomUUID() })
    for (const [x, y] of [[0.15, 0.2], [-0.5, 0]] as const) {
        const { png } = render(page, { x, y, width: 100, height: 100, scale: 1 })
        const { data } = decode(Buffer.from(png, 'base64'))
        expect(data.some(n => n < 255)).toBe(true)
        expect(data.every((n, i) => i % 4 !== 3 || n === 255)).toBe(true)
    }
})

test('batch limits include repeated vertices, separate draw calls and expanded points', () => {
    const doc = RmDocument.empty(crypto.randomUUID())
    const view = scene({ doc, overlay: { shapes: [] }, template: undefined, source: undefined })
    const layer = view.layers[0]!.id
    const stroke = { points: [[0, 0], [1, 1]] } as const
    const draw = { type: 'draw', layer, brush: 'fineliner', color: 'black', thicknessScale: 2, pressure: 1, strokes: [stroke] } as const
    const repeated = { ...draw, strokes: [{ points: [...Array(4095).fill([0, 0]), [1, 1]] }] }
    const expanded = { ...draw, strokes: [{ points: [[0, 0], [16000, 0]] }] } as const
    expect(() => edits(view, Array(5).fill(repeated))).toThrow('samples')
    expect(() => edits(view, Array(5).fill(expanded))).toThrow('samples')
    expect(() => edits(view, [draw, { ...draw, strokes: Array(128).fill(stroke) }])).toThrow('128')
})

test('the overview fits wide marks, and duplicate author slots make ink read-only', () => {
    const authorUuid = crypto.randomUUID()
    const doc = RmDocument.empty(authorUuid)
    const page = { doc, overlay: { shapes: [] }, template: undefined, source: undefined }
    const layer = scene(page).layers[0]!.id
    const draw = { type: 'draw', layer, brush: 'highlighter', color: 'yellow', pressure: 1, thicknessScale: 3,
        strokes: [{ points: [[0, 0], [0, 100]] }] } as const
    applyOps(doc, page.overlay, edits(scene(page), [draw]), { authorUuid })
    const { bounds, complete } = render(page)
    expect(complete).toBe(true)
    expect(bounds.left).toBeLessThan(-50)
    expect(bounds.top).toBeLessThan(-50)
    const second = doc.createLayer('Hidden', { authorUuid })
    const first = doc.blocks.find(b => b.type === 'sceneLineItem')!
    const other = doc.appendLine(first.line!, { authorUuid, parentId: second })
    doc.setLayerVisible(second, false, { authorUuid })
    const before = other.itemId
    other.itemId = first.itemId
    const ambiguous = scene({ ...page, doc: parseTextPage(doc.serialize(), true) })
    expect(ambiguous.strokes).toHaveLength(2)
    expect(ambiguous.strokes.every(s => !s.editable)).toBe(true)
    expect(() => edits(ambiguous, [{ type: 'erase', ids: [ambiguous.strokes[0]!.id] }])).toThrow('duplicate')
    other.itemId = before
    const authors = doc.blocks.find(b => b.type === 'authorIds')!
    authors.authors.set(2, authorUuid)
    const view = scene({ ...page, doc: parseTextPage(doc.serialize(), true) })
    expect(view.strokes[0]!.editable).toBe(false)
    expect(view.layers[0]!.editable).toBe(false)
    expect(() => edits(view, [{ type: 'erase', ids: [view.strokes[0]!.id] }, draw])).toThrow('duplicate author')
})

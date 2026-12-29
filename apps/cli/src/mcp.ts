import { readFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { Cause, Effect, Exit, Layer, Schema as S, type SchemaAST } from 'effect'
import { McpProtocol, McpServer, Tool, Toolkit } from 'effect/ai'
import * as NodeStdio from '@effect/platform-node/NodeStdio'
import { applyOps } from '../../../packages/sync-engine/src/apply-ops'
import { brushGuide, InputError } from './planner'
import { changes, edits, name, ops } from './ink'
import { describeStroke, render, scene, viewport } from './scene'
import { version } from '../package.json'
import { apiAccess, init, ScriptSession, type Library, type Notebook } from '../../../device/revisions/client'
import { readSecret } from '../../../device/revisions/examples/key-file'
import { MAX_TEXT_UNITS, PageTextError, parseTextPage } from '../../../packages/sync-engine/src/page-text'

const uuid = S.String.check(S.isPattern(/^[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$/u))
const revision = S.String.check(S.isPattern(/^[a-f0-9]{64}$/u))
const folderParent = S.Union([uuid, S.Literal('')])
const page = { document: uuid, page: uuid }
const change = { ...page, revision }
const read = { ...page, revision: S.optionalKey(revision) }
const inspect = { ...read, source: S.optionalKey(revision).annotate({
    description: 'Earlier ID from page_history for this page. Omit for the current version.',
}) }
const afterPage = S.Union([uuid, S.Null])
const pagination = {
    offset: S.optionalKey(S.Int.check(S.isGreaterThanOrEqualTo(0))),
    limit: S.optionalKey(S.Int.check(S.isBetween({ minimum: 1, maximum: 200 }))),
}
function batch<T>(items: T[], { offset = 0, limit = 50 }: { offset?: number | undefined; limit?: number | undefined }) {
    return { items: items.slice(offset, offset + limit), total: items.length,
        next: offset + limit < items.length ? offset + limit : null }
}

type Result = { [key: string]: unknown; png?: string }

function defineTool<P extends S.Codec<unknown>>(name: string, description: string,
    parameters: P, mutation: boolean, handle: (input: P['Type'], signal: AbortSignal) => Promise<Result>) {
    const tool = Tool.make(name, {
        description, parameters, success: S.Record(S.String, S.Unknown), failure: S.String,
    }).annotate(Tool.Strict, true).annotate(Tool.Readonly, !mutation)
    const call = (input: typeof parameters.Type) => Effect.tryPromise({
        try: async signal => {
            const result = await handle(input, AbortSignal.any([signal, AbortSignal.timeout(60000)]))
            // Optional fields in SDK results may be undefined. Use the same
            // JSON representation for CLI output and Effect's result codec.
            return JSON.parse(JSON.stringify(result)) as Result
        },
        catch: failure,
    })
    return { tool, call, cli: (input: unknown) => S.decodeUnknownEffect(parameters)(input, { onExcessProperty: 'error' })
        .pipe(Effect.mapError(error => error.message), Effect.flatMap(call)) }
}

function registry(write: boolean, persistent: boolean, scope: string | undefined, access?: ReturnType<typeof apiAccess>) {
    // One process represents one client. Reopen permissions on every call
    // while retaining that client's encrypted writer and native counters.
    const session = new ScriptSession()
    const tools: ReturnType<typeof defineTool<S.Codec<unknown>>>[] = []
    tools.push(defineTool('get_brushes', 'Native pen inputs, supported controls, colors and limits. Consult before drawing.',
        Tool.EmptyParams, false, async () => brushGuide))
    function add<F extends Record<string, S.Codec<unknown>>>(name: string, description: string, fields: F,
        handle: (lib: Library, input: S.Struct<F>['Type']) => Promise<Result>, mutation = false,
        check?: SchemaAST.Filter<S.Struct<F>['Type']>) {
        if (mutation && !write) return
        const schema = S.Struct(fields)
        tools.push(defineTool(name, description, check ? schema.check(check) : schema, mutation, async (input, signal) => {
            if (!access) throw new InputError('Missing API key.')
            const document = input && typeof input === 'object' && 'document' in input && typeof input.document === 'string'
                ? input.document : name === 'create_notebook' || name === 'create_folder' || name === 'move_items' ? 'new' : ''
            return session.useLibrary(document, access, signal, lib => handle(lib, input))
        }))
    }

    const remember = write && persistent
    type Plan = { document: string; page: string; revision: string; ops: typeof ops.Type }
    type Compiled = Omit<Plan, 'ops'> & { batch: ReturnType<typeof edits> }
    let preview: (Compiled & { previewId: string }) | undefined
    const visible = (lib: Library) => lib.list(true).filter(d => scope === undefined || d.document === scope)
    async function open(lib: Library, input: { document: string; page?: string; revision?: string | undefined },
        use: (book: Notebook, tip: string, order: string[]) => Promise<Result>, kind?: 'notebook') {
        const doc = visible(lib).find(d => d.document === input.document)
        if (!doc || doc.kind === 'folder' || doc.availability) throw new InputError('Choose a synced notebook or PDF from list_documents.')
        if (kind && doc.kind !== kind) throw new InputError('Only notebooks support adding or moving pages.')
        const { book, tip } = await lib.open(doc.document)
        try {
            if (input.revision && input.revision !== tip) throw new InputError('Revision changed. Read the page again before editing.')
            const order = await book.pages(tip)
            if (input.page && !order.includes(input.page)) throw new InputError('Unknown page. Check list_pages.')
            return await use(book, tip, order)
        } finally { book.close() }
    }

    add('list_documents', 'List visible Weft notebooks, PDFs and folders. Optionally filter by name.',
        { ...pagination, query: S.optionalKey(S.String.check(S.isMaxLength(256))) }, async (lib, input) => {
            const found = visible(lib).filter(d => !input.query || d.metadata.visibleName.toLowerCase().includes(input.query.toLowerCase()))
            const result = batch(found.map(d => ({ document: d.document, name: d.metadata.visibleName, kind: d.kind,
                pinned: !!d.metadata.pinned, parent: scope ? undefined : d.metadata.parent, availability: d.availability })), input)
            return write && !scope ? { ...result, directoryRevision: lib.directoryRevision } : result
        })

    add('list_pages', 'List pages in reading order. Use page IDs for inspection and editing.',
        { document: uuid, revision: S.optionalKey(revision), ...pagination }, (lib, input) => open(lib, input, async (book, tip, order) => {
            const pages = batch(order, input)
            const names = await book.pageNames(tip, pages.items)
            return { revision: tip, ...pages, items: pages.items.map(page => ({ page, name: names[page] })) }
        }))

    function inspectPage(lib: Library, input: { document: string; page: string; revision?: string | undefined; source?: string | undefined },
        use: (book: Notebook, version: string) => Promise<Result>) {
        return open(lib, input, async (book, tip) => {
            if (!input.source) return use(book, tip)
            if (!book.isPriorPageVersion(input.page, tip, input.source))
                throw new InputError('Choose an earlier version of this page from page_history.')
            return use(book, input.source)
        })
    }

    add('read_page', 'Inspect native layers and strokes, plus editable tldraw shapes and their projected strokes. Supply strokeId for native samples. V2 width and speed are uint16, direction and pressure are bytes. Coordinates are native, x right and y down. IDs belong to this revision.',
        { ...inspect, ...pagination, strokeId: S.optionalKey(S.String.check(S.isMaxLength(80))) }, (lib, input) => inspectPage(lib, input, async (book, tip) => {
            const data = await book.page(tip, input.page, true)
            const view = scene(data)
            if (input.strokeId !== undefined) {
                const entry = view.strokes.find(s => s.id === input.strokeId)
                if (!entry) throw new InputError('Unknown stroke. Inspect the page again.')
                const samples = batch(entry.line.points, input)
                return { revision: tip, stroke: describeStroke(entry), ...samples }
            }
            const strokes = batch(view.strokes, input)
            const shapes = batch(view.shapes, input)
            return { revision: tip, template: data.template, omitted: view.omitted, geometry: view.geometry, warnings: view.warnings,
                layers: view.layers.map(({ id, name, visible, editable }) => ({ id, name, visible, editable })),
                strokes: { ...strokes, items: strokes.items.map(describeStroke) },
                shapes }
        }))

    add('render_ink', 'View visible native ink. Blank regions may contain text, PDF or images. Check warnings.',
        { ...inspect, viewport: S.optionalKey(viewport) }, (lib, input) => inspectPage(lib, input, async (book, tip) =>
            ({ revision: tip, ...render(await book.page(tip, input.page, true), input.viewport) })))

    function previewPlan(lib: Library, input: Plan & { viewport?: typeof viewport.Type | undefined }) {
        return open(lib, input, async (book, tip) => {
            const data = await book.page(tip, input.page, true)
            const batch = edits(scene(data), input.ops, input.page + ':' + tip)
            const bindings = applyOps(data.doc, data.overlay, batch, { authorUuid: crypto.randomUUID() })
            const { created, moved, shapes, removedShapes } = changes(data.doc, batch, bindings)
            // Preview the packed widths and coordinates, including fractional dashes.
            const image = render({ ...data, doc: parseTextPage(data.doc.serialize(), true) }, input.viewport)
            // Keep a single plan in the writer process so an agent need not
            // transcribe thousands of coordinates a second time.
            if (remember) preview = { document: input.document, page: input.page, revision: tip, batch, previewId: crypto.randomUUID() }
            return { revision: tip, previewId: preview?.previewId, created: created.length,
                moved: Object.keys(moved).length, shapes, removedShapes, ...image }
        })
    }

    add('preview_ops', 'Preview native ink and tldraw projections without saving. Use op for tldraw commands and type for native ink or direct shape edits. Check the PNG, viewport and omissions.' +
        (remember ? ' Use apply_preview to save this exact batch by previewId.' : ''),
        { ...change, ops, viewport: S.optionalKey(viewport) }, previewPlan)

    add('read_text', 'Read the native typed text of a page.', inspect, (lib, input) =>
        inspectPage(lib, input, async (book, tip) => ({ revision: tip, text: await book.text(tip, input.page) })))

    add('page_history', 'Review saved page versions, newest first. The first entry is current.',
        { ...read, ...pagination }, (lib, input) => open(lib, input, async (book, tip) => {
            return { revision: tip, ...batch(book.pageVersions(tip, input.page), input) }
        }))

    function position(order: string[], after: string | null | undefined) {
        if (after === undefined) return order.length
        if (after === null) return 0
        const index = order.indexOf(after)
        if (index < 0) throw new InputError('Choose another page in this notebook from list_pages.')
        return index + 1
    }

    add('add_page', 'Insert a blank notebook page after a page ID. Omit after to append or pass null for the first position. Check list_pages before retrying.',
        { document: uuid, revision, after: S.optionalKey(afterPage) }, (lib, input) => open(lib, input, async (book, tip, order) => {
            const page = crypto.randomUUID()
            order.splice(position(order, input.after), 0, page)
            return { page, revision: await book.updatePageOrder(tip, order, page) }
        }, 'notebook'), true)

    add('move_page', 'Move a page after another page ID in this notebook. Pass null for the first position.',
        { ...change, after: afterPage }, (lib, input) => open(lib, input, async (book, tip, order) => {
            const remaining = order.filter(id => id !== input.page)
            remaining.splice(position(remaining, input.after), 0, input.page)
            return { page: input.page, revision: await book.updatePageOrder(tip, remaining) }
        }, 'notebook'), true)

    add('rename_page', 'Set the page name shown by list_pages. This does not edit typed text on the page.',
        { ...change, name: S.String.check(S.isBetweenLength(1, 256), S.isTrimmed()) }, (lib, input) => open(lib, input, async (book, tip) =>
            ({ page: input.page, revision: await book.updatePageName(tip, input.page, input.name, 'exact') })), true)

    if (!scope) {
        const stale = () => new InputError('Item or folder changed. Check list_documents and try again.')
        const index = (lib: Library) => new Map(lib.list(true).map(item => [item.document, item]))
        type Location = { from: string; directoryRevision: string }
        function current(lib: Library, input: Location, document: string, items = index(lib)) {
            const item = items.get(document)
            if (!item) throw new InputError('Unknown item. Check list_documents.')
            if (input.directoryRevision !== lib.directoryRevision || item.metadata.parent !== input.from) throw stale()
            if (item.availability) throw new InputError('Open this item on your tablet to sync it before moving.')
            return item
        }
        function destination(items: ReturnType<typeof index>, parent: string, moving?: Set<string>) {
            if (!parent) return
            const ancestors = new Set<string>()
            for (let id = parent; id;) {
                const folder = items.get(id)
                if (!folder || folder.kind !== 'folder') throw new InputError('Choose a folder from list_documents.')
                if (moving?.has(id) || ancestors.has(id))
                    throw new InputError('Cannot move a folder into itself or a child folder.')
                ancestors.add(id)
                id = folder.metadata.parent
            }
        }
        async function changeDirectory<T>(op: Promise<T>, restoring = false) {
            try { return await op }
            catch (error) {
                if (error instanceof Error && 'status' in error) {
                    if (error.status === 409 || error.status === 412)
                        throw restoring ? new InputError('Trash changed. Check list_trash and try again.') : stale()
                    if (error.status === 423)
                        throw new InputError('Open this item on your tablet to sync it before moving.')
                }
                throw error
            }
        }
        const selection = { document: uuid, directoryRevision: revision }
        async function update(lib: Library, input: { document: string; directoryRevision: string }, patch: { name: string } | { pinned: boolean }) {
            const item = visible(lib).find(d => d.document === input.document)
            if (!item) throw new InputError('Unknown item. Check list_documents.')
            if (lib.directoryRevision !== input.directoryRevision) throw stale()
            if (item.availability) throw new InputError('Open this item on your tablet to sync it before editing.')
            await changeDirectory(lib.updateItem(item.document, item.listingRevision, patch, input.directoryRevision))
            const saved = visible(lib).find(d => d.document === input.document)
            if (!saved) throw stale()
            return 'name' in patch ? { document: item.document, name: saved.metadata.visibleName } :
                { document: item.document, pinned: !!saved.metadata.pinned }
        }

        add('rename_item', 'Rename an item using the directoryRevision from list_documents. Refresh the listing after editing.',
            { ...selection, name }, (lib, input) => update(lib, input, { name: input.name }), true)
        add('set_pinned', 'Pin or unpin an item using the directoryRevision from list_documents. Refresh the listing after editing.',
            { ...selection, pinned: S.Boolean }, (lib, input) => update(lib, input, { pinned: input.pinned }), true)

        const create = { name, parent: S.optionalKey(folderParent), directoryRevision: S.optionalKey(revision) }
        type Creation = S.Struct<typeof create>['Type']
        const reviewedParent = S.makeFilter<Creation>(
            input => !input.parent || !!input.directoryRevision || 'Use the directoryRevision returned by list_documents.',
            { toJsonSchema: () => ({
                if: { required: ['parent'], properties: { parent: { minLength: 1 } } },
                then: { required: ['directoryRevision'] },
            }) },
        )
        function make(kind: 'folder' | 'notebook') {
            return async (lib: Library, input: Creation) => {
                const { parent = '', directoryRevision } = input
                if (directoryRevision !== undefined && lib.directoryRevision !== directoryRevision) throw stale()
                if (parent) destination(index(lib), parent)
                const document = await changeDirectory(lib.createItem(kind, input.name, parent, undefined, directoryRevision))
                if (!visible(lib).some(i => i.document === document && i.metadata.parent === parent)) throw stale()
                return { document }
            }
        }
        const where = ' Defaults to My files. Supply parent and directoryRevision from list_documents for a folder. Check the listing before retrying.'
        add('create_notebook', 'Create a blank synced notebook.' + where, create, make('notebook'), true, reviewedParent)
        add('create_folder', 'Create a folder.' + where, create, make('folder'), true, reviewedParent)

        async function move(lib: Library, input: Location & { parent: string }, documents: readonly string[]) {
            const ids = new Set(documents)
            if (ids.size !== documents.length) throw new InputError('Choose each item only once.')
            const items = index(lib)
            const selected = documents.map(id => current(lib, input, id, items))
            destination(items, input.parent, ids)
            if (input.from !== input.parent)
                await changeDirectory(lib.moveItems(selected, input.from, input.parent, input.directoryRevision))
        }
        const source = { ...selection, from: folderParent }
        add('move_item', 'Move an item from its current folder to parent. Use the current parent as from and the directoryRevision returned by list_documents. Use an empty folder ID for the root. Check the listing after a lost reply.',
            { ...source, parent: folderParent }, async (lib, input) => {
                await move(lib, input, [input.document])
                return { document: input.document, parent: input.parent }
            }, true)
        add('move_items', 'Move 1–127 items from one folder to another in one Weft transaction. Prefer this over repeated move_item calls. Use distinct IDs and directoryRevision from list_documents, and an empty folder ID for the root. Recheck the listing after a lost reply.',
            { documents: S.Array(uuid).check(S.isBetweenLength(1, 127)), from: folderParent, parent: folderParent, directoryRevision: revision },
            async (lib, input) => {
                await move(lib, input, input.documents)
                return { documents: input.documents, parent: input.parent }
            }, true)
        add('move_to_trash', 'Move one item to Weft Trash. Folders hide their contents. Keeps history and tablet originals. Use the current parent as from and the directoryRevision from list_documents. Check list_trash after a lost reply.',
            source, async (lib, input) => {
                const { document } = current(lib, input, input.document)
                await changeDirectory(lib.trashItem(document, input.directoryRevision))
                return { document, trashed: true }
            }, true)

        if (write) add('list_trash', 'List top-level items in Weft Trash. For restorable items, parent identifies the folder they return to.',
            pagination, async (lib, input) => {
                const hidden = lib.list().filter(i => i.trashed && !i.excluded)
                const ids = new Set(hidden.map(i => i.document))
                const items = hidden.filter(i => !ids.has(i.metadata.parent)).map(i => ({
                    document: i.document, name: i.metadata.visibleName, kind: i.kind, restorable: !!i.restoreRevision,
                    ...(i.restoreRevision && { parent: i.metadata.parent }),
                }))
                return { ...batch(items, input), directoryRevision: lib.directoryRevision }
            })
        add('restore_item', 'Restore a restorable item to its original location. Use the document and directoryRevision from list_trash. A tablet’s own Trash must be restored on that tablet.',
            { document: uuid, directoryRevision: revision }, async (lib, input) => {
                if (lib.directoryRevision !== input.directoryRevision)
                    throw new InputError('Trash changed. Check list_trash and try again.')
                const item = lib.list().find(i => i.document === input.document && i.trashed && !i.excluded)
                if (!item?.restoreRevision) throw new InputError('Choose a restorable item from list_trash.')
                await changeDirectory(lib.restoreItem(item.document, input.directoryRevision), true)
                return { document: item.document, parent: item.metadata.parent }
            }, true)
    }

    function save(lib: Library, input: Plan | Compiled) {
        return open(lib, input, async (book, tip) => {
            const batch = 'batch' in input ? input.batch : edits(scene(await book.page(tip, input.page, true)), input.ops, input.page + ':' + tip)
            const saved = await book.updateInk(tip, input.page, batch)
            return { revision: saved.revision, ...changes(saved.doc, batch, saved) }
        })
    }

    if (remember) add('apply_preview', 'Save the latest preview from this connection once. Review the image first.',
        { ...change, previewId: uuid }, async (lib, input) => {
            if (!preview || preview.previewId !== input.previewId || preview.document !== input.document ||
                preview.page !== input.page || preview.revision !== input.revision)
                throw new InputError('Preview missing or changed. Preview the batch again.')
            const plan = preview
            preview = undefined
            return save(lib, plan)
        }, true)

    add('apply_ops', 'Save one atomic batch of native strokes, tldraw commands and layer changes. Reference earlier canvas creations by id in the same batch. Read the page again if the revision changed or a response was lost.',
        { ...change, ops }, save, true)

    add('replace_text', 'Replace the entire native typed text. Read it first and supply the full revised draft.',
        { ...change, text: S.String.check(S.isMaxLength(MAX_TEXT_UNITS)) }, (lib, input) =>
            open(lib, input, (book, tip) => book.updateText(tip, input.page, input.text, 'exact')), true)

    add('restore_page', 'Restore the entire page from a prior page_history ID, including ink, text and shapes. Confirm the desired version first.',
        { ...change, source: revision }, (lib, input) => open(lib, input, async (book, tip) =>
            ({ revision: await book.restorePage(input.page, tip, input.source, 'exact') })), true)
    return tools
}

function failure(error: unknown) {
    if (error instanceof InputError || error instanceof PageTextError) return error.message
    if (error instanceof Error && 'status' in error) {
        if (error.status === 409 || error.status === 412) return 'Sync changed. Read the page again before editing.'
        if (error.status === 401 || error.status === 403) return 'Access denied. Check the API key and relay.'
    }
    return 'Weft request failed. Check authorization and sync, then reread the notebook before retrying.'
}

export async function run(command: 'tool' | 'mcp', args: string[]) {
    const { values, positionals } = parseArgs({ args, allowPositionals: true,
        options: { write: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } })
    const cli = command === 'tool'
    if (values.help || positionals.length > (cli ? 1 : 0)) {
        console.log('weft mcp [--write]          Serve MCP over stdio\nweft tool [--write] [name]  List tools or call one using JSON on stdin\nSet WEFT_RELAY and WEFT_API_KEY_FILE. Optionally restrict to WEFT_DOCUMENT_ID. Read-only by default.')
        if (!values.help) process.exitCode = 1
        return
    }
    const { WEFT_API_KEY_FILE: file, WEFT_RELAY: relay, WEFT_DOCUMENT_ID: scope } = process.env
    if (scope !== undefined && !S.is(uuid)(scope)) throw Error('Invalid WEFT_DOCUMENT_ID')
    const selected = positionals[0]
    let access: ReturnType<typeof apiAccess> | undefined
    if (!cli || (selected && selected !== 'get_brushes')) {
        if (!file || file === '-' || !relay) throw Error('Set WEFT_RELAY and a private WEFT_API_KEY_FILE.')
        const wasm = new URL(import.meta.url.endsWith('/dist/mcp.js') ? './weft_revisions_bg.wasm'
            : '../../../device/target/revisions/weft_revisions_bg.wasm', import.meta.url)
        await init({ module_or_path: await readFile(wasm) })
        access = apiAccess(readSecret(file), relay)
    }
    const tools = registry(!!values.write, !cli, scope, access)
    if (cli) {
        if (!selected) {
            console.log(JSON.stringify(tools.map(({ tool }) => {
                const { schema, definitions } = S.toJsonSchemaDocument(tool.parametersSchema, { onExcessProperty: 'error' })
                return { name: tool.name, description: Tool.getDescription(tool), inputSchema: { ...schema, $defs: definitions } }
            })))
            return
        }
        const entry = tools.find(t => t.tool.name === selected)
        if (!entry) throw Error('Unknown or disabled tool. Run weft tool to list available tools.')
        let input = {}
        if (!process.stdin.isTTY) {
            let text = ''
            process.stdin.setEncoding('utf8')
            for await (const chunk of process.stdin) text += chunk
            try { input = JSON.parse(text.trim() || '{}') }
            catch { throw Error('Expected JSON on stdin.') }
        }
        const output = await Effect.runPromise(entry.cli(input).pipe(Effect.mapError(message => Error(message))))
        console.log(JSON.stringify(output))
        return
    }
    const toolkit = Toolkit.make(...tools.map(t => t.tool))
    const handlers = Object.fromEntries(tools.map(t => [t.tool.name, t.call]))
    const image = ({ png, ...result }: Result) => [
        { type: 'text' as const, text: JSON.stringify(result) },
        { type: 'image' as const, data: Buffer.from(png!, 'base64'), mimeType: 'image/png' },
    ]
    const registrations = McpServer.toolkit(toolkit, { content: { preview_ops: image, render_ink: image } })
        .pipe(Layer.provide(toolkit.toLayer(handlers)))
    const server = McpServer.layerStdio({ name: 'weft', version, registrations,
        protocols: [McpProtocol.v2026_07_28, McpProtocol.v2025_11_25, McpProtocol.v2025_06_18,
            McpProtocol.v2025_03_26, McpProtocol.v2024_11_05],
    }).pipe(Layer.provide(NodeStdio.layer))
    const exit = await Effect.runPromiseExit(Layer.launch(server))
    if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) throw Error('MCP server stopped unexpectedly.')
}

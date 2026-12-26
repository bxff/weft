import { readFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { Cause, Effect, Exit, Layer, Schema as S } from 'effect'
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

const uuid = S.String.check(S.isPattern(/^[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$/))
const revision = S.String.check(S.isPattern(/^[a-f0-9]{64}$/))
const folderParent = S.Union([uuid, S.Literal('')])
const page = { document: uuid, page: uuid }
const change = { ...page, revision }
const read = { ...page, revision: S.optionalKey(revision) }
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
        handle: (lib: Library, input: S.Struct<F>['Type']) => Promise<Result>, mutation = false) {
        if (mutation && !write) return
        tools.push(defineTool(name, description, S.Struct(fields), mutation, async (input, signal) => {
            if (!access) throw new InputError('Missing API key.')
            const document = input && typeof input === 'object' && 'document' in input && typeof input.document === 'string'
                ? input.document : name === 'create_notebook' || name === 'create_folder' ? 'new' : ''
            return session.use(document, async store => {
                const lib = await access(store, signal)
                try { return await handle(lib, input) }
                finally { lib.close() }
            })
        }))
    }

    const remember = write && persistent
    type Plan = { document: string; page: string; revision: string; ops: typeof ops.Type }
    type Compiled = Omit<Plan, 'ops'> & { batch: ReturnType<typeof edits> }
    let preview: (Compiled & { previewId: string }) | undefined
    const visible = (lib: Library) => lib.list(true).filter(d => scope === undefined || d.document === scope)
    async function open(lib: Library, input: { document: string; page?: string; revision?: string | undefined },
        use: (book: Notebook, tip: string, order: string[]) => Promise<Result>) {
        const doc = visible(lib).find(d => d.document === input.document)
        if (!doc || doc.kind === 'folder' || doc.availability) throw new InputError('Choose a synced notebook or PDF from list_documents.')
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
                parent: scope ? undefined : d.metadata.parent, availability: d.availability })), input)
            return write && !scope ? { ...result, directoryRevision: lib.directoryRevision } : result
        })

    add('list_pages', 'List pages in reading order. Use page IDs for inspection and editing.',
        { document: uuid, revision: S.optionalKey(revision), ...pagination }, (lib, input) => open(lib, input, async (book, tip, order) => {
            const pages = batch(order, input)
            const names = await book.pageNames(tip, pages.items)
            return { revision: tip, ...pages, items: pages.items.map(page => ({ page, name: names[page] })) }
        }))

    add('read_page', 'Inspect native layers and strokes, plus editable tldraw shapes and their projected strokes. Supply strokeId for native samples. V2 width and speed are uint16, direction and pressure are bytes. Coordinates are native, x right and y down. IDs belong to this revision.',
        { ...read, ...pagination, strokeId: S.optionalKey(S.String.check(S.isMaxLength(80))) }, (lib, input) => open(lib, input, async (book, tip) => {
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
        { ...read, viewport: S.optionalKey(viewport) }, (lib, input) => open(lib, input, async (book, tip) =>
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

    add('read_text', 'Read the native typed text of a page.', read, (lib, input) =>
        open(lib, input, async (book, tip) => ({ revision: tip, text: await book.text(tip, input.page) })))

    add('page_history', 'Review saved page versions, newest first. The first entry is current.',
        { ...read, ...pagination }, (lib, input) => open(lib, input, async (book, tip) => {
            return { revision: tip, ...batch(book.pageVersions(tip, input.page), input) }
        }))

    if (!scope) {
        const stale = () => new InputError('Item or folder changed. Check list_documents and try again.')
        function current(lib: Library, input: { document: string; from: string; directoryRevision: string }) {
            const item = lib.list(true).find(i => i.document === input.document)
            if (!item) throw new InputError('Unknown item. Check list_documents.')
            if (input.directoryRevision !== lib.directoryRevision || item.metadata.parent !== input.from) throw stale()
            if (item.availability) throw new InputError('Open this item on your tablet to sync it before moving.')
            return item
        }
        function confirmParent(lib: Library, document: string, parent: string) {
            if (!lib.list(true).some(i => i.document === document && i.metadata.parent === parent)) throw stale()
        }
        function destination(lib: Library, parent: string, moving?: string) {
            if (!parent) return
            const items = new Map(lib.list(true).map(item => [item.document, item]))
            const ancestors = new Set<string>()
            for (let id = parent; id;) {
                const folder = items.get(id)
                if (!folder || folder.kind !== 'folder') throw new InputError('Choose a folder from list_documents.')
                if (id === moving || ancestors.has(id))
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
        const create = { name, parent: S.optionalKey(folderParent), directoryRevision: S.optionalKey(revision) }
        function make(kind: 'folder' | 'notebook') {
            return async (lib: Library, input: { name: string; parent?: string; directoryRevision?: string }) => {
                const { parent = '', directoryRevision } = input
                if (parent && !directoryRevision) throw new InputError('Use the directoryRevision returned by list_documents.')
                if (directoryRevision !== undefined && lib.directoryRevision !== directoryRevision) throw stale()
                destination(lib, parent)
                const document = await changeDirectory(lib.createItem(kind, input.name, parent, undefined, directoryRevision))
                confirmParent(lib, document, parent)
                return { document }
            }
        }
        const where = ' Defaults to My files. Supply parent and directoryRevision from list_documents for a folder. Check the listing before retrying.'
        add('create_notebook', 'Create a blank synced notebook.' + where, create, make('notebook'), true)
        add('create_folder', 'Create a folder.' + where, create, make('folder'), true)

        const source = { document: uuid, from: folderParent, directoryRevision: revision }
        add('move_item', 'Move an item from its current folder to parent. Use the current parent as from and the directoryRevision returned by list_documents. Use an empty folder ID for the root. Check the listing after a lost reply.',
            { ...source, parent: folderParent }, async (lib, input) => {
                const item = current(lib, input)
                destination(lib, input.parent, item.document)
                if (input.from !== input.parent)
                    await changeDirectory(lib.moveItems([item], input.from, input.parent, input.directoryRevision))
                confirmParent(lib, input.document, input.parent)
                return { document: input.document, parent: input.parent }
            }, true)
        add('move_to_trash', 'Move one item to Weft Trash. Folders hide their contents. Keeps history and tablet originals. Use the current parent as from and the directoryRevision from list_documents. Check list_trash after a lost reply.',
            source, async (lib, input) => {
                const { document } = current(lib, input)
                await changeDirectory(lib.trashItem(document, input.directoryRevision))
                return { document, trashed: true }
            }, true)

        if (write) add('list_trash', 'List top-level items in Weft Trash. Only items marked restorable can be restored here.',
            pagination, async (lib, input) => {
                const hidden = lib.list().filter(i => i.trashed && !i.excluded)
                const ids = new Set(hidden.map(i => i.document))
                const items = hidden.filter(i => !ids.has(i.metadata.parent)).map(i => ({
                    document: i.document, name: i.metadata.visibleName, kind: i.kind, restorable: !!i.restoreRevision,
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

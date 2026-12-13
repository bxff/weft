// A script uses ordinary HTTP locally. Only the SDK talks to the relay.
import { init, Library, MemoryStorage, readRecoveryFile } from '../client'

const headers = { 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' }
const json = (value: unknown, status = 200) => Response.json(value, { status, headers })
const missing = () => json({ error: 'Not found' }, 404)
const invalid = () => json({ error: 'Invalid request' }, 400)
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const revision = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)

async function body(req: Request) {
    if (req.headers.get('content-type')?.split(';')[0]?.trim() !== 'application/json') return
    try {
        const input = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(await req.arrayBuffer()))
        if (input && typeof input === 'object' && !Array.isArray(input)) return input
    } catch { /* invalid JSON */ }
}

async function handle(req: Request, url: URL, library: Library) {
    const list = () => library.list(true).map(({ document: id, kind: type, metadata, listingRevision, availability }) =>
        ({ id, type, name: metadata.visibleName, parent: metadata.parent, pinned: metadata.pinned ?? false, listingRevision, availability }))
    const [, , , document, pages, page, resource, file, extra] = url.pathname.split('/')
    const get = req.method === 'GET'
    const selected = url.searchParams.get('revision')
    if (url.search && (!get || !document || resource === 'history' ||
        url.searchParams.size !== 1 || !revision(selected))) return invalid()
    if (!document && get && url.pathname === '/api/documents') return json({ documents: list() })
    const create = req.method === 'POST' && url.pathname === '/api/documents/new'
    let id = document
    if (create) {
        const input = await body(req)
        if (typeof input?.name !== 'string' || !['notebook', 'folder'].includes(input.kind) ||
            input.id !== undefined && (typeof input.id !== 'string' || !uuid.test(input.id)) ||
            input.parent !== undefined && typeof input.parent !== 'string') return invalid()
        id = await library.createItem(input.kind, input.name, input.parent, input.id)
    }
    const item = list().find(doc => doc.id === id)
    if (!id || !item || extra !== undefined) return missing()
    if (req.method === 'PATCH' && pages === undefined) {
        const { listingRevision, ...patch } = await body(req) ?? {}
        if (!revision(listingRevision)) return invalid()
        await library.updateItem(id, listingRevision, patch)
        return json({ id, doc: list().find(doc => doc.id === id) })
    }
    if (item.type === 'folder') return create || get && !pages && !selected ? json({ id, doc: item }) : missing()
    if (pages === 'sync') {
        if (req.method !== 'POST' || page !== undefined) return missing()
        if (item.availability === 'tablet') await library.requestSync(id, req.signal)
        const doc = list().find(entry => entry.id === id)
        return json({ id, doc }, doc?.availability ? 202 : 200)
    }
    const { book, tip } = await library.open(id)
    try {
        const bytes = async (at: string, key: string) => {
            const data = await book.read(at, key)
            return data ? new Response(new Uint8Array(data), { headers: { ...headers, 'x-rm-revision': at } })
                : new Response(null, { status: 204, headers })
        }
        const at = selected ?? tip
        if (at !== tip && !book.hasRevision(at)) return missing()
        if (get && pages === 'file' && !page) return await bytes(at, 'pdf')
        const order = await book.pages(at)
        if (create || get && !pages) {
            const metadata = await book.read(at, 'metadata')
            if (!metadata) return missing()
            const { visibleName: name, parent, pinned = false } = JSON.parse(new TextDecoder().decode(metadata))
            return json({ id, revision: at, doc: { ...item, name, parent, pinned, listingRevision: at, pages: order.map(id => ({ id })) } })
        }
        if (pages !== 'pages' || !page) return missing()
        if (!file && resource === 'revert' && req.method === 'POST') {
            const target = await body(req)
            if (!revision(target?.revision) || !revision(target.source)) return invalid()
            return json({ revision: await book.restorePage(page, target.revision, target.source) })
        }
        if (!order.includes(page)) return missing()
        if (!file && resource === 'text' && req.method === 'PUT') {
            const draft = await body(req)
            if (!revision(draft?.revision) || typeof draft.text !== 'string' || /[\ud800-\udfff]/u.test(draft.text)) return invalid()
            return json(await book.updateText(draft.revision, page, draft.text))
        }
        if (!get) return missing()
        if (resource === 'assets') {
            const files = book.assets(at, page)
            if (!file) return json({ files })
            return files.includes(file) ? await bytes(at, page + '/' + file) : missing()
        }
        if (file) return missing()
        if (resource === 'text') return json({ revision: at, text: await book.text(at, page) })
        if (resource === 'rm' || resource === 'overlay') return await bytes(at, page + '/' + (resource === 'rm' ? 'ink' : 'overlay'))
        if (resource === 'history') {
            const { parent, versions, sources } = await book.editorHistory(page)
            return json({ revision: parent, versions: versions.map((id, i) => ({ id, restoredFrom: sources[i] })) })
        }
        return missing()
    } finally {
        book.close()
    }
}

export function serve(relay: string, keyFile: string, port = 0) {
    // Keep the directory and at most the last book's encrypted packets
    // between calls. Even a cache hit needs a fresh authenticated pull.
    let cache = { id: '', token: '', store: new MemoryStorage() }
    return Bun.serve({
        hostname: '127.0.0.1', port, maxRequestBodySize: 256 * 1024,
        async fetch(req, server) {
            const url = new URL(req.url)
            if (req.headers.get('host') !== '127.0.0.1:' + server.port ||
                req.headers.has('origin') || req.headers.has('sec-fetch-site')) return json({ error: 'Local scripts only' }, 403)
            if (url.pathname.includes('//') || !/^\/api\/documents(?:\/|$)/.test(url.pathname)) return missing()
            const token = req.headers.get('x-api-key')
            if (!token || !/^chs_[0-9a-f]{64}$/.test(token)) return json({ error: 'Use an encrypted API key' }, 401)
            const id = url.pathname.split('/')[3] ?? ''
            if (token !== cache.token || id === 'new' || id && id !== cache.id) cache = { id, token, store: new MemoryStorage() }
            try {
                const library = await Library.recover(keyFile, relay, async () => token, cache.store, req.signal)
                try { return await handle(req, url, library) }
                finally { library.close() }
            } catch (error) {
                const status = (error as { status?: number })?.status
                if (status === 423) return json({ error: 'Open this item on your tablet to sync it' }, status)
                if (status && status >= 400 && status <= 599) return json({ error: 'Request failed' }, status)
                if (error instanceof Error && ['Document ID already in use', 'Editor is busy', 'Page history changed'].includes(error.message))
                    return json({ error: error.message }, 409)
                if (error instanceof Error && ('code' in error || error.name === 'TimeoutError'))
                    return json({ error: 'Could not reach the relay' }, 502)
                return json({ error: 'Could not open or apply this change' }, 422)
            }
        },
    })
}

if (import.meta.main) {
    const { WEFT_RELAY: relay, WEFT_KEY_FILE: path } = process.env
    if (!relay || !path) throw Error('Set WEFT_RELAY and WEFT_KEY_FILE')
    const file = await readRecoveryFile(Bun.file(path))
    await init({ module_or_path: await Bun.file(import.meta.dir + '/../../target/revisions/weft_revisions_bg.wasm').arrayBuffer() })
    console.log('Listening on ' + serve(relay, file, Number(process.env.WEFT_HTTP_PORT ?? 8990)).url)
}

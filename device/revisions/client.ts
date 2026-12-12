// Browser workers and scripts share the same encrypted journal. The caller
// owns the credential and supplies authorization separately for each request.
import { mergeNativeEdits } from '../../packages/rm-format/src/native-page-merge'
import init, { Action, Changes, History, Vault } from '../target/revisions/weft_revisions.js'
import { IdbStorage, MemoryStorage, sameBytes, type KeyValueStorage } from '../../packages/sync-engine/src/storage'

export { init, Action, Changes, IdbStorage, MemoryStorage }
export type NotebookKey = { relay: string; library: string; key: string }
type Header = { id: string; parent: string; branch: string }
type Token = () => Promise<string>
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value))
const decode = (value: Uint8Array) => JSON.parse(new TextDecoder().decode(value))
const bytes = (hex: string) => Uint8Array.from(hex.match(/../g)!, pair => parseInt(pair, 16))

function origin(url: string) {
    const target = new URL(url)
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(target.hostname)
    if (target.protocol !== 'https:' && !(local && target.protocol === 'http:')) throw Error('Use an HTTPS relay')
    if (target.origin !== url && target.origin + '/' !== url) throw Error('Expected a relay origin')
    return target.origin
}

export function newNotebookKey(relay: string): NotebookKey {
    return {
        relay: origin(relay), library: crypto.randomUUID().replaceAll('-', ''),
        key: Array.from(Vault.generate_key(), b => b.toString(16).padStart(2, '0')).join(''),
    }
}

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

function validateKey({ library, key }: NotebookKey) {
    if (typeof library !== 'string' || !/^[0-9a-f]{32}$/.test(library) ||
        typeof key !== 'string' || !/^[0-9a-f]{64}$/.test(key)) throw Error('Invalid notebook key')
}

// Save the tablet profile and separate recovery file with mode 0600.
// An existing credential can enable sync on a previously offline notebook.
export function createTabletEnrollment(trustedRelay: string, document: string, token: string, credential = newNotebookKey(trustedRelay)) {
    validateKey(credential)
    if (typeof document !== 'string' || !uuid.test(document) || typeof token !== 'string' || !/^chd_[0-9a-f]{32}$/.test(token)) throw Error('Invalid tablet enrollment')
    const { library, key } = credential
    const relay = origin(trustedRelay)
    if (relay !== origin(credential.relay)) throw Error('Unexpected relay')
    const replica = crypto.randomUUID().replaceAll('-', '')
    return {
        profile: { encrypted: [{ document, library, key }], sync: { relay, token, replica } },
        keyFile: JSON.stringify({ version: 1, relay, library, key, document, revision: null }),
    }
}

export class Notebook {
    private readonly history: History
    private readonly url: string
    private readonly prefix: string
    private cursor: Uint8Array | null = null
    private count = 0
    private last = ''
    private installing = false
    private closed = false
    private pulls = Promise.resolve()
    private signal?: AbortSignal

    private constructor(credential: NotebookKey, private token: Token, private store: KeyValueStorage) {
        const { relay, library, key } = credential
        validateKey(credential)
        this.url = origin(relay) + '/api/encrypted/' + library
        this.prefix = this.url + '/'
        this.history = new History(new Vault(bytes(library), bytes(key)))
    }

    static async open(credential: NotebookKey, token: Token, store: KeyValueStorage) {
        const book = new Notebook(credential, token, store)
        try {
            book.cursor = await store.get(book.prefix + 'cursor')
            if (book.cursor) {
                const { count, last } = decode(book.cursor)
                if (!Number.isSafeInteger(count) || count < 1) throw Error('Invalid history cursor')
                while (book.count < count) {
                    const row: Header = decode(await book.required('entry/' + book.count))
                    book.history.ingest(row.branch, row.parent, row.id, await book.required(row.id))
                    book.count++
                    book.last = row.id
                }
                if (last !== book.last) throw Error('Incomplete history')
            }
            return book
        } catch (error) {
            book.close()
            throw error
        }
    }

    // The relay comes from the user's connection settings. A file must never
    // choose the destination for the caller's access token.
    static async recover(file: string, relay: string, token: Token, store: KeyValueStorage, signal?: AbortSignal) {
        const invalid = Error('Invalid notebook key file')
        let data
        try { data = JSON.parse(file) } catch { throw invalid }
        if (data?.version !== 1 || Object.keys(data).length !== 6 || data.relay !== origin(relay) ||
            typeof data.document !== 'string' || !uuid.test(data.document) ||
            !(data.revision === null || typeof data.revision === 'string' && /^[0-9a-f]{64}$/.test(data.revision))) throw invalid
        const { library, key, document, revision } = data as NotebookKey & { document: string; revision: string | null }
        const book = await Notebook.open({ relay, library, key }, token, store)
        try {
            if (signal) book.signal = signal
            await book.pull()
            const tip = book.head(library)
            if (!tip || !book.index.live_contains(library, revision ?? tip)) throw Error('Incomplete notebook history')
            const identity = await book.read(tip, 'document')
            if (!sameBytes(identity ?? null, new TextEncoder().encode(document))) throw invalid
            return {
                book, library, document, tip,
                get keyFile() {
                    return JSON.stringify({ version: 1, relay: origin(relay), library, key, document, revision: book.head(library) })
                },
            }
        } catch (error) {
            book.close()
            throw error
        }
    }

    close() {
        if (!this.closed) this.history.free()
        this.closed = true
    }

    // Expose a new head only after its local transaction completes.
    private get index() {
        if (this.closed || this.installing) throw Error('Notebook is busy or closed')
        return this.history
    }

    head(branch: string) { return this.index.head(branch) }
    mergeBase(source: string) { return this.index.merge_base(source) }

    private async required(name: string) {
        const value = await this.store.get(this.prefix + name)
        if (!value) throw Error('Missing local revision')
        return value
    }

    private async request(path: string, body?: Uint8Array, parent?: string) {
        const token = await this.token()
        if (!token || this.closed) throw Error('Notebook is locked')
        const response = await fetch(this.url + path, {
            method: body ? 'PUT' : 'GET', credentials: 'omit', redirect: 'error', cache: 'no-store', signal: this.signal ?? null,
            headers: { authorization: 'Bearer ' + token, ...(parent && { 'x-base-revision': parent }) },
            ...(body && { body: new Uint8Array(body) }),
        })
        if (!response.ok) throw Object.assign(Error('Notebook sync failed'), { status: response.status })
        return response
    }

    // Flush a frozen request before any network I/O. Its ciphertext ID is
    // stable across retries and different tabs never overwrite each other.
    async stage(branch: string, parent: string, changes: Changes, action = Action.Edit, source = '') {
        if (!this.store.setStrict) throw Error('Durable saves unavailable')
        const sealed = this.index.prepare(branch, parent, action, source, changes)
        const id = Vault.id(sealed)
        await this.store.setStrict(this.prefix + 'pending/' + id, sealed)
        return id
    }

    // Integrate this exact draft tip. The caller can retry after a lost reply
    // without replaying the draft on top of a newer edit or restore.
    async stageMerge(live: string, parent: string, source: string) {
        const base = this.mergeBase(source)
        if (base === source) return
        const changes = new Changes()
        try {
            for (const key of this.index.merge_inputs(parent, source)) {
                const [prior, incoming, current] = await Promise.all([
                    this.read(base, key), this.read(source, key), this.read(parent, key),
                ])
                if (!prior || !incoming || !current) throw Error('Incomplete page')
                const result = mergeNativeEdits(prior, incoming, current)
                if (!result.ok) throw Error(result.reason)
                changes.resolve(key, current, result.bytes)
            }
        } catch (error) {
            changes.free()
            throw error
        }
        return this.stage(live, parent, changes, Action.Merge, source)
    }

    // Call only once the local editor has installed this exact live revision.
    stageAdoption(writer: string, parent: string, live: string) {
        return this.stage(writer, parent, new Changes(), Action.Adopt, live)
    }

    async pending() {
        const path = this.prefix + 'pending/'
        return (await this.store.keys(path)).map(key => key.slice(path.length))
    }

    async publish(id: string) {
        const sealed = await this.required('pending/' + id)
        const [branch, parent] = this.index.routing(id, sealed)
        const response = await this.request('/' + id + '?branch=' + branch, sealed, parent)
        if ((await response.json()).id !== id) throw Error('Wrong revision receipt')
        await this.pull()
        if (!this.index.contains(id) || Vault.id(await this.required(id)) !== id) throw Error('Missing accepted revision')
        await this.store.delete(this.prefix + 'pending/' + id)
    }

    pull() {
        const sync = this.pulls.then(() => this.receive())
        this.pulls = sync.catch(() => {})
        return sync
    }

    private async receive() {
        while (true) {
            const feed = await this.request(this.last ? '?after=' + this.last : '')
            const rows: Header[] = await feed.json()
            if (!Array.isArray(rows) || rows.length > 128) throw Error('Invalid revision list')
            for (const { id, branch, parent } of rows) {
                if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id) ||
                    typeof parent !== 'string' || typeof branch !== 'string') throw Error('Invalid revision header')
                const sealed = await this.store.get(this.prefix + 'pending/' + id) ??
                    new Uint8Array(await (await this.request('/' + id)).arrayBuffer())
                if (this.index.contains(id)) throw Error('Duplicate revision')
                this.history.ingest(branch, parent, id, sealed)
                this.installing = true
                const cursor = encode({ count: this.count + 1, last: id })
                try {
                    const outcome = await this.store.commitSave?.({
                        expected: [this.cursor, null],
                        checkpoint: [[this.prefix + 'cursor', cursor], [this.prefix + id, sealed]],
                        queue: { key: this.prefix + 'entry/' + this.count, bytes: encode({ id, branch, parent }) },
                        mayWrite: () => !this.closed,
                    })
                    // A second tab may already have committed the same feed entry.
                    if (outcome === 'conflict') {
                        const saved: Header = decode(await this.required('entry/' + this.count))
                        if (saved.id !== id || saved.branch !== branch || saved.parent !== parent ||
                            Vault.id(await this.required(id)) !== id) throw Error('Conflicting local history')
                    } else if (outcome !== 'committed') throw Error('Cannot persist notebook history')
                } catch (error) {
                    this.close()
                    throw error
                }
                this.installing = false
                this.count++
                this.cursor = cursor
                this.last = id
            }
            if (rows.length < 128) return
        }
    }

    async read(tip: string, key: string) {
        const path = this.index.replay(tip, key)
        let value: Uint8Array | undefined
        const stride = 16
        let offset = path.length - path.length % stride
        const cacheKey = (id: string) => this.prefix + 'cache/' + this.history.cache_id(id, key)
        for (; offset; offset -= stride) {
            const id = path[offset - 1]!
            const cached = await this.store.get(cacheKey(id))
            if (!cached) continue
            try {
                value = this.history.resume(id, key, cached)
                break
            } catch { /* The original packet is still in the journal. */ }
        }
        for (let i = offset; i < path.length; i++) {
            const id = path[i]!
            value = this.history.apply(id, await this.required(id), key, value)
            if (value && i + 1 === path.length - path.length % stride) {
                const checkpoint = this.history.checkpoint(id, key, value)
                await this.store.set(cacheKey(id), checkpoint).catch(() => {})
            }
        }
        return value
    }
}

// Keep the web settings page independent of the generated WASM bindings.
export async function enroll(relay: string, document: string, pair: () => Promise<string>) {
    await init()
    const credential = newNotebookKey(relay)
    if (!uuid.test(document)) throw Error('Invalid notebook ID')
    const { profile, keyFile } = createTabletEnrollment(relay, document, await pair(), credential)
    return { profile: JSON.stringify(profile), keyFile }
}

export async function verifyKey(file: string, relay: string, token: Token, signal?: AbortSignal) {
    await init()
    const recovered = await Notebook.recover(file, relay, token, new MemoryStorage(), signal)
    try {
        return { keyFile: recovered.keyFile }
    } finally {
        recovered.book.close()
    }
}

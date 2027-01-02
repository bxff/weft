// One encrypted stream. Only writer coverage and the locations of sealed
// bytes are public. Wall time, file names and branch links stay inside saves.
import {
    Vault, Blobs, ClientLog, EditSet, compiled_module, missing_ranges,
    type ObsoleteCheckpoint, type Outgoing,
} from '../target/revisions/weft_revisions.js'
import { origin } from './relay-access'
import { LocalLog, inputTurn, notifyBrowser, type Allocation, type Receipt, type Sealed, type Save } from './browser'
import { MemoryStorage, sameBytes, type KeyValueStorage } from '../../packages/sync-engine/src/storage'
import { startTiming, type Timing } from '../../packages/sync-engine/src/local-timing'
import { pause, temporarilyUnavailable } from './offline'
import { disputedSlot, receiptError } from './stream-proof'
import type { Guard } from './branches'
import { syncPass, type SyncPass } from './transfer'

// One response for the open editor's next sync. A pass never spans
// accounts, survives navigation or lends the reply to a background pull.
const editorReads = new WeakMap<SyncPass, {
    stream: Stream
    take(prefix: string | undefined): Promise<Response> | undefined
}>()

type Have = { writer: string; ranges: [number, number][] }
type Agreement = { generation: number; tag: string; writer: string; sealed: string }
type Inventory = { version: 3; generation: number; have: Have[]; tag: string; checkpoints: string[] }
export type StreamKey = { library: string; relay: string; key: string }
type Units = ReadonlyMap<string, Uint8Array>
type Eviction = { copies: Save[]; attachments: string[] }
type Tx = { batch: EditSet; native?: Record<string, number>; modified?: number }
type Input = { from?: string; kind?: string; guard?: Guard }
export type ReplayProgress = {
    inputTurn?(): Promise<void>
    verified?(stream: string, count: number): void
    object?(id: string): void
    transferred?(): void
    synchronous?<T>(work: () => T): T
}
// Optional grid reads share one budget across the inventory, original
// saves, parallel attachments and checkpoint fallback. Never let a stale
// size hint start an unbounded download. Local previews cannot fetch at all.
export type PreviewAllowance = { requests: number; bytes: number; pausedUntil?: number }

export class PreviewBudget {
    private readonly stop = new AbortController()
    private bytes = 6 << 20
    private requests: number
    // Inventory and a read or checkpoint cost at least two requests.
    static readonly maxAttachments = 14

    constructor(online: boolean, private readonly shared?: PreviewAllowance, readonly checkpointOnly = false) {
        this.requests = online ? PreviewBudget.maxAttachments + 2 : 0
    }

    // In-memory reads resolve in the same browser task as the previous
    // one. Keep a single time budget across verification and decoding.
    private nextTurn = performance.now() + 6

    async pause(signal: AbortSignal) {
        if (performance.now() >= this.nextTurn && typeof MessageChannel !== 'undefined') {
            await inputTurn()
            this.nextTurn = performance.now() + 6
        }
        signal.throwIfAborted()
    }

    // Only the per-book ceiling is permanent. Other cards may have
    // exhausted this session's allowance, which a reload will replenish.
    get remainingRequests() { return this.requests }

    // Offscreen previews overlap across books. Each book holds one of
    // the grid's network slots, including while it loads a set of photos.
    get objectParallelism() { return this.shared ? 1 : 4 }

    private exceeded(): never {
        const error = Error('Preview requires opening the notebook')
        this.stop.abort(error)
        throw error
    }

    request(signal: AbortSignal) {
        if (--this.requests < 0 || this.shared && (this.shared.bytes <= 0 || --this.shared.requests < 0)) this.exceeded()
        return AbortSignal.any([signal, this.stop.signal])
    }

    limit(response: Response) {
        if (!response.body) return response
        if (Number(response.headers.get('content-length')) > Math.min(this.bytes, this.shared?.bytes ?? Infinity))
            this.exceeded()
        const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
            transform: (chunk, controller) => {
                if ((this.bytes -= chunk.byteLength) < 0 || this.shared && (this.shared.bytes -= chunk.byteLength) < 0)
                    this.exceeded()
                controller.enqueue(chunk)
            },
        }))
        return new Response(body, { status: response.status, headers: response.headers })
    }
}

export type Connection = {
    paper?: boolean
    localOnly?: boolean
    editor?: boolean
    directoryGuard?(): string
    budget?: PreviewBudget | undefined
    replayProgress?: ReplayProgress | undefined
    store: KeyValueStorage
    token: (signal: AbortSignal) => Promise<string>
    signal?: AbortSignal | undefined
    generation?: number | undefined
    guest?: 'view' | 'edit'
    lineage?: Stream
    shared?: boolean
}
const root = '/api/encrypted/v3/'
const hex = /^[0-9a-f]{64}$/

// Check the response before caching it, including when the caller only needs
// a subset of its data. Keep large attachment hashes off the input thread.
async function attachmentId(response: ArrayBuffer) {
    if (typeof window !== 'undefined' && response.byteLength >= 256 << 10 && globalThis.crypto?.subtle) {
        try {
            const digest = await crypto.subtle.digest('SHA-256', response)
            return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
        } catch { /* Local WebCrypto may be unavailable. Use the same SHA-256 in Wasm. */ }
    }
    return Vault.id(new Uint8Array(response))
}
const string = JSON.stringify
const utf8 = new TextEncoder()
// Wire values use canonical, padded base64. Avoid decoding large bodies
// a second time just to count their ciphertext bytes.
const byteLength = (s: string) => s.length * 3 / 4 - (s.endsWith('==') ? 2 : s.endsWith('=') ? 1 : 0)
const missing = (available: Have[], held: Have[]): Have[] => JSON.parse(missing_ranges(string(available), string(held)))
const stale = () => Object.assign(Error('The selection changed. Review it again.'), { status: 412 })
export class RelayUnavailable extends Error {}
export class UpdateRequired extends Error {
    readonly status = 426
    constructor() { super('Update Weft to resume syncing.') }
}
export class TabletRequired extends Error {
    readonly status = 423
    constructor() { super('This file is on your tablet. Request sync to open it here.') }
}

export { origin }

export function randomKey() {
    return Array.from(Vault.generate_key(), b => b.toString(16).padStart(2, '0')).join('')
}

export function collect(blobs: Blobs) {
    try { return new Map(blobs.ids().map(id => [id, blobs.take(id)])) }
    finally { blobs.free() }
}

export function unpack(outgoing: Outgoing): Sealed {
    const save: Save = JSON.parse(outgoing.save())
    const clock = JSON.parse(outgoing.clock())
    return { save, clock, objects: collect(outgoing.blobs()) }
}

// Retain the caller's ciphertext for quota-atomic caching and the normal
// verified fallback if a worker is blocked, crashes or cannot start.
async function readPdf(key: StreamKey, plan: string, objects: Units, signal: AbortSignal) {
    let worker: Worker | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let failed: (() => void) | undefined
    try {
        return await new Promise<Uint8Array | undefined>(resolve => {
            signal.throwIfAborted()
            worker = new Worker(new URL('./read-paper.worker.ts', import.meta.url), { type: 'module' })
            failed = () => resolve(undefined)
            signal.addEventListener('abort', failed)
            // Leave time for the verified fallback within the 20 s opening deadline.
            timer = setTimeout(failed, 10_000)
            worker.onerror = failed
            worker.addEventListener('messageerror', failed)
            worker.onmessage = ({ data }) => resolve(data instanceof Uint8Array ? data : undefined)
            worker.postMessage({ module: compiled_module(), library: key.library, key: key.key, plan, objects })
        })
    } catch { return undefined }
    finally {
        if (failed) signal.removeEventListener('abort', failed)
        clearTimeout(timer)
        worker?.terminate()
    }
}

export function withBlobs<T>(objects: Units, use: (blobs: Blobs) => T) {
    const blobs = new Blobs()
    try {
        for (const [id, bytes] of objects) blobs.add(id, bytes)
        return use(blobs)
    } finally { blobs.free() }
}

function page(needed: Have[], limit?: number) {
    const result: Have[] = []
    let budget = 4096
    for (const { writer, ranges } of needed) {
        if (!budget || result.length === 1024) break
        const part = ranges.slice(0, budget)
        budget -= part.length
        if (limit !== undefined) {
            // Only subdivide a range after a previous download timed out.
            for (const [i, [start, end]] of part.entries()) {
                if (end - start + 1 >= limit) {
                    part[i] = [start, start + limit - 1]
                    part.length = i + 1
                    limit = 0
                    break
                }
                limit -= end - start + 1
            }
        }
        result.push({ writer, ranges: part })
        if (limit === 0) break
    }
    return result
}

function includes(have: Have[], save: Pick<Save, 'writer' | 'seq'>) {
    return have.some(h => h.writer === save.writer && h.ranges.some(([a, b]) => a <= save.seq && b >= save.seq))
}

async function parallel<T>(values: readonly T[], act: (value: T) => Promise<void>, concurrency = 4) {
    let i = 0
    await Promise.all(Array.from({ length: Math.min(values.length, concurrency) }, async () => {
        while (i < values.length) await act(values[i++]!)
    }))
}

// Keep transport failures distinguishable from a missing key, an invalid
// signature, an absent history segment and an account that lost access.
async function network<T>(action: () => Promise<T>, signal?: AbortSignal | null) {
    try { return await action() }
    catch (cause) {
        signal?.throwIfAborted()
        if (cause instanceof TypeError || (cause as { code?: string })?.code === 'ECONNRESET')
            throw new RelayUnavailable('The relay is unavailable', { cause })
        throw cause
    }
}
export function post(data: unknown, signal?: AbortSignal): RequestInit {
    return { method: 'POST', signal: signal ?? null, headers: { 'content-type': 'application/json' }, body: string(data) }
}
// An import page can contain a single 32 MiB save in base64. Renew the
// idle deadline while bytes arrive, with a bounded budget per response.
function download(response: Response, transferred?: () => void) {
    if (!transferred || !response.body) return response
    let received = 0
    return new Response(response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
            received += chunk.byteLength
            // A slow connection can take longer than the idle window to
            // deliver 16 KiB. The observer updates one deadline per pass.
            if (chunk.byteLength && received <= 64 << 20) transferred()
            controller.enqueue(chunk)
        },
    })))
}

export async function json<T>(response: Response, transferred?: () => void): Promise<T> {
    return network(() => download(response, transferred).json() as Promise<T>)
}

export class Stream {
    // Branch journals share the notebook's author counter even after a
    // rotation. Keep the account-local lookup opaque to the storage layer.
    static outboxOwner({ library, key }: Pick<StreamKey, 'library' | 'key'>) {
        return Vault.id(utf8.encode('weft/outbox/v3/' + library + '/' + key.split('.')[0]))
    }

    readonly scope: string
    readonly vault: Vault
    readonly path: string
    readonly cache: LocalLog
    readonly signal: AbortSignal
    readonly stop = new AbortController()
    private state: ClientLog
    private last?: Inventory
    private inlineReads = false
    private readLimit: number | undefined
    private epoch: Uint8Array | null | undefined
    // A failed IDB transaction leaves the verified save in memory. Remember
    // only its position so a retry can fetch it again, without pinning a PDF.
    private readonly unsaved = new Map<string, Pick<Save,'writer'|'seq'>>()
    private verifiedEpoch: Uint8Array | null | undefined
    private verifiedView?: Inventory
    private notice?: { view: Inventory; token: string }
    private fresh?: Pick<Receipt, 'writer' | 'seq' | 'commitment'> & { parent: Inventory; encoded: string }
    private publishing = false
    private listingBase?: { tag: string; epoch: Uint8Array }
    private loading?: Promise<void>
    private generation_: number | undefined
    readonly relay: string
    private serial: Promise<unknown> = Promise.resolve()
    private checkpoints = 0
    private obsolete?: { id: string; proof: ObsoleteCheckpoint }
    private inspectedIndex?: string
    private compared: Inventory | undefined
    preparingPdf = false
    private sealedSinceCheckpoint = 0
    // A series of moves pins the same immutable drawing object. Keep
    // these hints local to this stream, never as durable delivery proof.
    private countedObject: string | undefined
    private uploadedObject: { id: string; generation: number } | undefined
    private lastCheck?: { tag: string; at: number }
    private inspected?: { tag: string; at: number }
    private mismatch = false
    private needsRefill = false
    private appliedRepair: Uint8Array | null | undefined
    private repairs = 0
    get repairCount() { return this.repairs }
    private requestedCheck: string | undefined
    private idleCheckpoint: AbortController | undefined
    policy = false

    constructor(private readonly key: StreamKey, readonly connection: Connection, private readonly source?: Stream) {
        this.scope = key.library
        this.relay = origin(key.relay)
        this.path = root + key.library + '/'
        this.signal = connection.signal ? AbortSignal.any([this.stop.signal, connection.signal]) : this.stop.signal
        this.vault = Vault.from_hex(this.scope, key.key)
        this.state = new ClientLog(this.vault)
        this.generation_ = connection.shared || connection.guest ? 1 : connection.generation
        const parent = connection.lineage ?? this
        this.cache = new LocalLog(connection.store, key.library, parent.scope, {
            seal: bytes => parent.log.seal_local('writer', bytes),
            open: bytes => parent.log.open_local('writer', bytes),
        }, connection.lineage && Stream.outboxOwner(parent.key))
    }

    matches(key: string) { return key === this.key.key }
    events(account: string, displayed?: () => boolean) {
        // A tab can only share wakeups for the same account and stream.
        // Neither a credential nor a raw account ID enters a channel name.
        const id = Vault.id(utf8.encode(string([account, this.relay, this.scope, this.generation])))
        const c = this.connection
        const identify = displayed && c.editor && !c.guest && !c.shared && !c.lineage && !c.budget
        const accept = identify ? 'text/event-stream; weft=revision' : 'text/event-stream'
        return { id, signal: this.signal, open: (signal: AbortSignal) =>
            this.request(this.path + 'events', { signal, headers: { accept } }),
            covers: (token: string) => {
                const view = this.verifiedView
                return !!identify && !!view && this.last === view && this.notice?.view === view && this.notice.token === token &&
                    this.verifiedEpoch !== undefined && !this.disagreement && !this.needsRefill && !this.unsaved.size &&
                    !this.log.held() && !this.log.needs_originals() && this.log.tag() === view.tag && displayed()
            } }
    }
    get log() { this.signal.throwIfAborted(); return this.state }
    get tag() { return this.last?.tag ?? this.log.tag() }
    get generation() { return this.generation_ ?? 0 }
    get anchor() { return this.log.last() }
    get store() { return this.connection.store }
    version() { return this.log.pin() }
    pin(version = '') { return this.log.freeze(version) }
    keys(version = '') { return this.log.keys(version) }
    fingerprint(version: string, key: string) { return this.log.file_hash(version, key) }
    confirmed(id: string) { return !!this.last && this.log.covers(id, string(this.last.have)) }
    private get have(): Have[] { return JSON.parse(this.log.have()) }
    private get epochKey() { return 'v3/' + this.scope + '/changed' }

    // Peer notifications carry no document ID. An unchanged local epoch
    // can suppress a redundant wake, but never proves relay agreement.
    async localChanged() {
        const epoch = await this.store.get(this.epochKey)
        return !epoch || !sameBytes(epoch, this.epoch ?? null) && !sameBytes(epoch, this.verifiedEpoch ?? null)
    }

    close() {
        if (this.stop.signal.aborted) return
        this.stop.abort()
        this.forgetProof()
        this.state.free()
        this.vault.free()
    }

    async request(path: string, init: RequestInit = {}, onceIf?: () => Promise<boolean>, timing?: Timing) {
        const target = new URL(path, this.relay)
        if (target.origin !== this.relay || !target.pathname.startsWith('/api/')) throw Error('Invalid relay path')
        if (this.connection.guest && !target.pathname.startsWith(this.path) && target.pathname !== '/api/shares/access')
            throw Error('Link cannot access that stream')
        const { budget } = this.connection
        const lifetime = init.signal ? AbortSignal.any([this.signal, init.signal]) : this.signal
        const signal = budget?.request(lifetime) ?? lifetime
        const token = await this.connection.token(signal)
        if (!token) throw Error('Notebook is locked')
        const headers = new Headers(init.headers)
        headers.set('authorization', 'Bearer ' + token)
        const send = () => network(() => fetch(target, {
            ...init, headers, signal, credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store',
        }), signal)
        // A fresh foreground append can become ineligible while signing in.
        // Retry it only through ordinary sync with a fresh policy check.
        if (onceIf && !await onceIf()) throw stale()
        signal.throwIfAborted()
        timing?.end('authorize')
        let response = await send()
        timing?.end('waitForReply')
        const wait = Number(response.headers.get('retry-after'))
        if (!budget && !onceIf && response.status === 429 && wait > 0 && wait <= 3) {
            await response.body?.cancel()
            await pause(signal, wait * 1000)
            signal.throwIfAborted()
            timing?.end('retryWait')
            response = await send()
            timing?.end('waitForReply')
        }
        if (budget) response = budget.limit(response)
        if (response.ok) return response
        const { status } = response
        const capacity = (status === 503 || status === 507) &&
            (await response.json().catch(() => null))?.reason === 'capacity'
        if (!response.bodyUsed) await response.body?.cancel()
        if (status === 426) throw new UpdateRequired()
        if (status === 423) throw new TabletRequired()
        if (status === 412) throw stale()
        if (temporarilyUnavailable(response)) throw Object.assign(new RelayUnavailable('Try again when connected'), { status, capacity })
        const message = status === 507 ? 'Library storage is full' : status === 409 ? 'Refresh your library access' :
            status === 401 || status === 403 ? 'Sign in again to continue' : 'Could not complete sync'
        throw Object.assign(Error(message), { status, capacity })
    }

    private prefix() {
        if (!this.inlineReads || this.readLimit || !this.last || this.connection.budget || this.connection.guest ||
            this.needsRefill || this.mismatch || this.unsaved.size || this.log.held()) return
        const have = this.have
        if (!have.length || have.length > 32 || have.some(h => h.ranges.length !== 1 || h.ranges[0]![0] !== 1)) return
        const hint = string(have.map(row => [row.writer, row.ranges[0]![1]]))
        if (hint.length <= 2048) return hint
    }

    private requestInventory(signal?: AbortSignal, prefix?: string) {
        return this.request(this.path + 'inventory', {
            signal: signal ?? null, ...(prefix && { headers: { 'x-weft-have': prefix } }),
        })
    }

    // Start only the authenticated GET. Parsing, installing saves, comparing
    // receipts and sending the outbox all wait for the full policy check.
    prepareRead(signal: AbortSignal, eligible: () => boolean) {
        const pass = syncPass(signal)
        const c = this.connection, prior = this.verifiedView
        if (!pass || editorReads.has(pass) || !c.editor || c.guest || c.shared || c.lineage || c.budget ||
            !prior || this.last !== prior || this.verifiedEpoch === undefined || !eligible()) return
        const prefix = this.prefix()
        if (!prefix || this.log.needs_originals() || this.log.tag() !== prior.tag) return
        const stop = new AbortController()
        const response = this.requestInventory(AbortSignal.any([signal, stop.signal]), prefix)
        // The directory may be slower, fail, or remove this notebook.
        // Leave the original rejection for sync() if it consumes this read.
        void response.catch(() => {})
        const prepared = { stream: this, take: (current: string | undefined) => {
            if (prefix === current && this.last === prior && this.verifiedView === prior &&
                this.generation === prior.generation && eligible()) return response
            stop.abort()
        } }
        editorReads.set(pass, prepared)
        return () => {
            if (editorReads.get(pass) === prepared) editorReads.delete(pass)
            stop.abort()
        }
    }

    inventory(signal?: AbortSignal) {
        return this.readInventory(signal)
    }

    private async readInventory(signal?: AbortSignal, prefix?: string, prepared?: Promise<Response>) {
        // A relay rollback can reject this header at CORS preflight.
        // Re-negotiate on the next plain request if no response arrives.
        if (prefix) this.inlineReads = false
        const response = await (prepared ?? this.requestInventory(signal, prefix))
        // Only a hinted inventory can carry a signed page. Observe it
        // exactly like /read, including the first nonempty chunk.
        type Reply = Inventory & { page?: { saves: Save[] } }
        const view = prefix
            ? await this.receive(signal, progress => json<Reply>(response, progress))
            : await json<Reply>(response)
        this.inlineReads = response.headers.get('x-weft-inline') === '1'
        if (!prefix) delete view.page
        if (Number.isSafeInteger(view.version) && view.version > 3) throw new UpdateRequired()
        if (view.version !== 3 || !Number.isSafeInteger(view.generation) || view.generation < 0 ||
            !hex.test(view.tag) || !Array.isArray(view.checkpoints) || view.checkpoints.some(id => !hex.test(id)))
            throw Error('Invalid stream inventory')
        if (this.generation_ !== undefined && view.generation !== this.generation_)
            throw Object.assign(Error('Refresh library access before syncing'), { status: 409 })
        this.generation_ = view.generation
        this.policy = response.headers.get('x-weft-window') === '1'
        // A wake-up is never a receipt. Associate the hint with this exact
        // response. Only confirmLocal can make that response eligible.
        const revision = response.headers.get('x-weft-revision')
        if (revision && /^(?:0|[1-9]\d{0,15})$/.test(revision) && Number.isSafeInteger(Number(revision)))
            this.notice = { view, token: `${view.generation}.${revision}.${view.tag}` }
        return view
    }

    // Older relays and interrupted checkpoints can fall back to a signed
    // save listing every attachment. Check the whole set before the first GET.
    async previewRequests(ids: Iterable<string>, checkpoint = false) {
        const { budget, lineage } = this.connection
        if (!budget || this.source || lineage) return 0
        let requests = 0
        const seen = new Set<string>()
        for (const id of ids) {
            if (seen.has(id)) continue
            seen.add(id)
            await budget.pause(this.signal)
            if (!hex.test(id)) throw Error('Invalid object reference')
            const present = checkpoint ? await this.cache.checkpointObject(id) : await this.cache.object(id)
            if (!present && ++requests > PreviewBudget.maxAttachments) break
        }
        return requests
    }

    async objects(ids: string[], given?: Units, allowNetwork = true, signal?: AbortSignal, cache: boolean | 'checkpoint' | Map<string, Uint8Array> = true, repair = false) {
        const map = new Map<string, Uint8Array>()
        const budget = this.connection.budget
        if (budget && allowNetwork && !given && ids.length > budget.remainingRequests &&
            await this.previewRequests(ids, cache === 'checkpoint') > budget.remainingRequests)
            throw Error('Preview requires opening the notebook')
        await parallel([...new Set(ids)], async id => {
            signal?.throwIfAborted()
            if (!hex.test(id)) throw Error('Invalid object reference')
            let value = given?.get(id) ?? await (cache === 'checkpoint' ? this.cache.checkpointObject(id) : this.cache.object(id))
            if (!value && this.source) value = await this.source.cache.object(id)
            if (!value && this.connection.lineage) value = await this.connection.lineage.cache.object(id)
            if (repair && value && Vault.id(value) !== id) value = null
            if (!value) {
                if (!allowNetwork) throw Error(this.connection.localOnly && !this.last ? 'Reconnect to open this document' : 'Incomplete local attachment')
                const source = this.connection.lineage?.log.has_object(id) ? this.connection.lineage : this
                const response = await source.request(source.path + 'objects/' + id, { signal: signal ?? null })
                const body = await this.receive(signal, progress =>
                    network(() => download(response, progress).arrayBuffer(), signal))
                if (await attachmentId(body) !== id) throw Error('Incorrect attachment')
                this.signal.throwIfAborted()
                signal?.throwIfAborted()
                value = new Uint8Array(body)
                if (value.byteLength) this.connection.replayProgress?.object?.(id)
                // A save and all its objects are cached atomically by receive.
                // Partial downloads must not displace a working offline book.
                if (cache instanceof Map) cache.set(id, value)
                else if (cache === true) await source.cache.cache(id, value).catch(() => {})
            }
            map.set(id, value)
        }, this.connection.budget?.objectParallelism)
        return map
    }

    async read(version: string, key: string, signal?: AbortSignal): Promise<Uint8Array | undefined> {
        const active = signal ? AbortSignal.any([this.signal, signal]) : this.signal
        active.throwIfAborted()
        if (this.connection.budget) await this.connection.budget.pause(active)
        // A local index is enough to inspect metadata. Missing paper or
        // attachments need an explicit online pull, even for API readers.
        const online = !this.connection.localOnly || !!this.last
        try {
            if (key === 'pdf') {
                const verified = this.log.take_pdf(version)
                if (verified) return verified
            }
            const refs = this.log.read_objects(version, key)
            if (!refs.length) return withBlobs(new Map(), b => this.log.read(version, key, b))
            const paper = key === 'pdf' && this.connection.paper && !this.source && !this.connection.lineage &&
                !this.connection.shared && !this.connection.guest && this.log.reduced()
            const plan = paper && refs.length > 1 && typeof window !== 'undefined' && typeof Worker !== 'undefined'
                ? this.log.pdf_plan(version) : undefined
            const downloaded = paper ? new Map<string, Uint8Array>() : undefined
            const objects = await this.objects(refs, undefined, online, active, downloaded ?? true)
            active.throwIfAborted()
            let bytes: Uint8Array | undefined
            if (plan) {
                const pdf = await readPdf(this.key, plan, objects, active)
                active.throwIfAborted()
                // An unpinned read may have crossed a paper replacement.
                // Retry once at a fixed selection with its own object list.
                if (plan !== this.log.pdf_plan(version)) {
                    if (!version) return this.read(this.log.pin(), key, signal)
                } else if (pdf && pdf.byteLength === JSON.parse(plan).len) bytes = pdf
            }
            bytes ??= withBlobs(objects, b => this.log.read(version, key, b))
            if (bytes && downloaded?.size) await this.cache.cacheObjects(downloaded, refs)
            active.throwIfAborted()
            return bytes
        } catch (cause) {
            active.throwIfAborted()
            if (!this.log.reduced() || !String(cause).includes('Read the original saves')) throw cause
            const pin = this.log.freeze(version)
            await this.originals(active, online)
            active.throwIfAborted()
            return this.read(this.log.remember(pin), key, signal)
        }
    }

    // Only wrap blocking replay calls. Awaited work keeps its idle deadline.
    replayStep<T>(work: () => T): T {
        const run = this.connection.replayProgress?.synchronous
        return run ? run(work) : work()
    }

    // The signed initial import need not be first in local writer order.
    private async initialPaper(raw: string, objects: Map<string, Uint8Array>, signal?: AbortSignal) {
        const original = this.log
        const reader = original.initial_paper(raw)
        if (!reader) return
        try {
            while (true) {
                this.signal.throwIfAborted()
                signal?.throwIfAborted()
                if (this.log !== original) return
                const fresh = this.replayStep(() => reader.step(original, objects))
                if (fresh !== undefined) return fresh
                await inputTurn()
            }
        } catch {
            this.signal.throwIfAborted()
            signal?.throwIfAborted()
            // Leave invalid inputs and unusual layouts to the ordinary verifier.
        } finally { reader.free() }
    }

    private async accept(save: Save, given?: Units, network: boolean | Save[] = false, signal?: AbortSignal, repair?: Uint8Array) {
        const raw = string(save)
        const retry = network && this.unsaved.has(save.commitment)
        if (!this.log.eligible(raw) && !retry) return
        if (this.connection.budget) await this.connection.budget.pause(this.signal)
        // A tail save must be verified as a whole. The grid may not
        // download unrelated attachments merely to reach the cover.
        if (network && this.connection.budget?.checkpointOnly && save.objects.length)
            throw Error('Preview needs an updated checkpoint')
        const objects = await this.objects(save.objects, given, !!network, signal, false, !!repair)
        const fast = this.preparingPdf && this.connection.paper && !this.source && !this.connection.lineage &&
            !this.connection.shared && !this.connection.guest && !this.log.reduced() && objects.size > 1 &&
            typeof window !== 'undefined' && typeof MessageChannel !== 'undefined'
            ? await this.initialPaper(raw, objects, signal) : undefined
        const fresh = fast ?? this.replayStep(() => withBlobs(objects, blobs =>
            this.preparingPdf && objects.size ? this.log.receive_for_pdf(raw, blobs) : this.log.receive(raw, blobs)))
        if (fresh) {
            this.idleCheckpoint?.abort()
            this.sealedSinceCheckpoint += byteLength(save.header) + byteLength(save.body)
            // A large PDF can have a very small signed manifest. The
            // checkpoint records its references, never another full PDF.
            for (const [id, bytes] of objects) {
                if (id !== this.countedObject) this.sealedSinceCheckpoint += bytes.byteLength
                this.countedObject = id
            }
        }
        if (network && (fresh || retry)) {
            this.unsaved.set(save.commitment, { writer: save.writer, seq: save.seq })
            if (Array.isArray(network)) {
                // Only small, attachment-free saves are deferred. Keep each
                // commitment in unsaved until the whole transaction commits.
                network.push(save)
                return
            }
            await this.cache.receive([save], objects, { repair })
            this.unsaved.delete(save.commitment)
        }
        if (fresh) this.connection.replayProgress?.verified?.(this.scope, this.log.count())
        return fresh
    }

    // Only owner editor maintenance may do this extra work. A search,
    // preview, open or sync must not wait for old page backups. Each
    // candidate has a 32 MiB limit. Rotate past unavailable files.
    private backupCursor = 0
    private async checkBackups(signal: AbortSignal) {
        if (!this.connection.editor || this.connection.budget || !this.log.reduced()) return
        const current = this.log
        const groups: string[][] = JSON.parse(current.backup_objects())
        if (!groups.length) return
        const next = AbortSignal.any([signal, AbortSignal.timeout(8000)])
        let updated = false
        for (let i = 0, count = Math.min(2, groups.length); i < count; i++) {
            const ids = groups[this.backupCursor % groups.length]!
            try {
                const parts = await this.objects(ids, undefined, !!this.last, next, !(this.store instanceof MemoryStorage), true)
                if (next.aborted || this.log !== current) break
                withBlobs(parts, b => current.check_backup(b))
                updated = true
            } catch {
                this.backupCursor++
                if (next.aborted || this.log !== current) break
                continue
            }
            // Advance through the initial list. Successful candidates
            // disappear from the next list automatically.
            groups.splice(this.backupCursor % groups.length, 1)
        }
        if (updated && !this.signal.aborted && this.log === current) notifyBrowser(this.store, 'content')
    }

    private forgetProof() {
        this.obsolete?.proof.free()
        delete this.obsolete
    }

    private async checkpointData(id: string, remote: boolean, signal?: AbortSignal) {
        const material = await this.objects([id], undefined, remote, signal, 'checkpoint')
        const manifest = material.get(id)!
        const refs = this.log.checkpoint_objects(id, manifest)
        const parts = await this.objects(refs, undefined, remote, signal, 'checkpoint')
        for (const [k, v] of parts) material.set(k, v)
        return { material, manifest, parts }
    }

    private async resume(ids: string[], view?: Inventory, signal?: AbortSignal) {
        const remote = !!view
        if (this.mismatch || this.connection.guest || this.connection.lineage || this.log.count() || this.obsolete) return
        // A relay may still advertise the signed checkpoint that produced
        // the disagreement. This scope can use locally rebuilt ones instead.
        if (remote && this.appliedRepair) return
        const epoch = this.epoch
        for (const id of ids) {
            try {
                const { material, manifest, parts } = await this.checkpointData(id, remote, signal)
                if (!await this.unchanged(this.appliedRepair ?? null) || this.log.count()) return
                // Preview readers cannot spend their bounded allowance on
                // full history. They may still open a valid fallback.
                const available = view && string(view.have)
                const proof = this.replayStep(() => withBlobs(material, b =>
                    this.connection.budget || this.connection.shared
                        ? this.log.resume(id, b, available)
                        : this.log.resume_or_obsolete(id, b, available)))
                this.inspectedIndex = id
                if (proof) {
                    // A signed selection, never a page or a receipt. Replay
                    // the originals instead of falling back to another prefix.
                    this.obsolete = { id, proof }
                    return
                }
                this.checkpoints = this.log.count()
                this.sealedSinceCheckpoint = 0
                this.countedObject = undefined
                if (remote && epoch !== undefined)
                    await this.cache.checkpoint(id, manifest, parts, null, epoch).catch(() => {})
                this.connection.replayProgress?.verified?.(this.scope, this.checkpoints)
                return
            } catch {
                signal?.throwIfAborted()
                this.signal.throwIfAborted()
                if (this.log.count()) return
                // Optional indexes never substitute for the original saves.
            }
        }
    }

    private async replay() {
        const known = (r: Receipt) => this.log.receipt(r.writer, BigInt(r.seq), r.commitment, r.signature)
        const saves = await this.cache.saved(this.log.count() ? known : undefined)
        const progress = this.connection.replayProgress
        let next = performance.now() + 6
        for (const save of saves) {
            if (progress?.inputTurn && performance.now() >= next) {
                await progress.inputTurn()
                this.signal.throwIfAborted()
                next = performance.now() + 6
            }
            await this.accept(save)
        }
    }

    private async unchanged(token: Uint8Array | null) {
        const [held, repaired] = await this.store.getPair(this.cache.holdKey, this.cache.repairKey)
        return !held && !this.mismatch && sameBytes(token, repaired) && sameBytes(token, this.appliedRepair ?? null)
            && !await this.cache.interrupted()
    }

    private adoptRepair(fresh: Stream, token: Uint8Array) {
        fresh.log.restore_pins(this.log)
        const previous = this.state
        this.state = fresh.state
        fresh.state = previous
        this.appliedRepair = token
        this.mismatch = false
        this.repairs++
        this.checkpoints = 0
        this.sealedSinceCheckpoint = fresh.sealedSinceCheckpoint
        this.countedObject = fresh.countedObject
        this.uploadedObject = undefined
    }

    async local() {
        if (this.loading) return this.loading
        const load = async () => {
            const [before, hold] = await this.store.getPair(this.epochKey, this.cache.holdKey)
            if (hold) this.mismatch = true
            if (this.epoch !== undefined && sameBytes(before, this.epoch)) return
            const [repaired, interrupted] = await Promise.all([this.store.get(this.cache.repairKey), this.cache.interrupted()])
            if (interrupted) this.mismatch = true
            if (!this.log.count()) {
                this.appliedRepair = repaired
                if (repaired && !hold && !interrupted) this.mismatch = false
            } else if (repaired && !hold && !interrupted && !sameBytes(repaired, this.appliedRepair ?? null)) {
                // A sibling tab repaired the scene. Receipts alone look
                // identical, so replay into an empty log before handing off.
                this.mismatch = true
                const fresh = new Stream(this.key, { ...this.connection, signal: this.signal })
                try {
                    await fresh.replay()
                    const [after, held] = await this.store.getPair(this.epochKey, this.cache.holdKey)
                    if (held || !sameBytes(before, after) || fresh.log.held()) return
                    if (!missing(this.have, fresh.have).length) this.adoptRepair(fresh, repaired)
                } finally { fresh.close() }
            }
            const snapshots = await this.cache.checkpoints()
            await this.resume(snapshots)
            // A sleeping tab can outlive both fallback generations. Retry
            // a changed list once before replaying the cached suffix.
            if (snapshots.length && !this.log.count() && !sameBytes(before, await this.store.get(this.epochKey)))
                await this.resume(await this.cache.checkpoints())
            const empty = !this.log.count()
            try {
                await this.replay()
            } catch (cause) {
                // A failed repair can leave a bad confirmed body on disk.
                // Reopen only through a verified, online refill. A damaged
                // pending edit still blocks opening and is never overwritten.
                if (!empty || !this.mismatch || !hold && !interrupted || !(await this.cache.receipts()).length) throw cause
                await this.cache.pending()
                this.state.free()
                this.state = new ClientLog(this.vault)
                this.needsRefill = true
            }
            this.epoch = before
        }
        this.loading = load()
        try { await this.loading } finally { delete this.loading }
    }

    // A tag or a header alone cannot retire a writer. Keep both signed
    // receipts and verify the second packet outside the working log.
    private async inspectMismatch(view: Inventory, signal?: AbortSignal) {
        if (this.inspected?.tag === view.tag && Date.now() - this.inspected.at < 60_000) return
        this.inspected = { tag: view.tag, at: Date.now() }
        const matches = (s: Receipt) => this.log.receipt(s.writer, BigInt(s.seq), s.commitment, s.signature)
        const found = await disputedSlot(view.have, async remaining => {
            const response = await this.request(this.path + 'read', post({ want: page(remaining), headers: true }, signal))
            return (await json<{ saves: Receipt[] }>(response)).saves
        }, matches, async other => {
            const prior = await this.cache.disputedReceipt(other)
            return prior && prior.commitment !== other.commitment && matches(prior) ? prior : undefined
        })
        if (!found) return
        const { other, prior } = found

        const want: Have[] = [{ writer: other.writer, ranges: [[other.seq, other.seq]] }]
        const saves = await this.readSaves(want, signal)
        const packet = saves[0]
        if (saves.length !== 1 || !packet || packet.writer !== other.writer || packet.seq !== other.seq ||
            packet.commitment !== other.commitment || packet.signature !== other.signature || packet.generation > view.generation) return
        this.signal.throwIfAborted()
        const verify = new ClientLog(this.vault)
        try {
            const encoded = string(packet)
            if (!verify.eligible(encoded)) return
            const objects = await this.objects(packet.objects, undefined, true, signal, false, true)
            signal?.throwIfAborted()
            if (!matches(prior) || !withBlobs(objects, b => verify.receive(encoded, b))) return
            await this.cache.isolate(prior, packet, objects, () => !this.signal.aborted && !signal?.aborted)
        } finally { verify.free() }
    }

    // The commit reply alone cannot prove what the relay retained. Reuse a
    // submitted directory save only when applying it to a scratch log exactly
    // reproduces the subsequent inventory. Otherwise fetch the normal suffix.
    private matchesCommit(view: Inventory, save: Save) {
        if (save.objects.length || save.generation !== view.generation || this.disagreement ||
            this.unsaved.size || !includes(view.have, save) || this.log.held()) return false
        const trial = this.log.copy()
        try {
            return withBlobs(new Map(), b => trial.receive(string(save), b)) && !trial.held() &&
                trial.tag() === view.tag && trial.fingerprint(string(view.have)) === view.tag
        } finally { trial.free() }
    }

    private receive<T>(signal: AbortSignal | undefined, load: (progress?: () => void) => Promise<T>) {
        const pass = syncPass(signal)
        return pass ? pass.read(load) : load(this.connection.replayProgress?.transferred)
    }

    private async readSaves(want: Have[], signal?: AbortSignal) {
        const response = await this.request(this.path + 'read', post({ want }, signal))
        return (await this.receive(signal, progress => json<{ saves: Save[] }>(response, progress))).saves
    }

    private async fetchPages(view: Inventory, signal?: AbortSignal, repair?: Uint8Array, submitted?: Save, inline?: Save[], timing?: Timing) {
        for (;;) {
            let durable = this.have
            for (const { writer, seq } of this.unsaved.values()) {
                durable = missing(durable, [{ writer, ranges: [[seq, seq]] }])
            }
            const want = page(missing(view.have, durable), this.readLimit)
            if (!want.length) break
            let saves: Save[]
            if (submitted && includes(want, submitted) && this.matchesCommit(view, submitted)) saves = [submitted]
            else if (inline) saves = inline
            else {
                try {
                    saves = await this.readSaves(want, signal)
                    timing?.end('readBody')
                }
                catch (cause) {
                    // A whole page can exceed even the absolute deadline.
                    // Resume from a single signed save on the next pass,
                    // without truncating a save or ignoring a range hole.
                    if (syncPass(signal)?.expired) this.readLimit = 1
                    throw cause
                }
            }
            inline = undefined
            submitted = undefined
            if (!saves.length || saves.length > 500) throw Error('Incomplete save batch')
            const seen = new Set<string>()
            const progress = this.connection.replayProgress
            const batch: Save[] = []
            let size = 0
            const flush = async () => {
                this.signal.throwIfAborted()
                signal?.throwIfAborted()
                if (!batch.length) return
                await this.cache.receive(batch)
                for (const row of batch) this.unsaved.delete(row.commitment)
                batch.length = size = 0
                this.signal.throwIfAborted()
                signal?.throwIfAborted()
                progress?.verified?.(this.scope, this.log.count())
            }
            for (const s of saves) {
                if (!includes(want, s) || seen.has(s.commitment) || s.generation > view.generation)
                    throw Error('Invalid save range')
                seen.add(s.commitment)
                const bytes = s.header.length + s.body.length
                const group = progress?.inputTurn && !repair && !s.objects.length &&
                    !this.unsaved.has(s.commitment) && bytes <= 128 * 1024
                if (batch.length && (!group || batch.length >= 16 || size + bytes > 128 * 1024)) await flush()
                await this.accept(s, undefined, group ? batch : true, signal, repair)
                if (group) size += bytes
            }
            if (batch.length) await flush()
            timing?.end('verify')
            if (this.readLimit) this.readLimit = this.readLimit < 256 ? this.readLimit * 2 : undefined
        }
        this.readLimit = undefined
        if (this.log.fingerprint(string(view.have)) !== view.tag) {
            try { await this.inspectMismatch(view, signal) }
            catch (cause) {
                signal?.throwIfAborted()
                this.signal.throwIfAborted()
                throw receiptError(cause)
            }
            throw receiptError()
        }
        this.last = view
    }

    private async refresh(signal?: AbortSignal, submitted?: Save, sync = false, timing?: Timing) {
        // A warm response can carry the first encrypted page. Keep the
        // ordinary range, signature, object and fingerprint checks below.
        const prefix = submitted ? undefined : this.prefix()
        const pass = sync ? syncPass(signal) : undefined
        const prepared = pass && editorReads.get(pass)
        let request: Promise<Response> | undefined
        if (pass && prepared?.stream === this) {
            editorReads.delete(pass)
            request = prepared.take(prefix)
        }
        const view = await this.readInventory(signal, prefix, request)
        timing?.end('readBody')
        const saves = view.page?.saves
        const inline = prefix && Array.isArray(saves) && saves.length > 0 && saves.length <= 16 &&
            prefix === this.prefix() ? saves : undefined
        delete view.page
        if (this.needsRefill) {
            const [held, repaired] = await this.store.getPair(this.cache.holdKey, this.cache.repairKey)
            const token = held ?? await this.cache.hold(null, repaired)
            for (const save of await this.cache.pending()) await this.accept(save)
            await this.fetchPages(view, signal, token)
            await this.replay()
            this.needsRefill = false
        }
        if (this.mismatch) {
            const [hold, token] = await this.store.getPair(this.cache.holdKey, this.cache.repairKey)
            if (!hold && token && !sameBytes(token, this.appliedRepair ?? null) && !await this.cache.interrupted()) {
                // A sleeping tab may have missed both the repair and the
                // subsequent eviction of confirmed bodies. Refill originals
                // while preserving local edits and frozen history selections.
                const fresh = new Stream(this.key, { ...this.connection, signal: this.signal })
                try {
                    await fresh.replay()
                    await fresh.fetchPages(view, signal)
                    const [held, latest] = await this.store.getPair(this.cache.holdKey, this.cache.repairKey)
                    if (!held && sameBytes(token, latest) && !fresh.log.held() && !missing(this.have, fresh.have).length)
                        this.adoptRepair(fresh, token)
                } finally { fresh.close() }
            }
        }
        if (!this.log.count()) await this.resume(view.checkpoints, view, signal)
        // The advertised checkpoint may have rotated out. A grid card
        // must never replay the whole book as a substitute.
        if (!this.log.count() && this.connection.budget?.checkpointOnly) throw Error('Preview checkpoint unavailable')
        await this.fetchPages(view, signal, undefined, submitted, inline, timing)
        if (this.log.held()) throw Error('Waiting for missing saves')
        return view
    }

    private guard<T>(op: () => Promise<T>): Promise<T> {
        const task = this.serial.then(() => {
            // Invalidate inside the queue. An earlier pass can still be
            // finishing when a subsequent, failing request is enqueued.
            delete this.notice
            return op()
        })
        this.serial = task.catch(() => {})
        return task
    }

    async pull(signal?: AbortSignal, submitted?: Save) {
        return this.guard(async () => {
            await this.local()
            return this.confirmLocal(await this.refresh(signal, submitted), signal)
        })
    }

    async originals(signal?: AbortSignal, allowNetwork = true) {
        if (!this.log.reduced()) return
        return this.guard(() => this.expand(signal, allowNetwork))
    }

    // The caller already holds the stream guard.
    private async expand(signal?: AbortSignal, allowNetwork = true) {
        if (!this.log.reduced()) return
        if (this.connection.budget?.checkpointOnly) throw Error('Preview requires opening the notebook')
        // Keep the displayed history intact until every signed original
        // is available. An empty cache must not resume this checkpoint again.
        const original = new Stream(this.key, { ...this.connection, signal: this.signal, generation: this.generation_ }, this.source)
        try {
            const before = await this.store.get(this.epochKey)
            await original.replay()
            if (missing(this.have, original.have).length) {
                if (!allowNetwork) throw new RelayUnavailable('Reconnect to open this document')
                await original.fetchPages(await original.inventory(signal), signal)
            }
            // Another tab or this editor could have saved during the fetch.
            // restore_pins checks complete signed coverage again at swap.
            if (!sameBytes(before, await this.store.get(this.epochKey))) await original.replay()
            signal?.throwIfAborted()
            if (original.log.reduced() || original.log.held()) throw Error('Incomplete history')
            original.log.restore_pins(this.log)
            const former = this.state
            this.state = original.state
            original.state = former
            if (original.last) this.last = original.last
        } finally { original.close() }
    }

    // Staging a referenced file cannot publish an edit by itself.
    async stage(sealed: Pick<Sealed, 'objects'>, signal?: AbortSignal, directory?: string) {
        const entries = Array.from(sealed.objects ?? [])
        await parallel(entries, async ([id, value]) => {
            const response = await this.request(this.path + 'objects/' + id, {
                method: 'PUT', body: new Uint8Array(value), signal: signal ?? null,
                headers: { 'content-type': 'application/octet-stream', ...(directory && { 'x-weft-directory': directory }) },
            })
            await response.body?.cancel()
            this.connection.replayProgress?.transferred?.()
            syncPass(signal)?.progress()
        })
    }

    private uploaded(save: Save) {
        const pinned = this.uploadedObject
        return !!pinned && save.generation === pinned.generation &&
            save.objects.length === 1 && save.objects[0] === pinned.id
    }

    // A scheduling hint only. publishFresh must still verify the outbox and policy.
    hasFresh(commitment: string) {
        return this.fresh?.commitment === commitment
    }

    // A single sealed local edit can be submitted against both previously
    // verified inventories. The relay checks them in the append transaction.
    // Even a successful HTTP response leaves the outbox intact for sync(),
    // which alone checks the resulting signed history and marks it delivered.
    async publishFresh(commitment: string, directory: () => string | undefined, signal: AbortSignal) {
        const candidate = this.fresh
        if (!candidate || candidate.commitment !== commitment || this.publishing) return
        const timing = startTiming('upload')
        this.publishing = true
        try {
            await this.guard(async () => {
                timing?.end('uploadQueue')
                if (this.last !== candidate.parent || signal.aborted || !directory()) return
                await this.local()
                // A local editor replay can advance this.epoch during an
                // authentication prompt. Pin the outbox we actually read.
                const before = this.epoch
                const pending = await this.cache.pending(candidate)
                const save = pending[0]
                const selection = directory()
                if (!selection || signal.aborted || pending.length !== 1 || !save || save.commitment !== commitment ||
                    string(save) !== candidate.encoded || save.generation !== candidate.parent.generation || this.mismatch ||
                    this.needsRefill || this.unsaved.size || this.log.held() || this.log.needs_originals() ||
                    !this.log.receipt(save.writer, BigInt(save.seq), save.commitment, save.signature)) return
                const request = post({ saves: [save] }, signal)
                const headers = new Headers(request.headers)
                headers.set('if-match', candidate.parent.tag)
                headers.set('x-weft-directory', selection)
                const current = async () => {
                    const [epoch, held] = await this.store.getPair(this.epochKey, this.cache.holdKey)
                    return !held && !!before && sameBytes(before, epoch) && this.fresh === candidate &&
                        this.last === candidate.parent && directory() === selection
                }
                timing?.end('checkOutbox')
                await json(await this.request(this.path + 'append', { ...request, headers }, current, timing))
                // Encrypted save JSON is ASCII. This counts the request body,
                // not headers, retries, network packets or delivered ink.
                timing?.finish('replied', 'readReply', { count: 1, bytes: (request.body as string).length })
            })
            timing?.finish(signal.aborted ? 'cancelled' : 'deferred', 'checkOutbox')
        } catch (cause) {
            timing?.finish(signal.aborted ? 'cancelled' : 'failed', 'finish')
            throw cause
        } finally {
            // A directory or inventory miss says nothing about the pinned
            // drawing. Let ordinary sync check that reference after refresh.
            if (this.fresh === candidate) delete this.fresh
            this.publishing = false
        }
    }

    async send(rows: Save[], signal?: AbortSignal, directory?: string) {
        for (let at = 0; at < rows.length;) {
            let size = 0
            const saves: Save[] = []
            do {
                const next = rows[at++]!
                size += string(next).length + 1
                // Each receipt advances a resumable prefix. Leave a single
                // large signed save intact up to the relay's 8 MiB limit.
                if (size > (1 << 20) - 128 && saves.length) { at--; break }
                saves.push(next)
            } while (at < rows.length && saves.length < 500)
            const request = post({ saves }, signal)
            if (directory) {
                const headers = new Headers(request.headers)
                headers.set('x-weft-directory', directory)
                request.headers = headers
            }
            const timing = startTiming('upload')
            try {
                const receipt = await json<{ ok: true }>(await this.request(this.path + 'append', request, undefined, timing))
                if (receipt.ok !== true) throw Error('Missing upload receipt')
                timing?.finish('replied', 'readReply', { count: saves.length, bytes: (request.body as string).length })
            } catch (cause) {
                timing?.finish(signal?.aborted ? 'cancelled' : 'failed', 'finish')
                throw cause
            }
            this.connection.replayProgress?.transferred?.()
            syncPass(signal)?.progress()
        }
    }

    async sync(signal?: AbortSignal) {
        const timing = startTiming('sync')
        await this.guard(async () => {
            timing?.end('uploadQueue')
            const previous = this.last?.tag
            await this.local()
            timing?.end('localReplay')
            let view = await this.refresh(signal, undefined, true, timing)
            const pending = await this.cache.pending()
            timing?.end('refresh')
            if (this.connection.guest === 'view' && pending.length) throw Error('Read-only link')
            // A peer can pause a notebook or trash its parent after the
            // local policy check. Bind every stage and append to that same
            // directory. A 409 leaves the outbox intact for the next pass.
            const directory = pending.length ? this.connection.directoryGuard?.() : undefined
            const send: Save[] = []
            const staged = new Set<string>()
            for (let save of pending) {
                if (!this.log.receipt(save.writer, BigInt(save.seq), save.commitment, save.signature)) await this.accept(save)
                if (!includes(view.have, save)) {
                    let objects = await this.objects(save.objects, undefined, false)
                    if (save.generation < view.generation) {
                        const old = string(save)
                        const fresh = await this.cache.retry(save, seed => withBlobs(objects, b =>
                            unpack(this.log.reseal(seed, view.generation, old, b))))
                        if (!fresh) continue
                        save = fresh.save
                        objects = await this.objects(save.objects, fresh.objects, false)
                    }
                    if (save.generation !== view.generation) throw Error('Reconnect before sending edits')
                    if (!this.uploaded(save)) {
                        for (const id of objects.keys()) if (staged.has(id)) objects.delete(id)
                        await this.stage({ objects }, signal, directory)
                        for (const id of objects.keys()) staged.add(id)
                    }
                }
                send.push(save)
            }
            const newSaves = send.filter(s => !includes(view.have, s))
            timing?.end('objects')
            if (newSaves.length) {
                // An object can be removed by repackaging. The relay checks
                // every reference in the append transaction. If an ordinary
                // append fails, stage all its objects on the next pass.
                try { await this.send(newSaves, signal, directory) }
                catch (error) {
                    this.uploadedObject = undefined
                    throw error
                }
                timing?.end('append')
                view = await this.refresh(signal, undefined, false, timing)
                timing?.end('refresh')
            }
            for (const save of send) {
                if (!includes(view.have, save) || !this.log.receipt(save.writer, BigInt(save.seq), save.commitment, save.signature))
                    throw Error('Save was not confirmed')
                await this.cache.ack(save)
            }
            await this.confirmLocal(view, signal)
            // Suppress unchanged background polls. Append request rows are
            // nested within this pass and never stand for confirmation.
            if (pending.length || previous !== view.tag)
                timing?.finish('confirmed', 'confirm', { count: pending.length })
            // An existing receipt proves the original logical history, but
            // another writer may have already repackaged its attachments.
            for (const save of newSaves) {
                if (save.objects.length === 1 && staged.has(save.objects[0]!) && save.generation === view.generation)
                    this.uploadedObject = { id: save.objects[0]!, generation: save.generation }
            }
        }).catch(cause => {
            timing?.finish(signal?.aborted ? 'cancelled' : 'failed', 'finish')
            throw cause
        })
    }

    private async confirmLocal(view: Inventory, signal?: AbortSignal) {
        // fetchPages advances last before the retained receipts are checked.
        // Only the exact inventory that passed that check can be a parent.
        const confirmed = await this.checkReceipts(view, signal)
        this.verifiedView = confirmed
        return confirmed
    }

    private async checkReceipts(view: Inventory, signal?: AbortSignal) {
        // An evicted body leaves behind a signed receipt. Even if two empty
        // histories agree, a fresh tab must check those retained receipts.
        if (this.log.needs_originals()) await this.expand(signal)
        const epoch = await this.store.get(this.epochKey)
        if ((!this.obsolete || this.obsolete.id === view.checkpoints[0]) && this.verifiedEpoch !== undefined &&
            sameBytes(this.verifiedEpoch, epoch) && this.log.tag() === view.tag)
            return view
        const receipts = await this.cache.receipts()
        const pending = new Set((await this.cache.pending()).map(p => p.commitment))
        const needed = receipts.filter(r => !includes(view.have, r) && !pending.has(r.commitment))
        // A fresh browser can go straight to a checkpoint, without saving
        // individual receipt rows. Its signed prefix still fences rollback.
        const missingPrefix = () => this.log.reduced() && !this.log.checkpoint_covered(string(view.have)) ||
            this.obsolete && view.checkpoints[0] === this.obsolete.id && !this.obsolete.proof.covered_by(string(view.have))
        if (needed.length || missingPrefix()) {
            view = await this.inventory(signal)
            if (missingPrefix() || needed.some(r => !includes(view.have, r)))
                throw Error('The relay is missing previously confirmed saves')
            await this.fetchPages(view, signal)
            if (this.log.needs_originals()) await this.expand(signal)
        }
        // A concurrent append might still be waiting for its first upload.
        // The next pass must check that row even if only its marker changed.
        for (const r of receipts) {
            if (pending.has(r.commitment)) continue
            if (!this.log.receipt(r.writer, BigInt(r.seq), r.commitment, r.signature))
                throw Error('Local receipt does not match history')
        }
        this.verifiedEpoch = pending.size ? undefined : epoch
        // A different tablet may already have replaced the advertised
        // summary. Retire only our exact old cache entry after full replay.
        const old = this.obsolete
        if (old && old.id !== view.checkpoints[0]) {
            if (!pending.size && !this.disagreement && !this.unsaved.size &&
                this.log.tag() === view.tag && old.proof.verified_by(this.log)) {
                this.verifiedEpoch = await this.cache.forgetCheckpoint(old.id, epoch, this.appliedRepair ?? null)
                    .catch(() => undefined)
            }
            if (this.obsolete === old) this.forgetProof()
        }
        return view
    }

    // The reservation and the outbox live in one IndexedDB write. The
    // callback can run twice when storage has to make room, so it must not
    // mutate cached editor state or the WASM log.
    private allocate(build: (a: Allocation) => Tx, kind: string, basis: string,
        delivery: 'outbox' | 'conditional', active?: () => boolean, known?: Uint8Array, timing?: Timing) {
        if (this.connection.guest === 'view') throw Error('Read-only link')
        return this.cache.append(a => {
            const { batch, ...report } = build(a)
            timing?.end('preparePage')
            // Native clocks belong to the browser transaction. Rust signs
            // the edit with only the writer reservation.
            const { seed, seq, previous } = a
            const outgoing = this.log.prepare(string({ seed, seq, previous, generation: this.generation, now: Date.now(), kind }), batch, basis)
            timing?.end('seal')
            return { ...unpack(outgoing), ...report }
        }, () => !this.signal.aborted && (!active || active()), delivery, known)
    }

    async append(build: (a: Allocation) => Tx, kind = 'edit', basis = this.version(), active?: () => boolean, timing?: Timing) {
        // Inline inventory is only advertised by relays that already enforce
        // the two conditional write headers. Never accelerate a replay.
        const c = this.connection
        const parent = this.inlineReads && c.editor && !c.guest && !c.shared && !c.lineage && !c.budget &&
            this.verifiedEpoch !== undefined && this.last && this.last === this.verifiedView &&
            this.last.tag === this.log.tag() ? this.last : undefined
        delete this.fresh
        const known = parent && this.epoch
        const sealed = await this.allocate(build, kind, basis, 'outbox', active, known ?? undefined, timing)
        if (timing) {
            timing.durable = true
            timing.end('storage')
        }
        const accepted = await this.accept(sealed.save, sealed.objects)
        timing?.end('localReplay')
        // This advances only local replay. The outbox, hold, directory
        // and relay receipt checks are still necessary.
        if (accepted && sealed.localEpoch && this.epoch === known) this.epoch = sealed.localEpoch
        // A directory race can invalidate a conditional request in flight.
        // Keep large pastes on the normal path so a stale hint does not
        // cost a second upload of the entire drawing.
        if (parent && (!sealed.save.objects.length || this.uploaded(sealed.save)) &&
            sealed.save.header.length + sealed.save.body.length <= (64 << 10)) {
            const { writer, seq, commitment } = sealed.save
            this.fresh = { writer, seq, commitment, parent, encoded: string(sealed.save) }
        }
        return sealed.save.commitment
    }

    // Reserve a real writer slot only for a proposal we will submit. The
    // callback may run twice. WASM takes ownership of the batch each time.
    async propose(input: EditSet | ((a: Allocation) => Tx), kind: string, basis = this.version()) {
        if (typeof input === 'function') return this.allocate(input, kind, basis, 'conditional')
        try { return await this.allocate(() => ({ batch: input.copy() }), kind, basis, 'conditional') }
        finally { input.free() }
    }

    // A local child may propose a conditional move, never attest a remote
    // head. Check retained receipts (including ones whose bodies were
    // evicted) and leave any unsent edits to the normal online path.
    async prepareLocalListing() {
        const epoch = this.epoch
        if (!this.connection.localOnly || this.last || !epoch || this.disagreement || this.unsaved.size ||
            this.log.held() || this.log.needs_originals() || (await this.cache.pending()).length) return false
        for (const r of await this.cache.receipts()) {
            if (!this.log.receipt(r.writer, BigInt(r.seq), r.commitment, r.signature)) return false
        }
        if (!sameBytes(epoch, await this.store.get(this.epochKey))) return false
        this.listingBase = { epoch, tag: this.log.tag() }
        return true
    }

    // Only used on the temporary child opened for a directory edit. Verify
    // the listing in memory, then close the book. The directory transaction
    // must succeed before the caller can install this save in IndexedDB.
    async checkListing(proposal: Sealed, before: string) {
        const epoch = this.last ? this.verifiedEpoch : this.listingBase?.epoch
        if (!epoch || this.disagreement || this.unsaved.size || (this.last ?? this.listingBase)?.tag !== before ||
            this.log.tag() !== before || this.log.held()) return
        await this.accept(proposal.save, proposal.objects)
        if (this.log.held() || !this.log.receipt(proposal.save.writer, BigInt(proposal.save.seq),
            proposal.save.commitment, proposal.save.signature)) return
        return { epoch, tag: this.log.tag(), proposal }
    }

    // Previews and one-off initialization have no durable writer to advance.
    prepare(batch: EditSet, kind: string, from = this.version(), generation = this.generation) {
        if (this.connection.guest === 'view') throw Error('Read-only link')
        return unpack(this.log.prepare(string({
            seed: randomKey(), seq: 1, previous: [0, 0], now: Date.now(), generation, kind,
        }), batch, from))
    }

    async edits(updates: ReadonlyMap<string, Uint8Array | null>, from = this.version()) {
        const result = new Map<string, [Uint8Array | undefined, Uint8Array | undefined]>()
        for (const [key, next] of updates) result.set(key, [await this.read(from, key), next ?? undefined])
        return () => {
            const batch = new EditSet()
            for (const [key, [before, after]] of result) batch.put(key, before, after)
            return batch
        }
    }

    async commit(updates: ReadonlyMap<string, Uint8Array | null>, options: Input = {}) {
        const { from = this.version(), kind = 'edit', guard } = options
        const make = await this.edits(updates, from)
        if (guard) {
            const prepared = await this.propose(make(), kind, from)
            await this.guarded(prepared, guard)
            return prepared.save.commitment
        }
        const id = await this.append(() => ({ batch: make() }), kind, from)
        await this.sync()
        return id
    }

    rotated(key: string, generation: number, catalogueParent?: string) {
        if (this.connection.shared || this.connection.guest || this.generation + 1 !== generation)
            throw Error('Unexpected library key')
        const next = new Stream({ ...this.key, key }, { ...this.connection, generation })
        try {
            const state = this.log.rotate(next.vault, catalogueParent)
            next.state.free()
            next.state = state
            for (const [id, position] of this.unsaved) next.unsaved.set(id, position)
            return next
        } catch (error) { next.close(); throw error }
    }

    async simulate(proposal: Sealed) {
        const preview = new Stream(this.key, { ...this.connection, store: new MemoryStorage(), signal: this.signal }, this)
        try {
            preview.state.free()
            preview.state = this.log.copy()
            await preview.accept(proposal.save, proposal.objects, true)
            return preview
        } catch (err) {
            preview.close()
            throw err
        }
    }

    async guarded(proposal: Sealed, guard: Guard) {
        const { expected, requestId, revoke, finalize } = guard
        const target = this.scope
        if (expected.find(g => g.stream === target)?.tag !== this.log.tag()) throw stale()
        const more = finalize?.stream
        let auxiliary: Sealed | undefined
        if (more && finalize) {
            const batch = await more.edits(new Map([[finalize.key, finalize.value]]))
            auxiliary = await more.propose(batch(), 'branch')
            await more.stage(auxiliary)
        }
        await this.stage(proposal)
        const body = {
            target, expected, requestId, saves: [proposal.save], revoke,
            ...more && auxiliary && { finalize: { target: more.scope, saves: [auxiliary.save] } },
        }
        const submit = async () => json<{ ok: boolean }>(await this.request('/api/shares/merge', post(body)))
        const result = await submit().catch(err => {
            if (err instanceof RelayUnavailable) return submit()
            throw err
        })
        if (!result.ok) throw Error('Branch publication not confirmed')
        await this.accept(proposal.save, proposal.objects, true)
        if (more && auxiliary) await more.accept(auxiliary.save, auxiliary.objects, true)
        await Promise.all([this.pull(), more?.pull()])
        if (!this.confirmed(proposal.save.commitment) || more && auxiliary && !more.confirmed(auxiliary.save.commitment))
            throw Error('Incomplete branch publication')
    }

    get disagreement() { return this.mismatch }

    // Coalesce a burst into one check of the latest confirmed selection.
    // A new exchange during a check queues one more pass, never a second
    // concurrent agreement or checkpoint upload.
    maintain() {
        if (this.connection.guest || this.connection.shared || this.connection.lineage || this.signal.aborted) return
        const tag = this.tag
        if (this.lastCheck?.tag === tag && Date.now() - this.lastCheck.at < 60_000) return
        const idle = this.requestedCheck === undefined
        if (this.requestedCheck !== tag) this.idleCheckpoint?.abort()
        this.requestedCheck = tag
        if (idle) void this.runMaintenance()
    }

    private async runMaintenance() {
        await pause(this.signal, 1200)
        const tag = this.requestedCheck
        if (this.signal.aborted || tag !== this.tag || tag !== this.log.tag()) {
            this.requestedCheck = undefined
            return
        }
        const pass = new AbortController()
        try {
            const signal = AbortSignal.any([this.signal, pass.signal, AbortSignal.timeout(30_000)])
            await this.checkBackups(signal)
            if (signal.aborted || tag !== this.tag || tag !== this.log.tag()) return
            if (await this.verifyPeers(signal) === 'conflict') return
            if (signal.aborted || tag !== this.tag || this.disagreement) return
            // A checkpoint is optional. A multi-megabyte snapshot taken
            // mid-drag can monopolize the same uplink as the next save.
            // Check peers on the usual cadence, yield the upload to new work.
            if (this.connection.editor) {
                const idle = this.idleCheckpoint = new AbortController()
                try {
                    const background = AbortSignal.any([signal, idle.signal])
                    if (this.checkpointDue()) await pause(background, 3000)
                    if (!background.aborted && tag === this.tag && tag === this.log.tag()) await this.checkpoint(background)
                } finally { this.idleCheckpoint = undefined }
            } else await this.checkpoint(signal)
        } catch {
            // Optional work. Retry on an ordinary exchange, without polling.
        } finally {
            // A failed parallel upload may leave other requests in flight.
            pass.abort()
            this.lastCheck = { tag, at: Date.now() }
            const changed = tag !== this.requestedCheck
            this.requestedCheck = undefined
            if (changed) this.maintain()
        }
    }

    async verifyPeers(signal?: AbortSignal) {
        this.compared = undefined
        const view = this.last
        if (!view || this.connection.guest || this.connection.shared || this.connection.lineage ||
            !this.log.count() || this.log.held() || this.log.tag() !== view.tag) return
        const key = this.cache.verifierKey
        const seed = await this.store.update([key], ([prior]) => {
            if (prior) return { result: new TextDecoder().decode(this.log.open_local('verifier', prior)), writes: [] }
            const value = randomKey()
            return { result: value, writes: [[key, this.log.seal_local('verifier', new TextEncoder().encode(value))],
                [this.cache.readyKey, Uint8Array.of(1)]] }
        }, { evict: false })
        const current = () => !this.signal.aborted && !signal?.aborted && this.log.tag() === view.tag
        if (!current()) return
        let [hold, repaired] = await this.store.getPair(this.cache.holdKey, this.cache.repairKey)
        if (!sameBytes(this.appliedRepair ?? null, repaired)) this.mismatch = true
        if (hold || await this.cache.interrupted()) this.mismatch = true
        if (!current()) return
        const ours: Agreement = JSON.parse(this.log.agreement(seed, view.generation))
        const { peers } = await json<{ peers: Agreement[] }>(await this.request(this.path + 'agreement', post(ours, signal)))
        if (!current() || !Array.isArray(peers) || peers.length > 4) return
        let failed = false
        const compare = (log: ClientLog) => {
            let matched = false
            for (const peer of peers) {
                if (peer?.generation !== view.generation || peer.tag !== view.tag || peer.writer === ours.writer) continue
                let result
                try { result = log.compare(string(peer)) } catch { failed = true; continue }
                if (result === 'conflict') return 'conflict'
                if (result === 'equal' || result === 'normalized') matched = true
            }
            // A match cannot settle a hold while another applicable report
            // failed verification. This also applies to a fresh replay.
            return matched && !failed ? 'checked' : 'waiting'
        }
        const verdict = compare(this.log)
        if (verdict === 'waiting') {
            if (!failed && !this.mismatch) this.compared = view
            return verdict
        }
        if (verdict === 'conflict' || this.mismatch) {
            // Protect the local copy before the first fallible read. The
            // fresh log receives originals only, never a checkpoint. Cache
            // each verified original before replacing the displayed state.
            this.mismatch = true
            if (verdict === 'conflict' || !hold) hold = await this.cache.hold(hold, repaired)
            if (!current()) return
            const fresh = new Stream(this.key, { ...this.connection, signal: this.signal })
            try {
                await fresh.fetchPages(view, signal, hold)
                if (!current() || fresh.log.held()) return
                if (compare(fresh.log) !== 'checked') return 'conflict'
                fresh.log.restore_pins(this.log)
                if (!await this.cache.release(hold, current) || !current()) return
                this.adoptRepair(fresh, hold)
                notifyBrowser(this.store, 'content')
                if (verdict === 'conflict') {
                    const corrected = JSON.parse(this.log.agreement(seed, view.generation))
                    await this.request(this.path + 'agreement', post(corrected, signal)).catch(() => {})
                }
            } finally { fresh.close() }
        }
        if (!failed && current() && !this.mismatch) this.compared = view
        return 'checked'
    }

    // The directory transaction has already published the original save.
    // Never race a newer checkpoint, an edit, a repair or a key change.
    async publishInitialIndex(index: import('./import-source').InitialIndex, signal: AbortSignal) {
        const view = await this.inventory(signal)
        if (view.tag !== index.tag || view.checkpoints.length || !await this.unchanged(null)) return
        await this.stage({ objects: new Map([[index.info.id, index.manifest]]) }, signal)
        if (await this.unchanged(null)) await this.confirmIndex(index.info, signal, index.tag)
    }

    private async confirmIndex(info: unknown, signal?: AbortSignal, guard?: string) {
        const request = post(info, signal)
        if (guard) request.headers = { ...request.headers, 'if-match': guard }
        const accepted = await json<{ ok: boolean }>(await this.request(this.path + 'checkpoints', request))
        if (!accepted.ok) throw Error('Checkpoint not confirmed')
    }

    // A tab with a full journal never calls resume on a new relay index.
    // Inspect it once during idle maintenance without adopting its state.
    private async inspectIndex(view: Inventory, signal?: AbortSignal) {
        const id = view.checkpoints[0]
        if (!id || this.obsolete || this.inspectedIndex === id || this.connection.budget ||
            this.log.reduced() || !this.log.revised_projection()) return
        this.inspectedIndex = id
        try {
            const { material } = await this.checkpointData(id, true, signal)
            if (this.last?.checkpoints[0] !== id || this.obsolete || this.signal.aborted || signal?.aborted) return
            const scratch = new ClientLog(this.vault)
            try {
                const proof = withBlobs(material, b => scratch.resume_or_obsolete(id, b, string(view.have)))
                if (proof) this.obsolete = { id, proof }
            } finally { scratch.free() }
        } catch {
            signal?.throwIfAborted()
            this.signal.throwIfAborted()
            // Do not retry a missing or invalid manifest on each idle pass.
        } finally {
            // An interrupted read says nothing about the manifest.
            if (signal?.aborted && this.inspectedIndex === id) delete this.inspectedIndex
        }
    }

    private checkpointDue() {
        return this.log.count() >= this.checkpoints + 256 || this.sealedSinceCheckpoint >= 1024 * 1024
    }

    async checkpoint(signal?: AbortSignal) {
        if (this.connection.guest || this.connection.shared || this.connection.lineage || this.connection.budget ||
            !this.log.can_checkpoint() ||
            this.disagreement || this.unsaved.size || !this.last || this.last.tag !== this.log.tag()) return
        const view = this.last, tag = view.tag, epoch = this.verifiedEpoch
        const due = this.checkpointDue()
        if (!due && this.compared === view && epoch !== undefined) await this.inspectIndex(view, signal)
        const old = this.obsolete
        if (old) {
            if (this.compared !== view || epoch === undefined || old.id !== view.checkpoints[0] ||
                this.log.fingerprint(string(view.have)) !== tag || !old.proof.verified_by(this.log)) return
        } else if (!due) return
        const token = this.appliedRepair ?? null
        const current = async () => await this.unchanged(token) &&
            (!old || epoch !== undefined && sameBytes(epoch, await this.store.get(this.epochKey)) &&
                old === this.obsolete && this.compared === view && this.last === view) &&
            !this.signal.aborted && !signal?.aborted && !this.disagreement &&
            this.last?.tag === tag && this.log.tag() === tag
        if (!await current()) return
        const coveredBytes = this.sealedSinceCheckpoint
        const index = this.log.checkpoint(randomKey(), this.generation)
        const info = JSON.parse(index.info())
        const objects = collect(index.blobs())
        const manifest = objects.get(info.id)!
        const count = this.log.count()
        await this.stage({ objects }, signal)
        if (!await current() || this.log.count() !== count) return
        try {
            // The stream's tag does not change when another device
            // publishes an index. Compare both values at commit time.
            await this.confirmIndex(info, signal, old && tag + ':' + old.id)
        } catch (error) {
            if (!old || (error as { status?: number })?.status !== 412) throw error
            if (this.compared === view) this.compared = undefined
            return
        }
        if ((!old && this.checkpoints >= count) || !await this.unchanged(token) || this.signal.aborted || signal?.aborted) return
        if (old && this.obsolete === old) this.forgetProof()
        this.checkpoints = count
        // Edits made during the upload belong to the next interval.
        this.sealedSinceCheckpoint -= coveredBytes
        this.countedObject = undefined
        objects.delete(info.id)
        if (epoch !== undefined) await this.cache.checkpoint(info.id, manifest, objects, token, epoch, old?.id)
    }

    async prune(signal?: AbortSignal) {
        return !!await this.evict(signal)
    }

    // Verify an idle, complete local copy without downloading a newer
    // version while the browser is already trying to make room.
    async evict(signal?: AbortSignal, idle = () => true): Promise<Eviction | undefined> {
        await this.local()
        if (this.disagreement) return
        const copies = await this.cache.saved()
        if (!idle() || (await this.cache.pending()).length) return
        type Proof = Pick<Save, 'writer' | 'seq'> & Partial<Pick<Save, 'seal' | 'generation'>>
        const check = new Map<string, Proof>(copies.map(save => [save.commitment, save]))
        // A PDF opened from a signed checkpoint can have local chunks
        // but no local save bodies. Require their exact IDs in authenticated
        // relay headers before letting quota cleanup remove them.
        const detached = new Set(this.log.reduced() ? await this.cache.objectIds() : [])
        for (const save of copies) for (const id of save.objects) detached.delete(id)
        if (detached.size) {
            const sources: [string, number, string][] = JSON.parse(this.log.checkpoint_sources([...detached]))
            for (const [writer, seq, id] of sources) if (!check.has(id)) check.set(id, { writer, seq })
        }
        if (!check.size) return
        const view = await this.inventory(signal)
        if (!this.log.checkpoint_covered(string(view.have)) || copies.some(s => !includes(view.have, s) ||
            !this.log.receipt(s.writer, BigInt(s.seq), s.commitment, s.signature))) return
        const verified = new Set<string>()
        while (check.size) {
            const part = [...check.values()].slice(0, 500).sort((a, b) => a.writer === b.writer ?
                a.seq - b.seq : a.writer < b.writer ? -1 : 1)
            const want: Have[] = []
            for (const { writer, seq } of part) {
                if (want.at(-1)?.writer !== writer) want.push({ writer, ranges: [] })
                want.at(-1)!.ranges.push([seq, seq])
            }
            const verify = async () => json<{ saves: (Save & {bodyHash:string})[] }>(
                await this.request(this.path + 'read', post({ want, headers: true }, signal)))
            const { saves } = await verify().catch(error => {
                if (!(error instanceof RelayUnavailable) || !idle()) throw error
                return verify()
            })
            if (!saves.length) return
            for (const header of saves) {
                const expected = check.get(header.commitment)
                // A reseal can preserve the signed logical change but use
                // different object IDs. Only evict what refill can retrieve.
                if (!expected || header.writer !== expected.writer || header.seq !== expected.seq ||
                    expected.seal && (header.generation !== expected.generation || header.seal !== expected.seal) ||
                    !includes(view.have, header) || header.generation > view.generation ||
                    !this.log.receipt(header.writer, BigInt(header.seq), header.commitment, header.signature)) return
                this.log.header(string(header))
                for (const id of header.objects) verified.add(id)
                check.delete(header.commitment)
            }
        }
        signal?.throwIfAborted()
        if (await this.cache.prune(copies, idle, verified))
            return { copies, attachments: [...detached].filter(id => verified.has(id)) }
    }

    // If even the last eviction could not fit the attempted write, refill
    // exactly what was removed. Never evict another notebook to do so.
    async refill({ copies, attachments }: Eviction, signal?: AbortSignal) {
        for (const save of copies) {
            const objects = await this.objects(save.objects, undefined, true, signal, false)
            signal?.throwIfAborted()
            this.signal.throwIfAborted()
            await this.cache.receive([save], objects, { evict: false })
        }
        // Keep the peak refill buffer bounded to one chunk.
        for (const id of attachments) await this.objects([id], undefined, true, signal)
    }
}

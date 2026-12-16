// Browser workers and scripts share the same encrypted journal. The caller
// owns the credential and supplies authorization separately for each request.
import { temporarilyUnavailable } from './offline'
import { bytesToUuidLE, RmDocument, readBlocks, buildTree, type Group } from '../../packages/rm-format/src/index'
import { checkText, editPageText, MAX_TEXT_UNITS, PageTextError, pageText, parseTextPage } from '../../packages/sync-engine/src/page-text'
import { validPlacement } from '../../packages/sync-engine/src/image-publication'
import { applyOps, hasLayer, sameEditInputs, type LocalOp, type ApplyResult } from '../../packages/sync-engine/src/apply-ops'
import type { PageJournal } from '../../packages/sync-engine/src/offline-session'
import { isPageOverlay, type OverlayDocument } from '../../packages/sync-engine/src/types'
import init, { Action, Changes, DraftReplay, History, Vault, Kind, create_api_key, parse_api_key, parse_recovery_key, read_directory, edit_listing, new_catalogue, document_pages, page_index, revise_pages, set_template, independent_move, changed_fields, valid_image, merge_conflict } from '../target/revisions/weft_revisions.js'
import { IdbStorage, MemoryStorage, sameBytes, type KeyValueStorage } from '../../packages/sync-engine/src/storage'

export { init, Action, Changes, IdbStorage, MemoryStorage }
export type NotebookKey = { relay: string; library: string; key: string }
export type PageSource = {
    docType: 'pdf' | 'epub'
    fileIndex: number | null
    pdfId: string | null
    epubId?: string | null
    zoom: { centerX: number; pageWidth: number; pageHeight: number } | null
}
export type RevisionInfo = {
    revision: string; branch: string; parent: string | null; source: string | null; confirmed: boolean
    action: 'Edit' | 'Fork' | 'Merge' | 'Restore' | 'Adopt' | 'Replica' | 'Part' | 'Rotate' | 'Mirror' | 'Import' | 'Retire'
}
type Header = { id: string; parent: string; branch: string }
type Upload = [scope: string, branch: string, parent: string, id: string, ciphertext: string]

// A browser can enroll a sealed credential in the same transaction as
// the directory it opens. Other clients keep their existing key handling.
export type Enrollment = { root: string; anchor: string; before: string | null; envelope: string }
type Enroll = (profile: string) => Promise<Enrollment>
type Rotation = [...Upload, tips: string[]]
// Only the hosted, read-only handoff can reuse previously checked journals.
// A checkpoint never contains a key, password, ticket or notebook content.
export type TransferProgress = {
    before: string; checked: number; total: number
    receipt?: { revision: string; pins: [string, string][]; verified: number }
}
type Report = (progress: TransferProgress) => Promise<void>
const evict = Symbol()
const cached = Symbol()
const confirmPins = Symbol()
type TabletPins = [string, string[]][]
const profileLimit = 1 << 20
function profileDirectory(library: string, key: string, relay: string, from: string, pins?: TabletPins) {
    const directory = { library, key, from, ...pins?.length && { pins } }
    // Exact length before minting a device token or updating a profile.
    if (encode({ directory, sync: { relay, token: '', replica: '' } }).length + 68 + 32 > profileLimit)
        throw Error('Tablet profile too large')
    return directory
}
const rotate = Symbol()
const editListing = Symbol()
type ListingPatch = { name?: string; parent?: string; pinned?: boolean }
type Token = () => Promise<string>
// On reconnect the signed-in owner can confirm an active tablet grant by
// its digest. Only an explicit null keeps the credential in the local file.
type PairTablet = (before?: string) => Promise<string | null>
const INLINE_LIMIT = 4096

// Cancelling one exchange must not cancel a shared credential refresh.
async function credential(token: Token, signal?: AbortSignal) {
    const value = await waitForToken(token, signal)
    if (!value) throw Error('Notebook is locked')
    if (/^ch[kde]_|weft_(?:local|http)_/i.test(value.trim())) throw Error('Use an encrypted API key')
    return value
}

async function waitForToken(token: Token, signal?: AbortSignal) {
    if (!signal) return token()
    signal.throwIfAborted()
    let abort: () => void
    const stopped = new Promise<never>((_, reject) => {
        abort = () => reject(signal.reason)
        signal.addEventListener('abort', abort)
    })
    try {
        return await Promise.race([token(), stopped])
    } finally {
        signal.removeEventListener('abort', abort!)
    }
}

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

/** The first revision of a native one-page notebook. */
export function blankNotebook(document: string, name: string, parent = '', page: string = crypto.randomUUID()) {
    return firstPage(document, name, parent, page).changes
}

function firstPage(document: string, name: string, parent: string, page: string, media?: Media) {
    if (typeof document !== 'string' || !uuid.test(document) || typeof name !== 'string' ||
        typeof page !== 'string' || typeof parent !== 'string' || parent === 'trash' || document.toLowerCase() === parent.toLowerCase())
        throw Error('Invalid notebook')
    const pages = media?.pdfPages
        ? Array.from({ length: media.pdfPages }, (_, fileIndex) => ({ id: crypto.randomUUID(), fileIndex }))
        : [{ id: page }]
    const [metadata, content] = decode(new_catalogue(encode({
        name: name.trim(), parent, createdTime: Date.now(), pdfPages: media?.pdfPages, orientation: media?.landscape ? 'landscape' : 'portrait',
        pages,
    })))
    const changes = new Changes()
    if (!media) changes.put('document', undefined, new TextEncoder().encode(document))
    changes.put('metadata', undefined, encode(metadata))
    changes.put('content', undefined, encode(content))
    if (!media) changes.put(page + '/ink', undefined, RmDocument.empty(crypto.randomUUID()).serialize())
    return { changes, pages, metadata: JSON.stringify(metadata) }
}

const pieceSize = 16 * 1024 * 1024
type PdfCopy = { source: string; revision: string; destinations: (number | null)[] }
type Media = { file: Blob; pdfPages?: number; landscape?: boolean; copy?: PdfCopy }
const annotations = Symbol()
const duplicate = Symbol()
export type ShapeMatch = { source: string; target: string; shapes: number; pages: number }
type NewBook = { entry: Entry; initial: Upload[]; parts: Uint8Array[] }
const transfer = Symbol()
const cacheImport = Symbol()

async function prepareBook(library: Library, key: NotebookKey, document: string, name: string, parent: string, signal: AbortSignal, media?: Media): Promise<NewBook> {
    const page = crypto.randomUUID()
    const count = media?.pdfPages
    const { changes, metadata, pages } = firstPage(document, name, parent, page, media)
    const history = new History(vaultFor(key))
    const parts: Uint8Array[] = []
    const branch = key.library
    try {
        if (media) {
            const { file, copy } = media
            let batch = new Changes(), size = 0
            const flush = () => {
                if (parts.length >= 12) throw Error('Too many annotations for one import')
                parts.push(history.import_part(branch, batch))
                batch = new Changes()
                size = 0
            }
            const put = (key: string, data: Uint8Array) => {
                if (size && size + data.length > pieceSize) flush()
                // A logical file may span two packets. The second is an
                // append to the same file, just as on the tablet.
                const before = data.length > pieceSize ? data.subarray(0, pieceSize) : undefined
                if (before) {
                    batch.put(key, undefined, before)
                    flush()
                }
                batch.put(key, before, data)
                size += data.length - (before?.length ?? 0)
            }
            try {
                batch.put('document', undefined, new TextEncoder().encode(document))
                const field = count ? 'pdf' : page + '/ink'
                // Sources above the journal's 32 MiB file limit use numbered pieces.
                const step = file.size > pieceSize * 2 ? pieceSize : file.size
                for (let offset = 0; offset < file.size; offset += step) {
                    signal.throwIfAborted()
                    put(offset ? field + '.' + offset / step : field,
                        new Uint8Array(await file.slice(offset, offset + step).arrayBuffer()))
                }
                if (copy) {
                    const { book } = await library.open(copy.source, 'online', signal)
                    try {
                        for await (const [key, bytes] of book[annotations](copy, pages)) {
                            signal.throwIfAborted()
                            put(key, bytes)
                        }
                        changes.put('api/pdf', undefined, encode(copy))
                    } finally { book.close() }
                }
                if (size) flush()
            } finally { batch.free() }
            parts.push(history.import_part(branch, changes))
        }
        const packet = media ? history.finish_import(branch) : history.prepare(branch, 'new', Action.Edit, '', changes)
        const revision = Vault.id(packet)
        const entry: Entry = { document, metadata, book: { library: branch, key: key.key, revision, kind: count ? 'pdf' : 'notebook' } }
        const initial: Upload[] = []
        let previous = 'new'
        for (const part of parts) {
            const id = Vault.id(part)
            initial.push([branch, branch, previous, id, part.length <= 128 * 1024 ? base64(part) : ''])
            previous = id
        }
        initial.push(upload(branch, branch, previous, revision, packet))
        return { entry, parts, initial }
    } finally { history.free() }
}

function base64(bytes: Uint8Array) {
    let raw = ''
    for (let i = 0; i < bytes.length; i += 8192) raw += String.fromCharCode(...bytes.subarray(i, i + 8192))
    return btoa(raw)
}

function upload(scope: string, branch: string, parent: string, id: string, bytes: Uint8Array): Upload {
    return [scope, branch, parent, id, base64(bytes)]
}

function vaultFor({ library, key }: NotebookKey) {
    if (typeof library !== 'string' || typeof key !== 'string') throw Error('Invalid notebook key')
    return Vault.from_hex(library, key)
}

function tabletConnection(relay: string, token: string, replica = crypto.randomUUID().replaceAll('-', '')) {
    if (typeof token !== 'string' || !/^che_[0-9a-f]{64}$/.test(token)) throw Error('Invalid tablet token')
    return { relay, token, replica }
}

// Save the tablet profile and separate recovery file with mode 0600.
// An existing credential can enable sync on a previously offline notebook.
export function createTabletEnrollment(trustedRelay: string, document: string, token: string, credential = newNotebookKey(trustedRelay)) {
    vaultFor(credential).free()
    if (typeof document !== 'string' || !uuid.test(document)) throw Error('Invalid tablet enrollment')
    const { library, key } = credential
    const relay = origin(trustedRelay)
    if (relay !== origin(credential.relay)) throw Error('Unexpected relay')
    return {
        profile: { encrypted: [{ document, library, key }], sync: tabletConnection(relay, token) },
        keyFile: JSON.stringify({ version: 1, relay, library, key, document, revision: null }),
    }
}

function receiptId(header: Uint8Array): string {
    const { id } = decode(header)
    if (typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id)) throw Error('Invalid local receipt')
    return id
}

class EditorConflict extends Error {}
type EditorTip = { writer: string; tip: string }
type CanvasSave = { previous: EditorTip[]; writer: string; parent: string; fork?: true }

function encodeTips(tips: EditorTip[]) {
    return encode(tips.length === 1 ? tips[0]!.tip : tips.map(s => s.tip))
}

function decodeTips(value: Uint8Array): string[] {
    const saved = decode(value)
    const tips = Array.isArray(saved) ? saved : [saved]
    if (!tips.length || !tips.every(id => typeof id === 'string' && /^[0-9a-f]{64}$/.test(id))) throw Error('Invalid draft tip')
    return tips
}

function samePaper(a?: PageSource, b?: PageSource) {
    return a?.docType === b?.docType && a?.fileIndex === b?.fileIndex && a?.pdfId === b?.pdfId && a?.epubId === b?.epubId
}

function parseOverlay(data?: Uint8Array): OverlayDocument {
    if (!data) return { shapes: [] }
    let overlay: unknown
    try { overlay = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data)) }
    catch { throw Error('Invalid page overlay') }
    if (!isPageOverlay(overlay)) throw Error('Invalid page overlay')
    return overlay
}

const pageNameKey = (page: string) => 'page-' + page + '/name'

function checkPageName(name: string) {
    checkText(name)
    if (!name.trim() || name.length > 256) throw Error('Enter a name up to 256 characters')
}

export function pageNameFile(page: string, name: string): [string, Uint8Array] {
    checkPageName(name)
    return [pageNameKey(page), new TextEncoder().encode(name)]
}

function itemName(name: string) {
    checkText(name)
    // Match both ECMAScript trim and Rust's Unicode whitespace rule.
    name = name.replace(/^[\s\u0085]+|[\s\u0085]+$/gu, '')
    if (!name) throw Error('Invalid library entry')
    return name
}

type Folder = { document: string; metadata: string }
// Shared browser Trash owner, encoded as a writer ID so existing tablet
// readers understand the marker. Only a tablet may clear its own marker.
const browserTrash = '776566742d7765622d74726173682d31' // weft-web-trash-1

type Entry = Folder & { trashed_by?: string[]; excluded?: true; indexed?: string; book?: { library: string; key: string; revision: string; kind: 'notebook' | 'pdf' | 'epub' } }
const guard = Symbol()

// Only direct exclusions belong in the encrypted directory. Rust computes
// inherited choices and Trash membership on the validated folder tree.
function listing(bytes?: Uint8Array) {
    const [entries, view]: [Entry[], { excluded: string[]; trash: string[] }] =
        bytes ? decode(bytes) : [[], { excluded: [], trash: [] }]
    return { entries, excluded: new Set(view.excluded), trash: new Set(view.trash) }
}

function directory(entries: Entry[], library: string) {
    entries.sort((a, b) => a.document < b.document ? -1 : a.document > b.document ? 1 : 0)
    const bytes = encode(entries)
    return { bytes, ...listing(read_directory(bytes, library)) }
}

export type TabletStatus = 'tablet' | 'requested' | 'returning'
export type TabletSyncStatus = {
    device: string
    ageMs?: number
    syncConfirmed?: true
    display?: 'awake' | 'asleep'
    pairedPending?: number
    transferring?: number
    phase: 'waiting' | 'checking' | 'syncing' | 'stalled' | 'paired' | 'oversized' | 'synced' | 'empty' | 'disconnected'
    scanned?: number
    confirmed?: number
    pending?: number
}
export type SyncWindow = { free: boolean; limit: number; paused: boolean; capacity: boolean }
type Availability = SyncWindow & { status: [string, TabletStatus][] }
// A notebook can belong to two libraries, or be opened with its own key.
// Share the last known holds by opaque scope across tabs and registrations.
type Holds = { plans: Record<string, SyncWindow>; status: Record<string, TabletStatus> }
// This disposable IndexedDB namespace never enters the notebook LRU.
// Retain many small covers without increasing the thumbnail byte budget.
const covers = 'covers/'

// FIFO bounded by both entries and bytes. A delayed response cannot overwrite
// another tab's replacement, or cause the editor to reclaim notebook space.
async function cacheCover(store: KeyValueStorage, path: string, old: Uint8Array | null,
    next: Uint8Array | null, signal: AbortSignal) {
    for (;;) {
        const [index, packet] = await store.getPair(covers, path)
        if (signal.aborted || !sameBytes(packet, old)) return
        const sizes = new Map<string, number>(index ? decode(index) : [])
        sizes.delete(path)
        if (next) sizes.set(path, next.length)
        let total = [...sizes.values()].reduce((sum, size) => sum + size, 0)
        const writes: [string, null][] = []
        for (const [name, size] of sizes) {
            if (total <= (16 << 20) && sizes.size <= 512) break
            if (!name.startsWith(covers)) return
            total -= size
            sizes.delete(name)
            writes.push([name, null])
        }
        const result = await store.commitSave?.({ optional: true, mayWrite: () => !signal.aborted,
            expected: [index, packet], checkpoint: [[covers, encode([...sizes])], [path, next]], writes })
        if (result !== 'conflict') return
    }
}

const windowKey = (relay: string) => 'availability/' + origin(relay)
const holds = (bytes: Uint8Array | null): Holds => bytes ? decode(bytes) : { plans: {}, status: {} }
const visitKey = (key: NotebookKey) => 'visited/' + key.relay + '/' + key.library + '/'
const scopeBatch = 8192
type WindowAction = { request: string } | { open: string[] }
const windowControl = Symbol()
const usage = Symbol()

function availability(value: unknown): Availability {
    const { free, limit, paused, capacity, status } = value as Availability
    if (typeof free !== 'boolean' || !Number.isSafeInteger(limit) || limit < 0 ||
        typeof paused !== 'boolean' || typeof capacity !== 'boolean' ||
        !Array.isArray(status) || status.length > scopeBatch || status.some(row =>
            !Array.isArray(row) || row.length !== 2 || typeof row[0] !== 'string' ||
            !/^[0-9a-f]{32}$/.test(row[0]) || !['tablet','requested','returning'].includes(row[1])))
        throw Error('Invalid notebook availability')
    return { free, limit, paused, capacity, status }
}

export class TabletRequired extends Error {
    readonly status = 423
    constructor() { super('Open this item on your tablet to sync it') }
}

type Access = 'online' | 'local' | 'prefer-online'
type OpenMode = Access | { preview: Access } | { pdf: Access }
class RelayUnavailable extends Error {}

// Fetch can resolve at the headers and lose the connection while reading.
// Keep decoding and verification outside the transport error boundary.
function interrupted(error: unknown, signal?: AbortSignal) {
    return !signal?.aborted && (error instanceof TypeError || (error as { code?: string } | null)?.code === 'ECONNRESET')
}

// One encrypted directory points to independent notebook histories. Its
// revision changes when the library changes, regardless of how often we draw.
type Proof = { file: string; key: ReturnType<typeof parse_recovery_key> }
type OpenLibrary = ReturnType<typeof listing> & {
    proof?: Proof | undefined
    root: Notebook; key: NotebookKey; token: Token; store: KeyValueStorage; signal: AbortSignal | undefined
    tip: string; bytes: Uint8Array
}

// A tab saving a draft and another activating a new key cannot both
// assume the draft was included. Share the lock for ordinary writes.
const changing = new WeakSet<KeyValueStorage>()
async function keyLock<T>(store: KeyValueStorage, exclusive: boolean, work: () => Promise<T>) {
    if (store instanceof IdbStorage && globalThis.navigator?.locks)
        return navigator.locks.request('weft-key-change', { mode: exclusive ? 'exclusive' : 'shared', ifAvailable: true }, lock => {
            if (!lock) throw Error('A key change or a save is already in progress')
            return work()
        })
    if (exclusive && store instanceof IdbStorage) throw Error('Changing keys requires Web Locks')
    if (changing.has(store)) throw Error('Change already in progress')
    if (!exclusive) return work()
    changing.add(store)
    try { return await work() } finally { changing.delete(store) }
}

// An offline import has a pinned directory but no account enrollment yet.
export async function importApiKey(file: Blob, relay: string) {
    await init()
    const text = await readRecoveryFile(file)
    readKey(text, relay)
    if (JSON.parse(text).version !== 2) throw Error('Choose the library key from the offline import.')
    return (token: string) => create_api_key(new TextEncoder().encode(text), relay, token)
}

// The portable key stays local. The SDK retains only the split values
// needed for recovery and account authorization.
export function apiAccess(secret: string, relay: string) {
    let access
    try {
        if (typeof secret !== 'string' || secret.length > recoveryLimit * 2) throw Error()
        relay = origin(relay)
        access = parse_api_key(secret, relay)
    } catch { throw Error('Invalid API key or relay') }
    const { authorization, file } = access
    access.free()
    return (store: KeyValueStorage, signal?: AbortSignal) =>
        Library.recover(file, relay, async () => authorization, store, signal)
}

export class Library {
    static async fromApiKey(secret: string, relay: string, store: KeyValueStorage, signal?: AbortSignal) {
        return apiAccess(secret, relay)(store, signal)
    }

    apiKey(authorization: string) {
        return create_api_key(new TextEncoder().encode(this.keyFile), this.#current.key.relay, authorization)
    }

    #children = new AbortController()
    #imports = new WeakMap<Blob, { identity: string; prepared: NewBook }>()
    #session: OpenLibrary | undefined
    #verified: string | undefined

    private constructor(session: OpenLibrary) {
        this.#session = session
        const { store } = session
        if (store instanceof IdbStorage && globalThis.navigator?.locks) {
            store.makeRoom = only => Library.#makeRoom(store, session, () =>
                !this.#children.signal.aborted && this.#session === session, only)
        }
    }

    #availability: SyncWindow | undefined
    #unavailable: Holds['status'] = {}
    #check = 0
    #directoryChanged = false
    #heldWrites = new Set<string>()

    get heldEdits() {
        const paused: string[] = [], trash: string[] = []
        if (this.#heldWrites.size) for (const item of this.list()) {
            if (!this.#heldWrites.has(item.document)) continue
            if (item.trashed) trash.push(item.metadata.visibleName)
            else if (item.excluded) paused.push(item.metadata.visibleName)
        }
        return { paused, trash }
    }

    get pausedEdits() { return this.heldEdits.paused }

    get syncWindow() { return this.#availability && { ...this.#availability } }

    // Independent of refresh. An old or offline relay must never block a
    // directory update, and a report is not a backup or a save receipt.
    async tabletStatus(signal?: AbortSignal): Promise<TabletSyncStatus[]> {
        const session = this.#current
        const { key, token } = session
        const lifetime = AbortSignal.any([this.#children.signal, ...[session.signal, signal].filter(s => !!s)])
        const authorization = 'Bearer ' + await credential(token, lifetime)
        const response = await fetch(key.relay + '/api/encrypted/' + key.library + '/status', {
            headers: { authorization }, signal: lifetime, credentials: 'omit', cache: 'no-store', redirect: 'error',
        })
        if (!response.ok) throw Error('Tablet status unavailable')
        const reports = await response.json()
        lifetime.throwIfAborted()
        if (this.#session !== session || !Array.isArray(reports)) return []
        const vault = Vault.from_hex(key.library, key.key)
        const result: TabletSyncStatus[] = []
        try {
            for (const report of reports) {
                const { device, ageMs, sealed } = report ?? {}
                if (typeof device !== 'string' || !uuid.test(device)) continue
                if (sealed == null && ageMs == null) {
                    result.push({ device, phase: 'waiting' })
                    continue
                }
                if (!Number.isSafeInteger(ageMs) || ageMs < 0 ||
                    typeof sealed !== 'string' || !/^(?:01[0-9a-f]{98}|02[0-9a-f]{130})$/.test(sealed)) continue
                const packet = bytes(sealed)
                let data
                try { data = vault.open(Kind.TabletStatus, Vault.id(packet), packet) } catch {
                    // A previous key generation is no longer a current report.
                    result.push({ device, phase: 'waiting' })
                    continue
                }
                if (data.length !== 9) continue
                const mode = data[0]! & 15, screen = data[0]! >> 4
                if (mode > 6 || screen > 2) continue
                const view = new DataView(data.buffer, data.byteOffset, data.length)
                // A copy waiting on reMarkable can also have a confirmed
                // Weft upload. Only extended reports identify active transfers.
                const extended = mode === 5 || mode === 6
                const scanned = extended ? view.getUint16(1) : view.getUint32(1)
                const pending = extended ? view.getUint16(3) : mode === 3 ? 0 : view.getUint32(5)
                const transferring = extended ? view.getUint16(5) : undefined
                const pairedPending = extended ? view.getUint16(7) : mode === 3 ? view.getUint32(5) : 0
                if (pending > scanned || mode === 2 && scanned > 0 && !pending ||
                    mode === 3 && !pairedPending || (mode === 4 || extended) && !pending ||
                    transferring !== undefined && (transferring > pending || mode === 6 && transferring)) continue
                const phase = ageMs > 150_000 ? 'disconnected' : mode === 0 ? 'checking'
                    : mode === 2 ? 'oversized' : mode === 3 ? 'paired' : mode === 4 || mode === 6 ? 'stalled'
                    : pending ? 'syncing' : scanned ? 'synced' : 'empty'
                result.push({ device, ageMs, phase,
                    // A disconnected tablet can still have a completed last scan.
                    ...(mode === 1 && scanned > 0 && !pending && { syncConfirmed: true as const }),
                    ...(screen && phase !== 'disconnected' && { display: screen === 1 ? 'awake' : 'asleep' }),
                    ...(pairedPending && { pairedPending }),
                    ...(transferring !== undefined && phase !== 'disconnected' && { transferring }),
                    ...((mode === 1 || scanned > 0) && { scanned, confirmed: scanned - pending, pending }) })
            }
            return result
        } finally { vault.free() }
    }

    #apply(value: Holds) {
        const plan = value.plans[this.#current.key.library]
        const changed = JSON.stringify(plan) !== JSON.stringify(this.#availability) ||
            JSON.stringify(value.status) !== JSON.stringify(this.#unavailable)
        this.#availability = plan
        this.#unavailable = value.status
        return changed
    }

    async #checkWindow(action?: WindowAction, signal?: AbortSignal,
        visit?: [string, Uint8Array], retries = 2): Promise<boolean> {
        const session = this.#current
        const { root, key, store, tip, entries } = session
        const path = windowKey(key.relay)
        const guard = visit?.[0] ?? key.relay + '/api/encrypted/' + key.library + '/cursor'
        const attempt = ++this.#check
        const active = () => attempt === this.#check && session === this.#session &&
            !signal?.aborted && !session.signal?.aborted
        const current = () => active() && session.tip === tip
        const [cached, pointer] = await store.getPair(path, guard)
        if (visit && !sameBytes(visit[1], pointer)) return false
        const scopes = entries.flatMap(entry => entry.book ? [entry.book.library] : [])
        let result
        try {
            result = await root[windowControl](tip, scopes, action, signal)
        } catch (error) {
            // Another tablet can list a book between pulling the directory
            // and reading availability. Never rebase a proof of opening it.
            if (!retries || visit || action && 'open' in action || (error as { status?: number })?.status !== 409 ||
                !current() || !await this.#pullDirectory(signal) || !active()) throw error
            if (action) {
                const item = entries.find(e => e.book?.library === action.request)
                if (!item || !session.entries.some(e => e.document === item.document && e.book?.library === action.request)) throw error
                this.#guard(item.document, true)
            }
            await this.#checkWindow(action, signal, undefined, retries - 1)
            return true
        }
        if (!current()) return false
        const next = holds(cached)
        if (!result) return this.#apply(next)
        const { status, ...plan } = result
        next.plans[key.library] = plan
        for (const scope of scopes) delete next.status[scope]
        for (const [scope, state] of status) next.status[scope] = state
        const bytes = encode(next)
        // A delayed response cannot clear another tab's newer hold or visit.
        if (visit || !sameBytes(bytes, cached)) {
            const saved = await store.commitSave?.({
                expected: [cached, pointer], checkpoint: [[path, bytes], [guard, visit ? null : pointer]],
                writes: [], mayWrite: current,
            })
            if (!saved) throw Error('Missing atomic storage')
            if (saved !== 'committed') return this.#readWindow()
        }
        return current() && this.#apply(next)
    }

    async #readWindow() {
        const { store, key } = this.#current
        const attempt = ++this.#check
        const cached = await store.get(windowKey(key.relay))
        return attempt === this.#check && this.#apply(holds(cached))
    }

    async requestSync(document: string, signal?: AbortSignal) {
        this.#guard(document, true)
        const entry = this.#current.entries.find(item => item.document === document)
        if (!entry?.book || !this.#unavailable[entry.book.library]) throw Error('Item already available')
        await this.#checkWindow({ request: entry.book.library }, signal)
    }

    // Only an editable foreground visit creates a marker. Its confirmed
    // live head can make room for a queued edit after an offline visit.
    async markOpened(document: string, book: Notebook, offline = false) {
        const { key, store, entries } = this.#current
        const entry = entries.find(item => item.document === document)?.book
        if (!entry || !book.head(entry.library)) throw Error('Wrong notebook')
        this.#guard(document)
        await book.viewed()
        if (!this.#availability?.free || this.#current.key !== key || this.#unavailable[entry.library]) return
        const marker = visitKey(key) + entry.library
        await store.set(marker, encode(crypto.randomUUID()))
        if (!offline && !book.editorUpdate()) await this.#renew(entry, book)
    }

    async #renew(entry: NonNullable<Entry['book']>, book: Notebook, signal?: AbortSignal) {
        const { key, store } = this.#current
        const marker = visitKey(key) + entry.library
        const viewed = await store.get(marker)
        const tip = book.head(entry.library)
        if (!viewed || !tip || !book.hasRevision(tip) || this.#unavailable[entry.library]) return
        if (!this.#availability?.paused && ((await book.pending()).length ||
            await store.get('outbox/' + key.relay + '/api/encrypted/' + entry.library))) return
        await this.#checkWindow({ open: [entry.library, entry.revision, tip] }, signal, [marker, viewed])
    }

    // Run only on quota pressure. Verification and background sync can
    // populate a notebook without making it more recent than one you read.
    static async #makeRoom(store: IdbStorage, session: OpenLibrary, valid: () => boolean, only?: string) {
        if (!navigator.onLine || !valid() || session.signal?.aborted) return false
        const limit = AbortSignal.timeout(15000)
        const { entries, key } = session
        const candidates = await Promise.all(entries.map(async entry => {
            if (!entry.book) return
            const prefix = key.relay + '/api/encrypted/' + entry.book.library + '/'
            if (only && only !== prefix) return
            const [view, cursor] = await store.getPair(prefix + 'view', prefix + 'cursor')
            if (!cursor || only && view) return
            const order = view ? Number(new TextDecoder().decode(view)) : 0
            if (Number.isFinite(order)) return { entry, prefix, view, order }
        }))
        const active = (deadline = limit) => !deadline.aborted && valid() && !session.signal?.aborted && session.entries === entries
        for (const item of candidates.filter(x => x !== undefined).sort((a, b) => a.order - b.order)) {
            if (!active()) break
            const { entry, prefix, view } = item
            const freed = await store.whenIdle(prefix, () => Notebook[evict](session, entry, store, view, active, limit)).catch(() => false)
            if (freed) return freed
        }
        return false
    }

    get #current() {
        if (!this.#session) throw Error('Library closed')
        this.#session.signal?.throwIfAborted()
        return this.#session
    }

    static async create(relay: string, token: Token, store: KeyValueStorage, signal?: AbortSignal, enroll?: Enroll) {
        const key = newNotebookKey(relay)
        const root = await Notebook.open(key, token, store, signal)
        try {
            const empty = encode([])
            const tip = await root.commitDirectory('new', undefined, empty, undefined, enroll &&
                (revision => enroll(JSON.stringify({ version: 2, ...key, revision }))))
            const library = new Library({ root, key, token, store, signal, tip, bytes: empty, ...listing() })
            // The root is committed. A failed status read must not orphan its key.
            await library.#checkWindow().catch(() => {})
            return library
        } catch (error) {
            root.close()
            throw error
        }
    }

    static async recover(file: string, relay: string, token: Token, store: KeyValueStorage, signal?: AbortSignal, mode: Access = 'online') {
        relay = origin(relay)
        const parsed = parseKey(file, relay)
        let root
        const previous = store instanceof IdbStorage ? store.makeRoom : undefined
        try {
            const { document, revision, library } = parsed
            if (document || !revision) throw Error('Expected a library key')
            const key = { relay, library, key: parsed.key }
            const proof = parsed.pinned() ? { file, key: parsed } : undefined
            if (mode !== 'local' && store instanceof IdbStorage && globalThis.navigator?.locks) {
                store.makeRoom = async only => {
                    if (only) return false
                    if (!navigator.onLine || signal?.aborted) return false
                    const prior = await Notebook[cached](key, token, store, signal)
                    try {
                        const pin = prior.head(library)
                        if (!pin) return false
                        // Newer recovery files can name books this directory
                        // hasn't seen. Require the pins on candidates and unlock.
                        const old = await Library.#read(prior, library, pin)
                        return await Library.#makeRoom(store, { root: prior, key, token, store, signal, proof, ...old }, () => true)
                    } finally { prior.close() }
                }
            }
            root = await Notebook.open(key, token, store, signal, mode)
            const snapshot = await Library.#read(root, library, revision, proof)
            const opened = new Library({ root, key, token, store, signal, proof, ...snapshot })
            try { await opened.#checkWindow() }
            catch (error) {
                if (mode !== 'prefer-online' || !(error instanceof RelayUnavailable)) throw error
                await opened.#readWindow()
            }
            if (!proof) parsed.free()
            return opened
        } catch (error) {
            if (store instanceof IdbStorage) {
                if (previous) store.makeRoom = previous
                else delete store.makeRoom
            }
            parsed.free()
            root?.close()
            throw error
        }
    }

    static async #read(root: Notebook, library: string, pin: string, proof?: Proof) {
        const tip = root.directoryHead(pin)
        if (!tip) throw Error('Incomplete library history')
        const read = async (at: string) => {
            const bytes = await root.read(at, 'directory')
            if (!bytes) throw Error('Missing directory')
            const view = proof ? proof.key.read_directory(bytes, at) : read_directory(bytes, library)
            return { tip: at, bytes, ...listing(view) }
        }
        if (proof && pin === proof.key.revision && tip !== pin) await read(pin)
        return read(tip)
    }

    async refresh(signal?: AbortSignal) {
        const changed = await this.#pullDirectory(signal)
        const availability = await this.#checkWindow(undefined, signal)
        signal?.throwIfAborted()
        // A failed window read must not consume the directory change, even
        // when a second pull happened inside the window check itself.
        const dirty = this.#directoryChanged
        this.#directoryChanged = false
        return availability || changed || dirty
    }

    async #pullDirectory(signal?: AbortSignal) {
        const { root, tip, key } = this.#current
        await root.pull(true, signal)
        if (root.directoryHead(tip) === tip) return false
        const snapshot = await Library.#read(root, key.library, tip, this.#current.proof)
        signal?.throwIfAborted()
        // A concurrent refresh may already have installed a newer snapshot.
        if (this.#current.tip === tip || root.directoryHead(tip) === snapshot.tip) {
            Object.assign(this.#current, snapshot)
            this.#directoryChanged = true
        }
        return true
    }

    get id() { return this.#current.key.library }

    get keyFile() {
        const { key, tip, proof } = this.#current
        return proof?.file ?? JSON.stringify({ version: 2, ...key, revision: tip })
    }

    // A hosted-only export can omit books that have never left the tablet.
    // Check the directory online and keep every existing proof. Only
    // verifiedKeyFile can certify the latest revisions of all notebooks.
    async hostedExportKey() {
        await this.refresh()
        return this.#verified ?? this.keyFile
    }

    // Templates are a separate sealed file in the root journal. A notebook
    // key alone cannot fetch another tablet's collection.
    templates() {
        const { root, tip } = this.#current
        return root.read(tip, 'templates')
    }

    // Recovery can keep the original proof while a notebook is away. Every
    // open checks that same proof, including the first open after its return.
    async verifyPins({ deferUnavailable = false } = {}) {
        const { proof, entries } = this.#current
        if (!proof) return 0
        const saved = new Set(JSON.parse(proof.file).pins.map(([id]: [string]) => id))
        let deferred = 0
        for (const { document, book } of entries) {
            if (!book || !saved.has(book.library)) continue
            try { (await this.#open(document)).book.close() }
            catch (error) {
                if (!deferUnavailable || !(error instanceof TabletRequired) || !this.#unavailable[book.library]) throw error
                deferred++
            }
        }
        return deferred
    }

    // Export and rotation use the same complete inventory, including Trash.
    async #openForKey({ document, metadata }: Entry, cached = false) {
        const child = cached
            ? await this.#open(document, 'local').catch(() => this.#open(document))
            : await this.#open(document)
        try {
            if (!(await child.book.pending()).length) return child
            const { trash, excluded } = this.#current
            const name = JSON.parse(metadata).visibleName
            const reason = trash.has(document) ? 'Restore “' + name + '” or its folder from Trash so this browser can sync its edits.'
                : excluded.has(document) ? 'Resume sync for “' + name + '” in Settings → Storage & sync.'
                : 'Sync pending edits to “' + name + '” first.'
            throw Object.assign(Error(reason), { pendingDocument: document })
        } catch (error) { child.book.close(); throw error }
    }

    // No directory rewrite. Each child is read independently and closed before
    // the next one opens. Failure never returns a partial or downgraded proof.
    async verifiedKeyFile() {
        await this.refresh()
        const { key, root, entries, tip } = this.#current
        const pins: [string, string[]][] = []
        let size = 0
        for (const entry of entries) {
            if (!entry.book) continue
            const { book, library } = await this.#openForKey(entry)
            try {
                const pair: [string, string[]] = [library, book.confirmedTips()]
                size += JSON.stringify(pair).length + 1
                if (size > recoveryLimit) throw Error('Recovery key too large')
                pins.push(pair)
            } finally { book.close() }
        }
        await this.refresh()
        if (this.#current.tip !== tip || root.directoryHead(tip) !== tip) throw Error('Library changed')
        if (pins.some(([scope]) => this.#unavailable[scope])) throw new TabletRequired()
        pins.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
        const file = JSON.stringify({ version: 3, ...key, revision: tip, pins })
        readKey(file, key.relay)
        this.#verified = file
        return file
    }

    #directory() {
        const { key: { library, key, relay }, tip, proof } = this.#current
        const file = this.#verified ?? proof?.file
        // Registration proves which revision to fetch. A tablet-only book
        // can have a registration before its first upload ever completes.
        return profileDirectory(library, key, relay, tip, file && JSON.parse(file).pins)
    }

    tabletProfile(token: string) {
        return { directory: this.#directory(), sync: tabletConnection(this.#current.key.relay, token) }
    }

    get hasChangedKey() { return this.#current.key.key.includes('.') }

    // Validate locally before issuing a credential. A different writer
    // cannot reopen this tablet's journal or deliver its offline edits.
    async pairTablet(pair: PairTablet, file?: string) {
        const prior = file === undefined ? undefined : this.renewTablet(file)
        const directory = prior?.directory ?? this.#directory()
        const known = this.#verified ?? this.#current.proof?.file
        const saved: TabletPins = prior && known ? JSON.parse(known).pins : []
        const { key, tip, entries, token, signal } = this.#current
        // Only query the feed for known receipts. An archived book keeps its
        // pins so the tablet can check them when it returns.
        const scopes = new Map(entries.flatMap(e => e.book ? [[e.book.library, e.book] as const] : []))
        const required = directory.pins ?? []
        for (const [scope, tips] of JSON.stringify(saved) === JSON.stringify(required) ? required : [...saved, ...required]) {
            const book = scopes.get(scope)
            if (!book) throw Error('Missing registered notebook')
            if (!this.#unavailable[scope]) await Notebook[confirmPins]({ ...book, relay: key.relay }, tips, token, signal)
        }
        if (tip !== this.#current.tip || this.#children.signal.aborted) throw Error('Library changed')
        const issued = await pair(prior && Vault.id(new TextEncoder().encode(prior.sync.token)))
        if (prior && issued === null) return prior
        if (!issued) throw Error('Invalid tablet token')
        return { directory, sync: tabletConnection(key.relay, issued, prior?.sync.replica) }
    }

    reconnectTablet(file: string, pair: PairTablet) { return this.pairTablet(pair, file) }

    // Keep this tablet's original writer and enrollment point across key changes.
    renewTablet(file: string) {
        const { root, key: { library, key, relay }, tip } = this.#current
        const { directory, sync } = readTabletProfile(file, relay)
        const { pins } = directory
        const invalid = Error('Choose the original tablet profile for this library')
        if (this.#children.signal.aborted || directory.library !== library ||
            directory.key !== key && !key.startsWith(directory.key + '.') ||
            root.directoryHead(directory.from) !== tip) throw invalid
        if (pins !== undefined) {
            readKey(profileKey(directory, relay), relay)
            const scopes = new Set(this.#current.entries.map(e => e.book?.library))
            if (!pins.length || pins.some(([scope]) => !scopes.has(scope))) throw invalid
        }
        return { directory: profileDirectory(library, key, relay, directory.from, pins), sync }
    }

    async syncedSizes(signal?: AbortSignal) {
        const { entries, root, trash, excluded } = this.#current
        const docs = new Map<string, string>()
        for (const { book, document } of entries) {
            if (book && !this.#unavailable[book.library] && !trash.has(document) && !excluded.has(document))
                docs.set(book.library, document)
        }
        const scopes = [...docs.keys()].sort()
        const result = new Map<string, number>()
        for (let i = 0; i < scopes.length; i += scopeBatch) {
            const batch = scopes.slice(i, i + scopeBatch)
            const bytes = await root[usage](batch, signal)
            if (!Array.isArray(bytes) || bytes.length !== batch.length ||
                bytes.some(n => n !== null && (!Number.isSafeInteger(n) || n <= 0))) throw Error('Invalid usage')
            batch.forEach((scope, j) => { if (bytes[j] !== null) result.set(docs.get(scope)!, bytes[j]) })
        }
        return result
    }

    // Changes to an individual book need not advance the directory head.
    watchBrowserChanges(refresh: (field: BrowserField) => void) {
        const { store } = this.#current
        if (!(store instanceof BrowserStorage)) return
        const tabs = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('weft-cards-' + this.id) : undefined
        if (tabs) tabs.onmessage = event => refresh(event.data)
        store.changed = field => {
            // Never broadcast names, dates, sizes, or document identifiers.
            tabs?.postMessage(field)
            refresh(field)
        }
        return () => {
            store.changed = undefined
            tabs?.close()
        }
    }

    // The browsing cache is local. Sorting must never count as opening a file.
    async browserDates(mode: 'lastOpened' | 'lastModified') {
        const { key, entries, store } = this.#current
        const times = new Map<string, number>()
        if (store instanceof IdbStorage) {
            const books = entries.filter(entry => entry.book)
            const suffix = mode === 'lastOpened' ? '/view' : '/cache/modified'
            await store.readBatch(books.map(entry => key.relay + '/api/encrypted/' + entry.book!.library + suffix), (bytes, index) => {
                const time = bytes && Number(new TextDecoder().decode(bytes))
                if (time && Number.isFinite(time)) times.set(books[index]!.document, time)
            })
        }
        return times
    }

    list(visibleOnly = false) {
        const { entries, tip, excluded, trash } = this.#current
        return entries.filter(({ document }) => !visibleOnly || !trash.has(document) && !excluded.has(document))
            .map(entry => {
                const { document, book, indexed } = entry
                const metadata = JSON.parse(entry.metadata)
                return {
                    document, metadata, kind: book?.kind ?? 'folder',
                    listingRevision: indexed ?? book?.revision ?? tip,
                    ...(trash.has(document) && { trashed: true }),
                    ...(entry.trashed_by?.length === 1 && (entry.trashed_by[0] === 'legacy' || entry.trashed_by[0] === browserTrash) &&
                        !trash.has(metadata.parent) && !excluded.has(metadata.parent) && { restoreRevision: tip }),
                    ...(excluded.has(document) && { excluded: entry.excluded ? 'item' as const : 'folder' as const }),
                    ...(book && this.#unavailable[book.library] && { availability: this.#unavailable[book.library]! }),
                }
            })
    }

    // Mark only the folder. Directory visibility already follows parents,
    // preserving nested items, earlier deletions and each book's history.
    async trashFolder(document: string, revision: string) {
        const { entries, tip } = this.#current
        if (revision !== tip || !this.list(true).some(i => i.document === document && i.kind === 'folder'))
            throw Object.assign(Error('Folder changed'), { status: 409 })
        await this.#save(tip, entries.map(entry => entry.document === document
            ? { ...entry, trashed_by: [browserTrash] } : entry))
    }

    async restoreItem(document: string, revision: string) {
        const { entries, tip } = this.#current
        if (revision !== tip || !this.list().some(i => i.document === document && i.restoreRevision === tip))
            throw Object.assign(Error('Trash changed'), { status: 409 })
        await this.#save(tip, entries.map(entry => {
            if (entry.document !== document) return entry
            const { trashed_by, ...rest } = entry
            return rest
        }))
    }

    // Use only the unlocked directory. A preview never opens or renews a book.
    async cover(document: string, mode: Access = 'online', signal?: AbortSignal) {
        const session = this.#current
        const { entries, store, key, token } = session
        const book = entries.find(item => item.document === document)?.book
        if (!book) return
        const eligible = () => {
            if (this.#session !== session || session.excluded.has(document) ||
                this.#unavailable[book.library]) return false
            const current = session.entries === entries ? book : session.entries.find(item => item.document === document)?.book
            return current?.library === book.library && current.key === book.key
        }
        if (!eligible()) return
        const lifetime = AbortSignal.any([this.#children.signal, ...[session.signal, signal].filter(s => !!s)])
        const url = key.relay + '/api/encrypted/' + book.library + '/cover'
        const path = covers + url
        const old = await store.get(path).catch(() => null)
        lifetime.throwIfAborted()
        let data = old, id = old && Vault.id(old)
        if (mode !== 'local') {
            const authorization = 'Bearer ' + await credential(token, lifetime)
            if (!eligible()) return
            const result = await fetch(url, {
                signal: lifetime, credentials: 'omit', cache: 'no-store', redirect: 'error',
                headers: { authorization, ...(id && { 'if-none-match': '"' + id + '"' }) },
            }).catch(error => {
                if (mode !== 'prefer-online' || !interrupted(error, lifetime)) throw error
                return null
            })
            if (result?.status === 404 || result?.status === 423) {
                if (old) await cacheCover(store, path, old, null, lifetime).catch(() => {})
                return
            }
            if (result?.status === 200) {
                const next = result.headers.get('etag')?.match(/^"([0-9a-f]{64})"$/)?.[1]
                if (!next || !result.body) return
                let left = (4 << 20) + 57
                const stream = result.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
                    transform(chunk, controller) {
                        if ((left -= chunk.length) < 0) throw Error('Invalid cover')
                        controller.enqueue(chunk)
                    },
                }))
                try {
                    data = new Uint8Array(await new Response(stream).arrayBuffer())
                    id = next
                } catch (error) {
                    if (mode !== 'prefer-online' || !interrupted(error, lifetime)) throw error
                }
            } else if (result && !(mode === 'prefer-online' && temporarilyUnavailable(result)) &&
                (result.status !== 204 || result.headers.get('etag') !== '"' + id + '"')) return
        }
        lifetime.throwIfAborted()
        if (!id || !data || data.length > (4 << 20) + 57 || !eligible()) return
        const vault = Vault.from_hex(book.library, book.key)
        try {
            const image = vault.open(Kind.Cover, id, data)
            if (image.length > (4 << 20) || !valid_image('cover.png', image)) return
            if (data !== old) await cacheCover(store, path, old, data, lifetime).catch(() => {})
            if (!lifetime.aborted && eligible()) return { id, image }
        } finally { vault.free() }
    }

    async setSync(document: string, enabled: boolean) {
        const { tip, entries, excluded, trash } = this.#current
        const entry = entries.find(item => item.document === document)
        if (typeof enabled !== 'boolean' || !entry || trash.has(document) || excluded.has(JSON.parse(entry.metadata).parent))
            throw Error('Check the parent folder first')
        if (!!entry.excluded === !enabled) return
        const updated = { ...entry }
        if (enabled) delete updated.excluded
        else updated.excluded = true
        await this.#save(tip, entries.map(item => item === entry ? updated : item))
    }

    #guard(document: string, recall = false) {
        const { key, tip, trash, excluded } = this.#current
        if (excluded.has(document) || !recall && trash.has(document))
            throw Object.assign(Error('Sync is off for this item'), { status: 423 })
        return key.library + '/' + tip
    }

    // Keep the document ID across retries. The first page and its key
    // become reachable together, even when a reply is lost.
    async createItem(kind: 'notebook' | 'folder', name: string, parent = '', document: string = crypto.randomUUID()) {
        if (kind !== 'notebook' && kind !== 'folder') throw Error('Invalid library entry')
        return this.#create(kind, name, parent, document)
    }

    async importPdf(name: string, parent: string, document: string, file: Blob, pages: number, landscape = false, copy?: PdfCopy) {
        if (!Number.isSafeInteger(pages) || pages < 1 || pages > 650 || file.size > 8 * pieceSize ||
            !(await file.slice(0, 1024).text()).includes('%PDF-')) throw Error('Invalid PDF')
        const plan = copy && { source: copy.source, revision: copy.revision, destinations: [...copy.destinations] }
        return this.#create('pdf', name, parent, document, { file, pdfPages: pages, landscape, ...plan && { copy: plan } })
    }

    async importPage(name: string, parent: string, document: string, file: Blob) {
        const invalid = Error('Expected a standalone v6 page without linked images')
        if (!file.size || file.size > 2 * pieceSize) throw invalid
        try {
            const bytes = new Uint8Array(await file.arrayBuffer())
            const blocks = [...readBlocks(bytes, { strictFraming: true })]
            if (!blocks.some(b => b.type === 'treeNode' || b.type === 'rootText') ||
                blocks.some(b => b.type === 'raw' || b.type === 'sceneImageInfo' && b.images.length ||
                    b.type === 'sceneImageItem' && !b.deletedLength || b.type === 'sceneGlyphItem' && b.glyph)) throw invalid
            const visited = new Set<Group>()
            const visit = (group: Group, depth: number) => {
                if (depth > 128 || visited.has(group)) throw invalid
                visited.add(group)
                for (const [, child] of group.children.entries()) if (child.kind === 'group') visit(child, depth + 1)
            }
            visit(buildTree(blocks).root, 0)
            parseTextPage(bytes)
        } catch { throw invalid }
        return this.#create('notebook', name, parent, document, { file })
    }

    async #sameImport(document: string, media: Media) {
        const { book } = await this.open(document)
        try {
            let first: string | undefined
            for (const row of book.trace()) if (row.action === 'Edit') { first = row.revision; break }
            if (!first || !sameBytes(await book.read(first, 'api/pdf') ?? null, media.copy ? encode(media.copy) : null)) return false
            const content = decode((await book.read(first, 'content'))!)
            if (media.pdfPages && (media.pdfPages !== content.pageCount ||
                (content.orientation === 'landscape') !== !!media.landscape)) return false
            const field = media.pdfPages ? 'pdf' : (await book.pages(first))[0] + '/ink'
            const saved = await book.read(first, field)
            return saved && sameBytes(saved, new Uint8Array(await media.file.arrayBuffer()))
        } finally { book.close() }
    }

    async #create(kind: 'notebook' | 'folder' | 'pdf', name: string, parent: string, document: string, media?: Media) {
        name = itemName(name)
        if (typeof document !== 'string' || !uuid.test(document)) throw Error('Invalid library entry')
        const { signal } = this.#current
        const lifetime = signal ? AbortSignal.any([this.#children.signal, signal]) : this.#children.signal
        let prepared: NewBook | undefined
        for (let attempt = 0; ; attempt++) {
            await this.refresh()
            const visible = this.list(true)
            if (parent && !visible.some(item => item.document === parent && item.kind === 'folder'))
                throw Error('Missing folder')
            const saved = this.list().find(item => item.document === document)
            if (saved) {
                if (saved.metadata.visibleName !== name || saved.metadata.parent !== parent || saved.kind !== kind ||
                    media && !await this.#sameImport(document, media))
                    throw Error('Document ID already in use')
                if (media) { this.#imports.delete(media.file); return document }
                break
            }
            const { tip, entries, key: { relay }, token } = this.#current
            let entry: Entry
            if (kind === 'folder') {
                const now = String(Date.now())
                entry = { document, metadata: JSON.stringify({ type: 'CollectionType', visibleName: name, parent,
                    createdTime: now, lastModified: now, new: false, pinned: false, source: '' }) }
            } else {
                if (!prepared) {
                    const identity = JSON.stringify([document, name, parent, media?.pdfPages, media?.landscape, media?.copy])
                    const retry = media && this.#imports.get(media.file)
                    prepared = retry?.identity === identity ? retry.prepared
                        : await prepareBook(this, newNotebookKey(relay), document, name, parent, lifetime, media)
                    if (media) {
                        this.#imports.set(media.file, { identity, prepared })
                        await Notebook[transfer](prepared, relay, token, lifetime, this.#current.key.library + '/' + tip)
                    }
                }
                // A retry may reuse the encrypted parts, never its earlier
                // view of the original. A confirmed import was handled above.
                if (media?.copy) {
                    const { book } = await this.open(media.copy.source, 'online', lifetime)
                    try { await book.pdfPages(media.copy.revision) }
                    finally { book.close() }
                }
                entry = prepared.entry
            }
            try {
                await this.#save(tip, [...entries, entry], prepared?.initial)
                break
            } catch (error) {
                if (attempt || (error as { status?: number }).status !== 409) throw error
            }
        }
        if (media && prepared) {
            this.#imports.delete(media.file)
            // A confirmed import is already durable if it won't fit offline.
            await Notebook[cacheImport](prepared, this.#current, lifetime).catch(() => lifetime.throwIfAborted())
        } else if (kind === 'notebook') (await this.open(document)).book.close()
        return document
    }

    // The directory and notebook move together. A pen edit may change the
    // notebook tip while a move is in flight, so retry from the new pair.
    async updateItem(document: string, revision: string, patch: ListingPatch) {
        if (typeof revision !== 'string' || !patch || typeof patch !== 'object' || !Object.keys(patch).length ||
            Object.keys(patch).some(k => !['name', 'parent', 'pinned'].includes(k) || patch[k as keyof ListingPatch] === undefined) ||
            patch.parent !== undefined && typeof patch.parent !== 'string' ||
            patch.pinned !== undefined && typeof patch.pinned !== 'boolean')
            throw Error('Invalid library change')
        const request = { ...patch }
        if (request.name !== undefined) request.name = itemName(request.name)
        return this.#update(new Map([[document, revision]]), request)
    }

    async moveItems(items: readonly { document: string; listingRevision: string }[], source: string, parent: string) {
        if (!Array.isArray(items) || !items.length || typeof source !== 'string' || typeof parent !== 'string' ||
            source === parent || items.some(item => typeof item?.document !== 'string' || typeof item.listingRevision !== 'string'))
            throw Error('Invalid library move')
        const selected = new Map(items.map(({ document, listingRevision }) => [document, listingRevision]))
        if (selected.size !== items.length) throw Error('Duplicate library item')
        return this.#update(selected, { parent }, source)
    }

    async #update(selected: Map<string, string>, request: ListingPatch, source?: string) {
        const base = this.#current.tip
        const target = request.parent && this.list(true).find(item => item.document === request.parent && item.kind === 'folder')
        if (source !== undefined && request.parent && !target) throw Error('Missing folder')
        const stale = Object.assign(Error('Read the item again'), { status: 409 })
        for (let attempt = 0; ; attempt++) {
            await this.refresh()
            const { root, entries, tip } = this.#current
            const visible = new Map(this.list(true).map(item => [item.document, item]))
            const folders = new Map<string, Map<string, string>>()
            // The destination shown in the dialog includes every ancestor.
            // Recheck the path if a peer changed the directory during the move.
            if (target && tip !== base) {
                const byId = new Map(entries.map(entry => [entry.document, entry]))
                let id: string = target.document
                while (id) {
                    const folder = visible.get(id)
                    if (folder?.kind !== 'folder') throw stale
                    id = folder.metadata.parent
                    await root[editListing](byId.get(folder.document)!, tip, base, {}, folders, id)
                }
            }
            let books = 0
            for (const document of selected.keys()) {
                const item = visible.get(document)
                if (!item || source !== undefined && item.metadata.parent !== source) throw stale
                if (item.availability) throw new TabletRequired()
                if (item.kind !== 'folder') books++
            }
            // One of the relay's 128 rows is the directory. Never split a move.
            if (books > 127) throw Object.assign(Error('Move up to 127 notebooks at once'), { status: 413 })
            const rows: Upload[] = []
            const next = entries.slice()
            for (const [i, entry] of entries.entries()) {
                const revision = selected.get(entry.document)
                if (revision === undefined) continue
                const child = entry.book && await this.open(entry.document)
                try {
                    const { metadata, row } = await (child?.book ?? root)[editListing](entry, child?.tip ?? tip, revision, request, folders, source)
                    const parent = JSON.parse(metadata).parent
                    if (parent && visible.get(parent)?.kind !== 'folder') throw Error('Missing folder')
                    if (metadata === entry.metadata && !row) continue
                    const changed = { ...entry, metadata }
                    if (child) changed.indexed = row?.[3] ?? child.tip
                    if (row) rows.push(row)
                    next[i] = changed
                } finally { child?.book.close() }
            }
            if (next.every((entry, i) => entry === entries[i])) return
            try {
                await this.#save(tip, next, rows.length ? rows : undefined)
                return
            } catch (e) {
                if (attempt >= 2 || (e as { status?: number })?.status !== 409) throw e
            }
        }
    }

    // The marker commits with the local edit. Another tab can finish the upload
    // even after the editor closes, without opening every notebook on the relay.
    async resumeEdits(signal: AbortSignal, active?: { document: string, book: Notebook }, refreshed = false) {
        const { store, key } = this.#current
        const prefix = 'outbox/' + key.relay + '/api/encrypted/'
        const pending = new Set(await store.keys(prefix))
        const visits = visitKey(key)
        const viewed = new Set(this.#availability?.free ? await store.keys(visits) : [])
        const held = new Set<string>()
        if (!pending.size && !viewed.size) {
            this.#heldWrites = held
            return 0
        }
        // Check the directory before uploading. Another device may have paused sync or moved the notebook to Trash.
        if (!refreshed) await this.refresh(signal)
        let waiting = 0
        const { entries, trash, excluded } = this.#current
        for (const { document, book } of entries) {
            if (!book) continue
            const writing = pending.has(prefix + book.library), reading = viewed.has(visits + book.library)
            if (!writing && !reading) continue
            signal.throwIfAborted()
            if (trash.has(document) || excluded.has(document)) {
                if (writing) held.add(document)
                continue
            }
            try {
                if (this.#unavailable[book.library]) {
                    if (this.#unavailable[book.library] === 'tablet') await this.requestSync(document, signal)
                    if (writing) waiting++
                    continue
                }
                const needsSpace = writing && reading && this.#availability?.paused
                if (active?.document === document && (!writing || sameBytes(await store.get(prefix + book.library), encode(active.book.editorTip())))) {
                    // A refused upload stops before the usual pull. Verify the
                    // current head without replacing the page under the pen.
                    if (needsSpace) await active.book.pull(true, signal)
                    if (reading && (needsSpace || !active.book.editorUpdate())) await this.#renew(book, active.book, signal)
                    continue
                }
                const opened = await this.open(document, 'online', signal)
                try {
                    // The relay checks the live head and registration, and never
                    // accepts a local draft as proof. A stale visit must not block a save.
                    if (needsSpace)
                        await this.#renew(book, opened.book, signal).catch(() => signal.throwIfAborted())
                    if (writing) await opened.book.exchangeEditor(undefined, signal)
                    // A closed tab has no canvas to refresh. Its visit can
                    // finish once the verified live version is on disk.
                    if (reading) await this.#renew(book, opened.book, signal)
                } finally { opened.book.close() }
            } catch {
                signal.throwIfAborted()
                if (writing) waiting++
            }
        }
        this.#heldWrites = held
        return waiting + held.size
    }

    async open(document: string, mode: Access | { pdf: Access } = 'online', stop?: AbortSignal) {
        this.#guard(document)
        const item = await this.#open(document, mode, stop)
        try { this.#guard(document) }
        catch (error) { item.book.close(); throw error }
        return item
    }

    // Search the verified live revision. Never renew a Free window or
    // adopt a draft. Remote searches must not evict the user's offline books.
    async searchPages(document: string, source: 'local' | 'online', signal: AbortSignal, prior?: string[]) {
        this.#guard(document)
        if (prior?.length && source === 'online') {
            const { key, entries, token, signal: account } = this.#current
            const book = entries.find(e => e.document === document)?.book
            if (!book || this.#unavailable[book.library]) throw new TabletRequired()
            const stop = AbortSignal.any([this.#children.signal, signal, ...account ? [account] : []])
            const current = await Notebook[confirmPins]({ ...book, relay: key.relay }, prior, token, stop)
            stop.throwIfAborted()
            this.#guard(document)
            if (current) return
        }
        const scratch = source === 'online' ? new MemoryStorage() : undefined
        const { book, tip } = await this.#open(document, { preview: source }, signal, scratch)
        try {
            const content = await book.read(tip, 'content')
            if (!content) throw Error('Missing notebook catalogue')
            const { tags, pageTags, fileType } = decode(content)
            const ids = document_pages(content)
            const names = await book.pageNames(tip, ids)
            const pages = []
            let partial = false
            for (const [index, id] of ids.entries()) {
                // Yield even when the entire book is already in memory.
                if (index % 16 === 0) await new Promise(resolve => setTimeout(resolve, 0))
                signal.throwIfAborted()
                let text = ''
                try {
                    const ink = await book.read(tip, id + '/ink')
                    if (ink) text = pageText(parseTextPage(ink))
                    else if (fileType !== 'pdf' && fileType !== 'epub') partial = true
                } catch { partial = true }
                pages.push({ id, name: names[id] ?? '', text })
            }
            this.#guard(document)
            if (prior?.some(id => !book.hasRevision(id))) throw Error('Incomplete notebook history')
            return { tags: tags as unknown, pageTags: pageTags as unknown, pages, partial, tips: book.confirmedTips() }
        } finally { book.close() }
    }

    // Open the last saved version for inspection without adopting local
    // drafts, advancing reading position or granting write access.
    async previewTrash(document: string, mode: Access = 'online') {
        const allowed = () => this.#current.trash.has(document) && !this.#current.excluded.has(document)
        if (!allowed()) throw Error('Not in Trash')
        const item = await this.#open(document, { preview: mode })
        if (allowed()) return item
        item.book.close()
        throw Error('Trash changed')
    }

    // Key checks and rotation must include previously synced history even
    // for excluded notebooks. Writes still require the current selection.
    async #open(document: string, mode: OpenMode = 'online', stop?: AbortSignal, scratch?: MemoryStorage) {
        const { key: { relay }, entries, token, store, signal } = this.#current
        const entry = entries.find(item => item.document === document)
        if (!entry?.book) throw Error('Unknown notebook')
        const { key, library, revision } = entry.book
        if (this.#unavailable[library]) throw new TabletRequired()
        const file = JSON.stringify({ version: 1, document, relay, library, key, revision })
        const local = this.#children.signal
        const lifetime = AbortSignal.any([local, ...signal ? [signal] : [], ...stop ? [stop] : []])
        const child = await Notebook.recover(file, relay, token, scratch ?? store, lifetime, mode).catch(async error => {
            if (error instanceof TabletRequired && !lifetime.aborted) await this.#readWindow()
            throw error
        })
        if (this.#unavailable[library]) {
            child.book.close()
            throw new TabletRequired()
        }
        const current = this.#session?.entries.find(item => item.document === document)
        if (lifetime.aborted || !current?.book || current.book.library !== library || current.book.key !== key ||
            current.book.revision !== revision || !child.book.coversProof(this.#session?.proof) || !child.book.covers(revision, current.indexed ?? revision)) {
            child.book.close()
            throw Error(current ? 'Incomplete notebook history' : 'Library closed')
        }
        child.book[guard] = () => this.#guard(document)
        return child
    }

    // Tablet duplicates have new document and page IDs. Check an explicitly
    // selected original locally before offering to copy its browser shapes.
    async recoverShapes(source: string, target: string, approved?: ShapeMatch) {
        if (source === target) throw Error('Choose a different notebook')
        const original = await this.open(source)
        try {
            const copy = await this.open(target)
            try { return await copy.book[duplicate](original.book, approved) }
            finally { copy.book.close() }
        } finally { original.book.close() }
    }

    async add(files: (string | Folder)[]) {
        if (!files.length) throw Error('Expected at least one library entry')
        const { key: { relay }, tip, entries: saved } = this.#current
        const entries = saved.slice()
        const known = new Map(saved.map((entry, i) => [entry.document, i]))
        for (const file of files) {
            if (typeof file !== 'string') {
                entries.push({ document: file.document, metadata: file.metadata })
                continue
            }
            const { token, store, signal } = this.#current
            const item = await Notebook.recover(file, relay, token, store, signal)
            try {
                const meta = await item.book.read(item.tip, 'metadata')
                const content = await item.book.read(item.tip, 'content')
                if (!meta || !content) throw Error('Incomplete notebook')
                document_pages(content)
                const metadata = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(meta)
                const { key } = readKey(file, relay)
                const kind = decode(content).fileType || 'notebook'
                const i = known.get(item.document)
                if (i === undefined) {
                    entries.push({ document: item.document, metadata, book: { library: item.library, key, revision: item.tip, kind } })
                    continue
                }
                // A registered notebook can rotate in another library. Keep
                // the original registration and folder when updating its key.
                known.delete(item.document)
                const entry = saved[i]!, prior = entry.book
                if (!prior || prior.library !== item.library || prior.kind !== kind ||
                    !item.book.coversProof(this.#current.proof) || !item.book.covers(prior.revision, entry.indexed ?? prior.revision) ||
                    key !== prior.key && !key.startsWith(prior.key + '.'))
                    throw Error('Key does not match the registered notebook')
                if (key !== prior.key) entries[i] = { ...entry, book: { ...prior, key } }
            } finally {
                item.book.close()
            }
        }
        if (entries.some((entry, i) => saved[i] !== entry)) await this.#save(tip, entries)
    }

    async #save(tip: string, entries: Entry[], initial?: Upload[]) {
        const { root, key: { library }, bytes } = this.#current
        if (this.#current.tip !== tip || root.directoryHead(tip) !== tip)
            throw Object.assign(Error('Library changed'), { status: 409 })
        const listing = directory(entries, library)
        const id = await keyLock(this.#current.store, false, () => {
            this.#children.signal.throwIfAborted()
            return root.commitDirectory(tip, bytes, listing.bytes, initial)
        })
        if (root.directoryHead(id) !== id || this.#current.tip !== tip) {
            await this.refresh()
            return
        }
        Object.assign(this.#current, { tip: id, ...listing })
    }

    // Reopen each notebook with the new key and verify the exact marker we
    // submitted. After a reload only the authenticated, verified prefix counts.
    async verifyRotation(progress: TransferProgress, report?: Report) {
        const receipt = progress.receipt
        if (!receipt || !this.#current.root.directoryHead(receipt.revision)) throw Error('Library changed')
        for (let i = receipt.verified; i < receipt.pins.length; i++) {
            const [document, id] = receipt.pins[i]!
            const { book } = await this.#open(document)
            try {
                if (!book.covers(id, id)) throw Error('Missing key change')
            } finally { book.close() }
            if (report) await report({ ...progress, receipt: { ...receipt, verified: i + 1 } })
        }
    }

    // Save the replacement file before the first write. The relay accepts
    // the directory and all its books together or leaves the old keys in use.
    async prepareRotation(enroll?: Enroll, transfer?: { prior?: TransferProgress | undefined; report: Report }) {
        await this.refresh()
        const { root, tip, key, token, store, signal, entries, bytes } = this.#current
        // Never rotate just the visible subset. A returning tablet would
        // keep writing with the old key. Check again on each open and commit.
        if (entries.some(e => e.book && this.#unavailable[e.book.library])) throw new TabletRequired()
        const next: Entry[] = []
        const markers: Rotation[] = []
        const pins: [string, string][] = []
        const total = entries.filter(e => e.book).length
        const prior = transfer?.prior
        const checked = prior?.before === tip && prior.total === total ? prior.checked : 0
        const progress = { before: tip, total, checked }
        await transfer?.report(progress)
        let size = 1
        const add = (row: Rotation) => {
            size += JSON.stringify(row).length + 1
            if (size > 32 * 1024 * 1024) throw Error('Library too large to change keys')
            markers.push(row)
        }
        for (const entry of entries) {
            if (!entry.book) { next.push(entry); continue }
            // Rebuild fresh keys in memory. Even cached journals must validate
            // against this directory and pass the relay's atomic frontier check.
            const { book } = await this.#openForKey(entry, pins.length < checked)
            try {
                const marker = book[rotate](entry.book.key)
                add(marker.row)
                pins.push([entry.document, marker.row[3]])
                next.push({ ...entry, book: { ...entry.book, key: marker.key } })
            } finally { book.close() }
            if (pins.length > checked) await transfer?.report({ ...progress, checked: pins.length })
        }
        const check = () => {
            if (this.#current.tip !== tip || root.directoryHead(tip) !== tip) throw Error('Library changed')
        }
        check()
        if ((await root.pending()).length) throw Error('Sync this device before changing keys')
        const marker = root[rotate](key.key, markers.length
            ? { before: bytes, after: directory(next, key.library).bytes } : undefined)
        check()
        add(marker.row)
        const keyFile = JSON.stringify({ version: 2, ...key, key: marker.key, revision: marker.row[3] })
        readKey(keyFile, key.relay)
        const access = await enroll?.(keyFile)
        const prepared = { ...progress, checked: total, receipt: { revision: marker.row[3], pins, verified: 0 } }
        await transfer?.report(prepared)
        let sent = false, busy = false
        const submit = async () => {
            // If the last attempt never reached the relay, an old
            // writer could have saved locally in the meantime.
            for (const [scope, , , , , tips] of markers) {
                const prefix = key.relay + '/api/encrypted/' + scope + '/'
                if ((await store.keys(prefix + 'pending/')).length)
                    throw Object.assign(Error('Publish staged changes first'), { status: 409 })
                for (const name of [prefix + 'editor', ...await store.keys(prefix + 'draft/')]) {
                    const value = await store.get(name)
                    if (value && !decodeTips(value).every(t => tips.includes(t))) throw Object.assign(Error('Draft changed'), { status: 409 })
                }
            }
            check()
            const retry = sent
            sent = true
            try { await marker.commit(markers, access) } catch (error) {
                const status = (error as { status?: number })?.status
                if (status && (status < 500 || status === 507)) {
                    sent = retry
                    throw error
                }
            }
        }
        const activate = async (saved: string, confirm?: (saved: string) => Promise<void>) => {
            if (saved !== keyFile) throw Error('Choose the new recovery key')
            if (busy || !sent && this.#children.signal.aborted) throw Error('Change already in progress')
            check()
            busy = true
            let updated: Library | undefined
            try {
                const recover = () => Library.recover(saved, key.relay, token, store, signal)
                // On retry, look for the new directory first. Another tab
                // may have saved offline after the relay accepted our write.
                if (sent) updated = await recover().catch(() => undefined)
                if (!updated) await keyLock(store, true, async () => {
                    try { await submit() } finally { if (sent) this.#children.abort() }
                })
                // A connection can drop after the commit. Check the actual
                // encrypted markers even when the server supplied receipts.
                this.#current
                updated ??= await recover()
                await updated.verifyRotation(prepared, transfer?.report)
                // Keep the old handle alive until the browser has verified its
                // enrollment. A lost confirmation can retry the committed change.
                await confirm?.(saved)
                this.#current
                this.close()
                return updated
            } catch (error) {
                updated?.close()
                const status = (error as { status?: number })?.status
                if (sent && !updated && (status === 409 || status === 507)) {
                    // A retry can hit a peer's newer save. Resume with the
                    // original key only if it still opens the live directory.
                    await this.refresh()
                    this.#children = new AbortController()
                    sent = false
                }
                throw error
            } finally { busy = false }
        }
        return { keyFile, activate, get submitted() { return sent }, toJSON: () => undefined }
    }

    close() {
        this.#children.abort()
        this.#verified = undefined
        this.#imports = new WeakMap()
        this.#session?.root.close()
        this.#session?.proof?.key.free()
        this.#session = undefined
    }
}

const recoveryLimit = 4 * 1024 * 1024

function readTabletProfile(file: string, relay: string) {
    const invalid = Error('Choose a tablet profile for this library')
    if (file.length > profileLimit) throw invalid
    const prior = JSON.parse(file), sync = prior?.sync
    const directory: ReturnType<typeof profileDirectory> = prior?.directory
    if (!directory || !sync || Object.keys(prior).length !== 2 || Object.keys(sync).length !== 3 ||
        Object.keys(directory).length !== (directory.pins === undefined ? 3 : 4) ||
        (directory.pins === undefined && file.length > 8192) || sync.relay !== relay ||
        typeof directory.key !== 'string' || typeof directory.from !== 'string' ||
        typeof sync.replica !== 'string' || sync.replica === directory.library || !/^[0-9a-f]{32}$/.test(sync.replica))
        throw invalid
    return { directory, sync: tabletConnection(relay, sync.token, sync.replica) }
}

// Restore only the library key and revision proofs. A profile's old device
// token and replica never become browser credentials.
export async function libraryBackup(file: File, relay: string): Promise<string> {
    const text = await readRecoveryFile(file)
    if (!file.name.toLowerCase().endsWith('.json')) return text
    relay = origin(relay)
    return profileKey(readTabletProfile(text, relay).directory, relay)
}

function profileKey({ library, key, from, pins }: ReturnType<typeof profileDirectory>, relay: string) {
    return JSON.stringify({ version: pins === undefined ? 2 : 4, library, key, relay, revision: from, pins })
}

export async function readRecoveryFile(file: Blob) {
    if (file.size > recoveryLimit) throw Error('Recovery key too large')
    // Pass the exact bytes to the parser, including a leading byte order mark.
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await file.arrayBuffer())
}

function parseKey(file: string, relay: string) {
    const invalid = Error('Invalid notebook key file')
    if (file.length > recoveryLimit) throw invalid
    try { return parse_recovery_key(new TextEncoder().encode(file), relay) } catch { throw invalid }
}

function readKey(file: string, relay: string) {
    relay = origin(relay)
    const data = parseKey(file, relay)
    const { library, key, document, revision } = data
    data.free()
    return { relay, library, key, document, revision }
}

const busyEditors = new WeakSet<KeyValueStorage>()

export class Notebook {
    [guard]?: () => string
    private readonly history: History
    private readonly library: string
    private readonly url: string
    private readonly prefix: string
    private windowEnabled?: boolean
    private release?: () => void
    private onFailure?: (() => Promise<void>)[]
    private cursor: Uint8Array | null = null
    private editorId = crypto.randomUUID().replaceAll('-', '')
    private editors: EditorTip[] = []
    private readonly tips = new Map<string, string>()
    private readonly unsent = new Map<string, string>()
    private count = 0
    private installing = false
    private closed = false
    private pulls = Promise.resolve()
    private writes = Promise.resolve()
    private displayed?: string
    private signal?: AbortSignal
    private exchanging = false
    private heldEditor: string | undefined

    private constructor(credential: NotebookKey, private token: Token, private store: KeyValueStorage, private readonly preview = false) {
        this.library = credential.library
        this.url = origin(credential.relay) + '/api/encrypted/' + this.library
        this.prefix = this.url + '/'
        this.history = new History(vaultFor(credential))
    }

    static async [transfer]({ entry, parts, initial }: NewBook, relay: string, token: Token, signal: AbortSignal, directory: string) {
        const { key, library } = entry.book!
        const book = new Notebook({ relay, library, key }, token, new MemoryStorage())
        book[guard] = () => directory
        try {
            for (const [i, body] of parts.entries()) {
                const [, , , id, inline] = initial[i]!
                if (inline) continue
                const receipt = await book.request('/' + id + '?stage=1', signal, { body, parent: 'new' })
                if ((await receipt.json()).id !== id) throw Error('Wrong upload receipt')
            }
        } finally { book.close() }
    }

    // Feed the uploaded bytes through the ordinary receipt transaction.
    // A quota abort can never leave a large packet without a receipt.
    static async [cacheImport]({ entry, parts, initial }: NewBook, session: OpenLibrary, signal: AbortSignal) {
        const { key, library } = entry.book!
        const book = await Notebook.open({ relay: session.key.relay, library, key }, session.token, session.store, signal)
        try {
            await book.receive(true, signal, new Map(parts.map((bytes, i) => [initial[i]![3], bytes])))
        } finally { book.close() }
    }

    // At quota during a key change, the browser may still have the
    // pre-rotation packets. Inspect only that authenticated prefix for
    // eviction. Opening the book still requires the supplied key and pins.
    static async [cached](key: NotebookKey, token: Token, store: IdbStorage, signal?: AbortSignal): Promise<Notebook> {
        const book = new Notebook(key, token, store)
        if (signal) book.signal = signal
        try {
            await book.resumeHistory()
            if (!book.cursor || book.head(key.library)) return book
            const changes = Array.from(book.trace()).filter(row => row.action === 'Rotate').length
            const prior = key.key.split('.').slice(0, changes + 1).join('.')
            if (prior === key.key) return book
            book.close()
            return Notebook[cached]({ ...key, key: prior }, token, store, signal)
        } catch (error) { book.close(); throw error }
    }

    static async [confirmPins](key: NotebookKey, tips: string[], token: Token, signal?: AbortSignal) {
        const book = new Notebook(key, token, new MemoryStorage())
        try {
            const response = await book.request('', signal, { body: encode(tips) })
            const rows = await response.json()
            if (!Array.isArray(rows)) throw Error('Incomplete notebook history')
            return rows.length === 0
        } finally { book.close() }
    }

    async [usage](scopes: string[], signal?: AbortSignal) {
        return (await this.request('?sizes=1', signal, { body: encode(scopes) })).json()
    }

    async [windowControl](head: string, scopes: string[], action?: WindowAction, signal?: AbortSignal) {
        if (!action && !this.windowEnabled) return
        const target = action && ('open' in action ? action.open[0] : action.request)
        const status: Availability['status'] = []
        for (let i = 0; ; i += scopeBatch) {
            const batch = scopes.slice(i, i + scopeBatch)
            const body = encode({ head, scopes: batch, ...target && batch.includes(target) && action })
            const response = await this.request('?window=1', signal, { body })
            const page = availability(await response.json())
            status.push(...page.status)
            if (i + scopeBatch >= scopes.length) return { ...page, status }
        }
    }

    async viewed() {
        if (!this.preview && this.store instanceof IdbStorage && !this.closed)
            await this.store.set(this.prefix + 'view', encode(performance.timeOrigin + performance.now()))
                .then(() => notifyBrowser(this.store, 'lastOpened')).catch(() => {})
    }

    // Work under an exclusive, non-blocking cache lock. Open the confirmed
    // journal only. In particular, never resume a draft while freeing space.
    static async [evict](session: OpenLibrary, entry: Entry, store: IdbStorage, view: Uint8Array | null, active: (deadline?: AbortSignal) => boolean, limit: AbortSignal) {
        const { key, library, revision } = entry.book!
        const url = session.key.relay + '/api/encrypted/' + library
        const prefix = url + '/'
        const [editor, outbox] = await store.getPair(prefix + 'editor', 'outbox/' + url)
        if (outbox || !sameBytes(await store.get(prefix + 'view'), view)) return false
        const [cursor, first] = await store.getPair(prefix + 'cursor', prefix + 'entry/0')
        if (!cursor || !first) return false
        const { count, last } = decode(cursor)
        if (!Number.isSafeInteger(count) || count < 1) return false
        const cold = !await store.has(prefix + receiptId(first))
        const credential = { relay: session.key.relay, key, library }
        const book = cold ? new Notebook(credential, session.token, store)
            : await Notebook[cached](credential, session.token, store, session.signal)
        try {
            const all: string[] = []
            if (cold) {
                // A refill writes the last packet first. Its receipts were
                // retained by an earlier eviction, including all trust pins.
                if (view || !await store.has(prefix + last)) return false
                for (let i = 0; i < count; i++) all.push(receiptId(await book.required('entry/' + i)))
            } else {
                const rows = [...book.trace()]
                const partial = !editor && !view && rows.every(row => row.action === 'Part')
                if (!partial && (!book.coversProof(session.proof) || !book.covers(revision, entry.indexed ?? revision) ||
                    book.forks().length || book.index.replica_tips().length)) return false
                for (const row of rows) all.push(row.revision)
            }
            const ids = new Set(all)
            if (ids.size !== count || all.at(-1) !== last || editor && !decodeTips(editor).every(t => ids.has(t))) return false
            // A relay restored from an older backup may lack earlier packets.
            for (let i = 0; i < all.length; i += 128) {
                if (!active()) return false
                const verify = async () => (await book.request('?verify=1', limit, { body: encode(all.slice(i, i + 128)) })).json()
                const response = await verify().catch(error => {
                    if (!(error instanceof RelayUnavailable) || !active()) throw error
                    return verify()
                })
                if (response.verified !== true) return false
            }
            const removed = await store.removeIf(prefix, [
                [prefix + 'cursor', cursor], [prefix + 'editor', editor], [prefix + 'view', view], ['outbox/' + url, null],
            ], names => {
                if (!active()) return []
                const drop = []
                for (const name of names) {
                    const k = name.slice(prefix.length)
                    if (k === 'view' || k.startsWith('cache/') || ids.has(k)) drop.push(name)
                    else if (k !== 'editor' && k !== 'cursor' && !k.startsWith('entry/')) return []
                }
                return drop
            })
            if (!removed || !view) return removed
            // Browser quota estimates can be much higher than the enforced
            // limit. On failed rotation, refill recent books first, without
            // recursively evicting another book or replacing a newer visit.
            return async () => {
                await store.whenIdle(prefix, async () => {
                    const refill = AbortSignal.timeout(15_000)
                    if (!active(refill) || !sameBytes(await store.get(prefix + 'cursor'), cursor) ||
                        await store.has(prefix + 'view')) return
                    const prior = new Notebook(credential, session.token, store)
                    prior.signal = session.signal ? AbortSignal.any([refill, session.signal]) : refill
                    try {
                        await prior.refill(store, 'online', false)
                        if (active(refill)) await store.set(prefix + 'view', view)
                    } finally { prior.close() }
                })
            }
        } finally { book.close() }
    }

    // Keep the receipt list and all trust anchors. Return the first packet
    // last, so an interrupted download is still recognizable on restart.
    private async refill(store: IdbStorage, mode: Access, rotate = true) {
        const first = await store.get(this.prefix + 'entry/0')
        if (!first) return
        if (await store.has(this.prefix + receiptId(first))) return
        if (mode === 'local') throw Error('Reconnect to open this document')
        const { count } = decode(await this.required('cursor'))
        if (!Number.isSafeInteger(count) || count < 1) throw Error('Invalid history cursor')
        for (let i = count - 1; i >= 0; i--) {
            const receipt = receiptId(await this.required('entry/' + i))
            if (await store.has(this.prefix + receipt)) continue
            const packet = await (await this.request('/' + receipt)).bytes()
            if (Vault.id(packet) !== receipt) throw Error('Missing accepted revision')
            if (rotate) await store.setStrict(this.prefix + receipt, packet, this.onFailure)
            else await store.set(this.prefix + receipt, packet)
        }
    }

    private async resumeHistory() {
        const cursor = await this.store.get(this.prefix + 'cursor')
        if (sameBytes(cursor, this.cursor)) return
        if (!cursor) throw Error('Missing local history')
        this.installing = true
        try {
            const { count, last } = decode(cursor)
            if (!Number.isSafeInteger(count) || count <= this.count) throw Error('Invalid history cursor')
            // Read small windows of headers and authenticate each packet
            // in journal order, including history from older clients.
            let lastSeen
            while (this.count < count) {
                const rows: Header[] = []
                const keys = Array.from({ length: Math.min(32, count - this.count) }, (_, i) => 'entry/' + (this.count + i))
                await this.readBatch(keys, bytes => rows.push(decode(bytes)))
                await this.readBatch(rows.map(r => r.id), (sealed, i) => {
                    const { branch, parent, id } = rows[i]!
                    this.checkOpen()
                    this.history.receive(branch, parent, id, sealed)
                    this.unsent.delete(id)
                    this.count++
                    lastSeen = id
                })
            }
            if (last !== lastSeen) throw Error('Incomplete history')
            this.cursor = cursor
        } catch (error) {
            this.close()
            throw error
        } finally { this.installing = false }
    }

    static async open(credential: NotebookKey, token: Token, store: KeyValueStorage, signal?: AbortSignal, access: OpenMode = 'local') {
        const preview = typeof access !== 'string' && 'preview' in access
        const mode = typeof access === 'string' ? access : preview ? access.preview : access.pdf
        const book = new Notebook(credential, token, store, preview)
        if (signal) book.signal = signal
        try {
            if (store instanceof IdbStorage) {
                if (globalThis.navigator?.locks) {
                    book.release = await store.hold(book.prefix, signal)
                    signal?.addEventListener('abort', book.release, { once: true })
                    signal?.throwIfAborted()
                }
                book.onFailure = []
                await book.refill(store, mode)
            }
            const pdf = typeof access !== 'string' && 'pdf' in access
            if (pdf) book.history.opening_pdf(true)
            await book.resumeHistory()
            // A lost reply may have left an accepted prefix in the local
            // queue. Receive those exact IDs and any key change first.
            const path = windowKey(credential.relay)
            if (mode !== 'local') {
                const prior = await store.get(path)
                try {
                    await book.pull()
                    if (holds(prior).status[credential.library] && book.head(credential.library)) await book.hold(prior)
                } catch (error) {
                    if (mode !== 'prefer-online' || !book.cursor || !(error instanceof RelayUnavailable)) throw error
                    book.checkOpen()
                }
            }
            if (pdf) book.history.opening_pdf(false)
            if (!preview) await book.resumeWriters()
            if (holds(await store.get(path)).status[credential.library]) throw new TabletRequired()
            return book
        } catch (error) {
            book.close()
            // An initial download can span many transactions. Reclaim its
            // verified, unviewed prefix before restoring recent books.
            if (book.onFailure?.length && store instanceof IdbStorage) {
                await store.makeRoom?.(book.prefix).catch(() => {})
                for (const restore of book.onFailure.reverse()) await restore().catch(() => {})
            }
            throw error
        } finally { delete book.onFailure }
    }

    // The relay comes from the user's connection settings. A file must never
    // choose the destination for the caller's access token.
    static async recover(file: string, relay: string, token: Token, store: KeyValueStorage, signal?: AbortSignal, mode: OpenMode = 'online') {
        const invalid = Error('Invalid notebook key file')
        const { library, key, document, revision } = readKey(file, relay)
        if (!document) throw invalid
        const book = await Notebook.open({ relay, library, key }, token, store, signal, mode)
        try {
            const tip = book.head(library)
            if (!tip || !book.index.live_contains(library, revision ?? tip)) throw Error('Incomplete notebook history')
            const identity = await book.read(tip, 'document')
            if (!sameBytes(identity ?? null, new TextEncoder().encode(document))) throw invalid
            return {
                book, library, document, tip,
                tabletProfile(deviceToken: string) {
                    const { profile } = createTabletEnrollment(relay, document, deviceToken, { relay, library, key })
                    return { ...profile, sync: { ...profile.sync, from: book.head(library)! } }
                },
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
        if (this.release) {
            this.release()
            this.signal?.removeEventListener('abort', this.release)
        }
        if (!this.closed) this.history.free()
        this.closed = true
    }

    // Expose a new head only after its local transaction completes.
    private get index() {
        this.checkOpen(this.installing)
        return this.history
    }

    // A reader already pinned to an immutable path can finish during a commit.
    private checkOpen(busy = false) {
        if (busy || this.closed || this.signal?.aborted) throw Error('Notebook is busy or closed')
    }

    // A preview stays read-only even if another tab restores the item.
    // Only a new open can adopt the local journal and publish its saves.
    private requireWriter() {
        if (this.preview) throw Error('Read-only notebook')
    }

    covers(first: string, last: string) { return this.index.live_range(this.library, first, last) }

    directoryHead(pin: string) { return this.index.directory_head(pin) }

    async [editListing](entry: Entry, tip: string, base: string, patch: ListingPatch,
        folders: Map<string, Map<string, string>>, source?: string) {
        const key = entry.book ? 'metadata' : 'directory'
        const stale = Object.assign(Error('Read the item again'), { status: 409 })
        const raw = async (at: string) => {
            // Read each older directory once, even for a large folder selection.
            let listing = !entry.book && folders.get(at)
            if (!listing) {
                const bytes = await this.read(at, key)
                if (!bytes) throw stale
                if (entry.book) return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
                const [entries] = decode(read_directory(bytes, this.library)) as [Entry[]]
                listing = new Map(entries.filter(e => !e.book).map(e => [e.document, e.metadata]))
                folders.set(at, listing)
            }
            const metadata = listing.get(entry.document)
            if (!metadata) throw stale
            return metadata
        }
        let versions
        try { versions = this.index.file_versions(tip, base, key) }
        catch { throw stale }
        const before = entry.book ? await raw(tip) : entry.metadata
        const current = JSON.parse(before)
        // A second directory may have moved the same child independently.
        if (source !== undefined && current.parent !== source) throw stale
        const { name = current.visibleName, parent = current.parent, pinned = current.pinned ?? false } = patch
        const metadata = edit_listing(before, name, parent, pinned, BigInt(Date.now()))
        // A move can follow a rename. A rename cannot overwrite another
        // rename, even if the original name came back in the meantime.
        for (const id of versions.concat(base)) {
            if (id === tip) continue
            const old = JSON.parse(await raw(id))
            if (old.deleted || old.type !== current.type ||
                name !== current.visibleName && old.visibleName !== current.visibleName ||
                (source !== undefined || parent !== current.parent) && old.parent !== current.parent ||
                pinned !== (current.pinned ?? false) && (old.pinned ?? false) !== (current.pinned ?? false)) throw stale
        }
        if (!entry.book || metadata === before) return { metadata }
        const changes = new Changes(), encoder = new TextEncoder()
        changes.put(key, encoder.encode(before), encoder.encode(metadata))
        const sealed = this.index.prepare(this.library, tip, Action.Edit, '', changes)
        return { metadata, row: upload(this.library, this.library, tip, Vault.id(sealed), sealed) }
    }

    async commitDirectory(parent: string, before: Uint8Array | undefined, after: Uint8Array, initial?: Upload[],
        enroll?: (revision: string) => Promise<Enrollment>) {
        const changes = new Changes()
        changes.put('directory', before, after)
        return this.commitLive(parent, changes, initial, enroll)
    }

    private async commitLive(parent: string, changes: Changes, initial?: Upload[], enroll?: (revision: string) => Promise<Enrollment>) {
        this.requireWriter()
        const sealed = this.index.prepare(this.library, parent, Action.Edit, '', changes)
        const id = Vault.id(sealed)
        if (enroll) {
            const access = await enroll(id)
            await this.commit([upload(this.library, this.library, parent, id, sealed)], undefined, 'commit', access)
            await this.confirm(id, undefined, true)
        } else await this.send(id, sealed, [this.library, parent], undefined, true, initial)
        return id
    }

    *trace(): Generator<RevisionInfo> {
        for (let i = 0; ; i++) {
            const row = this.index.trace(i)
            if (!row) return
            yield JSON.parse(row)
        }
    }

    forks() { return this.index.forks() }
    head(branch: string) { return this.index.head(branch) }
    hasRevision(id: string) { return this.index.is_confirmed(id) }
    confirmedTips() { return this.index.frontier().sort() }
    coversProof(proof?: Proof) { return !proof || this.index.covers_key(proof.key) }
    assets(tip: string, page: string) { return this.index.assets(tip, page) }
    versions(tip: string, page: string) { return this.index.page_versions(tip, page) }
    mergeBase(source: string) { return this.index.merge_base(source) }

    private async readBatch(keys: string[], consume: (bytes: Uint8Array, index: number) => void) {
        if (this.store instanceof IdbStorage) {
            return this.store.readBatch(keys.map(key => this.prefix + key), (bytes, i) => {
                if (!bytes) throw Error('Missing local revision')
                consume(bytes, i)
            })
        }
        for (const [i, key] of keys.entries()) consume(await this.required(key), i)
    }

    private async required(name: string) {
        const value = await this.store.get(this.prefix + name)
        if (!value) throw Error('Missing local revision')
        return value
    }

    // A direct key has no directory to refresh. Only a complete child feed
    // can release the exact hold known when that download began.
    private async hold(release?: Uint8Array | null) {
        const path = windowKey(new URL(this.url).origin)
        const cursor = this.prefix + 'cursor'
        for (;;) {
            const [cached, pointer] = await this.store.getPair(path, cursor)
            const next = holds(cached)
            if (release) {
                if (!sameBytes(release, cached)) return
                delete next.status[this.library]
            } else if (next.status[this.library]) return
            else next.status[this.library] = 'tablet'
            const result = await this.store.commitSave?.({
                expected: [cached, pointer], checkpoint: [[path, encode(next)], [cursor, pointer]],
                writes: [], mayWrite: () => !this.closed,
            })
            if (result !== 'conflict') return
        }
    }

    private async request(path: string, signal?: AbortSignal, { body, parent }: {
        body?: Uint8Array; parent?: string | undefined
    } = {}) {
        signal = signal && this.signal ? AbortSignal.any([signal, this.signal]) : signal ?? this.signal
        const token = await credential(this.token, signal)
        if (this.closed) throw Error('Notebook is locked')
        const url = path === 'commit' || path === 'rotate' ? new URL('/api/encrypted/' + path, this.url) : this.url + path
        const transfer = async <T>(read: () => Promise<T>) => {
            try { return await read() }
            catch (error) {
                if (!interrupted(error, signal)) throw error
                throw new RelayUnavailable('Couldn’t reach the relay', { cause: error })
            }
        }
        const send = () => transfer(() => fetch(url, {
            method: !body ? 'GET' : parent ? 'PUT' : 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store', signal: signal ?? null,
            headers: { authorization: 'Bearer ' + token, ...(parent && { 'x-base-revision': parent }),
                ...((parent || path === 'commit') && this[guard] && { 'x-weft-directory': this[guard]() }) },
            ...(body && { body: new Uint8Array(body) }),
        }))
        let response = await send()
        const seconds = Number(response.headers.get('retry-after'))
        if (response.status === 429 && seconds >= 1 && seconds <= 3) {
            await response.body?.cancel()
            await new Promise(resolve => setTimeout(resolve, seconds * 1000))
            this.checkOpen()
            signal?.throwIfAborted()
            response = await send()
        }
        if (response.status === 423) {
            if (path !== 'rotate' && path !== 'commit') await this.hold()
            throw new TabletRequired()
        }
        // Deferred packets use GET /<id>. Uploads use the same path
        // with a body and must never fall back to a cached receipt.
        const lookup = !body || path === '' || path.startsWith('?')
        if (!response.ok) {
            const capacity = (response.status === 503 || response.status === 507) && (await response.json().catch(() => null))?.reason === 'capacity'
            signal?.throwIfAborted()
            const Failure = lookup && temporarilyUnavailable(response) ? RelayUnavailable : Error
            throw Object.assign(new Failure('Notebook sync failed'), { status: response.status, capacity })
        }
        if (!path.startsWith('/')) this.windowEnabled = response.headers.get('x-weft-window') === '1'
        if (!lookup) return response
        return {
            json: async () => JSON.parse(await transfer(() => response.text())),
            bytes: async () => new Uint8Array(await transfer(() => response.arrayBuffer())),
        }
    }

    // Walk authenticated parents back to the local journal. Two offline
    // tabs can share an unpublished prefix, including new pages and photos.
    private async resumeDraft({ writer, tip }: EditorTip, replay: DraftReplay | undefined, writes: [string, Uint8Array | null][]) {
        if (typeof tip !== 'string') throw Error('Invalid draft tip')
        const chain: [string, string, string][] = []
        for (let id = tip; !this.history.contains(id) && !replay?.replacement(id);) {
            if (!/^[0-9a-f]{64}$/.test(id)) throw Error('Invalid draft tip')
            const [branch, parent] = this.history.routing(id, await this.required(id), false)
            if (!branch || !parent) throw Error('Wrong draft branch')
            chain.push([id, branch, parent])
            id = parent
        }
        for (const [id, branch, parent] of chain.reverse()) {
            const sealed = await this.required(id)
            const replacement = replay?.reseal(this.index, id, sealed)
            const next = replacement ? Vault.id(replacement) : id
            this.history.ingest(branch, replay?.replacement(parent) ?? parent, next, replacement ?? sealed)
            if (replacement) writes.push([this.prefix + id, null], [this.prefix + next, replacement])
            this.unsent.set(next, branch)
        }
        const next = replay?.replacement(tip) ?? tip
        if (!this.history.on_branch(writer, next) || this.history.live_contains(writer, next)) throw Error('Invalid draft tip')
        return next
    }

    // All tabs publish one set of tips. The first tip selects the version to
    // reopen. The rest are independent writers still awaiting a receipt.
    private async resumeWriters(follow = false) {
        const saved = await this.savedEditors()
        if (!follow) {
            const prefix = this.prefix + 'draft/'
            for (const name of await this.store.keys(prefix)) {
                const bytes = await this.store.get(name)
                if (!bytes) continue
                const writer = name.slice(prefix.length)
                const [draft] = await this.resumeGroup('draft/' + writer, [{ writer, tip: decode(bytes) }])
                this.tips.set(writer, draft!.tip)
            }
        }
        if (!saved.length) return saved
        const tips = await this.resumeGroup('editor', saved, follow)
        if (!follow) this.useEditor(tips)
        return tips
    }

    private async resumeGroup(pointer: string, saved: EditorTip[], follow = false) {
        const replay = follow ? undefined : new DraftReplay()
        const writes: [string, Uint8Array | null][] = []
        const tips: EditorTip[] = []
        try {
            for (const entry of saved) {
                const { writer } = entry
                let tip = await this.resumeDraft(entry, replay, writes)
                const head = this.head(writer)
                if (!head || this.index.is_replica(writer) !== (pointer === 'editor')) throw Error('Invalid draft writer')
                if (!follow && pointer === 'editor' && this.history.is_confirmed(head)) tip = head
                tips.push({ writer, tip })
            }
            // Replace the packets, their only pointers and the outbox in
            // one durable transaction, even when two writers share a prefix.
            if (writes.length || tips.some((entry, i) => entry.tip !== saved[i]!.tip))
                await this.persist(pointer, encodeTips(saved), encodeTips(tips), writes)
            return tips
        } finally { replay?.free() }
    }

    private async savedEditors() {
        const bytes = await this.store.get(this.prefix + 'editor')
        const tips: EditorTip[] = []
        if (bytes) for (const tip of decodeTips(bytes)) {
            const [writer] = this.index.routing(tip, await this.required(tip), false)
            if (!writer || tips.some(s => s.writer === writer)) throw Error('Invalid editor writer')
            tips.push({ tip, writer })
        }
        return tips
    }

    private useEditor(tips: EditorTip[]) {
        const { writer, tip } = tips[0]!
        this.tips.delete(this.editorId)
        this.editorId = writer
        this.editors = tips
        this.tips.set(writer, tip)
    }

    editorTip(live = this.library) {
        const head = this.head(live)
        if (!head || !this.index.live_contains(live, head)) throw Error('Missing live branch')
        return this.tips.get(this.editorId) ?? this.displayed ?? head
    }

    // A restore must see any edit saved by another tab before it sends.
    private async withEditor<T>(work: () => Promise<T>, ifAvailable = false) {
        this.requireWriter()
        if (this.store instanceof IdbStorage && globalThis.navigator?.locks) {
            return navigator.locks.request(this.prefix + 'editor', { ifAvailable }, lock => {
                if (!lock) throw Error('Editor is busy')
                return work()
            })
        }
        if (busyEditors.has(this.store)) throw Error('Editor is busy')
        busyEditors.add(this.store)
        try { return await work() } finally { busyEditors.delete(this.store) }
    }

    // Network I/O stays outside this queue. A save and a received revision
    // must advance the in-memory index and the durable cursor in the same order.
    private write<T>(work: () => Promise<T>) {
        const next = this.writes.then(work)
        this.writes = next.then(() => {}, () => {})
        return next
    }

    private edit<T>(work: () => Promise<T>) {
        return this.withEditor(() => this.write(work))
    }

    private requireParent(parent: string, fromCanvas = false) {
        const expected = fromCanvas ? this.editorTip() : this.head(this.editorId) ?? this.head(this.library)
        if (!parent || parent !== expected) throw Error('Page changed. Reopen it before editing.')
    }

    private recordEdit(parent: string, changes: Changes) {
        const writer = this.editorId
        return this.append(writer, parent, changes, this.tips.has(writer) ? Action.Edit : Action.Replica, '')
    }

    saveEdit(parent: string, changes: Changes) {
        return this.edit(() => {
            this.requireParent(parent)
            return this.recordEdit(parent, changes)
        })
    }

    async exchangeEditor(live = this.library, signal?: AbortSignal) {
        this.requireWriter()
        if (this.exchanging) throw Error('Sync in progress')
        this.exchanging = true
        try {
            // The last tab to reconnect may be the one that saved first.
            // Deliver the journal on disk, including any displaced writers.
            const batch = await this.write(async () => {
                if (!await this.store.get('outbox/' + this.url)) return
                await this.resumeHistory()
                return this.resumeWriters(true)
            })
            if (batch?.length) {
                const writers = new Set(batch.map(t => t.writer))
                // Ingestion orders parents before children, even if the
                // shared prefix belongs to the last tab to save.
                for (const writer of new Set(this.unsent.values()))
                    if (writers.has(writer)) await this.flushDraft(writer, signal)
                if (!batch.every(t => this.index.is_confirmed(t.tip))) throw Error('Missing editor receipt')
            }
            const held = await this.sync(live, signal)
            if (batch?.length) {
                const cursor = this.cursor!, tip = encode(batch[0]!.tip)
                const result = await this.store.commitSave?.({
                    expected: [encodeTips(batch), cursor],
                    checkpoint: [[this.prefix + 'editor', tip], [this.prefix + 'cursor', cursor]],
                    writes: [['outbox/' + this.url, null]],
                    mayWrite: () => !this.closed && !this.signal?.aborted,
                })
                if (result === 'committed' && this.editors[0]?.tip === batch[0]!.tip) this.editors = [batch[0]!]
            }
            // Keep the writer through an in-flight gesture. Only an idle
            // editor may switch to live after its exact tip is held.
            const observed = this.head(this.editorId)
            this.heldEditor = observed && held.includes(observed) ? observed : undefined
            return held
        } finally {
            this.exchanging = false
        }
    }

    get editorAuthor() { return bytesToUuidLE(bytes(this.editorId)) }

    editorUpdate() {
        const live = this.head(this.library)
        const observed = this.head(this.editorId)
        if (observed !== this.tips.get(this.editorId) || observed && observed === this.heldEditor) return live
        if (observed) return this.index.adoption_target(this.editorId)
        return this.displayed && this.displayed !== live ? live : undefined
    }

    // Called when the canvas is idle. The editor may have saved again since
    // the exchange finished, in which case the old proposal is obsolete.
    adoptEditor(parent: string, target: string) {
        return this.withEditor(() => this.write(async () => {
            if (!target || parent !== this.editorTip() || target !== this.editorUpdate()) throw Error('Page changed')
            const held = this.heldEditor
            if (held && this.head(this.editorId) === held && this.index.is_confirmed(held)) {
                // The confirmed replica remains in History. Release only the
                // editor pointer, never another tab's more recent save.
                const cursor = this.cursor!
                const result = await this.store.commitSave?.({
                    strict: true, expected: [encode(held), cursor],
                    checkpoint: [[this.prefix + 'editor', null], [this.prefix + 'cursor', cursor]],
                    writes: [['outbox/' + this.url, null]],
                    mayWrite: () => !this.closed && !this.signal?.aborted,
                })
                if (result !== 'committed') {
                    // A sibling tab may already have released this writer.
                    const [raw, saved] = await this.store.getPair(this.prefix + 'editor', this.prefix + 'cursor')
                    if (result !== 'conflict' || !sameBytes(saved, cursor)) throw Error('Sync your changes in the other tab')
                    if (raw) {
                        // A replacement author may have synced before this tab woke.
                        const [peer] = await this.savedEditors()
                        if (!peer || peer.writer === this.editorId || !this.index.is_replica(peer.writer) ||
                            this.head(peer.writer) !== peer.tip || !this.index.is_confirmed(peer.tip) ||
                            this.index.needs_merge(peer.tip)) throw Error('Sync your changes in the other tab')
                        this.useEditor([peer])
                        return peer.tip
                    }
                }
                this.tips.delete(this.editorId)
                this.editors = []
                this.editorId = crypto.randomUUID().replaceAll('-', '')
                this.displayed = target
                return target
            }
            const writer = await this.checkEditor(true)
            if (!writer) {
                this.displayed = target
                return target
            }
            if (!this.index.adoption_target(this.editorId)) return writer
            return this.append(this.editorId, writer, new Changes(), Action.Adopt, target)
        }), true)
    }

    async syncEditor(live = this.library, signal?: AbortSignal) {
        const held = await this.exchangeEditor(live, signal)
        const target = this.editorUpdate()
        if (target) {
            await this.adoptEditor(this.editorTip(), target)
            await this.flushDraft(this.editorId, signal)
        }
        return held
    }

    drafts() {
        return this.forks().flatMap(branch => {
            const name = this.index.draft_name(branch)
            return name ? [{ branch, name, revision: this.head(branch)! }] : []
        })
    }

    async createDraft(name: string, parent: string) {
        if (parent !== this.head(this.library)) throw Error('Review the current notebook before branching')
        name = itemName(name)
        const branch = crypto.randomUUID().replaceAll('-', '')
        const revision = await this.write(() => this.append(branch, parent, new Changes(), Action.Fork, name))
        return { branch, name, revision }
    }

    retireDraft(branch: string, parent: string) {
        return this.write(async () => {
            if (this.tips.get(branch) !== parent || this.head(branch) !== parent ||
                !this.index.draft_name(branch) || !this.index.is_confirmed(parent))
                throw Error('Sync and review your own draft before retiring it')
            return this.append(branch, parent, new Changes(), Action.Retire, '')
        })
    }

    async saveDraft(writer: string, parent: string, changes: Changes) {
        if (writer === this.editorId || this.index.is_replica(writer) ||
            !this.tips.has(writer) && (await this.savedEditors()).some(t => t.writer === writer)) {
            throw Error('Reserved editor branch')
        }
        return this.write(() => this.append(writer, parent, changes, this.tips.has(writer) ? Action.Edit : Action.Fork, ''))
    }

    private async prepare(writer: string, parent: string, changes: Changes, action: Action, source: string) {
        this.requireWriter()
        if (action === Action.Restore) return this.prepareRestore(writer, parent, source, changes)
        if (action === Action.Edit || action === Action.Replica) {
            for (const page of this.index.inherited_shapes(parent, changes)) {
                const ink = await this.read(parent, page + '/ink'), overlay = await this.read(parent, page + '/overlay')
                if (!ink || !overlay) throw Error('Incomplete revision')
                changes.project(page, ink, overlay)
            }
        }
        return this.index.prepare(writer, parent, action, source, changes)
    }

    private async append(writer: string, parent: string, changes: Changes, action: Action, source: string, join?: EditorTip[]) {
        const sealed = await this.prepare(writer, parent, changes, action, source)
        const id = Vault.id(sealed)
        const editor = join !== undefined || writer === this.editorId
        const pointer = editor ? 'editor' : 'draft/' + writer
        const before = join ?? (editor ? this.editors : [])
        const previous = editor ? (before.length ? encodeTips(before) : null) :
            this.tips.has(writer) ? encode(this.tips.get(writer)) : null
        const next = [{ writer, tip: id }, ...before.filter(t => t.writer !== writer && !this.index.is_confirmed(t.tip))]
        const writes: [string, Uint8Array | null][] = [[this.prefix + id, sealed]]
        const modified = editor && action !== Action.Adopt && this.store instanceof IdbStorage
        if (modified)
            writes.push([this.prefix + 'cache/modified', encode(Date.now())])
        await this.persist(pointer, previous, encodeTips(next), writes)
        if (modified) notifyBrowser(this.store, 'lastModified')
        if (this.closed) throw Error('Notebook is closed')
        this.history.ingest(writer, parent, id, sealed)
        if (editor) this.useEditor(next)
        else this.tips.set(writer, id)
        this.unsent.set(id, writer)
        return id
    }

    private persist(pointer: string, previous: Uint8Array | null, value: Uint8Array, writes: [string, Uint8Array | null][] = []) {
        const cursor = this.cursor
        if (!cursor) throw Error('Missing draft base')
        if (pointer === 'editor') writes.push(['outbox/' + this.url, value])
        return keyLock(this.store, false, async () => {
            const outcome = await this.store.commitSave?.({
                expected: [previous, cursor],
                checkpoint: [[this.prefix + pointer, value], [this.prefix + 'cursor', cursor]],
                writes, strict: true,
                mayWrite: () => !this.closed && !this.signal?.aborted && !changing.has(this.store),
            })
            if (outcome === 'conflict' && pointer === 'editor') throw new EditorConflict('Cannot advance draft')
            if (outcome !== 'committed') throw Error('Cannot advance draft')
        })
    }

    [rotate](previous: string, directory?: { before: Uint8Array; after: Uint8Array }) {
        const key = this.index.next_key(previous)
        const changes = new Changes()
        if (directory) changes.put('directory', directory.before, directory.after)
        const sealed = this.index.prepare_rotation(key, changes)
        const row: Rotation = [this.library, this.library, this.head(this.library)!, Vault.id(sealed),
            base64(sealed), this.index.frontier()]
        return { key, row, commit: (rows: Rotation[], access?: Enrollment) => this.commit(rows, undefined, 'rotate', access) }
    }

    private async commit(rows: Upload[] | Rotation[], signal?: AbortSignal, path = 'commit', access?: Enrollment) {
        const body = encode(access ? { rows, access } : rows)
        if (body.length > (path === 'commit' ? 1 << 20 : 32 << 20))
            throw Object.assign(Error('Encrypted changes too large for one commit'), { status: 413 })
        const response = await this.request(path, signal, { body })
        const ids = await response.json()
        if (!Array.isArray(ids) || ids.length !== rows.length || rows.some((row, i) => row[3] !== ids[i]))
            throw Error('Wrong revision receipts')
    }

    private async route(id: string, sealed: Uint8Array) {
        const route = this.index.routing(id, sealed, true)
        const [, parent, source, ...pages] = route
        if (!parent || !source) return route
        if (!pages.length) {
            await this.checkPages(parent, source)
            return route
        }
        const current = await this.read(parent, 'content'), earlier = await this.read(source, 'content')
        await this.checkBindings(parent, source, pages)
        this.index.check_restore(parent, source, pages, current, earlier)
        return route.slice(0, 2)
    }

    async flushDraft(writer: string, signal?: AbortSignal) {
        this.requireWriter()
        const rows: Upload[] = []
        const flush = async () => {
            if (rows.length > 1) {
                await this.commit(rows, signal)
                // One verified pull covers this whole chain of parents.
                await this.confirm(rows.at(-1)![3], signal, true)
            } else if (rows.length && this.unsent.has(rows[0]![3])) await this.publish(rows[0]![3], signal)
            rows.length = 0
        }
        for (const id of [...this.unsent.keys()]) {
            if (this.unsent.get(id) !== writer) continue
            const sealed = await this.required(id)
            if (sealed.length > INLINE_LIMIT) {
                await flush()
                if (this.unsent.has(id)) await this.publish(id, signal)
                continue
            }
            const [branch, parent, source] = await this.route(id, sealed)
            if (branch !== writer || !parent || source || this.unsent.has(parent) && rows.at(-1)?.[3] !== parent)
                throw Error('Invalid draft chain')
            rows.push(upload(this.library, branch, parent, id, sealed))
            if (rows.length === 128) await flush()
        }
        await flush()
    }

    private async checkPages(parent: string, source: string) {
        const [catalogue, base, after] = this.index.check_pages(parent, source)
        await this.checkBindings(parent, source, this.index.changed_pages(parent, source))
        if (!catalogue) return
        const read = async (id: string, key: string) => {
            const bytes = await this.read(id, key)
            if (!bytes) throw 'Overlapping edits'
            return bytes
        }
        const bytes = await read(catalogue, 'content'), prior = base ? await read(base, 'content') : undefined
        if (after && base && prior) independent_move(await read(base, 'metadata'), await read(after, 'metadata'), prior, bytes)
        this.index.check_pages(parent, source, bytes, prior)
    }

    async stage(branch: string, parent: string, changes: Changes, action = Action.Edit, source = '') {
        if (parent === 'new' && branch !== this.library) throw Error('Start the notebook on its live branch')
        if (!Number.isInteger(action) || action < 0 || action >= Action.Retire ||
            (action === Action.Fork && source !== '') || this.index.draft_name(branch))
            throw Error('Use the draft methods for named branches')
        if (action === Action.Merge) await this.checkPages(parent, source)
        if (this.tips.has(branch)) {
            const append = () => this.append(branch, parent, changes, action, source)
            return branch === this.editorId ? this.edit(append) : this.write(append)
        }
        if (!this.index.live_contains(branch, parent) &&
            (await this.store.get(this.prefix + 'draft/' + branch) || (await this.savedEditors()).some(t => t.writer === branch))) {
            throw Error('Reopen this draft')
        }
        if (this.unsent.has(parent) || this.unsent.has(source)) throw Error('Publish the draft first')
        const sealed = await this.prepare(branch, parent, changes, action, source)
        const id = Vault.id(sealed)
        if (this.cursor) await this.persist('pending/' + id, null, sealed)
        else {
            if (!this.store.setStrict) throw Error('Durable saves unavailable')
            await this.store.setStrict(this.prefix + 'pending/' + id, sealed)
        }
        return id
    }

    private async *pageFiles(parent: string, source: string, page: string) {
        const [ink, overlay] = await Promise.all([
            this.read(source, page + '/ink'), this.read(source, page + '/overlay'),
        ])
        const images = this.index.check_page(parent, source, page, ink, overlay)
        if (ink) yield ['ink', ink] as const
        if (overlay) yield ['overlay', overlay] as const
        for (const name of images) {
            const image = await this.read(source, page + '/' + name)
            if (!image || !valid_image(name, image)) throw 'Missing page image'
            yield [name, image] as const
        }
    }

    private async checkBindings(parent: string, source: string, pages: string[]) {
        for (const page of pages) {
            for await (const _ of this.pageFiles(parent, source, page)) { /* verify each referenced file */ }
        }
    }

    private async prepareRestore(branch: string, parent: string, source: string, changes: Changes) {
        await this.checkBindings(parent, source, changes.restored_pages())
        const current = await this.read(parent, 'content'), earlier = await this.read(source, 'content')
        return this.index.prepare_restore(branch, parent, source, changes, current, earlier)
    }

    async stageRestore(branch: string, parent: string, source: string, page: string) {
        const changes = this.index.page_restore(parent, source, page)
        return this.stage(branch, parent, changes, Action.Restore, source)
    }

    // Integrate this exact draft tip. The caller can retry after a lost reply
    // without replaying the draft on top of a newer edit or restore.
    private async merge(parent: string, source: string) {
        if (this.unsent.has(source)) throw Error('Publish the draft first')
        if (!this.index.needs_merge(source)) return
        const changes = new Changes()
        try {
            const inputs = this.index.merge_inputs(parent, source, changes)
            if (!inputs.length) return changes
            const base = this.mergeBase(source)
            const triple = (key: string) => Promise.all([
                this.read(base, key), this.read(source, key), this.read(parent, key),
            ])
            for (const key of inputs) {
                const [prior, incoming, current] = await triple(key)
                if (!incoming || !current) throw Error('Incomplete revision')
                if (key === 'content' || key === 'metadata') {
                    if (!prior) throw Error('Incomplete revision')
                    if (key === 'content') changes.resolve_catalogue(prior, incoming, current)
                    else {
                        let changed = 0
                        if (changed_fields(prior, incoming)) for (const id of this.index.intervening_listings(parent, source)) {
                            const before = await this.read(id, key)
                            if (!before) throw Error('Incomplete revision')
                            changed |= changed_fields(prior, before)
                        }
                        changes.resolve_metadata(prior, incoming, current, changed)
                    }
                    continue
                }
                const overlay = key.replace(/\/ink$/, '/overlay')
                const result = this.index.page_merge(parent, source, key, prior, incoming, current)
                let versions
                try {
                    for (let id = result.predecessor(); id; id = result.predecessor()) {
                        const previous = await this.read(id, key)
                        if (!previous) throw Error('Incomplete revision')
                        result.check(previous)
                    }
                    versions = await triple(overlay)
                } catch (error) {
                    result.free()
                    throw error
                }
                result.finish(changes, ...versions)
            }
        } catch (error) {
            changes.free()
            throw error
        }
        return changes
    }

    async stageMerge(live: string, parent: string, source: string) {
        const changes = await this.merge(parent, source)
        if (changes) return this.stage(live, parent, changes, Action.Merge, source)
    }

    // Reproducible proposals need no separate outbox. Both inputs are
    // already durable and a lost reply is resolved by the next pull.
    async sync(live: string, signal?: AbortSignal) {
        this.requireWriter()
        await this.pull(true, signal)
        const held: string[] = []
        for (const source of this.index.replica_tips()) {
            if (this.unsent.has(source)) continue
            for (let retry = 0; ; retry++) {
                const parent = this.head(live)
                if (!parent || !this.index.live_contains(live, parent)) throw Error('Missing live branch')
                let changes
                try {
                    changes = await this.merge(parent, source)
                    if (!changes) break
                    await this.checkPages(parent, source)
                } catch (error) {
                    changes?.free()
                    if (typeof error !== 'string' || !merge_conflict(error)) throw error
                    changes = null
                }
                // Another pull can finish while native page bytes are loading.
                if (this.installing) await this.pulls
                if (parent !== this.head(live)) {
                    changes?.free()
                    if (this.mergeBase(source) === source) break
                    if (retry) throw Error('Live branch changed')
                    continue
                }
                if (!changes) {
                    held.push(source)
                    break
                }
                const sealed = this.index.prepare(live, parent, Action.Merge, source, changes)
                try {
                    await this.send(Vault.id(sealed), sealed, [live, parent], signal)
                    break
                } catch (error) {
                    if (retry || (error as { status?: number })?.status !== 409) throw error
                    await this.pull(true, signal)
                }
            }
        }
        return held
    }

    // Call only once the local editor has installed this exact live revision.
    stageAdoption(writer: string, parent: string, live: string) {
        return this.stage(writer, parent, new Changes(), Action.Adopt, live)
    }

    async pending() {
        const path = this.prefix + 'pending/'
        return [...this.unsent.keys(), ...(await this.store.keys(path)).map(key => key.slice(path.length))]
    }

    /** Drop a superseded stage() proposal after reviewing the new head.
     * Editor saves and draft chains never live under pending/. */
    async discardStaged(id: string) {
        this.requireWriter()
        if (!/^[0-9a-f]{64}$/.test(id)) throw Error('Invalid revision')
        const name = 'pending/' + id
        const packet = await this.required(name)
        if (!this.index.superseded(id, packet)) throw Error('No superseded proposal')
        await this.store.delete(this.prefix + name)
    }

    async publish(id: string, signal?: AbortSignal) {
        this.requireWriter()
        const local = this.unsent.has(id)
        if (!local && this.index.contains(id)) {
            // A restored relay can have our latest cursor but lack an earlier fork.
            if (Vault.id(await (await this.request('/' + id, signal)).bytes()) !== id) throw Error('Missing accepted revision')
            await this.confirm(id, signal)
        } else {
            const sealed = await this.required(local ? id : 'pending/' + id)
            const route = await this.route(id, sealed)
            await this.send(id, sealed, route, signal)
        }
        if (!local) await this.store.delete(this.prefix + 'pending/' + id)
    }

    private async send(id: string, sealed: Uint8Array, [branch, parent]: string[], signal?: AbortSignal, verifyLostReply = false, initial?: Upload[]) {
        if (parent && this.unsent.has(parent)) throw Error('Publish the draft first')
        try {
            if (initial) await this.commit([...initial, upload(this.library, branch!, parent!, id, sealed)], signal)
            else {
                const response = await this.request('/' + id + '?branch=' + branch, signal, { body: sealed, parent })
                if ((await response.json()).id !== id) throw Error('Wrong revision receipt')
            }
        } catch (error) {
            // Resolve a lost reply by checking the exact save on the next pull.
            const status = (error as { status?: number })?.status
            if (!verifyLostReply || status && (status < 500 || status === 507) || (error as { capacity?: boolean })?.capacity) throw error
        }
        await this.confirm(id, signal, !!initial)
    }

    private async confirm(id: string, signal?: AbortSignal, inline = false) {
        await this.pull(inline, signal)
        if (this.unsent.has(id) || !this.index.contains(id) || Vault.id(await this.required(id)) !== id) throw Error('Missing accepted revision')
    }

    pull(inline = true, signal?: AbortSignal) {
        const sync = this.pulls.then(() => this.receive(inline, signal))
        this.pulls = sync.catch(() => {})
        return sync
    }

    private async receive(inline: boolean, signal?: AbortSignal, imported?: Map<string, Uint8Array>) {
        const previous = this.count
        feedLoop: while (true) {
            let expected = this.count
            const feed = await this.request(inline ? '?inline=1&batch=1' : '', signal, { body: encode(this.index.frontier()) })
            const rows: (Header & { packet?: string })[] = await feed.json()
            if (!Array.isArray(rows) || rows.length > 128) throw Error('Invalid revision list')
            for (const { id, branch, parent, packet } of rows) {
                if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id) ||
                    typeof parent !== 'string' || typeof branch !== 'string') throw Error('Invalid revision header')
                const [local, staged] = await this.store.getPair(this.prefix + id, this.prefix + 'pending/' + id)
                let sealed = local ?? staged ?? imported?.get(id)
                if (packet !== undefined) {
                    if (typeof packet !== 'string' || packet.length > 4 * Math.ceil(INLINE_LIMIT / 3)) throw Error('Invalid inline revision')
                    const decoded = atob(packet)
                    if (decoded.length > INLINE_LIMIT || btoa(decoded) !== packet) throw Error('Invalid inline revision')
                    sealed = Uint8Array.from(decoded, c => c.charCodeAt(0))
                }
                sealed ??= await (await this.request('/' + id, signal)).bytes()
                await this.write(async () => {
                    // A local canvas retry can install this exact receipt while the request is in flight.
                    if (this.count !== expected) return
                    this.index.stage_receipt(branch, parent, id, sealed)
                    this.installing = true
                    const cursor = encode({ count: this.count + 1, last: id })
                    try {
                        const outcome = await this.store.commitSave?.({
                            // Warming an already uploaded import must not evict a book
                            // the user actually read. A foreground open can rotate it in.
                            optional: imported !== undefined, onFailure: this.onFailure,
                            expected: [this.cursor, local],
                            checkpoint: [[this.prefix + 'cursor', cursor], [this.prefix + id, sealed]],
                            writes: [[this.prefix + 'entry/' + this.count, encode({ id, branch, parent })]],
                            mayWrite: () => !this.closed && !this.signal?.aborted,
                        })
                        // A second tab may already have committed the same feed entry.
                        if (outcome === 'conflict') {
                            const saved: Header = decode(await this.required('entry/' + this.count))
                            if (saved.id !== id || saved.branch !== branch || saved.parent !== parent ||
                                Vault.id(await this.required(id)) !== id) throw Error('Conflicting local history')
                        } else if (outcome !== 'committed') throw Error('Cannot persist notebook history')
                        this.checkOpen()
                        this.history.finish_receipt(true)
                    } catch (error) {
                        // Keep the canvas retryable only after an atomic local quota abort
                        // at the same cursor. Ambiguous writes and divergent receipts close it.
                        const aborted = this.store instanceof IdbStorage && this.cursor &&
                            error instanceof DOMException && error.name === 'QuotaExceededError' &&
                            sameBytes(this.cursor, await this.store.get(this.prefix + 'cursor').catch(() => null))
                        if (aborted && !this.closed && !this.signal?.aborted) this.history.finish_receipt(false)
                        else this.close()
                        throw error
                    } finally {
                        this.installing = false
                    }
                    this.unsent.delete(id)
                    this.count++
                    this.cursor = cursor
                    expected++
                })
                if (this.count !== expected) continue feedLoop
            }
            if (rows.length < 128) {
                if (previous !== this.count) notifyBrowser(this.store, 'size')
                return
            }
        }
    }

    private async pageInfo(tip: string, page: string): Promise<{ source: PageSource | undefined; template?: string }> {
        const content = await this.read(tip, 'content')
        if (!content) throw Error('Missing notebook catalogue')
        const c = decode(content)
        const mapped = page_index(content, page)
        if (!c.fileType || c.fileType === 'notebook') {
            const name = c.cPages.pages.find((p: { id: string }) => p.id === page)?.template?.value
            return { source: undefined, template: typeof name === 'string' && name ? name : 'Blank' }
        }
        const pdfId = this.index.pdf_id(tip) ?? null
        if (!pdfId && (c.fileType === 'pdf' || mapped >= 0)) throw Error('Missing PDF background')
        const { customZoomCenterX: centerX, customZoomPageWidth: pageWidth, customZoomPageHeight: pageHeight } = c
        const zoom = [centerX, pageWidth, pageHeight].every(Number.isFinite) && pageWidth > 0 && pageHeight > 0
            ? { centerX, pageWidth, pageHeight } : null
        const source: PageSource = { docType: c.fileType, fileIndex: mapped < 0 ? null : mapped, pdfId, zoom }
        if (c.fileType === 'epub') source.epubId = this.index.epub_id(tip) ?? null
        return { source }
    }

    private async nativePage(tip: string, page: string, allowInkOnly = false) {
        const info = await this.pageInfo(tip, page)
        const key = page + '/ink'
        const before = await this.read(tip, key)
        // Source pages are sparse until their first annotation. A missing
        // file in a notebook or a previously saved page is never a blank.
        const ink = before ?? (info.source && this.index.blank_annotation(tip, key))
        if (!ink) throw Error('Missing native page')
        return { key, before, ...info, doc: parseTextPage(ink, allowInkOnly) }
    }

    async text(tip: string, page: string) {
        return pageText((await this.nativePage(tip, page)).doc)
    }

    async page(tip: string, page: string, allowInkOnly = false) {
        const { doc, source, template } = await this.nativePage(tip, page, allowInkOnly)
        return { doc, source, template, overlay: parseOverlay(await this.read(tip, page + '/overlay')) }
    }

    // Scripts supply a full draft and the save they read. Allocate text IDs
    // on the live page and commit the retry receipt alongside the edit.
    async updateText(revision: string, page: string, text: string, mode: 'merge' | 'exact' = 'merge') {
        this.requireWriter()
        if (typeof text === 'string' && text.length > MAX_TEXT_UNITS) throw new PageTextError(413, 'Text too long')
        checkText(text)
        const receipt = bytes(Vault.id(encode([revision, page, text])))
        for (let attempt = 0; ; attempt++) {
            await this.pull()
            const parent = this.head(this.library)
            const stale = new PageTextError(409, 'Page changed. Read the page again')
            if (!parent || (mode === 'exact' && parent !== revision)) throw stale
            let check
            try { check = this.index.text_request(parent, revision, page, receipt) }
            catch { throw stale }
            const { doc, before, key, source } = await this.nativePage(parent, page)
            const current = { revision: parent, text: pageText(doc) }
            if (!check) return current
            const base = revision === parent ? { doc, source } : await this.nativePage(revision, page)
            if (!samePaper(source, base.source)) throw stale
            for (const at of check) {
                const { source: prior } = await this.pageInfo(at, page).catch(() => { throw stale })
                if (!samePaper(source, prior)) throw stale
            }
            if (before && !sameBytes(before, doc.serialize())) throw new PageTextError(422, 'Unsupported native page')
            if (!editPageText(base.doc, doc, text, bytesToUuidLE(bytes(this.library)))) return current
            const after = doc.serialize()
            const result = pageText(parseTextPage(after))
            if (result !== pageText(doc) || revision === parent && result !== text)
                throw new PageTextError(422, 'Native text did not round-trip')
            const [previous, overlay] = await Promise.all([
                this.read(parent, 'api/text'), this.read(parent, page + '/overlay'),
            ])
            if (this.head(this.library) !== parent) {
                if (mode === 'merge' && attempt < 2) continue
                throw stale
            }
            const changes = new Changes()
            changes.put(key, before, after)
            if (overlay && before) changes.project(page, before, overlay)
            changes.put('api/text', previous, receipt)
            const sealed = this.index.prepare(this.library, parent, Action.Edit, '', changes)
            const id = Vault.id(sealed)
            try {
                await this.send(id, sealed, [this.library, parent], undefined, true)
                return { revision: id, text: result }
            } catch (error) {
                if (mode === 'exact' || attempt >= 2 || (error as { status?: number })?.status !== 409) throw error
            }
        }
    }

    async saveText(parent: string, page: string, draft: string) {
        checkText(draft)
        return (await this.edit(() => this.savePage(parent, page, draft))).revision
    }

    async saveOps(parent: string, page: string, ops: LocalOp[]) {
        return (await this.edit(() => this.savePage(parent, page, ops))).revision
    }

    private async checkEditor(follow = false) {
        const [raw, cursor] = await this.store.getPair(this.prefix + 'editor', this.prefix + 'cursor')
        const previous = this.tips.get(this.editorId)
        const stale = Error('Sync your changes in the other tab')
        if (!sameBytes(cursor, this.cursor)) throw stale
        if (this.head(this.editorId) === previous && sameBytes(raw, previous ? encodeTips(this.editors) : null)) return previous
        // A second tab may already have synced the revision we're about to
        // display. Join its writer only after the relay accepted that exact tip.
        const saved = follow && (await this.savedEditors())[0]
        if (!saved || this.head(saved.writer) !== saved.tip ||
            !this.index.is_replica(saved.writer) || this.unsent.has(saved.tip) || this.index.needs_merge(saved.tip)) throw stale
        this.useEditor([saved])
        return saved.tip
    }

    // Pin the live head a reader saw. A preview never follows the writer
    // when another tab saves a newer version.
    async editorHistory(page: string, held: readonly string[] = []) {
        const parent = this.head(this.library)
        const live = new Set(parent ? await this.pages(parent) : [])
        if (!parent || !live.has(page)) throw Error('Page is no longer in this notebook')
        const writer = await this.checkEditor()
        const pending = writer && this.index.needs_merge(writer)
        if (parent !== this.head(this.library) || this.editorUpdate() || pending && !held.includes(writer)) {
            throw Error('Sync your changes before restoring this page')
        }
        const versions = this.index.page_saves(parent, page)
        const original = versions.at(-1), first = versions.at(-2)
        if (original && first && this.index.blank_annotation(original, page + '/ink')) {
            // Apply the same membership and background check as Restore.
            // A page turn is harmless, a new or remapped sheet has no original.
            const current = await this.read(first, 'content'), earlier = await this.read(original, 'content')
            try { this.index.check_restore(first, original, [page], current, earlier) }
            catch (error) {
                if (error !== 'Page background changed') throw error
                versions.pop()
            }
        }
        const { source: paper, template } = await this.pageInfo(parent, page)
        const matchesPaper = (other?: PageSource) => samePaper(paper, other)
        if (!versions[0] || paper && versions[0] !== parent && !matchesPaper((await this.pageInfo(versions[0], page)).source)) {
            versions.unshift(parent)
        }
        const sources = versions.map(id => this.index.restored_from(id))
        // A separate writer can be behind on unrelated pages. Compare its
        // own work to its merge base, never to today's live page.
        const separate = held.filter(id => !this.index.same_page(this.mergeBase(id), id, page))
        // A removed page has no live History button. Offer its retained edit
        // from any page, numbered by the catalogue that the writer saw.
        const removed: { revision: string; page: string; number: number }[] = []
        for (const revision of held) {
            const missing = new Set(this.index.changed_pages(parent, revision).filter(id => !live.has(id)))
            if (!missing.size) continue
            const order = await this.pages(revision)
            order.forEach((id, i) => {
                if (missing.has(id)) removed.push({ revision, page: id, number: i + 1 })
            })
        }
        return { parent, versions, sources, separate, removed, pending, template, matchesPaper, matchesCurrent: (id: string) => this.index.same_page(parent, id, page) }
    }

    async [duplicate](original: Notebook, approved?: ShapeMatch): Promise<ShapeMatch> {
        const mismatch = Object.assign(Error('Each page must match once, without photos or existing shapes on the copy.'), { status: 422 })
        const stale = Object.assign(Error('Sync both notebooks and check the pages again.'), { status: 409 })
        const scan = async (book: Notebook, tip = book.head(book.library)!) => {
            if (!book.covers(tip, book.head(book.library)!)) throw stale
            const pages = await book.pages(tip)
            if (!pages.length || pages.length > 32) throw mismatch
            const templates = await book.read(tip, 'pagedata')
            if (templates && new TextDecoder().decode(templates).split('\n').some(line => line.trim() && line.trim() !== 'Blank')) throw mismatch
            const files = new Map<string, { id: string; overlay?: Uint8Array }>()
            let size = 0
            for (const id of pages) {
                const ink = await book.read(tip, id + '/ink')
                const overlay = await book.read(tip, id + '/overlay')
                if (!ink) throw mismatch
                size += ink.length + (overlay?.length ?? 0)
                if (size > (16 << 20) ||
                    (await book.pageInfo(tip, id)).template !== 'Blank' || book.assets(tip, id).length ||
                    book.index.check_page('new', tip, id, ink, overlay).length) throw mismatch
                const hash = Vault.id(ink)
                if (files.has(hash)) throw mismatch
                files.set(hash, { id, ...(overlay && { overlay }) })
            }
            return { tip, files }
        }
        const from = await scan(original, approved?.source), to = await scan(this, approved?.target)
        if (from.files.size !== to.files.size) throw mismatch
        const edits: [string, Uint8Array | undefined, Uint8Array][] = []
        let shapes = 0
        for (const [hash, { id, overlay }] of to.files) {
            const source = from.files.get(hash)
            const current = parseOverlay(overlay)
            if (!source || current.shapes.length || current.tombstones) throw mismatch
            if (!source.overlay) continue
            const data = parseOverlay(source.overlay)
            if (!data.shapes.length) continue
            if (data.shapes.some(s => s.state !== 'live')) throw mismatch
            shapes += data.shapes.length
            edits.push([id + '/overlay', overlay, source.overlay])
        }
        if (!shapes) throw mismatch
        const match = { source: from.tip, target: to.tip, shapes, pages: to.files.size }
        if (approved && (approved.source !== from.tip || approved.target !== to.tip)) throw stale
        const head = this.head(this.library)!
        if (approved && head !== to.tip) {
            // The first save after approval is the receipt. A later edit or
            // restore must never make a retry copy those shapes a second time.
            const [saved] = this.index.revisions_since(head, to.tip)
            if (!saved || this.index.restored_from(saved)) throw stale
            const keys = new Set(this.index.changed_keys(saved))
            if (keys.size !== edits.length) throw stale
            for (const [key, , bytes] of edits) {
                if (!keys.has(key) || !sameBytes(await this.read(saved, key) ?? null, bytes)) throw stale
            }
            return match
        }
        if (this.store instanceof IdbStorage && !globalThis.navigator?.locks) throw Error('Recovery requires Web Locks')
        return this.withEditor(async () => {
            for (const [book, tip] of [[original, from.tip], [this, to.tip]] as const) {
                const writer = await book.checkEditor()
                if (book.head(book.library) !== tip || book.editorUpdate() || writer && book.index.needs_merge(writer)) throw stale
            }
            if (approved) {
                const changes = new Changes()
                for (const edit of edits) changes.put(...edit)
                await this.commitLive(to.tip, changes)
            }
            return match
        })
    }

    async restorePage(page: string, parent: string, source: string) {
        if (this.store instanceof IdbStorage && !globalThis.navigator?.locks) throw Error('Restore requires Web Locks')
        return this.withEditor(async () => {
            // A lost confirmation can leave this client at the reviewed parent.
            await this.pull()
            if (parent !== this.head(this.library)) {
                const receipt = this.index.restore_receipt(this.library, parent, source, page)
                if (receipt) return receipt
                throw Error('Page history changed')
            }
            const history = await this.editorHistory(page)
            if (parent !== history.parent || history.versions.indexOf(source) <= 0) throw Error('Page history changed')
            if (history.matchesCurrent(source)) return parent
            const changes = this.index.page_restore(parent, source, page)
            const sealed = await this.prepareRestore(this.library, parent, source, changes)
            const id = Vault.id(sealed)
            await this.send(id, sealed, [this.library, parent], undefined, true)
            return id
        })
    }

    async editorPage(page: string, preview?: string): Promise<PageJournal & { source: PageSource | undefined; template: string | undefined }> {
        const revision = preview ?? this.editorTip()
        let authorUuid = this.editorAuthor
        let live = this.head(this.library)!, retry: string | undefined
        if (!preview && !this.head(this.editorId)) this.displayed = revision
        // History opens on the current page. Apply the same layout budget
        // there without offering to restore a page we cannot fully preview.
        const current = preview === undefined || this.index.same_page(live, revision, page)
        return {
            revision, ...await this.page(revision, page, current), get authorUuid() { return authorUuid },
            commit: async (parent, ops, photo) => {
                if (preview !== undefined) throw Error('Read-only page')
                return this.edit(async () => {
                    if (retry !== parent) this.requireParent(parent, true)
                    for (let attempt = 0; ; attempt++) {
                        try {
                            let peer
                            if (retry === parent || this.head(this.editorId) !== this.tips.get(this.editorId)) {
                                peer = await this.followCanvas(parent, live, page, ops)
                            }
                            const view = await this.savePage(peer?.parent ?? parent, page, ops, { photo, author: authorUuid, join: peer })
                            if (peer?.fork) authorUuid = this.editorAuthor
                            live = this.head(this.library)!
                            retry = undefined
                            return { ...view, overlay: view.overlay! }
                        } catch (error) {
                            // Only a failed compare-and-swap proves the gesture wasn't saved.
                            if (!(error instanceof EditorConflict)) throw error
                            retry = parent
                            if (attempt) throw error
                        }
                    }
                })
            },
        }
    }

    // Tabs share a journal. After another tab commits first, replay the
    // gesture against that revision if the inputs still match. Overlapping
    // gestures use the same independent writers as two offline devices.
    private async followCanvas(parent: string, live: string, page: string, ops: LocalOp[]): Promise<CanvasSave> {
        await this.resumeHistory()
        const previous = await this.resumeWriters(true)
        const peer = previous[0]
        const switched = this.tips.has(this.editorId) && this.editorId !== peer?.writer
        // A displaced tab can keep writing on its own branch.
        if (switched && this.head(this.editorId) === parent) return { previous, writer: this.editorId, parent }
        if (peer) {
            const follows = async (from: string, to: string) => from === to ||
                this.index.follows_page(from, to, page) && (this.index.same_page(from, to, page) ||
                    sameEditInputs(await this.page(from, page, true), await this.page(to, page, true), ops))
            if (!switched && this.head(peer.writer) === peer.tip &&
                await follows(live, this.head(this.library)!) && await follows(parent, peer.tip))
                return { previous, writer: peer.writer, parent: peer.tip }
            // A new object cannot borrow another object's identity.
            const prior = parseOverlay(await this.read(parent, page + '/overlay'))
            const next = parseOverlay(await this.read(peer.tip, page + '/overlay'))
            for (const op of ops) if (op.type === 'upsert-shape' &&
                !prior.shapes.some(s => s.shapeId === op.shape.shapeId) &&
                next.shapes.some(s => s.shapeId === op.shape.shapeId)) throw Error('Cannot advance draft')
        }
        const writer = this.head(this.editorId) ? crypto.randomUUID().replaceAll('-', '') : this.editorId
        return { previous, writer, parent, fork: true }
    }

    // API clients have no durable editor outbox. Publish one reviewed batch
    // against the exact live revision, with the same projection checks as the editor.
    async updateInk(parent: string, page: string, ops: Extract<LocalOp, {
        type: 'paste-ink' | 'transform-ink' | 'remove-ink' | 'create-layer' | 'set-layer-visible' | 'upsert-shape' | 'remove-shape'
    }>[]) {
        if (parent !== this.head(this.library)) throw Object.assign(Error('Read the page again'), { status: 409 })
        if (!(await this.pages(parent)).includes(page)) throw Error('Page is no longer in this notebook')
        return this.savePage(parent, page, ops, 'live')
    }

    private async savePage(parent: string, page: string, edit: string | LocalOp[], target?: 'live' | {
        photo: Uint8Array | undefined; author: string; join: CanvasSave | undefined
    }) {
        const { photo, author, join } = target && target !== 'live' ? target : {}
        const fromCanvas = author !== undefined
        const inkOnly = typeof edit !== 'string' && !edit.some(op => op.type === 'edit-root-text')
        const { key, before, doc } = await this.nativePage(parent, page, inkOnly)
        const shapes = page + '/overlay'
        const prior = await this.read(parent, shapes)
        const live = this.head(this.library)!
        // A gesture can finish after a peer retired the open page. Keep
        // that edit on its writer without putting the page back in the book.
        if (!fromCanvas && parent !== live && !(await this.pages(live)).includes(page)) {
            // A new page can still be private to this writer.
            const base = this.index.merge_base(parent)
            if ((await this.pages(base)).includes(page)) throw Error('Page was retired')
        }
        if (!join) this.requireParent(parent, fromCanvas)
        const originalPage = doc.serialize()
        if (before && !sameBytes(before, originalPage)) throw Error('Unsupported native page')
        const authorUuid = target === 'live' ? bytesToUuidLE(bytes(this.library))
            : join?.fork ? bytesToUuidLE(bytes(join.writer)) : author ?? this.editorAuthor
        let next, overlay: OverlayDocument | undefined, asset: string | undefined
        let bindings: ApplyResult = {}
        if (typeof edit === 'string') {
            editPageText(doc, doc, edit, authorUuid)
        } else {
            for (const op of edit) {
                if (op.type === 'insert-image') {
                    if (edit.length !== 1 || !photo || !validPlacement(op) || !valid_image(op.filename, photo) ||
                        (op.layer && !hasLayer(doc, op.layer)) ||
                        doc.blocks.some(b => b.type === 'sceneImageInfo' && b.images.some(i => i.uuid === op.assetUuid))) {
                        throw Error('Invalid image placement')
                    }
                    asset = page + '/' + op.filename
                }
                if (op.type === 'edit-root-text') for (const run of op.inserts ?? []) {
                    if (run.text !== undefined) checkText(run.text)
                }
            }
            overlay = parseOverlay(prior)
            const original = encode(overlay)
            bindings = applyOps(doc, overlay, edit, {
                authorUuid, ...(author && author !== authorUuid && { plannedAuthor: author }),
            })
            const updated = encode(overlay)
            if (!sameBytes(original, updated)) next = updated
            overlay = parseOverlay(next ?? prior)
        }
        const after = doc.serialize()
        const saved = parseTextPage(after, inkOnly)
        if (typeof edit === 'string' && pageText(saved) !== edit) throw Error('Native text did not round-trip')
        if (!sameBytes(after, saved.serialize())) throw Error('Native page did not round-trip')
        let revision = parent
        const inkChanged = !sameBytes(originalPage, after)
        if (next || inkChanged) {
            const changes = new Changes()
            changes.put(key, before, after)
            if (inkChanged && prior && before) {
                const projected = changes.project(page, before, prior, next)
                if (overlay) overlay = parseOverlay(projected)
            } else if (next) changes.put(shapes, prior, next)
            if (asset) changes.put(asset, undefined, photo)
            revision = target === 'live' ? await this.commitLive(parent, changes)
                : join ? await this.append(join.writer, parent, changes,
                join.fork ? Action.Replica : Action.Edit, '', join.previous) : await this.recordEdit(parent, changes)
        } else if (join?.previous[0]?.tip === parent) {
            // A no-op can still advance the canvas to another tab's save.
            this.useEditor(join.previous)
        }
        return { revision, doc: saved, overlay, ...bindings, ...(join && { rebased: parseOverlay(prior) }) }
    }

    async pageNames(tip: string, pages?: string[]) {
        const active = new Set(pages ?? await this.pages(tip))
        const names: Record<string, string> = {}
        const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
        for (const page of this.index.named_pages(tip)) {
            if (!active.has(page)) continue
            const name = decoder.decode(await this.read(tip, pageNameKey(page)))
            checkPageName(name)
            names[page] = name
        }
        return names
    }

    private async pageRename(parent: string, page: string, name: string) {
        if (!(await this.pages(parent)).includes(page)) throw Error('Page is no longer in this notebook')
        const [key, after] = pageNameFile(page, name.trim())
        const before = await this.read(parent, key)
        if (before && sameBytes(before, after)) return
        const changes = new Changes()
        changes.put(key, before, after)
        return changes
    }

    renamePage(parent: string, page: string, name: string) {
        return this.edit(async () => {
            this.requireParent(parent, true)
            const changes = await this.pageRename(parent, page, name)
            return changes ? this.recordEdit(parent, changes) : parent
        })
    }

    async updatePageName(parent: string, page: string, name: string) {
        if (parent !== this.head(this.library)) throw Object.assign(Error('Read the page again'), { status: 409 })
        const changes = await this.pageRename(parent, page, name)
        return changes ? this.commitLive(parent, changes) : parent
    }

    setTemplate(parent: string, page: string, name: string) {
        return this.edit(async () => {
            this.requireParent(parent, true)
            const before = await this.catalogue(parent)
            const after = set_template(before, page, name, this.editorAuthor)
            if (sameBytes(before, after)) return parent
            const changes = new Changes()
            changes.put('content', before, after)
            return this.recordEdit(parent, changes)
        })
    }

    saveOrder(parent: string, pages: string[], change?: { add: string } | { retire: string }) {
        return this.edit(() => this.editOrder(parent, pages, change))
    }

    private async editOrder(parent: string, pages: string[], change?: { add: string } | { retire: string }) {
        const before = await this.read(parent, 'content')
        if (!before) throw Error('Reopen the notebook before moving pages')
        this.requireParent(parent)
        const actor = this.editorAuthor
        const add = change && 'add' in change ? change.add : undefined
        const retire = change && 'retire' in change ? change.retire : undefined
        const after = revise_pages(before, pages, actor, add, retire)
        if (sameBytes(before, after)) return parent
        const changes = new Changes()
        changes.put('content', before, after)
        if (add) changes.put(add + '/ink', undefined, RmDocument.empty(actor).serialize())
        return this.recordEdit(parent, changes)
    }

    async pdfPages(tip: string) {
        const writer = await this.checkEditor()
        if (tip !== this.head(this.library) || writer && this.index.needs_merge(writer) || (await this.pending()).length)
            throw Error('Sync the original PDF before copying its notes')
        const rows: [string, number | null, boolean][] = JSON.parse(this.index.pdf_pages(tip, (await this.read(tip, 'content'))!))
        const names = await this.pageNames(tip)
        return rows.map(([id, fileIndex, marked]) => ({ id, fileIndex, name: names[id], marked: marked || !!names[id] }))
    }

    // Only read the reviewed revision. Never transplant the old PDF's page
    // indices or replace the original when the new file changes pagination.
    async *[annotations]({ revision: tip, destinations }: PdfCopy, pages: { id: string }[]) {
        const original = await this.pdfPages(tip)
        const chosen = destinations.filter(n => n !== null)
        if (original.length !== destinations.length || chosen.some(i => !Number.isSafeInteger(i) || !pages[i]) ||
            new Set(chosen).size !== chosen.length) throw Error('Invalid PDF page mapping')
        for (const [i, target] of destinations.entries()) {
            if (target === null || !original[i]!.marked) continue
            const label = original[i]!.name
            if (label) yield pageNameFile(pages[target]!.id, label)
            for await (const [name, bytes] of this.pageFiles('new', tip, original[i]!.id))
                yield [pages[target]!.id + '/' + name, bytes] as const
        }
    }

    private async catalogue(tip: string) {
        const content = await this.read(tip, 'content')
        if (!content) throw Error('Missing notebook catalogue')
        return content
    }

    async pages(tip: string) {
        return document_pages(await this.catalogue(tip))
    }

    // Recovery only. Text that could not be committed is never replayed
    // into the journal. Each open page owns a separate encrypted slot.
    localText(page: string) {
        const prefix = this.prefix + 'unsaved-labels/'
        const slot = prefix + crypto.randomUUID()
        const hint = (key: string) => 'unsaved-labels/' + key.slice(prefix.length) + '/' + page
        const cursor = this.prefix + 'cursor'
        const change = (key: string, text: string, seen?: Uint8Array) => this.write(() => keyLock(this.store, false, async () => {
            this.requireWriter()
            for (;;) {
                const [previous, head] = await this.store.getPair(key, cursor)
                this.checkOpen()
                // Dismiss only the exact copy that was offered for download.
                if (seen && !sameBytes(previous, seen)) return
                if (previous ? this.index.open_position(hint(key), previous) === text : !text) return
                const value = text ? this.index.seal_position(hint(key), text) : null
                // Compare the cursor without writing it, even if a different
                // tab advanced the notebook while we were reading this slot.
                const result = await this.store.commitSave?.({
                    expected: [previous, head], checkpoint: [[key, value], [cursor, head]],
                    strict: true, writes: [],
                    mayWrite: () => !this.closed && !this.signal?.aborted && !changing.has(this.store),
                })
                if (result === 'committed') return
                if (result !== 'conflict') throw Error('Cannot update local text')
            }
        }))
        return {
            save: (text: string) => change(slot, text),
            prior: () => this.write(async () => {
                const drafts = []
                for (const key of await this.store.keys(prefix)) {
                    if (key === slot) continue
                    const packet = await this.store.get(key)
                    const text = packet && this.index.open_position(hint(key), packet)
                    if (packet && text) drafts.push({ text, remove: () => change(key, '', packet) })
                }
                this.checkOpen()
                return drafts
            }),
        }
    }

    async navigation(tip: string) {
        // A cached editor branch may still predate a newly pulled tablet open.
        const live = this.head(this.library) ?? tip
        const content = await this.catalogue(live)
        const order = document_pages(content)
        const pages = live === tip ? order : await this.pages(tip)
        const names = await this.pageNames(tip, pages)
        const metadata = await this.read(live, 'metadata')
        const meta = metadata && decode(metadata)
        const doc = decode(content)
        const opened = doc.cPages?.lastOpened
        const last = meta?.lastOpenedPage ?? doc.lastOpenedPage
        const fallback = Number.isInteger(last) ? order[last] : last
        const native = pages.includes(opened?.value) ? opened.value : fallback
        const hint = JSON.stringify([opened?.timestamp, opened?.value, meta?.lastOpened, last])
        const slot = this.prefix + 'cache/position'
        const cameras = this.prefix + 'cache/cameras'
        let checkpoint = await this.store.getPair(slot, cameras).catch(() => [null, null] as const)
        const [prior, data] = checkpoint
        type Camera = { x: number; y: number; z: number }
        type View = { page: string; centered?: boolean } & (Camera | { z?: never })
        const readViews = (bytes: Uint8Array | null): View[] =>
            JSON.parse(bytes && this.index.open_position('cameras', bytes) || '[]')
        const views = readViews(data)
        const view = (page: string) => views.find(v => v.page === page)
        const saved = prior && this.index.open_position(hint, prior)
        const index = pages.indexOf(saved && pages.includes(saved) ? saved : native)
        return {
            pages, names, title: String(meta?.visibleName ?? ''), index: Math.max(0, index),
            // Views are local to this encrypted notebook. The page IDs stay inside the ciphertext.
            camera: (page: string) => ({
                get initial() {
                    const prior = view(page)
                    return prior?.z === undefined ? undefined : prior
                },
                centered: view(page)?.centered,
                save: async (camera: Camera | { centered: boolean }) => {
                    if (this.preview) return
                    // A tab may have opened the page long before another tab
                    // moved its camera. Reapply just this view on a conflict.
                    for (;;) {
                        const [bookmark, packet] = checkpoint
                        const current = packet === data ? views : readViews(packet)
                        const updated = { page, ...current.find(v => v.page === page), ...camera }
                        const recent = [updated, ...current.filter(v => v.page !== page)].slice(0, 32)
                        const next = this.index.seal_position('cameras', JSON.stringify(recent))
                        if (!this.store.commitSave) return this.store.set(cameras, next)
                        const result = await this.store.commitSave({
                            optional: true, expected: [packet, bookmark],
                            checkpoint: [[cameras, next], [slot, bookmark]], writes: [], mayWrite: () => true,
                        })
                        if (result === 'committed') checkpoint = [bookmark, next]
                        if (result !== 'conflict') return
                        checkpoint = await this.store.getPair(slot, cameras)
                    }
                },
            }),
            // Only a successful, explicit page turn should replace the bookmark.
            // Never publish it or refresh it when adopting a tablet edit.
            remember: async (page: string) => {
                if (this.preview || !pages.includes(page)) return
                const bookmark = this.index.seal_position(hint, page)
                await this.store.set(slot, bookmark)
                checkpoint = [bookmark, checkpoint[1]]
            },
        }
    }

    async read(tip: string, key: string) {
        // Pin once. A commit that starts later cannot change this revision.
        if (this.installing) await this.writes
        const parts = this.index.source_parts(tip, key)
        const bytes = await this.readEntry(tip, key)
        if (!parts.length || !bytes) return bytes
        const read = async (part: string) => {
            const piece = await this.readEntry(tip, part)
            if (!piece) throw Error('Incomplete source file')
            return piece
        }
        const tail = await read(parts.pop()!)
        const full = bytes.length * (parts.length + 1)
        const result = new Uint8Array(full + tail.length)
        result.set(bytes)
        result.set(tail, full)
        for (const [i, part] of parts.entries()) result.set(await read(part), bytes.length * (i + 1))
        return result
    }

    private async readEntry(tip: string, key: string) {
        this.checkOpen()
        if (key === 'pdf' || key.startsWith('pdf.')) {
            const piece = this.history.take_pdf_piece(tip, key)
            if (piece) return piece
        }
        const reader = this.history.reader(tip, key)
        let finished = false
        try {
            const slot = reader.cache_key()
            const cache = slot && this.prefix + 'cache/' + slot
            const prior = cache && await this.store.get(cache).catch(() => null)
            if (prior) {
                this.checkOpen()
                reader.resume(this.history, prior)
            }
            for (let id; (id = reader.next_id());) {
                const packet = await this.required(id)
                this.checkOpen()
                const checkpoint = reader.step(this.history, packet)
                if (cache && checkpoint) await this.store.set(cache, checkpoint).catch(() => {})
            }
            this.checkOpen()
            finished = true
            return reader.finish()
        } finally {
            if (!finished) reader.free()
        }
    }
}

// One new tablet, one writer. Every notebook starts from its own verified head.
export function restoreTablet(token: string, sessions: Awaited<ReturnType<typeof Notebook.recover>>[]) {
    const profiles = sessions.map(session => session.tabletProfile(token))
    const first = profiles[0]
    if (!first || profiles.some(p => p.sync.relay !== first.sync.relay)) throw Error('Expected notebooks on one relay')
    const encrypted = profiles.map(p => ({ ...p.encrypted[0]!, from: p.sync.from }))
    if (new Set(encrypted.map(b => b.library)).size !== encrypted.length ||
        new Set(encrypted.map(b => b.document.toLowerCase())).size !== encrypted.length) throw Error('Duplicate notebook')
    const { relay, replica } = first.sync
    return { encrypted, sync: { relay, replica, token } }
}

type BrowserField = 'lastOpened' | 'lastModified' | 'size'
class BrowserStorage extends IdbStorage {
    changed: ((field: BrowserField) => void) | undefined
}

function notifyBrowser(store: KeyValueStorage, field: BrowserField) {
    if (store instanceof BrowserStorage) {
        try { store.changed?.(field) } catch { /* An optional refresh cannot invalidate a committed edit. */ }
    }
}

export async function openBrowser(file: string | undefined, relay: string, token: Token, signal: AbortSignal, account: string, mode: Access = 'online', enroll?: Enroll) {
    await init()
    signal.throwIfAborted()
    const store = new BrowserStorage('weft-encrypted/' + account, covers)
    if (file === undefined) return Library.create(relay, token, store, signal, enroll)
    return readKey(file, relay).document
        ? Notebook.recover(file, relay, token, store, signal, mode)
        : Library.recover(file, relay, token, store, signal, mode)
}

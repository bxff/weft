// Browser workers and scripts share the same encrypted journal. The caller
// owns the credential and supplies authorization separately for each request.
import { unsafeRestoreText } from './offline'
import { BrowserStorage, inputTurn, LocalLog, notifyBrowser, type BrowserField } from './browser'
import { BookImportError, importBook, inspectInk, type BookImport, type BookSource } from './import-book'
import { RmDocument } from '../../packages/rm-format/src/index'
import { nativeAppendBasis, verifiedNativeTail, type NativeAppendBasis } from './native-tail-roundtrip'
import { exactBytes } from './exact-proof-bytes'
import { checkText, editPageText, MAX_TEXT_UNITS, PageTextError, pageText, parseTextPage } from '../../packages/sync-engine/src/page-text'
import { validPlacement } from '../../packages/sync-engine/src/image-publication'
import { applyOps, hasLayer, type LocalOp, type ApplyResult } from '../../packages/sync-engine/src/apply-ops'
import type { PageJournal } from '../../packages/sync-engine/src/offline-session'
import { type OverlayDocument, type OverlayShape } from '../../packages/sync-engine/src/types'
import { parseOverlay, reparseAppendedOverlay, plainFreshAppend, encodeAppendedOverlay,
    certifyAcceptedOverlay, matchesOverlayEncodeCertificate, type OverlayEncodeCertificate,
    type AcceptedAppendProof } from './overlay-append'
import init, { compiled_module, EditSet, Vault, Kind, create_api_key, parse_api_key, parse_recovery_key, read_directory, edit_listing, new_catalogue, document_pages, page_index, revise_pages, set_template, valid_asset_filename, valid_image, import_retired_erases } from '../target/revisions/weft_revisions.js'
import { IdbStorage, MemoryStorage, sameBytes, type KeyValueStorage } from '../../packages/sync-engine/src/storage'
import { Stream, PreviewBudget, type PreviewAllowance, type ReplayProgress, origin, json, post, randomKey, RelayUnavailable, TabletRequired, withBlobs } from './stream'
import type { Allocation, Save, Sealed } from './browser'
import { verifyInvitation } from './relay-access'
import type { ShareKey, BranchKey, BranchLog } from './branches'
import type { TemplateSource } from './branch-log'
import type { OpenOptions } from './convert'
import { syncPass } from './transfer'
import { sealSource, type Source, type Prepared } from './import-source'
import { previousEdits, PreviousEdits } from './browser-import'
import { recent, type Cursor, type RecentSaves } from './recent'
import { RotationRequest } from './rotation-request'
import { paperPacket, coverMedia, coverInput, covers, coverSlot, legacyCover, selectedPage, type Cover } from './covers'

import { checkCopySelection, copyPages, matchPages, originalPage, sealOrigin, staleCopy } from './duplicate'

export { init, EditSet, EditSet as Changes, IdbStorage, MemoryStorage, TabletRequired, RelayUnavailable }
export type NotebookKey = { relay: string; library: string; key: string }
export type PageSource = {
    docType: 'pdf' | 'epub'
    fileIndex: number | null
    pdfId: string | null
    epubId?: string | null
    zoom: { centerX: number; pageWidth: number; pageHeight: number } | null
}
export type RevisionInfo = { revision:string; writer:string; sequence:number; time:number; action:string; confirmed:boolean }
export type { RecentSaves, SaveHeader } from './recent'
type PageSave = {
    version: string; writer: string; time: number
    clock: [number, number]; restored: string | null
}
type HistoryBatch = { saves: PageSave[]; before: string | null }
type PageTimeline = {
    versions: string[]
    sources: (string | undefined)[]
    groups: { start: number; time: number; skew: boolean; versions: string[] }[]
    earlier: (() => PageTimeline) | undefined
}

function timeline(stream: Stream, page: string, parent: string, grouped: boolean, prior: PageSave[] = [], before = ''): PageTimeline {
    const batch: HistoryBatch = JSON.parse(stream.log.page_history(page, parent, before, grouped))
    const saves = prior.concat(batch.saves)
    const versions = saves.map(row => row.version)
    // Include changes to other pages and the latest reading position in
    // the current version, while retaining the time of the last page edit.
    versions[0] = parent
    const groups: PageTimeline['groups'] = []
    for (const [i, row] of saves.entries()) {
        const previous = saves[i - 1]
        const skew = Math.abs(row.clock[0] - row.time) > 90_000
        if (!previous || row.writer !== previous.writer || previous.clock[0] - row.clock[0] > 90_000 ||
            Math.abs(previous.time - row.time) > 90_000 || previous.restored || row.restored) {
            groups.push({ start: i, time: row.time, skew, versions: [] })
        }
        const group = groups.at(-1)!
        group.skew ||= skew
        group.versions.push(versions[i]!)
    }
    if (!saves.length) groups.push({ start: 0, time: 0, skew: false, versions })
    const cursor = batch.before
    return {
        versions, sources: saves.map(row => row.restored ?? undefined), groups,
        earlier: cursor ? () => timeline(stream, page, parent, grouped, saves, cursor) : undefined,
    }
}
type Upload = {stream: string; tag: string | null; save: Save}

// A browser can enroll a sealed credential in the same transaction as
// the directory it opens. Other clients keep their existing key handling.
export type Enrollment = { root: string; anchor: string; before: string | null; envelope: string; generation: number }
type Enroll = (profile: string) => Promise<Enrollment>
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
const editListing = Symbol()
type ListingPatch = { name?: string; parent?: string; pinned?: boolean }
type Token = () => Promise<string>
// On reconnect the signed-in owner can confirm an active tablet grant by
// its digest. Only an explicit null keeps the credential in the local file.
type PairTablet = (before?: string) => Promise<string | null>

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
export function newNotebookKey(relay: string): NotebookKey {
    return {
        relay: origin(relay), library: crypto.randomUUID().replaceAll('-', ''),
        key: randomKey(),
    }
}

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

/** The first revision of a native one-page notebook. */
export function blankNotebook(document: string, name: string, parent = '', page: string = crypto.randomUUID()) {
    const { files } = firstPage(document, name, parent, page)
    return initialEdits(files)
}

function initialEdits(files: Map<string, Uint8Array>) {
    const changes = new EditSet()
    for (const [name, bytes] of files) changes.put(name, undefined, bytes)
    return changes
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
    const files = new Map<string, Uint8Array>([
        ['document', new TextEncoder().encode(document)], ['metadata', encode(metadata)], ['content', encode(content)],
    ])
    if (!media) files.set(page + '/ink', RmDocument.empty(crypto.randomUUID()).serialize())
    return { files, pages, metadata: JSON.stringify(metadata) }
}

type PdfCopy = { source: string; revision: string; destinations: (number | null)[] }
type Media = { file: Blob; pdfPages?: number; landscape?: boolean; copy?: PdfCopy; book?: BookImport & { request: string } }
const annotations = Symbol()
const duplicate = Symbol()
export type ShapeMatch = { source: string; target: string; shapes: number; pages: number }
type NewBook = Prepared & { entry: Entry; initial: Upload[] }
const transfer = Symbol()
const cacheImport = Symbol()

function newBook(key: NotebookKey, document: string, metadata: string, kind: BookImport['kind'], prepared: Prepared): NewBook {
    const { save } = prepared.sealed
    const entry: Entry = { document, metadata, book: {
        library: key.library, key: key.key, revision: save.commitment, kind,
    }}
    return { entry, ...prepared, initial: [{ stream: key.library, tag: null, save }] }
}

async function prepareSource(input: Source, signal: AbortSignal) {
    let size = 0
    for (const part of input.files.values()) size += part instanceof Uint8Array ? part.length : part.size
    if (typeof window !== 'undefined' && typeof Worker !== 'undefined' && size >= 1 << 20) {
        const limit = AbortSignal.any([signal, AbortSignal.timeout(90_000)])
        const { promise, resolve } = Promise.withResolvers<Prepared | undefined>()
        const failed = () => resolve(undefined)
        let worker: Worker | undefined
        try {
            signal.throwIfAborted()
            worker = new Worker(new URL('./import-source.worker.ts', import.meta.url), { type: 'module' })
            limit.addEventListener('abort', failed)
            worker.onerror = worker.onmessageerror = failed
            worker.onmessage = ({ data }) => resolve(data)
            worker.postMessage({ module: compiled_module(), input })
            const result = await promise
            if (result) return result
        } catch { /* A blocked worker can fall back before any upload. */ }
        finally {
            limit.removeEventListener('abort', failed)
            worker?.terminate()
        }
    }
    signal.throwIfAborted()
    return sealSource(input, signal)
}

async function prepareBook(library: Library, key: NotebookKey, document: string, name: string, parent: string, signal: AbortSignal, media?: Media): Promise<NewBook> {
    if (media?.book) {
        const { metadata, kind, files, request } = media.book
        return newBook(key, document, metadata, kind, await prepareSource({ key, generation: library.generation, files, request }, signal))
    }
    const page = crypto.randomUUID()
    const { files, metadata, pages } = firstPage(document, name, parent, page, media)
    if (!media) {
        const stream = new Stream(key, { store: new MemoryStorage(), token: async () => '', generation: library.generation, signal })
        try { return newBook(key, document, metadata, 'notebook', { sealed: stream.prepare(initialEdits(files), 'edit') }) }
        finally { stream.close() }
    }
    const { file, copy } = media
    if (copy) {
        const { book } = await library.open(copy.source, 'online', signal)
        try {
            for await (const [name, bytes] of book[annotations](copy, pages)) {
                signal.throwIfAborted()
                files.set(name, bytes)
            }
            files.set('api/pdf', encode(copy))
        } finally { book.close() }
    }
    const source: Source = { key, generation: library.generation, files }
    source.files.set(media.pdfPages ? 'pdf' : page + '/ink', file)
    return newBook(key, document, metadata, media.pdfPages ? 'pdf' : 'notebook', await prepareSource(source, signal))
}

function base64(bytes: Uint8Array) {
    let raw = ''
    for (let i = 0; i < bytes.length; i += 8192) raw += String.fromCharCode(...bytes.subarray(i, i + 8192))
    return btoa(raw)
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

function samePaper(a?: PageSource, b?: PageSource) {
    return a?.docType === b?.docType && a?.fileIndex === b?.fileIndex && a?.pdfId === b?.pdfId && a?.epubId === b?.epubId
}

// The tablet drops a specific chain of out-of-range erasures on save.
// A retained pen page cannot carry text or photos. Start those edits
// from the same verified projection, keeping the signed parent intact.
function extendedPage(doc: RmDocument, bytes: Uint8Array) {
    if (!doc.blocks.some(b => b.type === 'raw' && b.blockType === 5)) return bytes
    return import_retired_erases(bytes) ?? bytes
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

// Native clocks are decimal millisecond strings. Use the same range as
// the companion so a malformed clock cannot mask a later valid visit.
function openedTime(value: unknown) {
    return typeof value === 'string' && /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : 0
}

type Folder = { document: string; metadata: string }
// Shared browser Trash owner, encoded as a writer ID so existing tablet
// readers understand the marker. Only a tablet may clear its own marker.
const browserTrash = '776566742d7765622d74726173682d31' // weft-web-trash-1

export type CoverSource = 'offered' | 'checkpoint' | 'preferred' | 'prior'
type CoverHints = { needed: Set<string>; available: Set<string> }
type Entry = Folder & { trashed_by?: string[]; excluded?: true; indexed?: string; book?: { library: string; key: string; revision: string; kind: 'notebook' | 'pdf' | 'epub' } }
function sameRegistration(before: Entry | undefined, after: Entry) {
    return before?.book && after.book && before.document === after.document &&
        before.book.library === after.book.library && before.book.key === after.book.key &&
        before.book.revision === after.book.revision
}

const sharedTemplates = Symbol()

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
    counting?: true
    readerUpdate?: true
    display?: 'awake' | 'asleep'
    pairedPending?: number
    transferring?: number
    phase: 'waiting' | 'checking' | 'syncing' | 'stalled' | 'paired' | 'oversized' | 'synced' | 'empty' | 'disconnected'
    scanned?: number
    confirmed?: number
    pending?: number
}
export type SyncWindow = { free: boolean; limit: number; paused: boolean; capacity: boolean }
type Availability = SyncWindow & { holders: Record<string, string>; status: [string, TabletStatus][] }
// A notebook can belong to two libraries, or be opened with its own key.
// Share the last known holds by opaque scope across tabs and registrations.
type Holds = { holders?: Record<string, string>; plans: Record<string, SyncWindow>; status: Record<string, TabletStatus> }
export type CoverRenderer = (page: Awaited<ReturnType<Notebook['page']>> & { landscape?: boolean },
    read: (name: string) => Promise<Uint8Array | undefined>, signal: AbortSignal,
    fits?: (names: string[]) => Promise<boolean>) => Promise<Uint8Array | undefined>

const windowKey = (relay: string) => 'availability/' + origin(relay)
const holds = (bytes: Uint8Array | null): Holds => bytes ? decode(bytes) : { plans: {}, status: {} }
const visitKey = (key: NotebookKey) => 'visited/' + key.relay + '/' + key.library + '/'
const discardVisit = (store: KeyValueStorage, marker: string, expected: Uint8Array) =>
    store.update([marker], ([current]) => ({ result: undefined,
        writes: sameBytes(current ?? null, expected) ? [[marker, null]] : [] }))
const activityKey = (key: NotebookKey) => 'activity/' + key.relay + '/' + key.library + '/'
const scopeBatch = 8192
type WindowAction = { request: string } | { open: string[]; openedAt: number }
type ActiveEditor = { document: string; book: Notebook }
type ForegroundRead = ActiveEditor & {
    relistRequested?(): boolean
    onRead(changed: boolean): Promise<void>
}
const windowControl = Symbol()
const verifyImport = Symbol()
const usage = Symbol()

function availability(value: unknown): Availability {
    const { free, limit, paused, capacity, status, holders } = value as Availability
    if (typeof free !== 'boolean' || !Number.isSafeInteger(limit) || limit < 0 ||
        typeof paused !== 'boolean' || typeof capacity !== 'boolean' ||
        !Array.isArray(status) || status.length > scopeBatch || status.some(row =>
            !Array.isArray(row) || row.length !== 2 || typeof row[0] !== 'string' ||
            !/^[0-9a-f]{32}$/.test(row[0]) || !['tablet','requested','returning'].includes(row[1])))
        throw Error('Invalid notebook availability')
    // A missing or stale display hint must never block opening the library.
    const known: Record<string, string> = {}
    for (const [scope, state] of status) {
        const device = holders?.[scope]
        if (state === 'tablet' && typeof device === 'string' && uuid.test(device)) known[scope] = device
    }
    return { free, limit, paused, capacity, status, holders: known }
}

type Access = 'online' | 'local' | 'prefer-online'
type OpenMode = Access | { preview: Access; budget?: PreviewBudget; paper?: boolean } | { pdf: Access }

// One encrypted directory points to independent notebook histories. Its
// revision changes when the library changes, regardless of how often we draw.
type Proof = { file: string; key: ReturnType<typeof parse_recovery_key> }
type OpenLibrary = ReturnType<typeof listing> & {
    proof?: Proof | undefined
    root: Notebook; key: NotebookKey; token: Token; store: KeyValueStorage; signal: AbortSignal | undefined
    tip: string; bytes: Uint8Array
}

type CheckedListing = NonNullable<Awaited<ReturnType<Stream['checkListing']>>>
type ListingReceipt = { entry: Entry; checked: CheckedListing; cover?: Cover; upgrade: boolean }

function bookCover(session: OpenLibrary, entry: Entry, active: () => boolean, upgrade = false) {
    const { key, store, root } = session
    const book = entry.book!
    return coverSlot(store, root.main.log, [key.relay, key.library, String(root.generation), entry.document],
        book.library, JSON.stringify([book.revision, entry.indexed]), active, !upgrade && book.kind !== 'notebook')
}

// The old reader may have held a whole PDF. Reopen just its local journal
// for the verified metadata receipt. A racing tab, removal or quota error
// can drop this optimization without undoing a successful remote move.
async function keepListing(session: OpenLibrary, receipt: ListingReceipt, active: () => boolean) {
    const { entry, checked, cover, upgrade } = receipt
    const { proposal, epoch, tag } = checked
    const stream = new Stream({ ...entry.book!, relay: session.key.relay }, {
        store: session.store, token: s => credential(session.token, s), signal: session.signal,
    })
    try {
        const installed = await stream.cache.receive([proposal.save], proposal.objects,
            { evict: false, listing: { epoch, active } })
        if (!installed || !cover || !active()) return
        const slot = await bookCover(session, entry, active, upgrade)
        if (sameBytes(installed, slot.epoch) && !slot.cached) await slot.save({ ...cover, tag })
    } finally { stream.close() }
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

/** One online scripting session per credential. Preserve the writer across
 * documents without keeping every encrypted notebook in the process. */
export class ScriptSession {
    private storage = new MemoryStorage()
    private document = ''
    private directory?: string
    private active = 0

    // Keep only the encrypted directory log hot. Recover authenticates and
    // refreshes on every call, including after another writer moves an item.
    async useLibrary<T>(document: string, open: ReturnType<typeof apiAccess>, signal: AbortSignal,
        action: (library: Library) => Promise<T>) {
        return this.use(document, async store => {
            const library = await open(store, signal)
            this.directory = library.id
            try { return await action(library) }
            finally { library.close() }
        })
    }

    async use<T>(document: string, action: (store: MemoryStorage) => Promise<T>) {
        // Repeated create requests use the same route for different documents.
        if (document && (document === 'new' || this.document !== document)) {
            if (!this.active) this.trim()
            this.document = this.active ? '*' : document
        }
        this.active++
        try { return await action(this.storage) }
        finally {
            if (!--this.active && (this.document === '*' || this.document === 'new')) this.trim()
        }
    }

    private trim() {
        LocalLog.dropScriptCache(this.storage, this.directory)
        this.document = ''
    }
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
    // Retain only the source inventory for a retry from the same dialog.
    // A cancelled dialog uses a new destination ID when opened again.
    #copyPins = new Map<string, string>()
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
    #holders: Record<string, string> = {}
    #unavailable: Holds['status'] = {}
    // Forget an obsolete preview when the browser session ends. A new
    // image ID or a new checkpoint can be used immediately at the same tag.
    #obsoleteCovers = new Set<string>()
    #check = 0
    #directoryChanged = false
    #directoryPull: Promise<boolean> | undefined
    #heldWrites = new Set<string>()
    #resumeAfter: string | undefined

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
        const unavailable = (error: unknown): never => {
            if (error instanceof TypeError || lifetime.reason?.name === 'TimeoutError')
                throw new RelayUnavailable('Tablet status unavailable', { cause: error })
            throw error
        }
        const response = await fetch(key.relay + '/api/encrypted/v3/' + key.library + '/status', {
            headers: { authorization }, signal: lifetime, credentials: 'omit', cache: 'no-store', redirect: 'error',
        }).catch(unavailable)
        if (response.status === 408 || response.status === 429 || response.status >= 500)
            throw new RelayUnavailable('Tablet status unavailable')
        if (!response.ok) throw Error('Tablet status unavailable')
        const reports = await response.json().catch(unavailable)
        if (lifetime.aborted) unavailable(lifetime.reason)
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
                const readerUpdate = (data[0]! & 0x40) !== 0
                const mode = data[0]! & 15, screen = (data[0]! & ~0x40) >> 4
                if (mode > 6 || screen > 2) continue
                const view = new DataView(data.buffer, data.byteOffset, data.length)
                // A copy waiting on reMarkable can also have a confirmed
                // Weft upload. Only extended reports identify active transfers.
                const extended = mode === 5 || mode === 6
                const scanned = extended ? view.getUint16(1) : view.getUint32(1)
                const pending = extended ? view.getUint16(3) : mode === 3 ? 0 : view.getUint32(5)
                const transferring = extended ? view.getUint16(5) : undefined
                const pairedPending = extended ? view.getUint16(7) : mode === 3 ? view.getUint32(5) : 0
                // Paired installations can also be blocked during the stock scan
                // (mode 0), while only the Weft counts are known.
                if (readerUpdate && !pending && !pairedPending && !(mode === 0 && scanned)) continue
                if (pending > scanned || mode === 2 && scanned > 0 && !pending ||
                    mode === 3 && !pairedPending || (mode === 4 || extended) && !pending ||
                    transferring !== undefined && (transferring > pending || mode === 6 && transferring)) continue
                const phase = ageMs > 150_000 ? 'disconnected' : mode === 0 ? 'checking'
                    : mode === 2 ? 'oversized' : mode === 3 ? 'paired' : mode === 4 || mode === 6 ? 'stalled'
                    : pending ? 'syncing' : scanned ? 'synced' : 'empty'
                result.push({ device, ageMs, phase,
                    ...(mode === 0 && scanned === 0 && { counting: true as const }),
                    // A disconnected tablet can still have a completed last scan.
                    ...(mode === 1 && scanned > 0 && !pending && { syncConfirmed: true as const }),
                    ...(screen && phase !== 'disconnected' && { display: screen === 1 ? 'awake' : 'asleep' }),
                    ...(readerUpdate && phase !== 'disconnected' && { readerUpdate: true as const }),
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
            JSON.stringify(value.status) !== JSON.stringify(this.#unavailable) ||
            JSON.stringify(value.holders ?? {}) !== JSON.stringify(this.#holders)
        this.#holders = value.holders ?? {}
        this.#availability = plan
        this.#unavailable = value.status
        return changed
    }

    async #checkWindow(action?: WindowAction, signal?: AbortSignal,
        visit?: [string, Uint8Array], retries = 2, onRace?: () => Promise<void>): Promise<boolean> {
        const session = this.#current
        const { root, key, store, tip, entries } = session
        const path = windowKey(key.relay)
        const guard = visit?.[0] ?? 'v3/' + key.library + '/changed'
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
            // A busy directory can outrun every policy read. Give the open
            // page one read-only turn, after authenticating the new directory.
            // Never forward the callback through another retry.
            if (onRace) {
                await onRace()
                if (!active()) throw error
            }
            await this.#checkWindow(action, signal, undefined, retries - 1)
            return true
        }
        if (!current()) return false
        const next = holds(cached)
        if (!result) return this.#apply(next)
        const { status, holders, ...plan } = result
        next.plans[key.library] = plan
        next.holders ??= {}
        for (const scope of scopes) {
            delete next.status[scope]
            delete next.holders[scope]
        }
        for (const [scope, state] of status) {
            next.status[scope] = state
            if (holders[scope]) next.holders[scope] = holders[scope]
        }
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
        if (this.#unavailable[entry.library]) throw new TabletRequired()
        const renew = this.#availability?.free
        await book.viewed(store, time => {
            const markers: [string, Uint8Array][] = []
            if (store instanceof IdbStorage) {
                const vault = vaultFor(key)
                try {
                    markers.push([activityKey(key) + entry.library, vault.seal(Kind.Data, encode([entry.library, time]))])
                } finally { vault.free() }
            }
            if (renew) markers.push([visitKey(key) + entry.library, encode(crypto.randomUUID())])
            return markers
        })
        // A failed policy check leaves the marker for any tab to retry. A
        // background retry must never advance the date of the original visit.
        if (renew && !offline && this.#session?.key === key && !book.editorUpdate())
            await this.#renew(entry, book, AbortSignal.timeout(8_000)).catch(() => {})
    }
    async markHeldEdit(document: string, book: Notebook) {
        const { key, store, entries } = this.#current
        const entry = entries.find(item => item.document === document)?.book
        if (!entry || !this.#availability?.free || !this.#unavailable[entry.library]) return
        if (!book.head(entry.library)) throw Error('Wrong notebook')
        this.#guard(document)
        const marker = visitKey(key) + entry.library
        await store.update([marker], () => ({ result: undefined, writes: [[marker, encode(crypto.randomUUID())]] }))
    }

    // Publish just the opened field in the encrypted directory. This does
    // not revise a page, increment a notebook version or touch lastModified.
    async #flushActivity(signal: AbortSignal, retry?: Map<string, Entry>): Promise<number> {
        const { key, store, entries, tip, trash, excluded } = this.#current
        if (!(store instanceof IdbStorage)) return 0
        const prefix = activityKey(key)
        const names = new Set(await store.keys(prefix))
        const selected = entries.filter(entry => {
            const { book, document } = entry
            return book && names.has(prefix + book.library) && !trash.has(document) && !excluded.has(document) &&
                !this.#unavailable[book.library] && (!retry || sameRegistration(retry.get(document), entry))
        })
        if (!selected.length) return 0
        const paths = selected.map(entry => prefix + entry.book!.library)
        const sent: (Uint8Array | null)[] = []
        const changes = new Map<Entry, string>()
        let damaged = false
        const vault = vaultFor(key)
        try {
            await store.readBatch(paths, (packet, i) => {
                sent.push(packet)
                if (!packet) return
                const entry = selected[i]!
                try {
                    const [scope, time] = decode(vault.open(Kind.Data, Vault.id(packet), packet))
                    if (scope !== entry.book!.library || !Number.isSafeInteger(time) || time < 1)
                        throw Error('Invalid activity record')
                    const meta = JSON.parse(entry.metadata)
                    if (time > openedTime(meta.lastOpened))
                        changes.set(entry, JSON.stringify({ ...meta, lastOpened: String(time) }))
                } catch {
                    // Retain this exact packet for inspection or a newer visit.
                    // It cannot authorize a write or block the other markers.
                    sent[i] = null
                    damaged = true
                }
            })
        } finally { vault.free() }
        signal.throwIfAborted()
        if (this.#current.tip !== tip) return 1
        if (changes.size) {
            try {
                await this.#save(tip, entries.map(entry => changes.has(entry)
                    ? { ...entry, metadata: changes.get(entry)! } : entry), undefined, signal)
            } catch (error) {
                signal.throwIfAborted()
                if ((error as { status?: number })?.status !== 412) throw error
                // Only the monotone lastOpened field can be rebased. Recheck
                // eligibility and re-read the current encrypted markers. A
                // second race leaves one pending batch. A hidden tab has
                // no read timer, so it needs the ordinary upload retry.
                if (retry) return 1
                await this.#pullDirectory(signal)
                if (this.#current.tip === tip) throw error
                await this.#checkWindow(undefined, signal)
                return this.#flushActivity(signal, new Map(selected.map(entry => [entry.document, entry])))
            } finally {
                // The relay may have accepted this visit before a foreground
                // action interrupted its response or the new local listing.
                this.#directoryChanged = true
            }
        }
        // A second tab can finish the upload or open the same item again
        // while this one is waiting for the relay.
        await store.update(paths, latest => ({ result: undefined, writes: paths.flatMap((name, i) =>
            sent[i] && sameBytes(latest[i]!, sent[i]!) ? [[name, null] as const] : []) }))
        if (damaged) throw Error('Invalid activity record')
        return 0
    }

    async #renew(entry: NonNullable<Entry['book']>, book: Notebook, signal?: AbortSignal) {
        const { key, store } = this.#current
        const marker = visitKey(key) + entry.library
        // The foreground visit and its timestamp were committed together.
        // A background retry must never substitute the current wall clock.
        const [viewed, date] = await store.getPair(marker, key.relay + '/api/encrypted/' + entry.library + '/view')
        const tip = book.head(entry.library)
        if (!viewed || !tip || !book.hasRevision(tip) || this.#unavailable[entry.library]) return
        const openedAt = date && Number(new TextDecoder().decode(date))
        if (!openedAt || !Number.isSafeInteger(openedAt) || openedAt < 1) return discardVisit(store, marker, viewed)
        if (!this.#availability?.paused && (await book.pending()).length) return
        // A paused account can have an unsubmitted local edit. Its
        // selection includes that edit and cannot prove what was hosted.
        // Use the exact inventory whose receipts the last pull verified.
        const anchor = book.main.log.canonical(entry.revision)
        // A fast local open has no relay inventory yet. Its cached log tag
        // is not proof of a live visit, even when the browser is online.
        // The ordinary editor exchange will resume this marker.
        if (book.editingScope !== entry.library || !book.main.matches(entry.key) ||
            !book.main.confirmed(anchor) || !this.#availability?.paused && !book.main.confirmed(tip)) return
        await this.#checkWindow({ open: [entry.library, anchor, book.main.tag], openedAt }, signal, [marker, viewed])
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
            const [view, cursor] = await store.getPair(prefix + 'view', 'v3/' + entry.book.library + '/changed')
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

    get generation() { return this.#current.root.generation }

    static async recover(file: string, relay: string, token: Token, store: KeyValueStorage, signal?: AbortSignal, mode: Access = 'online', options: OpenOptions = {}) {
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
            root = await Notebook.open(key, token, store, signal, mode === 'prefer-online' && options.convert ? 'online' : mode, options)
            const snapshot = await Library.#recoverDirectory(root, file, revision, proof, token, mode, options)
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

    static async #recoverDirectory(root: Notebook, file: string, revision: string, proof: Proof | undefined, token: Token,
        mode: Access, options: OpenOptions) {
        const { scope: library, store, relay, signal } = root.main
        const read = () => Library.#read(root, library, revision, proof)
        const local = await previousEdits(root.main)
        if (import.meta.env?.WEFT_LEGACY_IMPORT === '0') {
            if (local) throw new PreviousEdits(true)
            return read()
        }
        // Only an explicit server decision can retire a partial import.
        // A cached account or plain recovery file may have no such flag.
        const started = root.generation === 0 && !!await store.get('v3/' + library + '/importProgress')
        const firstImport = root.generation === 0 && (options.convert ?? (started || mode !== 'local' && !root.hasRevision(revision)))
        if (!firstImport && !local && !started) return read()
        const migration = await import('./convert')
        if (started && !local && !firstImport) {
            // The server confirmed completion on another device. Keep this
            // browser usable offline without manufacturing child receipts.
            const directory = await read()
            const saved = await migration.checkpoint(root.main, file, directory)
            if (!saved.ready(true)) await saved.finish(false)
            return directory
        }
        const prior = firstImport && started && root.hasRevision(revision) ? await read() : undefined
        const full = firstImport && !(prior && (mode === 'local' || root.main.confirmed(revision)) &&
            (await migration.checkpoint(root.main, file, prior)).ready(mode === 'local'))
        if (!full && !local && prior) return prior
        options.progress?.({ phase: 'checking', checked: 0, total: 0 })
        if (mode === 'local') {
            if (local) throw new PreviousEdits(false)
            throw Object.assign(Error('Reconnect to resume the import. Keep this browser’s site data.'), { name: 'ImportFailure' })
        }
        const verify = async (stream: Stream, anchor: string, required: boolean) => {
            if (!required && !local?.missing(stream)) return
            const pending = await migration.convert(stream, anchor)
            if (local?.missing(stream)) throw new PreviousEdits(false)
            return pending
        }
        if (full && !started) await migration.begin(root.main)
        const pending = await verify(root.main, revision, full)
        const directory = await read()
        if (!root.main.confirmed(revision)) throw new migration.ImportFailure('Unconfirmed directory')
        const saved = await migration.checkpoint(root.main, file, directory)
        const books = directory.entries.flatMap(e => e.book && (full || local?.scopes.has(e.book.library)) ? [e.book] : [])
        if (local) {
            const known = new Set([library, ...books.map(b => b.library)])
            for (const scope of local.scopes.keys()) if (!known.has(scope)) throw new PreviousEdits(true)
        }
        let blockedEdits = false
        const work = books.flatMap(entry => {
            const tips = local?.scopes.get(entry.library)
            if (pending?.get(entry.library) === entry.revision) {
                if (tips) blockedEdits = true
                // Tablet-only books remain subject to the availability window.
                // A deferral is never a verified receipt.
                return []
            }
            return [{ entry, ...saved.receipt(entry, tips) }]
        })
        const total = books.length
        let deferred = total - work.length
        let checked = work.filter(item => item.checked).length
        const report = (phase: 'sending' | 'complete') =>
            options.progress?.({ phase, checked, total, ...(deferred && { deferred }) })
        report('sending')
        const failures: Error[] = []
        for (const item of work) {
            if (item.checked) continue
            signal.throwIfAborted()
            const { entry } = item
            try {
                const child = await Notebook.open({ ...entry, relay }, token, store, signal, 'online', {
                    generation: root.generation, replayProgress: options.replayProgress,
                    async [verifyImport](book) {
                        await verify(book.main, entry.revision, full)
                        if (!book.coversProof(proof, true) || !book.main.confirmed(entry.revision))
                            throw new migration.ImportFailure('Unconfirmed notebook or recovery proof')
                    },
                })
                child.close()
            } catch (cause) {
                signal.throwIfAborted()
                if (cause instanceof TabletRequired) {
                    // Holds can change after the directory was fetched. Leave
                    // this child out of the receipt and retry it next time.
                    // The first hold may have appeared after the directory
                    // inventory. Ask the relay for current status before listing.
                    root.main.policy = true
                    if (local?.scopes.has(entry.library)) blockedEdits = true
                    deferred++
                    report('sending')
                    continue
                }
                if (!(cause instanceof migration.ImportFailure)) throw cause
                failures.push(cause)
                continue
            }
            await saved.save(item.id)
            checked++
            report('sending')
        }
        signal.throwIfAborted()
        if (failures.length) throw new migration.ImportFailure(failures[0], failures.length)
        if (blockedEdits) throw new PreviousEdits(false)
        await local?.acknowledge()
        // Re-read after conversion. No old pointer that changed during
        // import can be counted as part of the verified snapshot.
        if (await previousEdits(root.main)) throw new PreviousEdits(false)
        signal.throwIfAborted()
        await saved.finish(full && !deferred)
        report('complete')
        return directory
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

    async refresh(signal?: AbortSignal, editor?: ForegroundRead & {
        hinted?: boolean
        onHint?(start: () => void): () => void
    }) {
        if (!editor) return this.#refreshListing(signal)
        const onRace = this.foregroundRead(editor, signal)
        if (!signal || !editor.hinted && !editor.onHint) return this.#refreshListing(signal, undefined, onRace)

        // A notebook hint may arrive during a directory-only check. Prepare
        // at most one GET, then require the same registration and full policy
        // on the verified listing, even if a visit changed its revision.
        const { eligible, session } = this.#foreground(editor, signal)
        const allowed = () => {
            const entry = eligible()
            return !!entry?.book && session.root.directoryHead(session.tip) === session.tip &&
                editor.book.coversProof(session.proof) &&
                editor.book.covers(entry.book.revision, entry.indexed ?? entry.book.revision)
        }
        let cancel: (() => void) | undefined
        const prepare = () => { cancel ??= editor.book.main.prepareRead(signal, allowed) }
        const stop = editor.hinted ? undefined : editor.onHint?.(prepare)
        if (editor.hinted) prepare()
        try {
            const changed = await this.#refreshListing(signal, undefined, async () => {
                stop?.()
                cancel?.()
                await onRace()
            })
            if (changed && cancel && !eligible()) cancel()
            return changed
        } catch (error) {
            cancel?.()
            throw error
        } finally { stop?.() }
    }

    // Pin the original registration. Directory races and slow sibling
    // exchanges can both outlive a policy change.
    #foreground(editor: ActiveEditor, signal?: AbortSignal) {
        const session = this.#current
        const { book, document } = editor
        const original = session.entries.find(item => item.document === document)
        // A concurrent last-opened update re-decodes every entry. Check
        // the live registration and policy on both sides of the pull.
        const eligible = () => {
            const entry = session.entries.find(item => item.document === document)
            const registration = entry?.book
            if (!entry || !registration || !sameRegistration(original, entry)) return
            if (session === this.#session && !signal?.aborted && !book.main.signal.aborted &&
                !session.excluded.has(document) && !session.trash.has(document) &&
                !this.#unavailable[registration.library] && book.editingScope === registration.library &&
                book.main.scope === registration.library && book.main.store === session.store &&
                book.main.relay === session.key.relay && book.main.matches(registration.key) &&
                book.generation === session.root.generation) return entry
        }
        return { eligible, session }
    }

    // Submit only an edit from this open Main editor. A changed policy or
    // unknown outcome leaves exactly the same durable save for normal sync.
    async publishEditor(editor: ActiveEditor, revision: string, signal: AbortSignal, beforeCommittedRead = false) {
        const { eligible, session } = this.#foreground(editor, signal)
        const { book, document } = editor
        const tip = session.tip
        await book.main.publishFresh(revision, () => {
            const entry = eligible()
            if (entry?.book && session.tip === tip && session.root.directoryHead(tip) === tip &&
                session.root.main.tag === tip && book.coversProof(session.proof) &&
                book.covers(entry.book.revision, entry.indexed ?? entry.book.revision))
                return this.#guard(document)
        }, signal, beforeCommittedRead)
    }

    foregroundRead(editor: ForegroundRead, signal?: AbortSignal) {
        const { eligible, session } = this.#foreground(editor, signal)
        const { book } = editor
        return async () => {
            if (!eligible()) return
            // A long sibling drain can overlap a visit or a pause. Pull
            // only for a new directory notice, then recheck the original
            // registration. A failed relist must fail this turn.
            if (editor.relistRequested?.()) {
                await this.#pullDirectory(signal)
                if (!eligible()) return
            }
            // Inventory, saves and objects each check current relay access and
            // tablet holds. No outbox or visit may run before policy succeeds.
            const read = syncPass(signal)?.fork()
            const deadline = read?.signal ?? signal
            try { await book.pull(true, deadline) }
            catch (error) {
                deadline?.throwIfAborted()
                // This extra read is optional. Leave transient or local
                // failures to normal exchange.
                const code = (error as { status?: number })?.status
                if (code === 401 || code === 403 || code === 426) throw error
                return
            } finally { read?.close() }
            if (editor.relistRequested?.()) await this.#pullDirectory(signal)
            const entry = eligible()
            if (entry?.book && book.coversProof(session.proof) &&
                book.covers(entry.book.revision, entry.indexed ?? entry.book.revision)) {
                await editor.onRead(!!book.editorUpdate())
            }
        }
    }

    async #refreshListing(signal?: AbortSignal, pulled?: Notebook, onRace?: () => Promise<void>) {
        // Stop coalescing before the policy check or its foreground callback.
        const pull = this.#pullDirectory(signal, pulled)
        this.#directoryPull = pull
        const changed = await pull.finally(() => {
            if (this.#directoryPull === pull) this.#directoryPull = undefined
        })
        const availability = await this.#checkWindow(undefined, signal, undefined, 2, onRace)
        signal?.throwIfAborted()
        // A failed window read must not consume the directory change, even
        // when a second pull happened inside the window check itself.
        const dirty = this.#directoryChanged
        this.#directoryChanged = false
        return availability || changed || dirty
    }

    async #pullDirectory(signal?: AbortSignal, pulled?: Notebook) {
        const { root, tip, key } = this.#current
        if (pulled !== root) await root.pull(true, signal)
        if (root.directoryHead(tip) === tip) return false
        const snapshot = await Library.#read(root, key.library, tip, this.#current.proof)
        signal?.throwIfAborted()
        // A concurrent refresh may already have installed a newer snapshot.
        const current = this.#current
        if (current.tip !== snapshot.tip && (current.tip === tip || root.directoryHead(tip) === snapshot.tip)) {
            Object.assign(current, snapshot)
            this.#directoryChanged = true
            // A parent move or exclusion need not change the child's journal.
            notifyBrowser(current.store, 'directory')
        }
        return true
    }

    get id() { return this.#current.key.library }
    get directoryRevision() { return this.#current.tip }
    events(account: string) { return this.#current.root.main.events(account) }

    refreshPendingDirectory(signal: AbortSignal) {
        const { root, tip } = this.#current
        return this.#directoryChanged || root.directoryHead(tip) !== tip ? this.refresh(signal) : false
    }

    get keyFile() {
        const { key, proof } = this.#current
        return proof?.file ?? JSON.stringify({ version: 2, ...key, revision: this.#current.root.anchor })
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
        if (!this.#current.proof) return 0
        let deferred = 0
        for (const { document, book } of this.#current.entries) {
            // Closing the library frees the checked key between child opens.
            if (!book || !this.#current.proof.key.tips(book.library).length) continue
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
        const file = JSON.stringify({ version: 3, ...key, revision: root.anchor, pins })
        readKey(file, key.relay)
        this.#verified = file
        return file
    }

    #directory() {
        const { key: { library, key, relay }, proof } = this.#current
        const file = this.#verified ?? proof?.file
        // Registration proves which revision to fetch. A tablet-only book
        // can have a registration before its first upload ever completes.
        return profileDirectory(library, key, relay, this.#current.root.anchor, file && JSON.parse(file).pins)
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
            if (!this.#unavailable[scope]) {
                const s = new Stream({...book, relay:key.relay},{store:this.#current.store,token:s=>credential(token,s),signal})
                try {
                    await s.pull()
                    if (!tips.every(id=>s.confirmed(id))) throw Error('Missing confirmed notebook edits')
                } finally { s.close() }
            }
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

    async syncedSizes(signal?: AbortSignal, selected?: ReadonlySet<string>, useCover?: Map<string, CoverSource>) {
        const { entries, root, trash, excluded } = this.#current
        const docs = new Map<string, string>()
        for (const { book, document } of entries) {
            if (book && (!selected || selected.has(document)) && !this.#unavailable[book.library] && !trash.has(document) && !excluded.has(document))
                docs.set(book.library, document)
        }
        const scopes = [...docs.keys()].sort()
        const result = new Map<string, number>()
        const limit = useCover ? 256 : scopeBatch
        for (let i = 0; i < scopes.length; i += limit) {
            const batch = scopes.slice(i, i + limit)
            const bytes = await root[usage](batch, signal, !!useCover)
            if (!Array.isArray(bytes) || bytes.length !== batch.length) throw Error('Invalid usage')
            batch.forEach((scope, j) => {
                const cell = bytes[j]
                if (cell === null) return
                const preview = useCover && typeof cell === 'object'
                const size = preview ? cell.cover : cell
                if (!Number.isSafeInteger(size) || size <= 0) throw Error('Invalid usage')
                const document = docs.get(scope)!
                if (preview) {
                    const obsolete = this.#obsoleteCovers.has(cell.prior)
                    if (obsolete && !cell.checkpoint) return
                    if (cell.checkpoint === true)
                        useCover.set(document, cell.prior && !obsolete ? 'prior' : 'checkpoint')
                    else useCover.set(document, cell.renderable === true ? 'preferred' : 'offered')
                }
                result.set(document, size)
            })
        }
        return result
    }

    // Changes to an individual book need not advance the directory head.
    watchBrowserChanges(refresh: (field: BrowserField, peer: boolean) => void) {
        const { store } = this.#current
        if (store instanceof BrowserStorage) return store.watch(this.id, refresh)
    }

    // A sibling can publish the same directory while our inventory response
    // is in flight. Compare epochs after verification. A newer local change
    // still wakes us, and a failed refresh still reaches the caller's retry.
    async browserDirectoryChanged() {
        if (this.#directoryPull) await this.#directoryPull
        return this.#current.root.main.localChanged()
    }

    // Search needs the book's own local change token. A directory revision
    // alone says nothing about a page rename, ink text or an offline save.
    async browserVersions() {
        const { store, entries } = this.#current
        const versions = new Map<string, { revision: string; pending: boolean }>()
        if (!(store instanceof IdbStorage)) return versions
        const books = entries.filter(item => item.book)
        const queued = new Set(await LocalLog.pendingStreams(store))
        await store.readBatch(books.map(item => 'v3/' + item.book!.library + '/changed'), (bytes, i) => {
            const entry = books[i]!
            if (bytes) versions.set(entry.document, { revision: base64(bytes), pending: queued.has(entry.book!.library) })
        })
        return versions
    }

    // Covers and search both recheck opaque tags in batches, without
    // disclosing search terms or reading live pages.
    // A changed remote tag cannot supersede a cover painted from a
    // browser draft. Look up queued streams once for the whole grid.
    async changedCovers(prior: Map<string, string[]>, signal: AbortSignal, hints?: CoverHints) {
        const { store, entries } = this.#current
        const changed = await this.searchChanges(prior, signal, hints)
        if (changed.size || hints?.needed.size || hints?.available.size) {
            const pending = new Set(await LocalLog.pendingStreams(store))
            for (const { document, book } of entries)
                if (book && pending.has(book.library)) {
                    changed.delete(document)
                    hints?.needed.delete(document)
                    hints?.available.delete(document)
                }
        }
        return changed
    }

    async searchChanges(prior: Map<string, string[]>, signal: AbortSignal, hints?: CoverHints) {
        const { key, entries, token, signal: account, excluded, trash } = this.#current
        const docs = new Map<string, string>()
        const changes = new Set<string>()
        const checks: [string, string][] = []
        for (const { document, book } of entries) {
            const tips = prior.get(document)
            if (!tips || !book || excluded.has(document) || trash.has(document) || this.#unavailable[book.library]) continue
            if (tips.length !== 1 || !/^[0-9a-f]{64}$/.test(tips[0]!)) { changes.add(document); continue }
            docs.set(book.library, document)
            checks.push([book.library, tips[0]!])
        }
        const stop = AbortSignal.any([signal, this.#children.signal, ...account ? [account] : []])
        for (let i = 0; i < checks.length; i += 512) {
            const batch = checks.slice(i, i + 512)
            const expected = new Set(batch.map(([scope]) => scope))
            const authorization = 'Bearer ' + await credential(token, stop)
            const response = await fetch(key.relay + '/api/encrypted/v3/changes', {
                method: 'POST', signal: stop, credentials: 'omit', redirect: 'error', cache: 'no-store',
                headers: { authorization, 'content-type': 'application/json',
                    accept: hints ? coverMedia : 'application/json' },
                body: JSON.stringify(batch),
            })
            if (!response.ok) throw Error('Could not refresh the search index')
            let scopes: unknown = await response.json()
            if (hints && scopes && typeof scopes === 'object' && !Array.isArray(scopes)) {
                const extra = scopes as Record<string, unknown>
                for (const kind of ['needed', 'available'] as const) {
                    const rows = extra[kind]
                    if (!Array.isArray(rows) || rows.length > batch.length) throw Error('Invalid cover hints')
                    for (const stream of rows) {
                        if (!expected.delete(stream)) throw Error('Invalid cover hint')
                        hints[kind].add(docs.get(stream)!)
                    }
                }
                scopes = extra.changed
            }
            stop.throwIfAborted()
            if (!Array.isArray(scopes) || scopes.length > batch.length) throw Error('Invalid inventory response')
            for (const scope of scopes) {
                if (!expected.delete(scope)) throw Error('Invalid inventory response')
                changes.add(docs.get(scope)!)
            }
        }
        return changes
    }

    // The browsing cache is local. Sorting must never count as opening a file.
    async browserDates(mode: 'lastOpened' | 'lastModified') {
        const { key, entries, store } = this.#current
        const times = new Map<string, number>()
        if (store instanceof IdbStorage) {
            const books = entries.filter(entry => entry.book)
            const paths = books.flatMap(entry => {
                const scope = entry.book!.library, prefix = key.relay + '/api/encrypted/' + scope
                return mode === 'lastOpened' ? [prefix + '/view'] : [prefix + '/cache/modified', 'v3/' + scope + '/modified']
            })
            await store.readBatch(paths, (bytes, index) => {
                const time = bytes && Number(new TextDecoder().decode(bytes))
                const id = books[mode === 'lastOpened' ? index : Math.floor(index / 2)]!.document
                if (time && Number.isFinite(time) && time > (times.get(id) ?? 0)) times.set(id, time)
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
                        metadata.parent !== 'trash' && metadata.deleted !== true &&
                        !trash.has(metadata.parent) && !excluded.has(metadata.parent) && { restoreRevision: tip }),
                    ...(excluded.has(document) && { excluded: entry.excluded ? 'item' as const : 'folder' as const }),
                    ...(book && this.#unavailable[book.library] === 'tablet' && this.#holders[book.library] &&
                        { tabletDevice: this.#holders[book.library] }),
                    ...(book && this.#unavailable[book.library] && { availability: this.#unavailable[book.library]! }),
                }
            })
    }

    async trashFolder(document: string, revision: string) {
        if (!this.#current.entries.some(i => i.document === document && !i.book))
            throw Object.assign(Error('Folder changed'), { status: 409 })
        return this.trashItem(document, revision)
    }

    // Only mark the selected entry. Descendants inherit visibility without
    // losing a previous Trash marker, their own content or their history.
    async trashItem(document: string, revision: string) {
        const { entries, tip } = this.#current
        if (revision !== tip || !this.list(true).some(i => i.document === document && !i.availability))
            throw Object.assign(Error('Item changed'), { status: 409 })
        await this.#save(tip, entries.map(entry => entry.document === document
            ? { ...entry, trashed_by: [browserTrash] } : entry))
        // A second writer might already have restored it during the receipt pull.
        if (!this.#current.entries.some(e => e.document === document && e.trashed_by?.includes(browserTrash)))
            throw Object.assign(Error('Trash changed'), { status: 409 })
    }

    async restoreItem(document: string, revision: string) {
        const { entries, tip } = this.#current
        const item = this.list().find(i => i.document === document && i.restoreRevision === tip)
        if (revision !== tip || !item)
            throw Object.assign(Error('Trash changed'), { status: 409 })
        await this.#save(tip, entries.map(entry => {
            if (entry.document !== document) return entry
            const { trashed_by, ...rest } = entry
            return rest
        }))
        // An excluded item may be restored from Settings. Preserve its
        // previous scope, and never report a stale destination to the caller.
        const restored = this.list().find(i => i.document === document)
        if (!restored || restored.trashed || restored.excluded !== item.excluded || restored.metadata.parent !== item.metadata.parent)
            throw Object.assign(Error('Trash changed'), { status: 409 })
    }

    // The grid can hydrate hundreds of cached cards without replaying the
    // notebooks. Only a cache miss or a changed stream needs a page read.
    async cover(document: string, signal: AbortSignal, allowance?: PreviewAllowance) {
        const session = this.#current
        const { entries, store, key, root } = session
        const entry = entries.find(item => item.document === document)
        const book = entry?.book
        if (!book) return
        const lifetime = AbortSignal.any([this.#children.signal, signal, ...session.signal ? [session.signal] : []])
        const active = () => {
            if (lifetime.aborted || this.#session !== session || session.excluded.has(document) ||
                this.#unavailable[book.library]) return false
            const current = session.entries === entries ? entry : session.entries.find(item => item.document === document)
            return current?.book?.library === book.library && current.book.key === book.key &&
                current.book.revision === book.revision && current.indexed === entry.indexed
        }
        if (!active()) return
        const slot = await bookCover(session, entry, active)
        if (!active()) return

        let candidate = slot.cached
        const publish = async (result: Cover): Promise<Cover | undefined> => {
            if (!active()) return
            const saved = await slot.save(result)
            if (!active()) return
            if (saved) candidate = result
            return saved ? result : (await this.cover(document, signal))?.cached
        }
        // A scratch download cannot contain this browser's queued edits.
        const mayTransfer = () => active() && !session.trash.has(document)
        const canDownload = async () => {
            if (slot.local && (await LocalLog.pendingStreams(store)).includes(book.library)) return false
            return mayTransfer()
        }
        // A scratch reader verifies the same sheet as a locally opened book.
        // A downloaded thumbnail has no input proof and cannot be reoffered.
        const offer = async (tag: string, limit: PreviewAllowance, sent: () => void) => {
            const current = candidate
            if (!current?.input || !current.image || current.tag !== tag || !mayTransfer() || limit.requests <= 0 ||
                (await LocalLog.pendingStreams(store)).includes(book.library) || !mayTransfer()) return
            const vault = Vault.from_hex(book.library, book.key)
            let data: Uint8Array | undefined
            try { data = paperPacket(vault, current) } finally { vault.free() }
            if (!data) return
            const stop = AbortSignal.any([lifetime, AbortSignal.timeout(6000)])
            const authorization = 'Bearer ' + await credential(session.token, stop)
            stop.throwIfAborted()
            if (!mayTransfer() || limit.requests <= 0 || limit.bytes < data.length) return
            limit.requests--
            limit.bytes -= data.length
            sent()
            const response = await fetch(key.relay + '/api/encrypted/v3/' + book.library + '/browser-cover', {
                method: 'PUT', signal: stop, cache: 'no-store', credentials: 'omit', redirect: 'error',
                referrerPolicy: 'no-referrer',
                headers: {
                    authorization, accept: coverMedia, 'x-weft-generation': String(root.generation), 'x-base-revision': tag,
                    'x-weft-directory': key.library + '/' + root.main.tag, 'content-type': 'application/octet-stream',
                },
                body: new Uint8Array(data),
            })
            await response.body?.cancel()
            if (response.ok) return 'stored'
            if (response.status === 429) {
                const after = response.headers.get('retry-after') ?? ''
                const delay = /^\d+$/.test(after) ? 1000 * Number(after) : Date.parse(after) - Date.now()
                limit.pausedUntil = Date.now() + Math.min(2_147_483_647, Math.max(1000, delay || 3000))
                return 'retry'
            }
            if ([403, 404, 507].includes(response.status)) limit.requests = 0
            else if (response.status >= 500 || response.status === 408) return 'retry'
        }
        // Trying an older raster and then drawing its replacement is one
        // automatic read. The two attempts spend the same per-book budget.
        let probe: PreviewBudget | undefined
        const fallback = async (source: 'large' | 'offered' | 'preferred' | 'prior' = 'large') => {
            if (!await canDownload()) return
            const stop = AbortSignal.any([lifetime, AbortSignal.timeout(15_000)])
            const budget = new PreviewBudget(true, allowance, source === 'prior')
            if (source === 'prior' || source === 'preferred') probe = budget
            const stream = new Stream({ ...book, relay: key.relay }, {
                store: new MemoryStorage(), token: s => credential(session.token, s), signal: stop,
                generation: root.generation, budget,
            })
            try {
                const result = await legacyCover(stream, book.kind !== 'notebook')
                stop.throwIfAborted()
                // Another save can invalidate the offer between sizes and
                // inventory. Don't label its new, potentially cheap sheet blank.
                if (source !== 'large' && !result.image) {
                    if (result.obsolete) {
                        if (this.#obsoleteCovers.size >= 512) this.#obsoleteCovers.clear()
                        this.#obsoleteCovers.add(result.obsolete)
                    }
                    return
                }
                if (slot.upgrade && result.tag === slot.cached?.tag) return slot.cached
                return publish(result)
            } finally { stream.close() }
        }
        const draw = async (source: 'local' | 'online' | 'checkpoint', paint: CoverRenderer, confirmedTag?: string) => {
            const online = source !== 'local'
            if (!online && slot.cached?.deferred === 'unverified' && slot.cached.tag !== confirmedTag) return
            if (online ? !await canDownload() : !slot.local || !active()) return
            const stop = AbortSignal.any([lifetime, AbortSignal.timeout(online ? 15_000 : 60_000)])
            const budget = online && probe ? probe : new PreviewBudget(online, allowance, source === 'checkpoint')
            const { book: reader, tip } = await this.#open(document, { preview: online ? 'online' : 'local', budget, paper: book.kind !== 'notebook' },
                stop, online ? new MemoryStorage() : undefined)
            try {
                // A remote miss can be newer than this browser's offline
                // copy. Never relabel those old local pixels as a retry.
                if (!online && slot.cached && !slot.cached.image &&
                    (slot.cached.deferred === 'superseded' || slot.cached.tag !== reader.main.tag)) return
                const content = await reader.read(tip, 'content')
                if (!content) return
                const metadata = await reader.read(tip, 'metadata')
                const settings = decode(content)
                const pages = document_pages(content)
                const selected = selectedPage(pages, settings, metadata ? decode(metadata) : {})
                const landscape = settings.orientation === 'landscape'
                if (!selected || !active()) return
                // Only an automatic notebook cover can fall back after a
                // successful empty render. Keep explicit covers and all PDF
                // page mappings, and never switch sheets on a read failure.
                const automatic = book.kind === 'notebook' &&
                    (settings.coverPageNumber === -1 || settings.coverPageNumber === undefined)
                const candidates = automatic ? [selected, ...pages.filter(id => id !== selected)] : [selected]
                let blank: string | undefined
                for (const page of candidates) {
                    stop.throwIfAborted()
                    const data = await reader.page(tip, page, 'preview')
                    const photos = data.doc.blocks.flatMap(block => block.type === 'sceneImageInfo'
                        ? block.images.map(photo => photo.filename.value) : [])
                    const sheet = coverInput(reader.main, tip, page, data.source, data.template, photos, landscape)
                    const input: string = blank ? Vault.id(encode([blank, sheet])) : sheet
                    const prior = slot.previous ?? (online ? slot.cached : undefined)
                    if (prior?.input === input && (prior.image || !automatic))
                        return publish({ tag: reader.main.tag, input, image: prior.image })
                    // A checkpoint can put the entire first page within reach
                    // even when the rest of the book contains hundreds of photos.
                    // Count only uncached objects visible on the selected sheet.
                    function* objects(names: string[]) {
                        if (data.source?.fileIndex != null) yield* reader.main.log.read_objects(tip, 'pdf')
                        for (const name of new Set(names)) {
                            if (!valid_asset_filename(name)) throw Error('Invalid preview image')
                            yield* reader.main.log.read_objects(tip, page + '/' + name)
                        }
                    }
                    let refused = 0
                    const fits = async (names: string[]) => {
                        const count = await reader.main.previewRequests(objects(names))
                        if (count <= budget.remainingRequests) return true
                        refused = count
                        return false
                    }
                    const image = await paint({ ...data, landscape }, async name => {
                        stop.throwIfAborted()
                        if (name === 'pdf' && data.source?.fileIndex != null) return reader.read(tip, 'pdf')
                        if (!valid_asset_filename(name)) throw Error('Invalid preview image')
                        const bytes = await reader.read(tip, page + '/' + name)
                        if (!bytes || !valid_image(name, bytes)) throw Error('Missing preview image')
                        return bytes
                    }, stop, online && photos.length ? fits : undefined)
                    stop.throwIfAborted()
                    // A newer checkpoint for this same revision could leave
                    // more requests free on the next attempt. Only remember
                    // an absence when even the cheapest checkpoint cannot help.
                    if (refused) {
                        if (source === 'checkpoint' && !probe && budget.remainingRequests > 0) {
                            const cover = await legacyCover(reader.main, book.kind !== 'notebook', reader.main.tag)
                            stop.throwIfAborted()
                            if (cover.image) return publish(cover)
                        }
                        if (refused <= PreviewBudget.maxAttachments) return
                        return publish({ tag: reader.main.tag, image: undefined, deferred: 'oversized' })
                    }
                    if (image) return publish({ tag: reader.main.tag, image, input })
                    blank = input
                }
                return publish({ tag: reader.main.tag, image: undefined, input: blank! })
            } finally { reader.close() }
        }
        return { offer, cached: slot.cached, previousTag: slot.previous?.tag, upgrade: slot.upgrade,
            expire: slot.expire, local: slot.local, paper: book.kind !== 'notebook', draw, fallback }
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
    async createItem(kind: 'notebook' | 'folder', name: string, parent = '', document: string = crypto.randomUUID(), reviewed?: string) {
        if (kind !== 'notebook' && kind !== 'folder') throw Error('Invalid library entry')
        return this.#create(kind, name, parent, document, undefined, reviewed)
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
            const ink = inspectInk(bytes, 'loose')
            if (ink !== bytes) file = new Blob([new Uint8Array(ink)], { type: file.type })
        } catch (error) {
            if (error instanceof BookImportError) throw error
            throw invalid
        }
        return this.#create('notebook', name, parent, document, { file })
    }

    async importBook(name: string, parent: string, document: string, file: Blob, source: BookSource) {
        name = itemName(name)
        if (!uuid.test(document)) throw Error('Invalid library entry')
        const account = this.#current.signal
        const signal = account ? AbortSignal.any([account, this.#children.signal]) : this.#children.signal
        const book = await importBook(file, name, parent, document, source, signal)
        signal.throwIfAborted()
        // Page and image IDs are generated locally. A retry must match the
        // original input even if a reload has discarded those generated IDs.
        const hash = await crypto.subtle.digest('SHA-256', await file.arrayBuffer())
        signal.throwIfAborted()
        const request = Vault.id(encode(['import', document, name, parent, book.kind, base64(new Uint8Array(hash))]))
        return this.#create(book.kind, name, parent, document, { file, book: { ...book, request } })
    }

    async #sameImport(document: string, media: Media) {
        const { book } = await this.open(document)
        try {
            if (media.book) return !!book.main.log.requested(media.book.request)
            let first: string | undefined
            for (const row of book.trace()) if (row.action === 'edit' || row.action === 'import') { first = row.revision; break }
            if (!first || !sameBytes(await book.read(first, 'api/pdf') ?? null, media.copy ? encode(media.copy) : null)) return false
            const content = decode((await book.read(first, 'content'))!)
            if (media.pdfPages && (media.pdfPages !== content.pageCount ||
                (content.orientation === 'landscape') !== !!media.landscape)) return false
            const field = media.pdfPages ? 'pdf' : (await book.pages(first))[0] + '/ink'
            const saved = await book.read(first, field)
            return saved && sameBytes(saved, new Uint8Array(await media.file.arrayBuffer()))
        } finally { book.close() }
    }

    async #create(kind: BookImport['kind'] | 'folder', name: string, parent: string, document: string, media?: Media, reviewed?: string) {
        name = itemName(name)
        if (typeof document !== 'string' || !uuid.test(document)) throw Error('Invalid library entry')
        const { signal } = this.#current
        const lifetime = signal ? AbortSignal.any([this.#children.signal, signal]) : this.#children.signal
        let prepared: NewBook | undefined
        for (let attempt = 0; ; attempt++) {
            await this.refresh()
            if (reviewed !== undefined && reviewed !== this.directoryRevision)
                throw Object.assign(Error('Library changed'), { status: 409 })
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
                    const identity = JSON.stringify([document, name, parent, media?.pdfPages, media?.landscape, media?.copy, media?.book?.request])
                    const retry = media && this.#imports.get(media.file)
                    prepared = retry?.identity === identity ? retry.prepared
                        : await prepareBook(this, newNotebookKey(relay), document, name, parent, lifetime, media)
                    if (media) {
                        this.#imports.set(media.file, { identity, prepared })
                        await Notebook[transfer](prepared, relay, token, lifetime)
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
                if (attempt || (error as { status?: number }).status !== 412) throw error
            }
        }
        if (media && prepared) {
            this.#imports.delete(media.file)
            // A confirmed import is already durable if it won't fit offline.
            await Notebook[cacheImport](prepared, this.#current, lifetime).catch(() => lifetime.throwIfAborted())
        } else if (kind === 'notebook') (await this.open(document)).book.close()
        return document
    }

    // A duplicate has its own key and a single initial save. A retry uses
    // the same destination ID, including when the commit reply was lost.
    async duplicateItem(source: string, revision: string, name: string, document: string = crypto.randomUUID()) {
        name = itemName(name)
        if (typeof document !== 'string' || typeof source !== 'string' || !uuid.test(document) || !uuid.test(source) ||
            typeof revision !== 'string' || source.toLowerCase() === document.toLowerCase())
            throw Error('Invalid duplicate')
        const request = Vault.id(encode(['duplicate', source, revision, name, document]))
        const account = this.#current.signal
        const lifetime = account ? AbortSignal.any([account, this.#children.signal]) : this.#children.signal
        let prepared: NewBook | undefined
        for (let attempt = 0; ; attempt++) {
            await this.refresh()
            const { root, tip, entries, token, key: { relay } } = this.#current
            const existing = entries.find(entry => entry.document.toLowerCase() === document.toLowerCase())
            if (existing) {
                if (!existing.book || existing.document !== document) throw Error('Document ID already in use')
                const { book } = await this.open(document)
                try {
                    if (!book.main.log.requested(request)) throw Error('Document ID already in use')
                    this.#copyPins.delete(document)
                    return document
                } finally { book.close() }
            }
            const item = this.list(true).find(entry => entry.document === source)
            if (!item || item.listingRevision !== revision ||
                item.kind !== 'notebook' && item.kind !== 'pdf' && item.kind !== 'epub')
                throw staleCopy()
            const { book, tip: version } = await this.open(source)
            try {
                const original = book.main
                const selected = this.#copyPins.get(document) ?? version
                if (selected !== version) throw staleCopy()
                if (!prepared) {
                    const key = newNotebookKey(relay)
                    const copy = new Stream(key, { store: new MemoryStorage(), token: async () => '', generation: this.generation, signal: lifetime })
                    try {
                        const changes = new EditSet()
                        let metadata: string
                        try {
                            const data = await copyPages(original, version, changes, name, item.metadata.parent)
                            if (data.kind !== item.kind) throw staleCopy()
                            metadata = data.metadata
                            changes.put('document', undefined, new TextEncoder().encode(document))
                            changes.put('origin/point', undefined, sealOrigin(root.main, key.library, source, original.pin(version), data.pairs, request))
                            changes.request(request)
                        } catch (error) { changes.free(); throw error }
                        prepared = newBook(key, document, metadata, item.kind, { sealed: copy.prepare(changes, 'import') })
                        if ((this.#copyPins.get(document) ?? version) !== version) throw staleCopy()
                        this.#copyPins.set(document, version)
                        await Notebook[transfer](prepared, relay, token, lifetime)
                    } finally { copy.close() }
                    await book.pull()
                }
                await checkCopySelection(original, selected)
                try {
                    await this.#save(tip, [...entries, prepared.entry], prepared.initial)
                    break
                } catch (error) {
                    if (attempt || (error as { status?: number }).status !== 412) throw error
                }
            } finally { book.close() }
        }
        this.#copyPins.delete(document)
        await Notebook[cacheImport](prepared, this.#current, lifetime).catch(() => lifetime.throwIfAborted())
        return document
    }

    // The directory and notebook move together. A pen edit may change the
    // notebook tip while a move is in flight, so retry from the new pair.
    async updateItem(document: string, revision: string, patch: ListingPatch, reviewed?: string) {
        if (typeof revision !== 'string' || !patch || typeof patch !== 'object' || !Object.keys(patch).length ||
            Object.keys(patch).some(k => !['name', 'parent', 'pinned'].includes(k) || patch[k as keyof ListingPatch] === undefined) ||
            patch.parent !== undefined && typeof patch.parent !== 'string' ||
            patch.pinned !== undefined && typeof patch.pinned !== 'boolean')
            throw Error('Invalid library change')
        const request = { ...patch }
        if (request.name !== undefined) request.name = itemName(request.name)
        return this.#update(new Map([[document, revision]]), request, undefined, reviewed)
    }

    async moveItems(items: readonly { document: string; listingRevision: string }[], source: string, parent: string, reviewed?: string) {
        if (!Array.isArray(items) || !items.length || typeof source !== 'string' || typeof parent !== 'string' ||
            source === parent || items.some(item => typeof item?.document !== 'string' || typeof item.listingRevision !== 'string'))
            throw Error('Invalid library move')
        const selected = new Map(items.map(({ document, listingRevision }) => [document, listingRevision]))
        if (selected.size !== items.length) throw Error('Duplicate library item')
        return this.#update(selected, { parent }, source, reviewed)
    }

    async #listingBook(document: string, warm: boolean) {
        // The relay checks the exact child tag in the same transaction as
        // the directory. A recent remote edit rejects the whole proposal;
        // the retry opens the latest book, including any external ink.
        if (warm) {
            const local = await this.open(document, 'local').catch(() => undefined)
            if (local) {
                if (await local.book.main.prepareLocalListing().catch(() => false)) return local
                local.book.close()
            }
        }
        return this.open(document)
    }

    async #update(selected: Map<string, string>, request: ListingPatch, source?: string, reviewed?: string) {
        const base = this.#current.tip
        const target = request.parent && this.list(true).find(item => item.document === request.parent && item.kind === 'folder')
        if (source !== undefined && request.parent && !target) throw Error('Missing folder')
        const stale = Object.assign(Error('Read the item again'), { status: 409 })
        for (let attempt = 0; ; attempt++) {
            // Refresh exclusions before opening children or flushing pending
            // edits. A stale directory guard at commit would be too late.
            await this.refresh()
            const { root, entries, tip } = this.#current
            // A scripted move must still refer to the listing the caller reviewed,
            // including after a concurrent write forced a conditional retry.
            if (reviewed !== undefined && tip !== reviewed) throw stale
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
            const session = this.#current
            // Read only outbox keys, once for the batch. Known pending books
            // need an online open anyway. Check again inside each book since
            // another tab can queue ink after this hint.
            const queued = books && !attempt && source !== undefined && reviewed === undefined
                ? await LocalLog.pendingStreams(session.store).then(ids => new Set(ids)).catch(() => undefined)
                : undefined
            const rows: Upload[] = [], receipts: ListingReceipt[] = []
            const next = entries.slice()
            const active = () => this.#session === session && !this.#children.signal.aborted && !session.signal?.aborted
            const prepare = async (i: number) => {
                const entry = entries[i]!, revision = selected.get(entry.document)!
                // Take the old slot before opening a cold child changes its
                // local epoch. Only the exact signed pre-move tag may reuse it.
                const prior = entry.book ? await bookCover(session, entry, active).catch(() => undefined) : undefined
                const child = entry.book && await this.#listingBook(entry.document, !!queued && !queued.has(entry.book.library))
                try {
                    // The atomic listing write compares the notebook and
                    // directory against the relay. Publish any pending ink
                    // first so the comparison never includes a local-only save.
                    if (child && (await child.book.pending()).length) await child.book.main.sync()
                    const at = child ? child.book.main.version() : tip
                    const { metadata: raw, row, checked } = await (child?.book ?? root)[editListing](entry, at, revision, request, folders, source)
                    const meta = JSON.parse(raw)
                    const parent = meta.parent
                    if (parent && visible.get(parent)?.kind !== 'folder') throw Error('Missing folder')
                    // A browser visit lives only in the directory. Keep it
                    // there when the edited notebook has an older or absent clock.
                    const shown = child && JSON.parse(entry.metadata)
                    let metadata = raw
                    if (shown && !row && shown.visibleName === meta.visibleName && shown.parent === parent &&
                        (shown.pinned ?? false) === (meta.pinned ?? false)) {
                        if (openedTime(shown.lastOpened) >= openedTime(meta.lastOpened)) return
                        metadata = JSON.stringify({ ...shown, lastOpened: meta.lastOpened })
                    } else if (shown && openedTime(shown.lastOpened) > openedTime(meta.lastOpened)) {
                        metadata = JSON.stringify({ ...meta, lastOpened: shown.lastOpened })
                    }
                    if (metadata === entry.metadata && !row) return
                    const changed = { ...entry, metadata }
                    if (row) {
                        changed.indexed = row.save.commitment
                        rows[i] = row
                        if (checked) {
                            const cover = prior?.cached?.tag === row.tag ? prior.cached : undefined
                            receipts.push({ entry: changed, checked, ...cover && { cover }, upgrade: !!prior?.upgrade })
                        }
                    }
                    next[i] = changed
                } finally { child?.book.close() }
            }
            // Keep one PDF at most in memory. Small unrelated notebooks can
            // verify concurrently, but still commit as one ordered request.
            const notes: number[] = [], paper: number[] = []
            for (const [i, entry] of entries.entries()) {
                if (!selected.has(entry.document)) continue
                if (!entry.book) await prepare(i)
                else if (entry.book.kind === 'notebook') notes.push(i)
                else paper.push(i)
            }
            let failed = false
            const worker = async (files: boolean) => {
                while (!failed) {
                    const i = (files ? paper.shift() : undefined) ?? notes.shift()
                    if (i === undefined) return
                    try { await prepare(i) } catch (error) { failed = true; throw error }
                }
            }
            const prepared = await Promise.allSettled([worker(true), worker(false), worker(false)])
            for (const result of prepared) if (result.status === 'rejected') throw result.reason
            if (next.every((entry, i) => entry === entries[i])) return
            try {
                await this.#save(tip, next, rows.length ? rows.filter(Boolean) : undefined)
                if (reviewed !== undefined) {
                    // The receipt pull can already include a later directory edit.
                    const current = new Map(this.list(true).map(item => [item.document, item.metadata]))
                    for (const id of selected.keys()) {
                        const saved = current.get(id)
                        if (!saved || request.name !== undefined && saved.visibleName !== request.name ||
                            request.pinned !== undefined && !!saved.pinned !== request.pinned ||
                            request.parent !== undefined && saved.parent !== request.parent) throw stale
                    }
                }
                if (receipts.length && active()) await keyLock(session.store, false, async () => {
                    for (const receipt of receipts) {
                        const { document, book, indexed } = receipt.entry
                        const current = () => {
                            if (!active() || session.excluded.has(document) || session.trash.has(document)) return false
                            const entry = session.entries.find(item => item.document === document)
                            return !!entry?.book && entry.indexed === indexed && entry.book.library === book!.library &&
                                entry.book.key === book!.key && entry.book.revision === book!.revision
                        }
                        if (current()) await keepListing(session, receipt, current).catch(() => {})
                    }
                }).catch(() => {})
                return
            } catch (e) {
                if (attempt >= 2 || (e as { status?: number })?.status !== 412) throw e
            }
        }
    }

    // The marker commits with the local edit. Another tab can finish the upload
    // even after the editor closes, without opening every notebook on the relay.
    async resumeEdits(signal: AbortSignal, active?: ActiveEditor, refreshed = false) {
        const { store, key } = this.#current
        const { main: pending, branches, damaged } = await LocalLog.outboxes(store)
        const visits = visitKey(key)
        const viewed = new Map<string, Uint8Array>()
        if (this.#availability?.free) await store.visit(visits, null, (scope, bytes) => viewed.set(scope, bytes), { compact: true })
        const held = new Set<string>()
        if (!pending.size && !branches.size && !viewed.size) {
            this.#heldWrites = held
            return damaged + await this.#flushActivity(signal)
        }
        // Check the directory before uploading. Another device may have paused sync or moved the notebook to Trash.
        if (!refreshed) await this.refresh(signal)
        let waiting = damaged
        // Let independent notebooks finish before reporting a version mismatch.
        let upgrade: unknown
        const { entries } = this.#current
        // A slow or unavailable book can exhaust the entire poll deadline.
        // Start after it next time without acknowledging or dropping its saves.
        const first = this.#resumeAfter ? entries.findIndex(item => item.document === this.#resumeAfter) + 1 : 0
        this.#resumeAfter = undefined
        // Include the activity batch in that rotation. Otherwise even
        // unrelated last-opened dates always wait behind the slowest book.
        const slots = entries.length + 1
        // Each notebook owns its journal. Window proofs and activity edits,
        // however, advance the same directory and must run one at a time.
        let tail = Promise.resolve()
        const policy = <T>(work: () => Promise<T>) => {
            const next = tail.then(() => {
                signal.throwIfAborted()
                return work()
            })
            tail = next.then(() => {}, () => {})
            return next
        }
        let interrupted = slots
        const visit = async (index: number) => {
            if (index === entries.length) {
                this.#heldWrites = held
                const count = await policy(() => this.#flushActivity(signal))
                waiting += count
                return
            }
            const { document, book } = entries[index]!
            if (!book) return
            const writing = pending.has(book.library), reading = viewed.get(book.library)
            const owner = branches.size ? Stream.outboxOwner(book) : undefined
            const drafts = owner ? branches.get(owner) : undefined
            if (drafts) branches.delete(owner!)
            const queued = writing || !!drafts?.size
            if (!queued && !reading) return
            signal.throwIfAborted()
            // A conditional activity retry may have installed a new directory.
            // Never use the old outbox for a replacement registration.
            const registered = () => entries === this.#current.entries || sameRegistration(
                this.#current.entries.find(item => item.document === document), entries[index]!
            )
            if (!registered()) {
                waiting++
                return
            }
            if (this.#current.trash.has(document) || this.#current.excluded.has(document)) {
                if (queued) held.add(document)
                return
            }
            // Allocate an idle window only for a notebook with real work.
            const pass = syncPass(signal)?.fork()
            const deadline = pass?.signal ?? signal
            const changeWindow = (work: () => Promise<void>) => policy(() => {
                deadline.throwIfAborted()
                this.#guard(document)
                if (!registered()) throw Object.assign(Error('Library changed'), { status: 412 })
                return work()
            })
            try {
                if (this.#unavailable[book.library]) {
                    if (queued) {
                        if (this.#unavailable[book.library] === 'tablet')
                            await changeWindow(() => this.requestSync(document, deadline))
                        waiting++
                    } else if (reading) {
                        // A visit from before a hold is neither a request nor
                        // a new open. Preserve any later visit from another tab.
                        await discardVisit(store, visits + book.library, reading)
                    }
                    return
                }
                // The canvas handles its own stream. A closed sibling can
                // still owe Main or a different private branch of this book.
                const foreground = active?.document === document ? active.book.editingScope : undefined
                if (foreground) drafts?.delete(foreground)
                if (!writing && !reading && !drafts?.size) return
                const needsSpace = queued && reading && this.#availability?.paused
                if (active?.document === document && foreground === book.library && !drafts?.size) {
                    // A refused upload stops before the usual pull. Verify the
                    // current head without replacing the page under the pen.
                    if (needsSpace) await active.book.pull(true, deadline)
                    if (reading && (needsSpace || !active.book.editorUpdate()))
                        await changeWindow(() => this.#renew(book, active.book, deadline))
                    return
                }
                // The open uses a composed lifetime for the initial pull.
                // Attribute its body to this notebook as well.
                const opened = await this.open(document, 'online', deadline,
                    pass && { transferred: () => pass.progress() })
                try {
                    // The relay checks the live head and registration, and never
                    // accepts a local draft as proof. A stale visit must not block a save.
                    if (needsSpace)
                        await changeWindow(() => this.#renew(book, opened.book, deadline)).catch(() => deadline.throwIfAborted())
                    if (!registered()) {
                        waiting++
                        return
                    }
                    if (writing && foreground !== book.library) {
                        const before = this.#current.tip
                        try { await opened.book.exchangeEditor(undefined, deadline) }
                        catch (cause) {
                            // The concurrent visit batch may have advanced
                            // our own directory between reading and writing.
                            // Only its verified successor permits one retry.
                            if ((cause as { status?: number })?.status !== 409) throw cause
                            await tail
                            deadline.throwIfAborted()
                            if (this.#current.tip === before || this.#unavailable[book.library]) throw cause
                            // exchangeEditor rechecks the original registration,
                            // pause and Trash before reading or writing.
                            await opened.book.exchangeEditor(undefined, deadline)
                        }
                    }
                    if (drafts?.size) {
                        // Recheck the encrypted catalogue on a separate
                        // notebook. Never switch or merge the visible canvas.
                        const { Branches } = await import('./branches')
                        const manager = new Branches(await opened.book.branchLog())
                        const pending = await manager.resumePending(drafts, deadline)
                        waiting += pending
                    }
                    // A closed tab has no canvas to refresh. Its visit can
                    // finish once the verified live version is on disk.
                    if (reading) await changeWindow(() => this.#renew(book, opened.book, deadline))
                } finally { opened.book.close() }
            } catch (cause) {
                // Cancellation order is arbitrary. Rotate past the oldest
                // unfinished book even when its sibling rejects first.
                const position = (index + slots - first) % slots
                if (signal.aborted && position < interrupted) {
                    interrupted = position
                    this.#resumeAfter = document
                }
                signal.throwIfAborted()
                if (pass?.expired) { waiting++; return }
                const code = (cause as { status?: number })?.status
                if (code === 426) upgrade = cause
                // A stale proof or temporary outage can outlive the last
                // edit. Keep the original visit on the normal retry timer.
                if (queued || reading && (code === 409 || cause instanceof RelayUnavailable)) waiting++
            } finally { pass?.close() }
        }
        let cursor = 0
        const drain = async () => {
            while (cursor < slots) {
                signal.throwIfAborted()
                await visit((first + cursor++) % slots)
            }
        }
        // One blocked inventory leaves a lane for other books. After a
        // deadline, finish the healthy prefix before retrying the blocker.
        // Join both lanes on cancellation so no upload outlives its pass.
        if (first) await drain()
        else {
            const results = await Promise.allSettled([drain(), drain()])
            for (const result of results) if (result.status === 'rejected') throw result.reason
        }
        if (upgrade) throw upgrade
        return waiting + held.size + branches.size
    }

    async open(document: string, mode: Access | { pdf: Access } = 'online', stop?: AbortSignal, replayProgress?: ReplayProgress) {
        this.#guard(document)
        const item = await this.#open(document, mode, stop, undefined, replayProgress)
        try { this.#guard(document) }
        catch (error) { item.book.close(); throw error }
        return item
    }

    /** Read raw remote save headers without opening the notebook or
     * renewing activity. Use editorHistory for a particular page. */
    recentSaves(document: string, signal?: AbortSignal): Promise<RecentSaves> {
        return this.#recent(document, signal)
    }

    async #recent(document: string, signal?: AbortSignal, cursor?: Cursor): Promise<RecentSaves> {
        this.#guard(document)
        const { entries, token, key, signal: account } = this.#current
        const entry = entries.find(item => item.document === document)?.book
        if (!entry) throw Error('Unknown notebook')
        if (this.#unavailable[entry.library]) throw new TabletRequired()
        const lifetime = AbortSignal.any([this.#children.signal, ...[account, signal].filter(s => !!s)])
        lifetime.throwIfAborted()
        const stream = new Stream({ ...entry, relay: key.relay }, {
            store: new MemoryStorage(), token: s => credential(token, s), signal: lifetime, generation: this.generation,
        })
        try {
            const { saves, next } = await recent(stream, cursor)
            lifetime.throwIfAborted()
            this.#guard(document)
            const current = this.#current.entries.find(item => item.document === document)?.book
            if (current?.library !== entry.library || current.key !== entry.key) throw Error('Notebook changed')
            if (this.#unavailable[entry.library]) throw new TabletRequired()
            return { saves, ...next && { earlier: stop => this.#recent(document, stop, next) } }
        } finally { stream.close() }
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
            return { tags: tags as unknown, pageTags: pageTags as unknown, pages, partial, tips: [tip] }
        } finally { book.close() }
    }

    // Open the last saved version for inspection without adopting local
    // drafts, advancing reading position or granting write access.
    async previewTrash(document: string, mode: Access = 'online', signal?: AbortSignal, replayProgress?: ReplayProgress) {
        const allowed = () => this.#current.trash.has(document) && !this.#current.excluded.has(document)
        if (!allowed()) throw Error('Not in Trash')
        const item = await this.#open(document, { preview: mode }, signal, undefined, replayProgress)
        if (allowed()) return item
        item.book.close()
        throw Error('Trash changed')
    }

    // Key checks and rotation must include previously synced history even
    // for excluded notebooks. Writes still require the current selection.
    async #open(document: string, mode: OpenMode = 'online', stop?: AbortSignal, scratch?: MemoryStorage, replayProgress?: ReplayProgress) {
        const { key: { relay }, entries, token, store, signal } = this.#current
        const entry = entries.find(item => item.document === document)
        if (!entry?.book) throw Error('Unknown notebook')
        const { key, library, revision } = entry.book
        if (this.#unavailable[library]) throw new TabletRequired()
        const file = JSON.stringify({ version: 1, document, relay, library, key, revision })
        const local = this.#children.signal
        const lifetime = AbortSignal.any([local, ...signal ? [signal] : [], ...stop ? [stop] : []])
        const child = await Notebook.recover(file, relay, token, scratch ?? store, lifetime, mode, { generation: this.generation, replayProgress }).catch(async error => {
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
        // Private drafts inherit Main's policy. Recheck the registration
        // once per new directory, including when only the parent changed.
        let registered = this.#current.tip
        child.book.main.connection.directoryGuard = () => {
            const { tip, entries } = this.#current
            if (tip !== registered) {
                if (!sameRegistration(entries.find(item => item.document === document), entry))
                    throw Object.assign(Error('Library changed'), { status: 412 })
                registered = tip
            }
            return this.#guard(document)
        }
        // Only an owner opening a library child can supply paper. Pin the
        // same root selection as the editor without passing on the root key.
        child.book[sharedTemplates] = {
            prepare: async () => {
                // A cancelled poll can advance the verified root before installing
                // its listing. Finish that refresh before pinning the paper.
                const { root, tip } = this.#current
                if (root.directoryHead(tip) !== tip) {
                    await this.#pullDirectory(lifetime)
                    await this.#checkWindow(undefined, lifetime)
                }
            },
            current: () => {
                lifetime.throwIfAborted()
                this.#guard(document)
                if (this.#unavailable[library]) throw new TabletRequired()
                const { root, tip, entries } = this.#current
                const book = entries.find(item => item.document === document)?.book
                if (book?.library !== library || book.key !== key || book.revision !== revision || root.directoryHead(tip) !== tip)
                    throw Object.assign(Error('Library changed'), { status: 412 })
                return { revision: root.main.fingerprint(tip, 'templates'), read: () => root.read(tip, 'templates') }
            },
        }
        return child
    }

    // Reading the copy's own History should never fetch another book.
    // Only an explicit request opens the original, under this library's
    // current access checks and at the exact selection used for the copy.
    async originalHistory(document: string, book: Notebook, tip: string, page: string) {
        const { root, entries } = this.#current
        if (book.editingScope !== book.main.scope ||
            entries.find(entry => entry.document === document)?.book?.library !== book.main.scope) return
        const link = await originalPage(root.main, book.main, tip, page).catch(() => undefined)
        if (!link || link.source === document) return
        return {
            document: link.source,
            open: async (mode: Access = 'online') => {
                this.#guard(document)
                this.#guard(link.source)
                const source = await this.#open(link.source, { preview: mode })
                try {
                    const history = await source.book.editorHistory(link.page, [], link.pin, mode)
                    this.#guard(document)
                    this.#guard(link.source)
                    return { book: source.book, document: link.source, page: link.page, history }
                } catch (error) { source.book.close(); throw error }
            },
        }
    }

    // Tablet duplicates have new document and page IDs. Check an explicitly
    // selected original locally before offering to copy its browser shapes.
    async recoverShapes(source: string, target: string, approved?: ShapeMatch) {
        if (source === target) throw Error('Choose a different notebook')
        const original = await this.open(source)
        try {
            const copy = await this.open(target)
            try { return await copy.book[duplicate](original.book, approved,
                (pairs, request) => sealOrigin(this.#current.root.main, copy.library, source, original.book.main.pin(original.tip), pairs, request)) }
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
                    entries.push({ document: item.document, metadata, book: { library: item.library, key, revision: item.book.anchor, kind } })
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

    async #save(tip: string, entries: Entry[], initial?: Upload[], signal?: AbortSignal) {
        const { root, key: { library }, bytes } = this.#current
        if (this.#current.tip !== tip || root.directoryHead(tip) !== tip)
            throw Object.assign(Error('Library changed'), { status: 412 })
        const listing = directory(entries, library)
        const id = await keyLock(this.#current.store, false, () => {
            this.#children.signal.throwIfAborted()
            return root.commitDirectory(tip, bytes, listing.bytes, initial, undefined, signal)
        })
        if (root.directoryHead(id) !== id || this.#current.tip !== tip) {
            // commitDirectory already pulled and verified the actual head.
            // Field canonicalization can change its bytes without a race.
            // Decode that exact result, unless our local snapshot changed too.
            await this.#refreshListing(signal, this.#current.tip === tip ? root : undefined)
            return
        }
        Object.assign(this.#current, { tip: id, ...listing })
        notifyBrowser(this.#current.store, 'directory')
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
        const pins: [string, string][] = []
        if (!enroll) throw Error('Sign in to change the library key')
        const rotation = new RotationRequest()
        const generation = this.generation
        const total = entries.filter(e => e.book).length
        const prior = transfer?.prior
        const checked = prior?.before === tip && prior.total === total ? prior.checked : 0
        const progress = { before: tip, total, checked }
        await transfer?.report(progress)
        const rotate = async (stream: Stream, previous: string) => {
            if (stream.tag !== stream.log.tag() || (await stream.cache.pending()).length || stream.log.held())
                throw Error('Finish syncing before changing keys')
            return previous + '.' + stream.tag + randomKey()
        }
        for (const entry of entries) {
            if (!entry.book) { next.push(entry); continue }
            const { book } = await this.#openForKey(entry, pins.length < checked)
            try {
                const stream = book.main
                if (pins.length < checked) await stream.pull()
                const fresh = await rotate(stream, entry.book.key)
                rotation.expect({stream:stream.scope, tag:stream.tag})
                const { Branches } = await import('./branches')
                const plan = await new Branches(await book.branchLog()).rotation(rotate)
                for (const item of plan.expected) rotation.expect(item)
                if (plan.updates.size) {
                    const main = stream.rotated(fresh, generation+1)
                    try {
                        const catalogue = plan.catalogue.rotated(catalogueKey(main, fresh), generation+1, stream.tag)
                        try {
                            const edits = await catalogue.edits(plan.updates, plan.version)
                            const sealed = catalogue.prepare(edits(), 'rotate', plan.version)
                            rotation.addCatalogue(catalogue.scope, sealed.save)
                            await plan.catalogue.stage(sealed)
                        } finally { catalogue.close() }
                    } finally { main.close() }
                }
                pins.push([entry.document,book.anchor])
                next.push({ ...entry, book: { ...entry.book, key:fresh } })
            } finally { book.close() }
            if (pins.length > checked) await transfer?.report({ ...progress, checked: pins.length })
        }
        const check = () => {
            if (this.#current.tip !== tip || root.directoryHead(tip) !== tip) throw Error('Library changed')
        }
        check()
        const fresh = await rotate(root.main,key.key)
        rotation.expect({stream:key.library, tag:tip})
        const rotated = root.main.rotated(fresh,generation+1)
        let marker:Sealed
        try {
            const edit = new EditSet()
            edit.put('directory', bytes, directory(next, key.library).bytes)
            marker = rotated.prepare(edit, 'rotate', tip)
        } finally { rotated.close() }
        await root.main.stage(marker)
        check()
        const revision = marker.save.commitment
        const keyFile = JSON.stringify({ version: 2, ...key, key: fresh, revision })
        readKey(keyFile, key.relay)
        const access = await enroll(keyFile)
        if (access.root !== key.library || access.anchor !== revision || access.generation !== generation)
            throw Error('Unexpected library key')
        // Check the complete request before offering a replacement key or
        // recording an activation receipt. Retries use the identical body.
        const { request, scopes } = rotation.finish(access, marker.save, signal)
        const prepared = { ...progress, checked: total, receipt: { revision, pins, verified: 0 } }
        await transfer?.report(prepared)
        let sent = false, busy = false
        const submit = async () => {
            // The v2 editor shares this key-change lock. Catch a late save
            // before the old key is retired, even after a successful import.
            if (await previousEdits(root.main)) throw new PreviousEdits(false)
            const pending = new Set(await LocalLog.pendingStreams(store))
            if (scopes.some(stream => pending.has(stream))) throw Error('Sync pending edits before changing keys')
            check()
            sent = true
            try {
                await enrollLibrary(root.main, request)
            } catch (error) {
                const status = (error as {status?:number})?.status
                if (status && (status<500 || status===507)) { sent = false; throw error }
                // Verification below handles loss of the response after commit.
            }
        }
        const activate = async (saved: string, confirm?: (saved: string) => Promise<void>) => {
            if (saved !== keyFile) throw Error('Choose the new recovery key')
            if (busy || !sent && this.#children.signal.aborted) throw Error('Change already in progress')
            check()
            busy = true
            let updated: Library | undefined
            try {
                const recover = () => Library.recover(saved, key.relay, token, store, signal, 'online',{generation:generation+1})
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
        this.#copyPins.clear()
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


async function enrollLibrary(stream: Stream, request: RequestInit) {
    const response = await stream.request('/api/account/library', request)
    if (!response.ok) {
        const { status } = response
        await response.body?.cancel()
        throw Object.assign(Error(status===409 ? 'Library changed' : 'Could not save library access'), { status })
    }
    await response.body?.cancel()
}

// Each generation gets a distinct private catalogue key. The address
// remains stable across a rotation. No branch names leave the client.
function catalogueKey(stream:Stream,key:string) {
    return key.split('.').map((item,i)=>
        (i ? item.slice(0,64) : '') + stream.log.revision_key('branch catalogue',i)).join('.')
}

const pieceSize = 16 << 20

export class Notebook {
    [sharedTemplates]?: TemplateSource
    private active: Stream
    private catalogue?: Stream
    private branches?: BranchLog
    private opening = new Map<string, Promise<Stream>>()
    private readonly children = new Map<string,Stream>()
    private readonly library: string
    private readonly store: KeyValueStorage
    private readonly prefix: string
    private release?: () => void
    private signal: AbortSignal
    private closed = false
    private displayed: string | undefined
    private displayedRepair = 0
    private checkedMain: { tag: string; repair: number } | undefined
    // One bounded, exact byte proof from a previously checked ink save.
    // No parsed or mutable editor state is retained.
    private inkRoundTrip?: Uint8Array
    private overlayEncode?: OverlayEncodeCertificate<Stream>
    private author: string | undefined
    get editorAuthor(){ return this.author }
    private writes: Promise<unknown> = Promise.resolve()

    private constructor(private key: NotebookKey, readonly main: Stream, private preview=false) {
        this.active=main
        this.library=key.library
        this.store=main.store
        this.signal=main.signal
        this.prefix=key.relay+'/api/encrypted/'+key.library+'/'
    }

    static async [transfer](prepared:NewBook, relay:string, token:Token, signal:AbortSignal) {
        const s = new Stream({ ...prepared.entry.book!, relay }, {token:s=>credential(token,s), store:new MemoryStorage(), signal})
        try { await s.stage(prepared.sealed) } finally { s.close() }
    }

    static async [cacheImport](prepared:NewBook, session:OpenLibrary, signal:AbortSignal) {
        const { sealed, index } = prepared
        const s = new Stream({ ...prepared.entry.book!, relay: session.key.relay }, {
            token: stop => credential(session.token, stop), store: session.store, signal, generation: sealed.save.generation,
        })
        try {
            const epoch = await s.cache.receive([sealed.save], sealed.objects)
            if (epoch && index && !signal.aborted)
                await s.cache.checkpoint(index.info.id, index.manifest, undefined, null, epoch)
        } finally {
            // Keep this optional transfer off the import path, including on
            // browsers that couldn't cache a large original locally.
            if (index && !signal.aborted)
                void s.publishInitialIndex(index, AbortSignal.timeout(15_000)).catch(() => {}).finally(() => s.close())
            else s.close()
        }
    }

    static async [confirmPins](key:NotebookKey, ids:string[], token:Token,signal:AbortSignal) {
        if(ids.length!==1) return false
        const s=new Stream(key,{store:new MemoryStorage(),token:s=>credential(token,s),signal})
        try {return (await s.inventory()).tag===ids[0]} finally {s.close()}
    }

    async [usage](scopes:string[], signal?:AbortSignal, covers = false) {
        const options = post(scopes, signal)
        if (covers) options.headers = { ...options.headers, accept: coverMedia }
        return json<any>(await this.main.request(this.main.path+'sizes',options))
    }

    async [windowControl](head:string,scopes:string[],action?:WindowAction,signal?:AbortSignal) {
        if(!action && !this.main.policy) return
        const target=action && ('open' in action ? action.open[0] : action.request)
        const status:Availability['status']=[]
        const holders: Record<string, string> = {}
        const sorted=scopes.slice().sort()
        for(let i=0;;i+=scopeBatch) {
            const batch=sorted.slice(i,i+scopeBatch)
            const body={ head, scopes:batch, ...target && batch.includes(target) && action }
            const response=await this.main.request(this.main.path+'window',post(body,signal))
            const value=await json<unknown>(response)
            if(value && typeof value==='object' && !Object.keys(value).length) return
            const page=availability(value)
            status.push(...page.status)
            Object.assign(holders, page.holders)
            if(i+scopeBatch>=sorted.length) return {...page,status,holders}
        }
    }

    async viewed(store = this.store, markers?: (time: number) => [string, Uint8Array][]) {
        if (this.preview || this.closed || store !== this.store) throw Error('Notebook unavailable')
        if (!(store instanceof IdbStorage) && !markers) return
        const key = this.prefix + 'view'
        // Visit dates sort against other devices' wall clocks even after sleep.
        const opened = Date.now()
        await store.update([key], ([prior]) => {
            const cached = prior && Number(new TextDecoder().decode(prior))
            const time = cached && Number.isFinite(cached) ? Math.max(opened, Math.trunc(cached)) : opened
            return { result: undefined, writes: [[key, encode(time)], ...markers?.(time) ?? []] }
        })
        notifyBrowser(store, 'lastOpened')
    }
    static async [evict](session: OpenLibrary, entry: Entry, store: IdbStorage, view: Uint8Array | null,
        active: (limit?: AbortSignal) => boolean, limit: AbortSignal) {
        const { token, key, signal } = session
        const child = entry.book!
        const prefix = key.relay + '/api/encrypted/' + child.library + '/'
        const prior = prefix + 'view'
        const connect = (deadline: AbortSignal) => new Stream({ ...child, relay: key.relay }, {
            store, token: stop => credential(token, stop), generation: session.root.generation,
            signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        })
        const stream = connect(limit)
        try {
            if (!active() || !sameBytes(await store.get(prior), view)) return false
            // The notebook's exclusive idle lock also fences branch writers.
            // A draft may reference pages or objects owned by Main.
            const { branches, damaged } = await LocalLog.outboxes(store)
            if (damaged || branches.has(Stream.outboxOwner(child))) return false
            await stream.local()
            if (!stream.log.contains(child.revision)) return false
            const dropped = await stream.evict(limit, active)
            if (!dropped || !view) return !!dropped
            // The actual quota can be far below navigator.storage.estimate().
            // If the incoming write never fits, restore recent reads first.
            return async () => {
                await store.whenIdle(prefix, async () => {
                    const refill = AbortSignal.timeout(15_000)
                    if (!active(refill) || !sameBytes(await store.get(prior), view)) return
                    const previous = connect(refill)
                    try { await previous.refill(dropped, refill) }
                    finally { previous.close() }
                })
            }
        } finally { stream.close() }
    }

    static async [cached](key:NotebookKey,token:Token,store:KeyValueStorage,signal?:AbortSignal) {
        const s=new Stream(key,{token:s=>credential(token,s),store,signal,localOnly:true})
        try { await s.local(); return new Notebook(key,s,true) }
        catch (error) { s.close(); throw error }
    }

    static async open(key:NotebookKey,token:Token,store:KeyValueStorage,signal?:AbortSignal,access:OpenMode='local',
        options:OpenOptions & { [verifyImport]?: (book:Notebook)=>Promise<void> }={}) {
        const preview=typeof access!=='string' && 'preview' in access
        const mode=typeof access==='string' ? access : preview ? access.preview : access.pdf
        // A previously online editor can still need an evicted photo or
        // original when adopting a sibling's journal. Keep it local offline.
        const authorize = (s: AbortSignal) => {
            if (store instanceof BrowserStorage && !navigator.onLine) throw new RelayUnavailable('Reconnect to open this document')
            return credential(token, s)
        }
        const connection={ store,token:authorize,signal,generation:options.generation,
            replayProgress:options.replayProgress,budget:preview ? access.budget : undefined,editor:!preview,
            // Cover generation can reopen the same large paper just as the user
            // starts editing. It must yield between pieces too.
            paper:typeof access !== 'string' && ('pdf' in access || !!access.paper), localOnly:mode === 'local' }
        const stream=new Stream(key,connection)
        const book=new Notebook(key,stream,preview)
        stream.preparingPdf=connection.paper
        try {
            // A local grid cover has no network budget, outbox or writes.
            // A concurrent eviction can cost it a preview. Holding an editor
            // lock here would instead evict a more recently read book.
            const localCover = preview && mode === 'local' && access.budget
            if(!localCover && store instanceof IdbStorage && globalThis.navigator?.locks) {
                book.release=await store.hold(book.prefix,book.signal)
                book.signal.addEventListener('abort',book.release,{once:true})
            }
            await stream.local()
            if (mode === 'local' && !stream.log.count() && (await stream.cache.receipts()).length)
                throw Error('Reconnect to open this document')
            // An index can outlive an evicted PDF. Let the editor's local
            // fast path retry online before it hands control to PDF.js.
            if (!preview && mode === 'local' && connection.paper && stream.log.reduced()) {
                const saved = new Set(await stream.cache.objectIds())
                if (stream.log.read_objects(stream.version(), 'pdf').some(id => !saved.has(id)))
                    throw Error('Reconnect to open this document')
            }
            const window=windowKey(key.relay)
            const prior=await store.get(window)
            if(mode!=='local') {
                try {
                    await stream.pull()
                    // The relay has authorized this read, but a first import
                    // can still have an empty signed stream and an old local
                    // hold. Verify it before clearing the unchanged hold.
                    if (options[verifyImport]) await options[verifyImport](book)
                    if(holds(prior).status[key.library] && stream.log.count()) {
                        const next=holds(prior)
                        delete next.status[key.library]
                        if (next.holders) delete next.holders[key.library]
                        await store.update([window],([v])=>({result:undefined,writes:sameBytes(v!,prior)?[[window,encode(next)]]:[]}))
                    }
                } catch(error) {
                    if(mode!=='prefer-online' || !(error instanceof RelayUnavailable) || !stream.log.count()) throw error
                }
            }
            if(holds(await store.get(window)).status[key.library]) throw new TabletRequired()
            stream.preparingPdf=false
            if(stream.log.held()) throw Error('Missing notebook edits. Reconnect to finish syncing.')
            return book
        } catch(error) {book.close(); throw error}
    }

    static async shared(relay:string,share:ShareKey,signal:AbortSignal) {
        if(share.generation!==1 || (share.role!=='view' && share.role!=='edit')) throw Error('Invalid share link')
        return (await Notebook.openInvitation(relay,share,signal,share.role)).book
    }

    static async openInvitation(relay:string, invitation:BranchKey & {token:string}, signal:AbortSignal, expected?:ShareKey['role']) {
        const [share] = await Promise.all([verifyInvitation(relay,invitation,signal), init()])
        signal.throwIfAborted()
        const {token,role,stream:library,key}=share
        if(expected && role!==expected) throw Error('This link has changed')
        const info={relay:origin(relay),library,key}
        const store=role==='edit' && globalThis.indexedDB ? new BrowserStorage('weft-guest/'+library) : new MemoryStorage()
        const stream=new Stream(info,{store,token:async()=>token,signal,guest:role})
        try {
            await stream.pull()
            if(!stream.log.count()) throw Error('Waiting for the first shared page')
            await (await import('./public-state')).validateSharedView(stream,stream.version())
            return { book: new Notebook(info,stream,role==='view'), share }
        } catch (error) { stream.close(); throw error }
    }

    // The relay comes from the user's connection settings. A file must never
    // choose the destination for the caller's access token.
    static async recover(file: string, relay: string, token: Token, store: KeyValueStorage, signal?: AbortSignal, mode: OpenMode = 'online', options:OpenOptions = {}) {
        const invalid = Error('Invalid notebook key file')
        const { library, key, document, revision } = readKey(file, relay)
        if (!document) throw invalid
        const book = await Notebook.open({ relay, library, key }, token, store, signal, mode, options)
        try {
            const tip = book.head(library)
            if (!tip || !book.hasRevision(revision ?? tip)) throw Error('Incomplete notebook history')
            const identity = await book.read(tip, 'document')
            if (!sameBytes(identity ?? null, new TextEncoder().encode(document))) throw invalid
            return {
                book, library, document, tip,
                tabletProfile(deviceToken: string) {
                    const { profile } = createTabletEnrollment(relay, document, deviceToken, { relay, library, key })
                    return { ...profile, sync: { ...profile.sync, from: book.anchor } }
                },
                get keyFile() {
                    return JSON.stringify({ version: 1, relay: origin(relay), library, key, document, revision: book.anchor })
                },
            }
        } catch (error) {
            book.close()
            throw error
        }
    }
    close() {
        if(this.closed) return
        this.closed=true
        for(const child of this.children.values()) child.close()
        this.children.clear()
        this.catalogue?.close()
        this.main.close()
        this.release?.()
    }

    get anchor(){
        const id=this.main.anchor
        if(!id) throw Error('Missing notebook revision')
        return id
    }
    get generation(){ return this.main.generation }
    get editingScope(){ return this.active.scope }
    events(account: string) {
        const displayed = this.active === this.main ? () =>
            !this.closed && this.active === this.main && !!this.displayed &&
            this.checkedMain?.tag === this.main.tag && this.checkedMain.repair === this.main.repairCount &&
            !this.editorUpdate() : undefined
        const feeds = [this.active.events(account, displayed)]
        // A private branch can be archived without a change to its pages.
        if (this.active !== this.main && this.catalogue) feeds.push(this.catalogue.events(account))
        return feeds
    }
    private checkOpen(){
        if(this.closed) throw Error('Notebook closed')
        this.signal.throwIfAborted()
    }

    private writable(){
        this.checkOpen()
        if(this.preview) throw Error('Read only')
        this.main.connection.directoryGuard?.()
    }

    async branchLog():Promise<BranchLog>{
        this.writable()
        if(this.main.connection.guest || this.main.connection.shared) throw Error('Owner access required')
        if(this.branches) return this.branches
        const {ownerBranches}=await import('./branch-log')
        this.writable()
        const library=this.main.log.revision_key('branch address').slice(0,32)
        const key=catalogueKey(this.main,this.key.key)
        const catalogue=this.catalogue??=new Stream({library,key,relay:this.key.relay},{...this.main.connection,signal:this.signal,generation:this.generation})
        return this.branches??=ownerBranches(this.main,catalogue,()=>this.active,
            async (stream, previous)=>{
                this.writable()
                await this.writes
                this.writable()
                if(previous && previous!==this.active) throw Object.assign(Error('Refresh the selection'),{status:412})
                this.displayed=undefined
                this.active=stream
            },
            (stream,version,page)=>this.journal(stream,page,version),
            (key,shared,local)=>this.openBranch(key,shared,local), this[sharedTemplates])
    }

    private async openBranch({stream:library,key}:BranchKey,shared:boolean,local:boolean|'fresh'=false):Promise<Stream>{
        this.writable()
        const current=this.children.get(library)
        if(local==='fresh' && (current || this.opening.has(library))) throw Error('Branch already open')
        if(current){
            if(!current.matches(key) || !!current.connection.shared!==shared) throw Error('Branch key changed')
            return current
        }
        if(this.opening.has(library)){
            await this.opening.get(library)
            return this.openBranch({stream:library,key},shared,local)
        }
        const stream=new Stream({library,key,relay:this.key.relay},{...this.main.connection, signal:this.signal,
            ...shared ? {shared:true} : {lineage:this.main,generation:this.generation}})
        const open=async()=>{
            try {
                await stream.local()
                if(local==='fresh') {
                    // Only random, newly allocated destinations. The first write
                    // is conditional on the relay also having the empty tag.
                    if(stream.log.count() || stream.disagreement) throw Error('Branch already exists')
                } else if(local) {
                    if(!stream.log.count()) throw Error('Open this branch online first')
                } else {
                    try { await stream.pull() }
                    catch(error) { if(!(error instanceof RelayUnavailable) || !stream.log.count()) throw error }
                }
                if(!shared && stream.log.count()){
                    // A checkpoint can cover the entire local history. Link
                    // the draft to its exact originals even when offline.
                    await this.main.originals(undefined,!local)
                    try {stream.log.link(this.main.log)}
                    catch(error) {
                        if(local) throw Error('Open this branch online first',{cause:error})
                        await this.main.pull()
                        stream.log.link(this.main.log)
                    }
                }
                this.children.set(library,stream)
                return stream
            } catch(error) {stream.close(); throw error}
        }
        this.opening.set(library,open())
        try {return await this.opening.get(library)!} finally {this.opening.delete(library)}
    }

    head(library:string){
        if(library!==this.library && library!==this.active.scope) return
        if(this.active.log.count()) return this.active.version()
    }
    covers(first:string,last:string){return this.main.log.contains(last) && this.main.log.includes(first,last)}
    directoryHead(pin:string){return this.main.log.contains(pin) ? this.main.version() : undefined}
    hasRevision(id:string){return this.active.log.contains(id)}
    confirmedTips(){return this.main.log.frontier()}
    coversProof(proof?:Proof, confirmed=false){
        return !proof || proof.key.tips(this.library).every(id =>
            confirmed ? this.main.confirmed(id) : this.main.log.contains(id))
    }

    async commitDirectory(parent:string,before:Uint8Array|undefined,after:Uint8Array,initial?:Upload[],
        enroll?:(revision:string)=>Promise<Enrollment>,signal?:AbortSignal) {
        this.writable()
        if(parent!=='new' && this.main.log.tag()!==parent && this.directoryHead(parent)!==parent)
            throw Object.assign(Error('Library changed'),{status:412})
        const edits=new EditSet()
        edits.put('directory',before,after)
        const {save,objects}=await this.main.propose(edits,'directory')
        if(objects?.size) await this.main.stage({objects},signal)
        const access=await enroll?.(save.commitment)
        if(access) {
            if(parent!=='new'||access.root!==this.library||access.anchor!==save.commitment||access.generation!==save.generation)
                throw Error('Unexpected library registration')
            await enrollLibrary(this.main,post({...access,save},signal??this.signal))
        } else {
            const items:Upload[]=[{stream:this.library,tag:parent==='new'? null:parent,save},...initial??[]]
            const result=await json<{ok:true}>(await this.main.request('/api/encrypted/v3/commit',post({items},signal)))
            if(result.ok!==true) throw Error('Missing commit receipt')
        }
        await this.main.pull(signal, parent === 'new' ? undefined : save)
        if(!this.main.confirmed(save.commitment)) throw Error('Unconfirmed library update')
        const tip=this.main.version()
        if(!sameBytes((await this.main.read(tip,'directory'))??null,after))
            return save.commitment
        return tip
    }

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
        if(!this.hasRevision(base)) throw stale
        const log=this.active.log
        const before = entry.book ? await raw(tip) : entry.metadata
        const current = JSON.parse(before)
        // A second directory may have moved the same child independently.
        if (source !== undefined && current.parent !== source) throw stale
        const { name = current.visibleName, parent = current.parent, pinned = current.pinned ?? false } = patch
        const metadata = edit_listing(before, name, parent, pinned, BigInt(Date.now()))
        const versions = base === tip ? [] : entry.book
            ? log.listing_versions(base, tip, name !== current.visibleName,
                source !== undefined || parent !== current.parent, pinned !== (current.pinned ?? false))
            : log.versions().filter(id => log.includes(id, tip) && !log.includes(id, base) && log.changed(id).includes(key))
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
        const changes = new EditSet(), encoder = new TextEncoder()
        changes.put(key, encoder.encode(before), encoder.encode(metadata))
        const proposal = await this.main.propose(changes, 'listing', tip)
        if (proposal.objects?.size) await this.main.stage(proposal)
        const checked = await this.main.checkListing(proposal, tip)
        return { metadata, row: { stream: this.library, tag: tip, save: proposal.save }, checked }
    }

    trace(){
        const {log}=this.active
        return log.versions().map(revision=>{
            const [writer,sequence,action,time]=JSON.parse(log.info(revision))
            return {revision,writer,sequence,time,action,confirmed:this.active.confirmed(revision)} as RevisionInfo
        })
    }
    assets(tip:string,page:string){
        const base=page+'/'
        return this.active.log.keys_with_prefix(tip,base).filter(key=>key!==base+'ink'&&key!==base+'overlay').map(key=>key.slice(base.length))
    }

    private write<T>(work:()=>Promise<T>){
        const run=this.writes.then(work)
        this.writes=run.catch(()=>{})
        return run
    }

    private edit<T>(work:()=>Promise<T>){
        const selected=this.active
        return this.write(()=>keyLock(this.store,false,()=>{
            this.writable()
            if(this.active!==selected) throw Error('Branch changed')
            return work()
        }))
    }

    // A save and an inventory tag can describe exactly the same page.
    // A client that just published the save can present its commitment
    // while one that downloaded it can present the inventory tag.
    sameVersion(a:string,b:string|undefined){
        const log=this.active.log
        return b!==undefined && log.contains(a) && log.contains(b) &&
            (a===b || log.freeze(a)===log.freeze(b))
    }

    private requireParent(parent:string, _canvas?:boolean){
        this.writable()
        if(!this.sameVersion(parent,this.editorTip())) throw Error('Page changed')
    }

    private recordEdit(parent:string,batch:EditSet,kind='edit'){
        return this.record(parent,()=>({batch:batch.copy(),modified:Date.now()}),kind).finally(()=>batch.free())
    }

    private async record(parent:string,build:Parameters<Stream['append']>[0],kind='edit'){
        this.writable()
        const stream=this.active
        const id=await stream.append(build,kind,parent,()=>{
            if(this.closed || this.active!==stream || changing.has(this.store)) return false
            this.main.connection.directoryGuard?.()
            return true
        })
        this.displayed=id
        return id
    }

    saveEdit(parent:string,changes:EditSet){
        return this.edit(()=>{
            this.requireParent(parent)
            return this.recordEdit(parent,changes)
        })
    }

    async stage(library:string,parent:string,changes:EditSet){
        if(library!==this.library||this.active!==this.main) throw Error('Use an explicit branch')
        return this.edit(async()=>{
            if(parent==='new'){
                if(this.main.log.count()) throw Error('This notebook already exists')
                if(this.main.connection.generation===undefined) await this.main.inventory()
                parent=this.main.version()
            }else if(!this.hasRevision(parent)) throw Error('Missing start of edit')
            return this.recordEdit(parent,changes)
        })
    }

    async pending(){return (await this.active.cache.pending()).map(s=>s.commitment)}
    async publish(id:string,signal?:AbortSignal){
        this.writable()
        await this.active.sync(signal)
        if(!this.active.confirmed(id)) throw Error('Unconfirmed edit')
        return id
    }
    async sync(_live=this.library,signal?:AbortSignal){return this.syncEditor(_live,signal)}
    async pull(_inline=true,signal?:AbortSignal){
        this.checkOpen()
        this.checkedMain = undefined
        await this.active.pull(signal)
    }

    editorTip(){
        const live=this.head(this.library)
        if(!live) throw Error('No notebook')
        return this.displayed??live
    }
    editorUpdate(){
        const live=this.head(this.library)
        if(!live || !this.displayed) return
        // Replaying the signed originals can repair the projection while
        // the inventory tag stays the same. Hand it off at the next idle frame.
        if(this.displayedRepair !== this.active.repairCount) return live
        if(this.displayed===live) return
        const log=this.active.log
        if(JSON.parse(log.freeze(this.displayed)).tag!==live) return live
    }
    get editorRepair(){return this.active.repairCount}
    adoptEditor(parent:string,target:string,prepared:number):Promise<string>
    adoptEditor(parent:string,target:string,prepared:number,ready:()=>boolean):Promise<string|undefined>
    async adoptEditor(parent:string,target:string,prepared:number,ready?:()=>boolean){
        return this.edit(async()=>{
            if(prepared!==this.editorRepair || parent!==this.editorTip() || target!==this.editorUpdate()) throw Error('Page changed')
            // A user gesture can start while waiting for the writer or
            // key lock. Let the canvas decline before moving its tip.
            if(ready && !ready()) return
            this.displayed=target
            this.displayedRepair=prepared
            return target
        })
    }
    // Read only this editor's authenticated journal. A local handoff
    // neither publishes pending saves nor acknowledges a relay receipt.
    replayEditor() {
        return this.edit(async () => {
            if (this.main.connection.guest || this.main.connection.shared) throw Error('Owner access required')
            await this.active.local()
            this.writable()
            if (this.active.log.held()) throw Error('Waiting for missing saves')
        })
    }
    async exchangeEditor(_live=this.library,signal?:AbortSignal):Promise<string[]>{
        this.checkOpen()
        // A failed authority check can leave the last good inventory in
        // memory. Never suppress a new retry against that earlier view.
        this.checkedMain = undefined
        const stream=this.active
        if(this.preview) await stream.pull(signal)
        else {
            this.writable()
            await stream.sync(signal)
        }
        this.checkOpen()
        if(stream.connection.guest) {
            const version=stream.version()
            await (await import('./public-state')).validateSharedView(stream,version)
            this.checkOpen()
            if(stream.version()!==version) throw Error('Page changed')
        }
        if(stream!==this.active) throw Error('Branch changed')
        if(!this.preview && !stream.connection.guest) stream.maintain()
        const separate=stream.log.separate()
        const pending=new Set(stream.log.pending())
        // A verified inventory can still leave a page waiting on an older PDF
        // or a native dependency. Reuse the checks from this exchange only.
        if (stream === this.main) this.checkedMain = !pending.size && !separate.length
            ? { tag: stream.tag, repair: stream.repairCount } : undefined
        if(!pending.size) return separate
        // A save can change more than one page. Keep unaffected pages
        // usable and show the relevant inputs only on the affected page.
        return [...new Set([...separate, ...stream.log.versions().filter(id=>
            stream.log.changed(id).some(k=>pending.has(k)))])]
    }
    // Never change the History selection or the install guard for a
    // compatibility warning. Distinguish it from two competing edits.
    retainedPages(held: readonly string[]): string[] {
        const log = this.active.log
        if (!held.length || log.separate().length) return []
        const pending = log.pending()
        // One save can contain several originals and several saves can
        // describe one page. Check each current file against its signed input.
        const unmatched = new Set(pending)
        for (let i = held.length - 1; i >= 0; i--) {
            const id = held[i]!
            for (const key of log.changed(id)) {
                if (unmatched.has(key) && log.retained_original(id, key)) unmatched.delete(key)
            }
            if (!unmatched.size) return pending.map(key => key.slice(0, -4))
        }
        return []
    }

    async syncEditor(live=this.library,signal?:AbortSignal){
        const held=await this.exchangeEditor(live,signal)
        const next=this.editorUpdate()
        if(next) await this.adoptEditor(this.editorTip(),next,this.editorRepair)
        return held
    }

    read(tip:string,key:string,signal?:AbortSignal){return this.active.read(tip,key,signal)}
    fileFingerprint(tip:string,key:string){return this.active.fingerprint(tip,key)}
    private async commitLive(parent:string,batch:EditSet){
        const id=await this.saveEdit(parent,batch)
        await this.publish(id)
        return id
    }


    private async pageInfo(tip: string, page: string, stream = this.active): Promise<{ source: PageSource | undefined; template?: string }> {
        const content = await stream.read(tip, 'content')
        if (!content) throw Error('Missing notebook catalogue')
        const c = decode(content)
        const mapped = page_index(content, page)
        if (!c.fileType || c.fileType === 'notebook') {
            const name = c.cPages.pages.find((p: { id: string }) => p.id === page)?.template?.value
            return { source: undefined, template: typeof name === 'string' && name ? name : 'Blank' }
        }
        const pdfId = stream.fingerprint(tip,'pdf') ?? null
        if (!pdfId && (c.fileType === 'pdf' || mapped >= 0)) throw Error('Missing PDF background')
        const { customZoomCenterX: centerX, customZoomPageWidth: pageWidth, customZoomPageHeight: pageHeight } = c
        const zoom = [centerX, pageWidth, pageHeight].every(Number.isFinite) && pageWidth > 0 && pageHeight > 0
            ? { centerX, pageWidth, pageHeight } : null
        const source: PageSource = { docType: c.fileType, fileIndex: mapped < 0 ? null : mapped, pdfId, zoom }
        if (c.fileType === 'epub') source.epubId = stream.fingerprint(tip,'epub') ?? null
        return { source }
    }

    private async nativeBytes(tip: string, page: string, stream = this.active) {
        const info = await this.pageInfo(tip, page, stream)
        const key = page + '/ink'
        const before = await stream.read(tip, key)
        // Source pages are sparse until their first annotation. A missing
        // file in a notebook or a previously saved page is never a blank.
        const ink = before ?? (info.source && RmDocument.empty(page).serialize())
        if (!ink) throw Error('Missing native page')
        return { key, before, ...info, ink }
    }

    private async nativePage(tip: string, page: string, allowInkOnly: boolean | 'preview' = false, stream = this.active) {
        const { ink, ...info } = await this.nativeBytes(tip, page, stream)
        if (stream.connection.budget) await stream.connection.budget.pause(stream.signal)
        return { ...info, doc: parseTextPage(ink, allowInkOnly) }
    }

    async text(tip: string, page: string) {
        return pageText((await this.nativePage(tip, page)).doc)
    }

    async page(tip: string, page: string, allowInkOnly: boolean | 'preview' = false, stream = this.active) {
        const { doc, source, template } = await this.nativePage(tip, page, allowInkOnly, stream)
        return { doc, source, template, overlay: parseOverlay(await stream.read(tip, page + '/overlay')) }
    }

    private exactParent(parent: string) {
        this.writable()
        if (this.active !== this.main || this.main.connection.guest || this.main.connection.shared)
            throw Error('Open the original notebook to use conditional edits')
        if (this.main.version() !== parent || this.main.tag !== parent)
            throw new PageTextError(409, 'Page changed. Read the page again')
    }

    // A script's approval covers exactly the inventory the user inspected.
    // Never put this proposal in the editor outbox, which would replay the
    // write even after the server rejected its expected parent.
    private async commitExact(parent: string, batch: Parameters<Stream['propose']>[0], kind = 'edit') {
        try { this.exactParent(parent) }
        catch (error) { if (typeof batch !== 'function') batch.free(); throw error }
        const stream = this.main
        const proposal = await stream.propose(batch, kind, parent)
        await stream.stage(proposal)
        this.exactParent(parent)
        // A pause or a move to Trash can change only the directory. Check
        // both inventories inside the transaction that accepts the edit.
        const request = post({ saves: [proposal.save] })
        const headers = new Headers(request.headers)
        headers.set('if-match', parent)
        const directory = this.main.connection.directoryGuard?.()
        if (directory) headers.set('x-weft-directory', directory)
        try {
            const receipt = await json<{ ok: true }>(await stream.request(stream.path + 'append', { ...request, headers }))
            if (receipt.ok !== true) throw Error('Missing commit receipt')
        } catch (error) {
            if ((error as {status?: number})?.status === 412)
                throw new PageTextError(409, 'Page changed. Read the page again')
            throw error
        }
        await stream.pull()
        const tip = stream.version()
        if (!stream.confirmed(proposal.save.commitment)) throw Error('Unconfirmed notebook update')
        if (this.active !== stream || !this.sameVersion(proposal.save.commitment, tip))
            throw new PageTextError(409, 'Saved, then changed. Read the page again')
        this.displayed = tip
        return tip
    }

    async updateText(revision:string,page:string,text:string,mode:'merge'|'exact'='merge'){
        this.writable()
        if(typeof text==='string' && text.length>MAX_TEXT_UNITS) throw new PageTextError(413,'Text too long')
        checkText(text)
        await this.pull()
        const stale = new PageTextError(409,'Page changed. Read the page again')
        const stream=this.active
        const live=this.head(this.library)
        if (mode === 'exact') return this.edit(async () => {
            const saved = await this.savePage(revision, page, text, undefined, undefined, true)
            return { revision: saved.revision, text: pageText(saved.doc) }
        })
        const receipt=Vault.id(encode(['text',revision,page,text]))
        if(!live) throw stale
        const previous=stream.log.requested(receipt)
        if(previous) {
            if(!stream.confirmed(previous)) await this.publish(previous)
            const tip=stream.version()
            return {revision:tip,text:await this.text(tip,page)}
        }
        if(!this.hasRevision(revision) || !stream.log.can_merge_page(revision,page)) throw stale
        const base=await this.nativePage(revision,page)
        const current=await this.nativePage(live,page)
        if(!samePaper(base.source,current.source)) throw stale
        if(pageText(current.doc)===text)return {revision:live,text}
        const before=current.doc.serialize()
        if(current.before && !sameBytes(current.before,before)) throw new PageTextError(422,'Unsupported native page')
        const draft=extendedPage(current.doc, before)
        const id=await this.edit(()=>this.record(live,a=>{
            const doc=parseTextPage(draft)
            doc.reserveThrough(a.native[page]??0)
            editPageText(base.doc,doc,text,a.authorUuid)
            const after=doc.serialize()
            const result=pageText(parseTextPage(after))
            if(result!==pageText(doc)||revision===live && result!==text) throw new PageTextError(422,'Native text did not round-trip')
            const batch=new EditSet()
            batch.put(current.key,current.before,after)
            batch.request(receipt)
            return {batch,native:{[page]:doc.maxClock()},modified:Date.now()}
        }))
        await this.publish(id)
        const tip=this.active.version()
        return {revision:tip,text:await this.text(tip,page)}
    }
    async saveText(parent: string, page: string, draft: string) {
        checkText(draft)
        return (await this.edit(() => this.savePage(parent, page, draft))).revision
    }

    async saveOps(parent: string, page: string, ops: LocalOp[]) {
        return (await this.edit(() => this.savePage(parent, page, ops))).revision
    }

    async updateInk(parent: string, page: string, ops: Extract<LocalOp, {type:
        'paste-ink' | 'transform-ink' | 'remove-ink' | 'create-layer' | 'set-layer-visible' |
        'upsert-shape' | 'remove-shape'}>[]) {
        return this.edit(async () => {
            await this.pull()
            return this.savePage(parent, page, ops, undefined, undefined, true)
        })
    }

    // A valid version can disappear from the grouped timeline as history grows.
    isPriorPageVersion(page: string, parent: string, source: string) {
        return this.active.log.prior_page_version(page, parent, source)
    }

    // Save IDs for historical page selections are pinned when page_history
    // runs. A later one-shot command opens a new log and must pin them again.
    pageVersions(parent: string, page: string) {
        const versions: { id: string; restoredFrom?: string }[] = []
        let cursor = ''
        do {
            const batch: HistoryBatch = JSON.parse(this.active.log.page_history(page, parent, cursor))
            for (const row of batch.saves) versions.push({
                id: versions.length ? row.version : parent, ...(row.restored && { restoredFrom: row.restored }),
            })
            cursor = batch.before ?? ''
        } while (cursor)
        return versions
    }

    private pageMatches(a:string,b:string,page:string){
        const s=this.active
        return s.log.already_restored(a,b,page) ||
            s.fingerprint(a,page+'/overlay')===s.fingerprint(b,page+'/overlay') && s.log.matching_ink(a,b,page)
    }

    async editorHistory(page:string,held:readonly string[]=[],frozen?:string,mode:Access = 'online'){
        const stream=this.active
        if(frozen && !this.preview) throw Error('Only previews may read a frozen history')
        const parent=frozen ? stream.log.remember(frozen) : stream.version()
        const pages=new Set(await this.pages(parent))
        if(!pages.has(page)) throw Error('Page is no longer in this notebook')
        // Older checkpoints may lack the per-operation write records.
        // Keep their ungrouped dates available while offline.
        let grouped = true
        if (stream.log.history_needs_originals(page, parent)) {
            try { await stream.originals(undefined, mode !== 'local') }
            catch (cause) {
                if (!(cause instanceof RelayUnavailable)) throw cause
                // Keep paging this listing in the same order if a later
                // sync fills the cache while the panel is still open.
                grouped = false
            }
        }
        const {source:paper,template}=await this.pageInfo(parent,page)
        const removed:{revision:string;page:string;number:number}[]=[]
        const pendingKeys = new Set(held.length ? stream.log.pending() : [])
        const separate: string[] = []
        for(const revision of new Set(frozen ? [] : [...held, ...stream.log.separate()])){
            const order=await this.pages(revision)
            const changed=stream.log.changed(revision)
            const affected = (id: string) => changed.some(key =>
                key.startsWith(id + '/') && pendingKeys.has(key) ||
                (key.startsWith(id + '/') || key === pageNameKey(id) || key === 'content' && changed.length === 1) &&
                stream.log.separate_page(revision,id))
            if (affected(page)) separate.push(revision)
            order.forEach((id,i)=>{
                if(!pages.has(id) && affected(id))
                    removed.push({revision,page:id,number:i+1})
            })
        }
        if(stream!==this.active || !frozen && stream.version()!==parent) throw Error('Page changed')
        return {parent,...timeline(stream,page,parent,grouped),separate,removed,pending:!frozen && (await this.pending()).length>0,template,
            matchesPaper:(other?:PageSource)=>samePaper(paper,other),
            matchesCurrent:(id:string)=>this.pageMatches(parent,id,page)}
    }

    async [duplicate](original: Notebook, approved: ShapeMatch | undefined,
        origin: (pairs: [string, string][], request: string) => Uint8Array): Promise<ShapeMatch> {
        // Bind the receipt to both notebooks, both approved inventories and
        // the exact preview. A retry can arrive after either notebook moved.
        const request = approved && Vault.id(encode(['recover-shapes', original.library, this.library,
            approved.source, approved.target, approved.shapes, approved.pages]))
        if (approved && request) {
            const prior = this.main.log.requested(request)
            if (prior) {
                if (!this.main.confirmed(prior)) await this.publish(prior)
                return approved
            }
        }
        const source = original.main.version(), target = this.main.version()
        if (approved && (approved.source !== source || approved.target !== target)) throw staleCopy()
        const { edits, pairs, match } = await matchPages(original.main, source, this.main, target)
        if (approved && request) {
            if (approved.shapes !== match.shapes || approved.pages !== match.pages) throw staleCopy()
            await original.pull()
            await checkCopySelection(original.main, source)
            await checkCopySelection(this.main, target)
            await this.edit(async () => {
                const changes = new EditSet()
                for (const edit of edits) changes.put(...edit)
                changes.put('origin/point', undefined, origin(pairs, request))
                changes.request(request)
                // A stale approval must never remain in the offline outbox.
                await this.commitExact(target, changes)
            })
        }
        return match
    }

    async restorePage(page:string,parent:string,source:string,mode:'merge'|'exact'='merge'){
        return this.edit(async()=>{
            const s=this.active
            if (mode === 'exact') {
                await this.pull()
                this.exactParent(parent)
                if (!this.isPriorPageVersion(page, parent, source))
                    throw new PageTextError(409, 'Choose a prior version from page_history')
            }
            await s.originals()
            if(!this.sameVersion(parent,s.version()) || !s.log.contains(source)) throw Error('Page history changed')
            const refs=new Set<string>()
            for(const v of [parent,source]) for(const key of s.keys(v)) {
                if(!key.startsWith(page+'/')&&key!=='content') continue
                s.log.read_objects(v,key).forEach(id=>refs.add(id))
            }
            const objects=await s.objects([...refs])
            if(!this.sameVersion(parent,s.version())) throw Error('Page history changed')
            let changes: EditSet
            try { changes = withBlobs(objects, b => s.log.restore(source, page, b)) }
            catch (cause) {
                if (cause === unsafeRestoreText) throw new PageTextError(422, unsafeRestoreText)
                throw cause
            }
            if(changes.is_empty()) {changes.free();return parent}
            if(mode==='exact') return this.commitExact(parent,changes,'restore')
            const id=await this.recordEdit(parent,changes,'restore')
            await this.publish(id)
            return id
        })
    }

    async editorPage(page:string,preview?:string) {
        return this.journal(this.active,page,preview)
    }

    private async journal(stream:Stream,page:string,preview?:string):Promise<PageJournal & {source:PageSource|undefined;template:string|undefined}> {
        const revision=preview??this.editorTip()
        const current=preview===undefined
        if(current){
            this.displayed=revision
            this.displayedRepair=stream.repairCount
        }
        const authorUuid=await (current && !this.preview? stream.cache.author(): Promise.resolve(crypto.randomUUID()))
        if(current) this.author=authorUuid
        const readOnly = !current || this.preview
        const journal: PageJournal & {source:PageSource|undefined;template:string|undefined} = {
            revision,...await this.page(revision,page,readOnly ? 'preview' : true,stream),authorUuid,commit:async(parent,ops,photo)=>{
                if(readOnly || stream!==this.active) throw Error('Read-only page')
                return this.edit(()=>this.savePage(parent,page,ops,photo,authorUuid,false,journal.durablySaved))
            },
        }
        return journal
    }

    private async savePage(parent:string,page:string,edit:string|LocalOp[],photo?:Uint8Array,author?:string,exact=false,
        durablySaved?: (revision: string) => void){
        if (exact) this.exactParent(parent)
        else this.requireParent(parent)
        const stream=this.active
        const inkOnly=typeof edit!=='string' && !edit.some(op=>op.type==='edit-root-text')
        performance.mark('weft-trace:page.read-start')
        const [{key,before,doc:base},prior]=await Promise.all([
            this.nativePage(parent,page,inkOnly),this.read(parent,page+'/overlay')])
        performance.mark('weft-trace:page.read-end')
        const shapes=page+'/overlay'
        // Capture the same accepted certificate for this transaction. A
        // later accepted read may retain its exact prior row offsets.
        const previousOverlayEncode = this.overlayEncode
        const overlayEncodeEligible = matchesOverlayEncodeCertificate(previousOverlayEncode, stream, page, prior)
        if (overlayEncodeEligible) performance.mark('weft-lab:overlay-encode-prior-eligible')
        // An exact prior byte sequence already round-tripped under the
        // same ink-only parser. Read the signed page normally; reuse that
        // proof only when every byte matches, never on a revision or hash.
        const checkedPrior = inkOnly && before && this.inkRoundTrip && exactBytes(before, this.inkRoundTrip)
        if (checkedPrior) performance.mark('weft-trace:page.prior-roundtrip-reused')
        const raw=checkedPrior ? before!.slice() : base.serialize()
        if(before && !exactBytes(before,raw)) throw Error('Unsupported native page')
        // A tldraw paste can have several placements of one file, along with
        // other canvas edits. Keep their bytes in the same local revision.
        const photos = new Map<string, { filename: string; bytes: Uint8Array }>()
        if (typeof edit !== 'string') for (const op of edit) {
            if (op.type !== 'insert-image') continue
            // The single-photo API supplies its file separately. Only an
            // editor journal can supply files with a batch of placements.
            const bytes = photo ?? (author && op.file)
            const prior = photos.get(op.assetUuid)
            if (!bytes || (photo && (edit.length !== 1 || op.file)) || !validPlacement(op) ||
                (prior ? prior.filename !== op.filename || prior.bytes !== bytes : !valid_image(op.filename, bytes))) {
                throw Error('Invalid image placement')
            }
            photos.set(op.assetUuid, { filename: op.filename, bytes })
        }
        const originalPage=inkOnly && !photos.size ? raw : extendedPage(base, raw)
        // The first attempt owns this freshly parsed page. IndexedDB can retry
        // the allocation after another tab writes, so never reuse a mutated draft.
        let draft: { doc: RmDocument; overlay: OverlayDocument } | undefined = {
            doc: raw === originalPage ? base : parseTextPage(originalPage, inkOnly), overlay: parseOverlay(prior)
        }
        performance.mark('weft-trace:page.draft-ready')
        type PreparedPage = {
            authorUuid: string
            clockFloor: number
            changed: boolean
            next: Uint8Array | undefined
            clock: number
            bytes: Uint8Array
            doc: RmDocument
            encoded: Uint8Array | undefined
            overlay: OverlayDocument
            bindings: ApplyResult
            // Only a proved lexical append of deterministic fresh JSON
            // can grant an encode certificate after the accepted read.
            appendBase?: AcceptedAppendProof
        }
        let checked: PreparedPage | undefined
        let revision=parent
        const noop=Error('No change')
        try {
            const prepare = (authorUuid: string, clockFloor: number): (() => PreparedPage) => {
                const doc = draft?.doc ?? parseTextPage(originalPage, inkOnly)
                let overlay = draft?.overlay ?? parseOverlay(prior)
                draft = undefined
                let next: Uint8Array | undefined
                let bindings: ApplyResult = {}
                let appendBase: AcceptedAppendProof | undefined
                let nativeAppend: { basis: NativeAppendBasis; added: number } | undefined
                if (typeof edit === 'string') {
                    doc.reserveThrough(clockFloor)
                    editPageText(doc, doc, edit, authorUuid)
                } else {
                    for (const op of edit) {
                        if (op.type === 'insert-image') {
                            if ((op.layer && !hasLayer(doc, op.layer)) ||
                                doc.blocks.some(b => b.type === 'sceneImageInfo' && b.images.some(i => i.uuid === op.assetUuid))) {
                                throw Error('Invalid image placement')
                            }
                        }
                        if (op.type === 'edit-root-text') for (const run of op.inserts ?? []) {
                            if (run.text !== undefined) checkText(run.text)
                        }
                    }
                    // An added shape proves the overlay changed without
                    // serializing the entire previously checked sheet.
                    // If a stale draw or a rebase leaves the same count,
                    // recover the exact normal canonical comparison.
                    const oldOverlayEncodeStart = performance.now()
                    const count = overlay.shapes.length
                    const drawRun = edit.length > 0 &&
                        edit.every(op => op.type === 'upsert-shape' && op.shape.kind === 'draw-native')
                    const existing = drawRun && new Set(overlay.shapes.map(shape => shape.shapeId))
                    const drawAppend = !!existing && edit.every(op =>
                        op.type === 'upsert-shape' && !existing.has(op.shape.shapeId) &&
                        !overlay.tombstones?.[op.shape.shapeId])
                    const original = drawAppend ? undefined : encode(overlay)
                    // The old native page was parsed normally and its exact
                    // bytes already round-tripped above (or matched the
                    // exact preceding accepted round-trip certificate).
                    // Never use an imported/converted, empty or held page.
                    const nativeBasis = drawAppend && edit.length > 1 && inkOnly && before && originalPage === raw
                        ? nativeAppendBasis(doc, before, authorUuid) : undefined
                    performance.measure('weft-lab:prepare.old-overlay-encode', { start: oldOverlayEncodeStart, duration: performance.now() - oldOverlayEncodeStart })
                    const opsStart = performance.now()
                    const appendProof: { prior?: readonly OverlayShape[] } = {}
                    bindings = applyOps(doc, overlay, edit, {
                        authorUuid, clockFloor, ...(author && author !== authorUuid && { plannedAuthor: author }),
                        ...(drawAppend && prior && { freshDrawAppend: (rows: readonly OverlayShape[]) => { appendProof.prior = rows } }),
                    })
                    const appendPrior = appendProof.prior
                    // The observer is emitted only by actual PaintEdit
                    // appendedBatch, after all local ops/link handling.
                    // Do not infer a native suffix just from shape kinds.
                    if (nativeBasis && appendPrior) nativeAppend = {
                        basis: nativeBasis, added: overlay.shapes.length - appendPrior.length,
                    }
                    performance.measure('weft-lab:prepare.apply-ops', { start: opsStart, duration: performance.now() - opsStart })
                    const updateEncodeStart = performance.now()
                    // Keep a complete ordinary JSON edit, but a prior
                    // accepted canonical certificate lets us encode only
                    // the deterministic new rows. Never mint from prepare.
                    const plainAppend = appendPrior && plainFreshAppend(appendPrior, overlay)
                    const encodedTail = overlayEncodeEligible && plainAppend && appendPrior && prior
                        ? encodeAppendedOverlay(prior, appendPrior, overlay) : undefined
                    let updated = encodedTail ?? encode(overlay)
                    performance.measure('weft-lab:prepare.updated-overlay-encode', { start: updateEncodeStart, duration: performance.now() - updateEncodeStart })
                    const parseStart = performance.now()
                    let appended = appendPrior && prior &&
                        reparseAppendedOverlay(prior, updated, appendPrior, overlay)
                    if (encodedTail && !appended) {
                        // A new row failed the narrow proof. Use the exact
                        // original full encode/parse of this same draft,
                        // never re-apply ops or change reserved IDs.
                        updated = encode(overlay)
                    }
                    if ((drawAppend && overlay.shapes.length !== count) ||
                        !exactBytes(original ?? encode(parseOverlay(prior)), updated)) next = updated
                    // Reuse parsed old rows only for a proved actual change.
                    if (!next) appended = undefined
                    if (appended && plainAppend && appendPrior) appendBase = {
                        oldIds: appendPrior.map(row => row.shapeId),
                        freshIds: appended.shapes.slice(appendPrior.length).map(row => row.shapeId),
                    }
                    overlay = appended || parseOverlay(next ?? prior)
                    if (appended) performance.mark('weft-lab:overlay-reparse-tail')
                    if (encodedTail && appended) performance.mark('weft-lab:overlay-encode-tail')
                    performance.measure('weft-lab:prepare.overlay-reparse', { start: parseStart, duration: performance.now() - parseStart })
                }
                performance.mark('weft-trace:page.native-serialize-start')
                const after = doc.serialize()
                performance.mark('weft-trace:page.native-serialize-end')
                return () => {
                    performance.mark('weft-trace:page.native-roundtrip-start')
                    const nativeParseStart = performance.now()
                    const saved = parseTextPage(after, inkOnly)
                    performance.measure('weft-lab:prepare.native-full-parse', { start: nativeParseStart, duration: performance.now() - nativeParseStart })
                    if (typeof edit === 'string' && pageText(saved) !== edit) throw Error('Native text did not round-trip')
                    const nativeCheckStart = performance.now()
                    // Always retain the ordinary full parsed normalized
                    // document. Only its reserialization check may use
                    // the exact native prefix and newly decoded frames.
                    const nativeTail = nativeAppend && before &&
                        verifiedNativeTail(nativeAppend.basis, before, after, saved, nativeAppend.added)
                    if (!nativeTail && !exactBytes(after, saved.serialize())) throw Error('Native page did not round-trip')
                    if (nativeTail) performance.mark('weft-lab:native-roundtrip-tail')
                    performance.measure('weft-lab:prepare.native-roundtrip-check', { start: nativeCheckStart, duration: performance.now() - nativeCheckStart })
                    performance.mark('weft-trace:page.native-roundtrip-end')
                    const changed=!exactBytes(originalPage,after)
                    if(!next&&!changed) throw noop
                    return { authorUuid, clockFloor, changed, next, clock: doc.maxClock(),
                        bytes: after, doc: saved, overlay, encoded: next ?? prior, bindings, appendBase }
                }
            }
            let prepared: PreparedPage | undefined
            if (author && inkOnly && edit.length && !photos.size && stream.store instanceof IdbStorage &&
                originalPage.byteLength >= 512 * 1024 && typeof MessageChannel !== 'undefined') {
                // Applying and re-reading a dense page can each cost a frame.
                // Separate those steps before starting the write transaction.
                try {
                    performance.mark('weft-trace:page.clock-start')
                    const hint = await stream.cache.draftClock(page)
                    performance.mark('weft-trace:page.clock-end')
                    if (hint) {
                        const finish = prepare(hint.authorUuid, hint.clockFloor)
                        performance.mark('weft-trace:page.yielding')
                        await inputTurn()
                        performance.mark('weft-trace:page.resumed')
                        prepared = finish()
                    }
                } catch {
                    // Even a no-op must be rechecked against the reserved clock.
                }
            }
            if (stream !== this.active) throw Error('Page changed')
            const build = (a: Pick<Allocation,'authorUuid'|'native'>) => {
                const floor = a.native[page] ?? 0
                // Another tab may have drawn while the draft was being built.
                const result = prepared?.authorUuid === a.authorUuid && prepared.clockFloor === floor
                    ? prepared : prepare(a.authorUuid, floor)()
                const batch=new EditSet()
                if(result.changed) batch.put(key,before,result.bytes)
                if(result.next) batch.put(shapes,prior,result.next)
                for (const { filename, bytes } of photos.values()) batch.put(page + '/' + filename, undefined, bytes)
                checked = result
                return {batch,native:{[page]:result.clock},modified:Date.now()}
            }
            revision = exact
                ? await this.commitExact(parent, build)
                : await this.record(parent, build)
        } catch(error) {
            if(error!==noop) throw error
        }
        if (revision === parent) {
            return { revision, doc: parseTextPage(raw, inkOnly), overlay: parseOverlay(prior) }
        }
        // record() returned only after the atomic outbox write and local
        // signed replay. Offer only the existing conditional Main hint;
        // this is not the committed page/canvas notification. A scheduling
        // hook cannot fail or make an already durable local edit retry.
        if (!exact && durablySaved && stream === this.main && stream === this.active && stream.hasFresh(revision)) {
            performance.mark('weft-trace:page.durable-publish-hint')
            try { void Promise.resolve(durablySaved(revision)).catch(() => {}) }
            catch { /* the regular committed callback still schedules sync */ }
            // Give an idle foreground guard its already-queued microtask
            // before the synchronous WASM reads below. Do not wait for
            // publication, storage callbacks, or a new browser task.
            await Promise.resolve()
            performance.mark('weft-trace:page.durable-publish-yield-end')
        }
        // Replay can renumber native slots and update overlay references.
        // Reuse the round-trip checks only for byte-identical results.
        performance.mark('weft-trace:page.committed-read-start')
        const [{ ink }, overlay] = await Promise.all([
            this.nativeBytes(revision, page), this.read(revision, shapes)])
        performance.mark('weft-trace:page.committed-read-end')
        const sameInk = checked && exactBytes(ink, checked.bytes)
        const saved = sameInk ? checked!.doc : parseTextPage(ink, inkOnly)
        const sheet = checked && exactBytes(overlay ?? null, checked.encoded ?? null) ? checked.overlay : parseOverlay(overlay)
        // Retain only a proved exact read after the complete normal edit
        // validation, bounded to one page. A different byte sequence or
        // parse mode always uses the original reserialization check.
        this.inkRoundTrip = inkOnly && sameInk && ink.byteLength <= (2 << 20) ? ink.slice() : undefined
        const certifyStart = performance.now()
        this.overlayEncode = stream === this.active
            ? certifyAcceptedOverlay(stream, page, overlay, checked?.next, prior, checked?.appendBase, sheet, previousOverlayEncode)
            : undefined
        performance.measure('weft-lab:prepare.overlay-accepted-certify', { start: certifyStart, duration: performance.now() - certifyStart })
        if (this.overlayEncode) performance.mark('weft-lab:overlay-encode-prior-certified')
        if (this.overlayEncode?.reordered) performance.mark('weft-lab:overlay-encode-prior-reordered')
        return { revision, ...checked?.bindings, doc: saved, overlay: sheet }
    }

    async pageNames(tip: string, pages?: string[]) {
        const active = new Set(pages ?? await this.pages(tip))
        const names: Record<string, string> = {}
        const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
        for (const key of this.active.log.keys_with_prefix(tip,'page-')) {
            if(!key.endsWith('/name')) continue
            const page=key.slice(5,-5)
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
        const changes = new EditSet()
        changes.put(key, before, after)
        return changes
    }

    renamePage(parent: string, page: string, name: string) {
        return this.edit(async () => {
            this.requireParent(parent, true)
            if (!this.active.log.can_merge_page(parent, page)) throw Error('Page changed')
            const changes = await this.pageRename(parent, page, name)
            return changes ? this.recordEdit(parent, changes) : parent
        })
    }

    async updatePageName(parent: string, page: string, name: string, mode: 'merge' | 'exact' = 'merge') {
        if (mode === 'exact') return this.edit(async () => {
            await this.pull()
            this.exactParent(parent)
            const changes = await this.pageRename(parent, page, name)
            return changes ? this.commitExact(parent, changes) : parent
        })
        if (!this.sameVersion(parent,this.head(this.library))) throw Object.assign(Error('Read the page again'), { status: 409 })
        const changes = await this.pageRename(parent, page, name)
        return changes ? this.commitLive(parent, changes) : parent
    }

    setTemplate(parent: string, page: string, name: string) {
        return this.edit(async () => {
            this.requireParent(parent, true)
            if (!this.active.log.can_merge_page(parent, page)) throw Error('Page changed')
            const before = await this.contents(parent)
            const after = set_template(before, page, name, await this.active.cache.author())
            if (sameBytes(before, after)) return parent
            const changes = new EditSet()
            changes.put('content', before, after)
            return this.recordEdit(parent, changes)
        })
    }

    saveOrder(parent: string, pages: string[], change?: { add: string } | { retire: string }) {
        return this.edit(() => this.editOrder(parent, pages, change))
    }

    // Scripted page changes must not land in the browser's offline retry queue.
    updatePageOrder(parent: string, pages: string[], add?: string) {
        return this.edit(async () => {
            await this.pull()
            this.exactParent(parent)
            return this.editOrder(parent, pages, add ? { add } : undefined, true)
        })
    }

    private async editOrder(parent: string, pages: string[], change?: { add: string } | { retire: string }, exact = false) {
        const before = await this.read(parent, 'content')
        if (!before) throw Error('Reopen the notebook before moving pages')
        this.requireParent(parent)
        if (!this.active.log.can_merge_order(parent)) throw Error('Page changed')
        const actor = await this.active.cache.author()
        const add = change && 'add' in change ? change.add : undefined
        const retire = change && 'retire' in change ? change.retire : undefined
        const after = revise_pages(before, pages, actor, add, retire)
        if (sameBytes(before, after)) return parent
        const changes = new EditSet()
        changes.put('content', before, after)
        if (add) changes.put(add + '/ink', undefined, RmDocument.empty(actor).serialize())
        return exact ? this.commitExact(parent, changes) : this.recordEdit(parent, changes)
    }

    async pdfPages(tip:string) {
        if(!this.sameVersion(tip,this.head(this.library)) || (await this.pending()).length)
            throw Error('Sync the original PDF before copying its notes')
        const content=await this.contents(tip)
        if(decode(content).fileType!=='pdf' || !this.active.fingerprint(tip,'pdf')) throw Error('Missing PDF')
        const names=await this.pageNames(tip)
        return document_pages(content).map(id=>{
            const fileIndex=page_index(content,id)
            return {id,fileIndex:fileIndex<0?null:fileIndex,name:names[id],marked:!!names[id]||!!this.active.fingerprint(tip,id+'/ink')}
        })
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
            const src=original[i]!.id
            for(const path of this.active.keys(tip)){
                if(!path.startsWith(src+'/'))continue
                const value=await this.read(tip,path)
                if(!value) throw Error('Missing PDF annotation')
                yield [pages[target]!.id+path.slice(src.length),value] as const
            }
        }
    }

    private sealPosition(stream:Stream,hint:string,text:string){
        return stream.log.seal_local('view/'+Vault.id(encode(hint)),new TextEncoder().encode(text))
    }
    private openPosition(stream:Stream,hint:string,bytes:Uint8Array) {
        try{return new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(stream.log.open_local('view/'+Vault.id(encode(hint)),bytes))}
        catch{return ''}
    }

    private async contents(tip: string) {
        const content = await this.read(tip, 'content')
        if (!content) throw Error('Missing notebook catalogue')
        return content
    }

    async pages(tip: string) {
        return document_pages(await this.contents(tip))
    }

    // Recovery only. Text that could not be committed is never replayed
    // into the journal. Each open page owns a separate encrypted slot.
    localText(page: string) {
        const stream=this.active
        const prefix = 'v3/'+stream.scope+'/unsaved-labels/'
        const slot = prefix + crypto.randomUUID()
        const hint = (key: string) => 'unsaved-labels/' + key.slice(prefix.length) + '/' + page
        const cursor = 'v3/'+stream.scope+'/changed'
        const change = (key: string, text: string, seen?: Uint8Array) => this.write(() => keyLock(this.store, false, async () => {
            this.writable()
            for (;;) {
                const [previous, head] = await this.store.getPair(key, cursor)
                this.checkOpen()
                // Dismiss only the exact copy that was offered for download.
                if (seen && !sameBytes(previous, seen)) return
                if (previous ? this.openPosition(stream,hint(key), previous) === text : !text) return
                const value = text ? this.sealPosition(stream,hint(key), text) : null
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
                    const text = packet && this.openPosition(stream,hint(key), packet)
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
        const content = await this.contents(live)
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
        const stream=this.active
        const slot='v3/'+stream.scope+'/position'
        const cameras='v3/'+stream.scope+'/cameras'
        let checkpoint = await this.store.getPair(slot, cameras).catch(() => [null, null] as const)
        const [prior, data] = checkpoint
        type Camera = { x: number; y: number; z: number }
        type View = { page: string } & (Camera | { z?: never })
        const readViews = (bytes: Uint8Array | null): View[] =>
            JSON.parse(bytes && this.openPosition(stream,'cameras', bytes) || '[]')
        const views = readViews(data)
        const view = (page: string) => views.find(v => v.page === page)
        const saved = prior && this.openPosition(stream,hint, prior)
        const index = pages.indexOf(saved && pages.includes(saved) ? saved : native)
        return {
            pages, names, title: String(meta?.visibleName ?? ''), index: Math.max(0, index),
            // Views are local to this encrypted notebook. The page IDs stay inside the ciphertext.
            camera: (page: string) => ({
                get initial() {
                    const prior = view(page)
                    return prior?.z === undefined ? undefined : prior
                },
                save: async (camera: Camera) => {
                    if (this.preview) return
                    // A tab may have opened the page long before another tab
                    // moved its camera. Reapply just this view on a conflict.
                    for (;;) {
                        const [bookmark, packet] = checkpoint
                        const current = packet === data ? views : readViews(packet)
                        const updated = { page, x: camera.x, y: camera.y, z: camera.z }
                        const recent = [updated, ...current.filter(v => v.page !== page)].slice(0, 32)
                        const next = this.sealPosition(stream,'cameras', JSON.stringify(recent))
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
                const bookmark = this.sealPosition(stream,hint, page)
                await this.store.set(slot, bookmark)
                checkpoint = [bookmark, checkpoint[1]]
            },
        }
    }

}

export async function openSharedBranch(relay:string,share:ShareKey,signal:AbortSignal){
    return Notebook.shared(relay,share,signal)
}

export async function openBrowser(file: string | undefined, relay: string, token: Token, signal: AbortSignal, account: string, mode: Access = 'online', enroll?: Enroll, options: OpenOptions = {}) {
    await init()
    signal.throwIfAborted()
    const store = new BrowserStorage('weft-encrypted/' + account, covers)
    if (file === undefined) return Library.create(relay, token, store, signal, enroll)
    return readKey(file, relay).document
        ? Notebook.recover(file, relay, token, store, signal, mode, options)
        : Library.recover(file, relay, token, store, signal, mode, options)
}

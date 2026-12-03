/** Transport singleton. The app always talks to a cloud server (hosted or
 *  self-hosted) with a bearer token; the tablet is a sync agent, not an app server. */
import { HttpTransport, EngineFailure, type DocumentInfo, type Transport } from '@weft/sync-engine'
import { connection, isManagedHosted, watchRelayChange } from './settings'
import { getAuthToken, guardedBearer, isKnownSignedOut, libraryViewScope, type GuardedPageScope } from './auth'
import { cacheDocumentList, clearCachedDocumentList, readCachedDocumentList } from './library-cache'

let instance: { relay: string; transport: HttpTransport } | null = null
let relayWatcher: AbortController | null = null

function pageReadBaseUrl(): string | undefined {
    if (import.meta.env.PUBLIC_WEFT_PAGE_READ_GATEWAY === '1' && isManagedHosted()) {
        return window.location.origin
    }
}

export function transport(): HttpTransport {
    const relay = connection().cloudUrl
    if (instance && instance.relay !== relay) resetTransport()
    if (!instance) {
        relayWatcher = new AbortController()
        watchRelayChange(resetTransport, relayWatcher.signal)
        const transport = new HttpTransport({
            baseUrl: relay,
            scopeForBearer: libraryViewScope,
            documentListBaseUrl: isManagedHosted() ? window.location.origin : undefined,
            pageReadBaseUrl: pageReadBaseUrl(),
            getAuthToken: async () => {
                if (connection().cloudUrl !== relay) throw new EngineFailure({ _tag: 'Unauthorized' })
                const token = await getAuthToken()
                if (connection().cloudUrl !== relay) throw new EngineFailure({ _tag: 'Unauthorized' })
                return token
            },
        })
        instance = { relay, transport }
    }
    return instance.transport
}

export function guardedPageTransport(scope: GuardedPageScope, lifetime: AbortSignal) {
    let active = !lifetime.aborted
    const transport = new HttpTransport({
        baseUrl: scope.relay,
        scopeForBearer: libraryViewScope,
        pageReadBaseUrl: pageReadBaseUrl(),
        getAuthToken: async () => {
            const bearer = active ? await guardedBearer(scope) : null
            if (!active || !bearer) throw new EngineFailure({ _tag: 'Unauthorized' })
            return bearer
        },
    })
    const revoke = () => {
        active = false
        lifetime.removeEventListener('abort', revoke)
        transport.close()
    }
    if (lifetime.aborted) revoke()
    else lifetime.addEventListener('abort', revoke, { once: true })
    return { transport, revoke }
}

export function isCurrentTransport(source: Transport): boolean {
    return source === instance?.transport
}

/** Close the transport (and its WebSocket) and drop the singleton. Required on
 *  signOut: the WS auths once at connect, so a stale instance keeps an event
 *  stream open as the previous identity. */
export function resetTransport(): void {
    relayWatcher?.abort()
    relayWatcher = null
    instance?.transport.close()
    instance = null
}

/** UUID v4 for non-secure contexts: crypto.randomUUID is secure-context-only,
 *  but the app can be served over plain http; getRandomValues is always present. */
export function uuidv4(): string {
    if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()
    const bytes = crypto.getRandomValues(new Uint8Array(16))
    bytes[6] = (bytes[6]! & 0x0f) | 0x40
    bytes[8] = (bytes[8]! & 0x3f) | 0x80
    const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/** Stable per-browser client id (echo attribution). */
export function clientId(): string {
    const KEY = 'weft-client-id'
    let id = localStorage.getItem(KEY)
    if (!id) {
        id = `web-${uuidv4().slice(0, 8)}`
        localStorage.setItem(KEY, id)
    }
    return id
}

/** Engine author UUID (replica identity) for ink written by this tab. Per-tab,
 *  not per-install: a shared author would mint colliding (author, clock) CRDT
 *  ids. sessionStorage survives reloads and is distinct per tab. */
export function authorUuid(): string {
    const KEY = 'weft-author-uuid'
    let uuid = sessionStorage.getItem(KEY)
    if (!uuid) {
        uuid = uuidv4()
        sessionStorage.setItem(KEY, uuid)
    }
    return uuid
}

const authorLockName = (uuid: string) => `weft-author:${uuid}`

/** The final author identity for this tab. "Duplicate tab" copies
 *  sessionStorage, so two tabs can wake with the same author; each holds a
 *  tab-lifetime Web Lock on its author and mints a fresh identity if the lock
 *  is already held. Lock release on tab close is also how orphaned pending
 *  queues are detected. Without Web Locks, degrades to per-tab sessionStorage. */
let uniqueAuthor: Promise<string> | null = null
export function ensureUniqueAuthorUuid(): Promise<string> {
    if (uniqueAuthor) return uniqueAuthor
    uniqueAuthor = (async () => {
        let uuid = authorUuid()
        const locks = (globalThis.navigator as Navigator | undefined)?.locks
        if (!locks) return uuid
        for (let attempt = 0; attempt < 3; attempt++) {
            const acquired = await new Promise<boolean>((resolve) => {
                locks
                    .request(authorLockName(uuid), { ifAvailable: true }, (lock) => {
                        if (!lock) {
                            resolve(false)
                            return
                        }
                        resolve(true)
                        return new Promise<never>(() => {}) // hold for tab lifetime
                    })
                    .catch(() => resolve(true)) // lock failure: keep the id
            })
            if (acquired) return uuid
            uuid = uuidv4() // duplicated tab: mint a fresh identity
            sessionStorage.setItem('weft-author-uuid', uuid)
        }
        return uuid
    })()
    return uniqueAuthor
}

/** Run `fn` while exclusively holding `uuid`'s author lock; returns false (fn
 *  not run) if the lock is unavailable (that tab is alive and owns its queue).
 *  Holding the lock across the whole adopt closes the reopen race. Fails safe:
 *  no Web Locks -> never adopt. */
export async function adoptOrphanAuthor(
    uuid: string,
    fn: () => Promise<void>,
): Promise<boolean> {
    const locks = (globalThis.navigator as Navigator | undefined)?.locks
    if (!locks) return false
    try {
        return await locks.request(authorLockName(uuid), { ifAvailable: true }, async (lock) => {
            if (!lock) return false
            await fn()
            return true
        })
    } catch {
        return false
    }
}

interface DocumentListState {
    revision: number
    pending: Map<string | null, Promise<ScopedDocuments>>
}

type ScopedDocuments = { scope: string; docs: DocumentInfo[] }
const documentLists = new WeakMap<HttpTransport, DocumentListState>()

/** The request no longer belongs to the selected view. Not a relay refusal. */
export class LibrarySelectionChanged extends Error {}

export async function cachedDocuments(source: Transport = transport(), refresh = false): Promise<DocumentInfo[]> {
    const { scope, docs } = await scopedDocuments(source, refresh)
    if (scope !== libraryViewScope()) throw new LibrarySelectionChanged()
    return docs
}

/** Share metadata requests across views. A tablet update invalidates an
 * in-flight read before any view or cache can adopt its stale result. */
export function scopedDocuments(
    source: Transport = transport(),
    refresh = false,
): Promise<ScopedDocuments> {
    const scope = libraryViewScope()
    const selected = instance?.transport
    if (!selected || source !== selected) return Promise.reject(new LibrarySelectionChanged())
    const isCurrent = (owner: string | null) =>
        selected === instance?.transport && (owner === null || owner === libraryViewScope())

    let state = documentLists.get(selected)
    if (!state) {
        const created: DocumentListState = { revision: 0, pending: new Map() }
        selected.subscribeDocList(() => { created.revision++ })
        documentLists.set(selected, created)
        state = created
    }
    if (refresh) state.revision++
    const existing = state.pending.get(scope)
    if (existing) return existing

    const read = async (list: DocumentListState) => {
        while (isCurrent(scope)) {
            const revision = list.revision
            let requestedScope = scope
            try {
                const docs = await selected.listDocuments((token) => {
                    if (!isCurrent(scope)) throw new LibrarySelectionChanged()
                    if (!token) {
                        const confirmed = libraryViewScope()
                        if (confirmed && !isKnownSignedOut()) {
                            requestedScope = confirmed
                            throw new EngineFailure({ _tag: 'DeviceUnreachable', cause: 'Could not refresh the selected account' })
                        }
                        return false
                    }
                    // Pin the response to the credential actually sent, even
                    // when the request started before an account was known.
                    const owner = libraryViewScope(token)
                    if (!owner || (scope !== null && scope !== owner)) throw new LibrarySelectionChanged()
                    requestedScope = owner
                    return true
                })
                if (!requestedScope || !isCurrent(requestedScope)) throw new LibrarySelectionChanged()
                if (revision !== list.revision) continue
                cacheDocumentList(requestedScope, docs)
                return { scope: requestedScope, docs }
            } catch (error) {
                if (!isCurrent(requestedScope)) throw new LibrarySelectionChanged()
                if (error instanceof LibrarySelectionChanged) throw error
                if (revision !== list.revision) continue
                if (error instanceof EngineFailure && error.error._tag === 'Unauthorized') {
                    clearCachedDocumentList(requestedScope)
                    throw error
                }
                // Provider confirmation during a failed cold token refresh is
                // enough to reopen that cache, but no response was attributed
                // to this newly known scope and no request was authorized by it.
                const cachedScope = requestedScope ?? libraryViewScope()
                if (cachedScope && isCurrent(cachedScope) && !isKnownSignedOut()) {
                    const docs = readCachedDocumentList(cachedScope)
                    // Offline, an empty cache cannot establish whether a tablet has sent its library.
                    if (docs?.length) return { scope: cachedScope, docs }
                }
                throw error
            }
        }
        throw new LibrarySelectionChanged()
    }
    const list = state
    const request = read(list).finally(() => list.pending.delete(scope))
    list.pending.set(scope, request)
    return request
}

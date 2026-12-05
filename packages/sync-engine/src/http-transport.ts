/**
 * HTTP/WS transport against a live rmsyncd (device-protocol §8).
 * Reconnecting WebSocket with backoff; typed EngineFailure errors.
 */

import { decodePublicationBytes, type BrowserPublication, type BrowserReceipt } from './browser-publication'
import { SNAPSHOT_BATCH_CONTENT_TYPE } from './snapshot'
import { EngineFailure, type OverlayDocument } from './types'
import { ImagePublicationRefused, isImagePublicationAuthority } from './image-publication'
import type { DocumentInfo, ObserveOperationAuthority, ObservePageAuthority, OpRecord, PageEvent, PutResult, ImageSnapshotIdentity, Transport } from './transport'

/** base64 <-> bytes that works in the browser and Bun (ops are small). */
function bytesToB64(bytes: Uint8Array): string {
    let s = ''
    for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]!)
    return btoa(s)
}
function b64ToBytes(b64: string): Uint8Array {
    const s = atob(b64)
    const out = new Uint8Array(s.length)
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i)
    return out
}

function expectOkReply(response: Response, operation: string): void {
    if (response.status !== 200) {
        throw new EngineFailure({ _tag: 'DeviceUnreachable', cause: `${operation} ${response.status}` })
    }
}

function invalidReply(operation: string): EngineFailure {
    return new EngineFailure({ _tag: 'StoreCorrupt', cause: `${operation} returned an invalid response` })
}

async function readReplyObject(response: Response, operation: string): Promise<Record<string, unknown>> {
    let body: unknown
    try {
        body = await response.json()
    } catch (error) {
        if (!(error instanceof SyntaxError)) throw error
        throw invalidReply(operation)
    }
    if (body === null || typeof body !== 'object' || Array.isArray(body)) throw invalidReply(operation)
    return body as Record<string, unknown>
}

function isRevision(value: unknown): value is string {
    // Revisions are opaque tokens that can be sent back in x-base-revision.
    return typeof value === 'string' && value.length > 0 && !/[^!-~]/.test(value)
}

function isSequence(value: unknown, minimum: number): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum
}

export interface HttpTransportOptions {
    /** e.g. "http://10.11.99.1:9000" — defaults to same-origin. */
    baseUrl?: string
    /** Alternate same-origin gateway for the browser's read-only manifest. */
    documentListBaseUrl?: string
    /** Bearer token supplier (Clerk JWT) for hosted mode. */
    getAuthToken?: () => Promise<string | null> | string | null
    /** Local account and relay scope, verified against the bearer being sent. */
    scopeForBearer?: (bearer: string) => string | null
}

export type PageAssetChange = { type: 'page.asset.changed'; doc: string; page: string; file: string }

export class HttpTransport implements Transport {
    private readonly base: string
    private handlers = new Set<(event: PageEvent) => void>()
    private pageConnectedHandlers = new Set<() => void>()
    private assetHandlers = new Set<(event?: PageAssetChange) => void>()
    private docListHandlers = new Set<() => void>()
    private thumbnailHandlers = new Map<string, Set<(scope: string) => void>>()
    private ws: WebSocket | null = null
    private wsBackoff = 500
    private readonly lifetime = new AbortController()
    private firstSnapshot?: {
        path: string
        cancel: AbortController
        signal: AbortSignal
        response: Promise<{ reply: Response; scope: string } | null>
    }

    constructor(private readonly opts: HttpTransportOptions = {}) {
        this.base = (opts.baseUrl ?? '').replace(/\/$/, '')
        void this.connectWs()
    }

    get baseUrl(): string {
        return this.base
    }

    get pageEventsConnection(): WebSocket | undefined {
        return this.ws?.readyState === WebSocket.OPEN ? this.ws : undefined
    }

    close(): void {
        this.lifetime.abort(new EngineFailure({ _tag: 'Unauthorized' }))
        this.ws?.close()
    }

    /** Exchanges the bearer for a single-use, short-lived WS ticket so the JWT
     *  never rides in the WS URL. Null when signed out or on failure; caller
     *  then connects unauthenticated and the server 401s the upgrade. */
    private async mintWsTicket(): Promise<{ ticket: string; scope: string | null } | null> {
        const token = await this.opts.getAuthToken?.()
        if (!token || this.lifetime.signal.aborted) return null
        const scope = this.opts.scopeForBearer?.(token) ?? null
        const r = await fetch(this.base + '/api/ws-ticket', {
            signal: AbortSignal.timeout(15_000),
            method: 'POST',
            headers: { authorization: `Bearer ${token}` },
        })
        if (!r.ok) return null
        const body = (await r.json()) as { ticket?: string }
        return typeof body.ticket === 'string' ? { ticket: body.ticket, scope } : null
    }

    private async connectWs(): Promise<void> {
        if (this.lifetime.signal.aborted) return
        let wsUrl =
            (this.base
                ? this.base.replace(/^http/, 'ws')
                : `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}`) + '/ws'
        // browsers can't set headers on a WS upgrade; a long-lived JWT in the URL would
        // leak into proxy/CDN logs, so use a short-lived opaque ticket instead, minted fresh each connect
        let ticketScope: string | null = null
        try {
            const auth = await this.mintWsTicket()
            if (auth) {
                wsUrl += `?ticket=${encodeURIComponent(auth.ticket)}`
                ticketScope = auth.scope
            }
        } catch {
            // must not kill the reconnect loop; server 401s and onclose retries with backoff
        }
        if (this.lifetime.signal.aborted) return
        const ws = new WebSocket(wsUrl)
        this.ws = ws
        ws.onmessage = (e) => {
            try {
                const event = JSON.parse(String(e.data)) as PageEvent | PageAssetChange |
                    { type: string; doc?: unknown; page?: unknown }
                if (event.type === 'page.changed' || event.type === 'ops.appended') {
                    for (const handler of this.handlers) handler(event as PageEvent)
                } else if (event.type === 'page.asset.changed') {
                    for (const handler of this.assetHandlers) handler(event as PageAssetChange)
                } else if (event.type === 'page.thumbnail.changed' && ticketScope &&
                    typeof event.doc === 'string' && typeof event.page === 'string') {
                    const path = `/api/documents/${event.doc}/pages/${event.page}/thumbnail`
                    for (const handler of this.thumbnailHandlers.get(path) ?? []) handler(ticketScope)
                } else if (event.type === 'doc.list.changed') {
                    for (const handler of this.docListHandlers) handler()
                }
            } catch {
                // ignore malformed events
            }
        }
        ws.onopen = () => {
            this.wsBackoff = 500
            for (const handler of this.pageConnectedHandlers) handler()
            for (const handler of this.assetHandlers) handler()
            // reconnect may have missed doc.list.changed events while down; refetch now.
            // no-op on first connect since subscribeDocList registers its handler later
            for (const handler of this.docListHandlers) handler()
        }
        ws.onclose = () => {
            if (this.lifetime.signal.aborted) return
            setTimeout(() => void this.connectWs(), this.wsBackoff)
            this.wsBackoff = Math.min(this.wsBackoff * 2, 10_000)
        }
        ws.onerror = () => ws.close()
    }

    private async fetchOk(
        path: string,
        init: RequestInit = {},
        baseUrl = this.base,
        canSend?: (token: string | null | undefined) => boolean,
        observeScope?: (scope: string | null) => void,
    ): Promise<Response> {
        const lifetime = this.lifetime.signal
        lifetime.throwIfAborted()
        // One deadline covers credential refresh, the request, and its response body.
        const signals = [lifetime, AbortSignal.timeout(20_000)]
        if (init.signal) signals.push(init.signal)
        const signal = AbortSignal.any(signals)
        const abortFailure = (): EngineFailure =>
            lifetime.aborted
                ? (lifetime.reason as EngineFailure)
                : new EngineFailure({ _tag: 'DeviceUnreachable', cause: String(signal.reason) })

        if (signal.aborted) throw abortFailure()
        let token: string | null | undefined
        if (this.opts.getAuthToken) {
            const pendingToken = this.opts.getAuthToken()
            const abortListener = new AbortController()
            try {
                const cancelled = new Promise<never>((_, reject) => {
                    const onAbort = () => reject(abortFailure())
                    signal.addEventListener('abort', onAbort, { once: true, signal: abortListener.signal })
                    if (signal.aborted) onAbort()
                })
                token = await Promise.race([pendingToken, cancelled])
            } finally {
                abortListener.abort()
            }
        }
        // The token can win the race just before cancellation.
        if (signal.aborted) throw abortFailure()
        if (canSend && !canSend(token)) throw new EngineFailure({ _tag: 'Unauthorized' })
        observeScope?.(token ? this.opts.scopeForBearer?.(token) ?? null : null)
        if (token) {
            init.headers = { ...(init.headers as Record<string, string>), authorization: `Bearer ${token}` }
        }
        let response: Response
        try {
            response = await fetch(baseUrl + path, { ...init, signal })
        } catch (e) {
            lifetime.throwIfAborted()
            throw new EngineFailure({ _tag: 'DeviceUnreachable', cause: String(e) })
        }
        if (response.status === 401) throw new EngineFailure({ _tag: 'Unauthorized' })
        return response
    }

    async health() {
        const r = await this.fetchOk('/api/health')
        return (await r.json()) as { firmware: string; model: string; daemon: string }
    }

    /** Owner-only setup hint; not an upload-completion check. */
    async tabletSetup(signal: AbortSignal, canSend?: (token: string | null | undefined) => boolean): Promise<{ state: 'not-started' | 'waiting' | 'contacted'; active: boolean } | null> {
        const r = await this.fetchOk('/api/tablet-setup', { signal, cache: 'no-store' }, this.base, canSend)
        if (r.status === 404 || (r.ok && !r.headers.get('content-type')?.includes('application/json'))) {
            return null // older relays can return a 404 or fall back to their SPA
        }
        if (!r.ok) throw new EngineFailure({ _tag: 'DeviceUnreachable', cause: `GET /api/tablet-setup ${r.status}` })
        const result = (await r.json()) as { state?: unknown; active?: unknown } | null
        if (result && (result.state === 'not-started' || result.state === 'waiting' || result.state === 'contacted')) {
            return { state: result.state, active: result.active === true }
        }
        return null
    }

    private catalogue: { scope: string; etag: string; json: string } | null = null

    async listDocuments(canSend?: (token: string | null | undefined) => boolean): Promise<DocumentInfo[]> {
        const init: RequestInit = {
            cache: 'no-store',
            ...(this.opts.documentListBaseUrl !== undefined && { credentials: 'omit' }),
        }
        const read = { scope: null as string | null, cached: null as typeof this.catalogue }
        const r = await this.fetchOk('/api/documents', init, this.opts.documentListBaseUrl, canSend, scope => {
            read.scope = scope
            if (scope !== null && this.catalogue?.scope === scope) {
                read.cached = this.catalogue
                init.headers = { 'if-none-match': this.catalogue.etag }
            }
        })
        const etag = r.headers.get('etag')
        const validated = r.status === 304 && read.cached?.etag === etag ? read.cached : null
        if (!r.ok && !validated) {
            throw new EngineFailure({ _tag: 'DeviceUnreachable', cause: `GET /api/documents ${r.status}` })
        }
        const json = validated?.json ?? await r.text()
        const body = JSON.parse(json) as { documents: DocumentInfo[] }
        if (!validated && read.scope !== null) this.catalogue = etag ? { scope: read.scope, etag, json } : null
        return body.documents ?? []
    }

    async getPage(doc: string, page: string) {
        const r = await this.fetchOk(`/api/documents/${doc}/pages/${page}/rm`)
        if (r.status === 404) return null
        expectOkReply(r, 'GET page')
        const revision = r.headers.get('x-rm-revision')
        if (!isRevision(revision)) throw invalidReply('GET page')
        const bytes = new Uint8Array(await r.arrayBuffer())
        return { bytes, revision }
    }

    async putPage(
        doc: string,
        page: string,
        baseRevision: string,
        bytes: Uint8Array,
        clientId: string,
    ): Promise<PutResult> {
        const r = await this.fetchOk(`/api/documents/${doc}/pages/${page}/rm`, {
            method: 'PUT',
            headers: {
                'content-type': 'application/octet-stream',
                'x-base-revision': baseRevision,
                'x-client-id': clientId,
            },
            body: bytes as unknown as BodyInit,
        })
        if (r.status === 409) {
            const operation = 'PUT page conflict'
            const { currentRevision } = await readReplyObject(r, operation)
            if (currentRevision !== '' && !isRevision(currentRevision)) throw invalidReply(operation)
            throw new EngineFailure({ _tag: 'StaleRevision', currentRevision })
        }
        const operation = 'PUT page'
        expectOkReply(r, operation)
        const body = await readReplyObject(r, operation)
        const { revision, merged } = body
        if (!isRevision(revision) || (merged !== undefined && typeof merged !== 'boolean')) throw invalidReply(operation)
        return { ...body, revision }
    }

    async getOverlay(doc: string, page: string): Promise<OverlayDocument> {
        const r = await this.fetchOk(`/api/documents/${doc}/pages/${page}/overlay`)
        return (await r.json()) as OverlayDocument
    }

    async putOverlay(doc: string, page: string, overlay: OverlayDocument): Promise<void> {
        await this.fetchOk(`/api/documents/${doc}/pages/${page}/overlay`, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(overlay),
        })
    }

    async putAsset(doc: string, page: string, filename: string, bytes: Uint8Array, canSend?: () => boolean): Promise<void> {
        const r = await this.fetchOk(
            `/api/documents/${doc}/pages/${page}/assets/${encodeURIComponent(filename)}`,
            {
                method: 'PUT',
                headers: { 'content-type': 'application/octet-stream' },
                body: bytes as unknown as BodyInit,
            },
            this.base,
            canSend,
        )
        if (!r.ok) {
            throw new EngineFailure({ _tag: 'DeviceUnreachable', cause: `PUT asset ${r.status}` })
        }
    }

    async putPlacementAsset(doc: string, page: string, filename: string, bytes: Uint8Array,
        authority: string, sha256: string, canSend: ImageSnapshotIdentity['canSend']): Promise<void> {
        const r = await this.fetchOk(`/api/documents/${doc}/pages/${page}/placement-assets/${encodeURIComponent(filename)}`, {
            method: 'PUT',
            headers: { 'content-type': 'application/octet-stream', 'x-weft-snapshot-authority': authority,
                'x-weft-publication-asset-sha256': sha256 },
            body: bytes as unknown as BodyInit,
        }, this.base, canSend)
        if ([400, 403, 404, 409, 413, 507].includes(r.status) ||
            (r.ok && r.headers.get('etag') !== `"${sha256}"`)) throw new ImagePublicationRefused('asset')
        if (!r.ok) throw new EngineFailure({ _tag: 'DeviceUnreachable', cause: `PUT placement asset ${r.status}` })
    }

    // ----- op + snapshot channel -----

    async appendOps(
        doc: string,
        page: string,
        ops: Uint8Array[],
        author: string | null,
        canSend?: (scope: string | null) => boolean,
    ): Promise<{ firstSeq: number; lastSeq: number }> {
        const r = await this.fetchOk(`/api/documents/${doc}/pages/${page}/ops`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ops: ops.map(bytesToB64), author }),
        }, this.base, canSend && (bearer => canSend(bearer ? this.opts.scopeForBearer?.(bearer) ?? null : null)))
        const operation = 'POST ops'
        expectOkReply(r, operation)
        const { firstSeq, lastSeq } = await readReplyObject(r, operation)
        const minimum = ops.length === 0 ? 0 : 1
        // Each non-empty append writes a contiguous batch in one transaction.
        // An empty append reports the page's current head in both fields.
        if (!isSequence(firstSeq, minimum) || !isSequence(lastSeq, minimum) ||
            lastSeq - firstSeq !== Math.max(0, ops.length - 1)) throw invalidReply(operation)
        return { firstSeq, lastSeq }
    }

    private verifyReadScope(actual: string | null, expected?: string): void {
        if (expected !== undefined && actual !== expected) throw new EngineFailure({ _tag: 'Unauthorized' })
    }

    /** Start the initial read before the editor mounts. Only that page and
     * account may consume it, and the session still verifies its operation tail. */
    prepareFirstSnapshot(doc: string, page: string, selection: Promise<string | null>, signal: AbortSignal): void {
        if (signal.aborted) return
        const path = `/api/documents/${doc}/pages/${page}/snapshot`
        const cancel = new AbortController()
        const requestSignal = AbortSignal.any([signal, cancel.signal])
        const response = selection.then(async scope => {
            if (!scope || requestSignal.aborted) return null
            const reply = await this.fetchOk(path, { signal: requestSignal }, this.base, undefined,
                actual => this.verifyReadScope(actual, scope))
            if ((reply.status === 200 || reply.status === 204) &&
                isImagePublicationAuthority(reply.headers.get('x-weft-snapshot-authority'))) return { reply, scope }
            void reply.body?.cancel().catch(() => {})
            return null
        }).catch(() => null)
        const prepared = { path, cancel, signal: requestSignal, response }
        this.firstSnapshot?.cancel.abort()
        this.firstSnapshot = prepared
        signal.addEventListener('abort', () => {
            if (this.firstSnapshot === prepared) delete this.firstSnapshot
        }, { once: true })
    }

    async opsSince(
        doc: string,
        page: string,
        sinceSeq: number,
        snapshotSeq?: number,
        observeAuthority?: ObserveOperationAuthority,
        expectedAuthority?: string,
        expectedReadScope?: string,
    ): Promise<OpRecord[]> {
        const records: OpRecord[] = []
        let cursor = sinceSeq
        let head: number | undefined
        let unstamped = false
        let authority: string | null | undefined
        let sawAuthority = false
        let completeHead = true
        let scope: string | null | undefined
        for (;;) {
            const r = await this.fetchOk(`/api/documents/${doc}/pages/${page}/ops?since=${cursor}`, {}, this.base, undefined,
                observeAuthority || expectedReadScope !== undefined ? (actual) => {
                    this.verifyReadScope(actual, expectedReadScope)
                    scope = scope === undefined || scope === actual ? actual : null
                } : undefined)
            const replyAuthority = r.headers.get('x-weft-snapshot-authority') || null
            if (r.status === 410) {
                // The session must re-bootstrap if retention removed an unread slice.
                const body = (await r.json().catch(() => ({}))) as { floorSeq?: number }
                throw new EngineFailure({
                    _tag: 'OpsTruncated',
                    floorSeq: typeof body.floorSeq === 'number' ? body.floorSeq : 0,
                })
            }
            if (!r.ok) throw new EngineFailure({ _tag: 'DeviceUnreachable', cause: `GET ops ${r.status}` })
            if (expectedAuthority !== undefined && replyAuthority !== expectedAuthority) {
                throw new EngineFailure({ _tag: 'DeviceUnreachable', cause: 'Relay authority changed while reading operations' })
            }
            sawAuthority ||= replyAuthority !== null
            if (observeAuthority) authority = authority === undefined || authority === replyAuthority ? replyAuthority : null
            const body = (await r.json()) as {
                head?: number
                snapshotSeq?: number
                ops: { seq: number; op: string; author: string | null; ts: number }[]
            }
            if (expectedAuthority !== undefined && (body.snapshotSeq === undefined || body.head === undefined)) {
                throw invalidReply('GET ops for receipt')
            }
            if (body.snapshotSeq === undefined) unstamped = true
            else if (!Number.isSafeInteger(body.snapshotSeq) || body.snapshotSeq < 0) {
                throw new EngineFailure({ _tag: 'DeviceUnreachable', cause: 'Invalid checkpoint in operation response' })
            } else if (snapshotSeq !== undefined && body.snapshotSeq !== snapshotSeq) {
                throw new EngineFailure({ _tag: 'CheckpointChanged', snapshotSeq: body.snapshotSeq })
            }
            if (body.head !== undefined && (!Number.isSafeInteger(body.head) || body.head < cursor)) {
                throw new EngineFailure({ _tag: 'DeviceUnreachable', cause: 'Invalid operation head' })
            }
            if (body.head === undefined) {
                scope = null
                completeHead = false
            }
            // Bound the read to the first response's head even while peers edit.
            head ??= body.head
            let last = cursor
            for (const op of body.ops) {
                if (!Number.isSafeInteger(op.seq) || op.seq <= last ||
                    (body.head !== undefined && op.seq > body.head)) {
                    throw new EngineFailure({ _tag: 'DeviceUnreachable', cause: 'Invalid operation sequence' })
                }
                last = op.seq
                if (head === undefined || op.seq <= head) {
                    records.push({ seq: op.seq, op: b64ToBytes(op.op), author: op.author, ts: op.ts })
                }
            }
            if (head === undefined) break
            if (last >= head) {
                // Sequence gaps can belong to other pages. The first
                // response's head is one row we know belongs to this page.
                if ((records.at(-1)?.seq ?? sinceSeq) !== head) throw invalidReply('GET ops')
                break
            }
            if (last === cursor) {
                throw new EngineFailure({ _tag: 'DeviceUnreachable', cause: 'Operation tail did not reach the advertised head' })
            }
            cursor = last
        }
        // Older relays have no generation stamp. Recheck before returning a
        // range, even when it was empty and local edits are waiting to publish.
        if (unstamped && snapshotSeq !== undefined) {
            const latest = await this.getSnapshot(doc, page, snapshotSeq, undefined, expectedReadScope)
            if (latest && latest.seq > snapshotSeq) {
                throw new EngineFailure({ _tag: 'CheckpointChanged', snapshotSeq: latest.seq })
            }
        }
        const stampedRange = !unstamped && completeHead
        observeAuthority?.(stampedRange ? authority ?? undefined : undefined,
            stampedRange ? scope ?? undefined : undefined, stampedRange && !sawAuthority)
        return records
    }

    async getSnapshot(
        doc: string,
        page: string,
        ifSeqGt?: number,
        observeAuthority?: ObservePageAuthority,
        expectedReadScope?: string,
        prefetchScope?: string,
    ): Promise<{ seq: number; opSeq: number; revert?: boolean; complete?: boolean; bytes: Uint8Array } | null> {
        let scope: string | null = null
        const path = `/api/documents/${doc}/pages/${page}/snapshot`
        const pending = this.firstSnapshot
        let prepared: Response | null = null
        if (pending?.path === path) {
            delete this.firstSnapshot
            if (prefetchScope && ifSeqGt === undefined &&
                (expectedReadScope === undefined || prefetchScope === expectedReadScope)) {
                const early = await pending.response
                if (!pending.signal.aborted && early?.scope === prefetchScope) {
                    prepared = early.reply
                    scope = early.scope
                }
            }
            if (!prepared) pending.cancel.abort()
        }
        const r = prepared ?? await this.fetchOk(
            path,
            ifSeqGt !== undefined
                ? { headers: { 'x-if-snapshot-seq-gt': String(ifSeqGt) } }
                : {},
            this.base, undefined, observeAuthority || expectedReadScope !== undefined ? actual => {
                this.verifyReadScope(actual, expectedReadScope)
                scope = actual
            } : undefined,
        )
        if (observeAuthority && (r.ok || r.status === 304)) {
            const seq = r.headers.get('x-snapshot-seq')
            const opSeq = r.headers.get('x-snapshot-op-seq')
            const validHeader = (raw: string | null, min: number) => raw !== null && /^\d+$/.test(raw) &&
                isSequence(Number(raw), min)
            const checkpoint = r.status === 204 && (seq === null && opSeq === null || seq === '0' && opSeq === '0')
                ? { kind: 'empty' as const, seq: 0, opSeq: 0 }
                : (r.status === 200 || r.status === 304) && validHeader(seq, 1) && validHeader(opSeq, 0)
                    ? { kind: r.status === 304 ? 'unchanged' as const : 'snapshot' as const, seq: Number(seq), opSeq: Number(opSeq) }
                    : undefined
            const recoverable = r.headers.get('x-weft-recoverable-snapshot') === '1'
            if (recoverable && !checkpoint) throw invalidReply('GET snapshot')
            observeAuthority(r.headers.get('x-weft-snapshot-authority') || undefined, scope ?? undefined,
                r.headers.get('x-weft-guarded-save') === '1', checkpoint && { ...checkpoint,
                    ...(r.headers.get('x-weft-native-text-convergence') === '1' && { nativeTextConvergence: true }),
                    ...(recoverable && { recoverableSnapshot: true }),
                }, !!prepared)
        }
        if (r.status === 204) return null // no snapshot yet (normal bootstrap)
        if (r.status === 304) return null // conditional: nothing newer than ifSeqGt
        if (!r.ok) throw new EngineFailure({ _tag: 'DeviceUnreachable', cause: `GET snapshot ${r.status}` })
        const complete = r.headers.get('x-snapshot-complete') === '1'
        const cursor = (name: string, minimum: number) => {
            const raw = r.headers.get(name)
            if (raw === null && !complete) return 0
            const value = Number(raw)
            if (!raw || !/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < minimum) {
                throw new Error('Invalid checkpoint header: ' + name)
            }
            return value
        }
        const seq = cursor('x-snapshot-seq', 1)
        const opSeq = cursor('x-snapshot-op-seq', 0)
        const revert = r.headers.get('x-snapshot-revert') === '1'
        return { seq, opSeq, revert, complete, bytes: new Uint8Array(await r.arrayBuffer()) }
    }

    readonly usesRelayIncarnation = true

    async guardedTextAliases(doc: string, page: string, seq: number, authority: string):
        Promise<Readonly<Record<string, string>> | undefined> {
        const r = await this.fetchOk(`/api/documents/${doc}/pages/${page}/snapshot?guarded-text-aliases=${seq}`)
        // An already-accepted publication can need this exact checkpoint even
        // when the relay has paused fresh guarded writes.
        if (r.headers.get('x-weft-snapshot-authority') !== authority) {
            throw new EngineFailure({ _tag: 'GuardedSaveHeld', cause: 'Relay authority changed while checking native text IDs' })
        }
        const operation = 'GET verified native text IDs'
        expectOkReply(r, operation)
        const contentType = r.headers.get('content-type')?.split(';')[0]
        // The older guarded relay may answer with its ordinary checkpoint. In
        // paused mode that reply alone cannot prove the absence of aliases.
        if (contentType === 'application/octet-stream' && r.headers.get('x-snapshot-seq') === String(seq)) {
            await r.body?.cancel()
            if (r.headers.get('x-weft-guarded-save') !== '1') {
                throw new EngineFailure({ _tag: 'GuardedSaveHeld', cause: 'The paused relay did not verify native text IDs' })
            }
            return
        }
        if (contentType !== 'application/json') throw invalidReply(operation)
        const proof = await readReplyObject(r, operation)
        if (proof.seq !== seq || !proof.aliases || typeof proof.aliases !== 'object' || Array.isArray(proof.aliases)) {
            throw invalidReply(operation)
        }
        const portable = /^([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})@(\d+)$/
        for (const [wire, logical] of Object.entries(proof.aliases)) {
            const encoded = portable.exec(wire)
            const original = typeof logical === 'string' ? portable.exec(logical) : null
            if (!encoded || !original || encoded[1] !== original[1] ||
                !Number.isSafeInteger(Number(encoded[2])) || !Number.isSafeInteger(Number(original[2]))) {
                throw invalidReply(operation)
            }
        }
        return proof.aliases as Readonly<Record<string, string>>
    }

    async publishBrowserSave(doc: string, page: string, save: BrowserPublication,
        canSend?: (scope: string | null) => boolean): Promise<BrowserReceipt> {
        if (!save.relayEpoch) {
            throw new EngineFailure({ _tag: 'GuardedSaveHeld', cause: 'Saved publication has no relay generation' })
        }
        const isSnapshot = save.kind === 'snapshot'
        const recoverable = save.recoverableSnapshot
        if (recoverable && !isSnapshot) throw invalidReply('POST snapshot batch')
        const checkScope = recoverable
            ? (scope: string | null) => scope === recoverable.scope && canSend?.(scope) !== false
            : canSend
        const r = await this.fetchOk(`/api/documents/${doc}/pages/${page}/${isSnapshot ? 'snapshot-batch' : 'ops-batch'}`, {
            method: 'POST',
            headers: isSnapshot ? {
                'content-type': SNAPSHOT_BATCH_CONTENT_TYPE,
                'x-snapshot-publication-id': save.id,
                'x-weft-save-epoch': save.relayEpoch,
                'x-snapshot-base-seq': String(save.baseSeq),
                ...(save.scopedText && { 'x-weft-native-text-convergence': '1' }),
                ...(recoverable && {
                    'x-weft-native-text-convergence': 'recoverable',
                    'x-base-revision': recoverable.baseRevision,
                }),
            } : {
                'content-type': 'application/json',
                'x-op-batch-id': save.id,
                'x-weft-save-epoch': save.relayEpoch,
            },
            body: isSnapshot ? decodePublicationBytes(save.payload) as BodyInit : save.payload,
        }, this.base, checkScope && (bearer => checkScope(bearer ? this.opts.scopeForBearer?.(bearer) ?? null : null)))
        const operation = isSnapshot ? 'POST snapshot batch' : 'POST op batch'
        const receiptId = r.headers.get(isSnapshot ? 'x-snapshot-publication-id' : 'x-op-batch-id')
        const authority = r.headers.get('x-weft-snapshot-authority')
        // A generic failure or unrelated response never proves this draft
        // committed or that its exact bytes may safely be discarded.
        if (r.status === 404) {
            throw new EngineFailure({ _tag: 'GuardedSaveHeld', cause: 'Relay does not confirm guarded saves' })
        }
        if (isSnapshot && r.status === 422) {
            const reply = await readReplyObject(r, operation).catch(() => null)
            if (reply?.error === 'unresolved-checkpoint-fold') {
                throw new EngineFailure({ _tag: 'GuardedSaveHeld', cause: 'The relay cannot apply all operations to this snapshot' })
            }
        }
        if (r.status === 409) {
            const matches = receiptId === save.id && authority === save.relayEpoch
            const reply = await readReplyObject(r, operation).catch(error => {
                if (matches) throw error
                return null
            })
            if (reply?.reason === 'save-epoch') {
                throw new EngineFailure({ _tag: 'GuardedSaveHeld', cause: 'Relay save generation changed' })
            }
            if (recoverable && matches && reply?.reason === 'snapshot-basis') {
                throw new EngineFailure({ _tag: 'GuardedSaveHeld', cause: 'The original snapshot revision can no longer be verified' })
            }
            if (matches && reply?.reason === 'snapshot-base' && isSequence(reply.currentSeq, save.baseSeq + 1)) {
                return { kind: 'stale', currentSeq: reply.currentSeq }
            }
        }
        expectOkReply(r, operation)
        if (receiptId !== save.id || !authority || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(authority)) {
            throw invalidReply(operation)
        }
        const receipt = await readReplyObject(r, operation)
        if (isSnapshot) {
            const { seq, merged } = receipt
            if (!isSequence(seq, save.baseSeq + 1) || typeof merged !== 'boolean') throw invalidReply(operation)
            return { kind: 'snapshot', seq, authority, ...(recoverable && { merged }) }
        }
        const { firstSeq, lastSeq } = receipt
        // The local action count may differ from the encoded op count. Only
        // the immutable wire batch can tell us what the receipt must cover.
        let ops: unknown
        try {
            ops = (JSON.parse(save.payload) as { batch?: { ops?: unknown } } | null)?.batch?.ops
        } catch {
            throw invalidReply(operation)
        }
        if (!Array.isArray(ops) || !ops.length || !isSequence(firstSeq, 1) || !isSequence(lastSeq, 1) ||
            lastSeq - firstSeq !== ops.length - 1) throw invalidReply(operation)
        return { kind: 'ops', lastSeq, authority }
    }

    async putSnapshot(
        doc: string,
        page: string,
        bytes: Uint8Array,
        baseRevision?: string,
        canSend?: (scope: string | null) => boolean,
    ): Promise<{ seq: number; merged?: boolean; authority?: string }> {
        const r = await this.fetchOk(`/api/documents/${doc}/pages/${page}/snapshot`, {
            method: 'PUT',
            headers: {
                'content-type': 'application/octet-stream',
                ...(baseRevision ? { 'x-base-revision': baseRevision } : {}),
            },
            body: bytes as unknown as BodyInit,
        }, this.base, canSend && (bearer => canSend(bearer ? this.opts.scopeForBearer?.(bearer) ?? null : null)))
        const operation = 'PUT snapshot'
        expectOkReply(r, operation)
        const { seq, merged } = await readReplyObject(r, operation)
        if (!isSequence(seq, 1) || (merged !== undefined && typeof merged !== 'boolean')) throw invalidReply(operation)
        const authority = r.headers.get('x-weft-snapshot-authority')
        if (authority !== null && !isImagePublicationAuthority(authority)) throw invalidReply(operation)
        return { seq, ...(merged !== undefined && { merged }), ...(authority && { authority }) }
    }

    async putImageSnapshot(doc: string, page: string, bytes: Uint8Array, identity: ImageSnapshotIdentity):
        Promise<{ seq: number; authority: string }> {
        // An older relay does not recognize this endpoint and cannot
        // silently consume the body as an ordinary snapshot.
        const r = await this.fetchOk(`/api/documents/${doc}/pages/${page}/snapshot-once`, {
            method: 'PUT',
            headers: {
                'content-type': 'application/octet-stream',
                'x-weft-snapshot-authority': identity.authority,
                'x-weft-publication-id': identity.id,
                'x-weft-publication-base': String(identity.base),
                'x-weft-publication-asset-sha256': identity.assetHash,
            },
            body: bytes as unknown as BodyInit,
        }, this.base, identity.canSend)
        if ((r.status === 507 || r.status === 503) &&
            r.headers.get('x-weft-publication-status') === 'uncommitted-admission') {
            throw new ImagePublicationRefused('admission')
        }
        // A size limit can reject the current request without looking up
        // an earlier attempt. Keep the original without asserting absence.
        if (r.status === 413) throw new ImagePublicationRefused('unknown')
        if (r.status === 409 || r.status === 404) {
            const reply = await r.json().catch(() => null) as { code?: unknown } | null
            const reason = reply?.code
            throw new ImagePublicationRefused(reason === 'authority' || reason === 'asset' || reason === 'uncommitted' ? reason : 'unknown')
        }
        const operation = 'PUT image snapshot'
        expectOkReply(r, operation)
        const { seq, authority } = await readReplyObject(r, operation)
        if (!isSequence(seq, 1) || !isImagePublicationAuthority(authority)) throw invalidReply(operation)
        return { seq, authority }
    }

    subscribe(handler: (event: PageEvent) => void, onConnected?: () => void): () => void {
        this.handlers.add(handler)
        if (onConnected) this.pageConnectedHandlers.add(onConnected)
        return () => {
            this.handlers.delete(handler)
            if (onConnected) this.pageConnectedHandlers.delete(onConnected)
        }
    }

    subscribePageAssets(handler: (event?: PageAssetChange) => void): () => void {
        this.assetHandlers.add(handler)
        return () => this.assetHandlers.delete(handler)
    }

    /** Watch one visible cover on the account used to open the socket. */
    subscribeThumbnail(path: string, handler: (scope: string) => void): () => void {
        const handlers = this.thumbnailHandlers.get(path) ?? new Set()
        handlers.add(handler)
        this.thumbnailHandlers.set(path, handlers)
        return () => {
            handlers.delete(handler)
            if (handlers.size === 0) this.thumbnailHandlers.delete(path)
        }
    }

    /** Fires when the daemon/cloud reports the document list changed. */
    subscribeDocList(handler: () => void): () => void {
        this.docListHandlers.add(handler)
        return () => this.docListHandlers.delete(handler)
    }
}

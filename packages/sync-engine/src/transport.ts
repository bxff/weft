/**
 * Transport: how the engine reaches a daemon (local rmsyncd over HTTP/WS,
 * a relay in hosted mode, or the in-memory fake for tests/demo).
 */

import type { BrowserPublication, BrowserReceipt } from './browser-publication'
import type { OverlayDocument } from './types'

export interface DocumentInfo {
    id: string
    name: string
    parent: string
    availability?: 'on-tablet' | 'fetching'
    type: 'notebook' | 'pdf' | 'epub' | 'folder'
    pages: { id: string; name?: string; lastModified?: number; template?: string; fileIndex?: number }[]
    /** Tag assignments from the tablet catalogue, keyed by native page ID. */
    nativeTags?: {
        document?: string[]
        pages?: Record<string, string[]>
    }
    lastModified?: number
    /** .metadata createdTime (epoch ms) — the tablet's "Date created" sort. */
    createdTime?: number
    /** .metadata lastOpened (epoch ms), "last opened anywhere": web opens
     *  flow back through the daemon's max-register merge. Surfaces the doc
     *  under the "Last opened" sort on tablet and web. */
    lastOpened?: number
    lastOpenedPage?: string
    /** Page id the tablet shows as the doc cover, resolved by the daemon from
     *  .content coverPageNumber (-1 = last-visited page, N>=0 = fixed page).
     *  Web library uses this so its cover matches the device. */
    coverPage?: string
    /** PDF/EPUB page rect in ink space. */
    zoom?: {
        mode: string
        scale: number
        centerX: number
        centerY: number
        pageWidth: number
        pageHeight: number
    }
}

export interface ImageSnapshotIdentity {
    id: string
    authority: string
    base: number
    assetHash: string
    canSend: (bearer: string | null | undefined) => boolean
}

export interface PageChangedEvent {
    type: 'page.changed'
    doc: string
    page: string
    revision: string
    origin: 'xochitl' | 'client'
    originClientId: string | null
}

/** An accepted operation batch also invalidates the open page. */
export interface OpsAppendedEvent {
    type: 'ops.appended'
    doc: string
    page: string
    lastSeq: number
}

export type PageEvent = PageChangedEvent | OpsAppendedEvent

export interface PutResult {
    revision: string
}

/** One stored op (opaque bytes) plus its relay metadata. */
export interface OpRecord {
    seq: number
    op: Uint8Array
    author: string | null
    ts: number
}

/** The checkpoint headers of a successful or conditional snapshot response. */
export interface ObservedCheckpoint {
    kind: 'snapshot' | 'empty' | 'unchanged'
    seq: number
    opSeq: number
    nativeTextConvergence?: true
    recoverableSnapshot?: true
}

/** Authority and optional account scope of the bearer used for a page read. */
export type ObservePageAuthority = (authority: string | undefined, scope?: string, guardedSave?: boolean,
    checkpoint?: ObservedCheckpoint) => void

/** An empty, fully checkpoint-stamped range may come from an older photo relay. */
export type ObserveOperationAuthority = (
    authority: string | undefined,
    scope?: string,
    legacyWithoutAuthority?: boolean,
) => void

export interface Transport {
    health(): Promise<{ firmware: string; model: string; daemon: string }>
    listDocuments(): Promise<DocumentInfo[]>
    getPage(doc: string, page: string): Promise<{ bytes: Uint8Array; revision: string } | null>
    putPage(
        doc: string,
        page: string,
        baseRevision: string,
        bytes: Uint8Array,
        clientId: string,
    ): Promise<PutResult> // throws EngineFailure(StaleRevision) on 409
    getOverlay(doc: string, page: string): Promise<OverlayDocument>
    putOverlay(doc: string, page: string, overlay: OverlayDocument): Promise<void>
    /** Upload an image asset into the page's resource dir. */
    putAsset(doc: string, page: string, filename: string, bytes: Uint8Array, canSend?: () => boolean): Promise<void>
    putPlacementAsset?(doc: string, page: string, filename: string, bytes: Uint8Array,
        authority: string, sha256: string, canSend: ImageSnapshotIdentity['canSend']): Promise<void>
    readonly pageEventsConnection?: object | undefined
    subscribe(handler: (event: PageEvent) => void, onConnected?: () => void): () => void

    // ----- op + snapshot channel -----
    // Opaque blobs; the relay never parses them, merge is client-side.
    // Optional: only HttpTransport implements these so far.
    /** Append a batch of op blobs for a page; returns the new seq range. */
    appendOps?(
        doc: string,
        page: string,
        ops: Uint8Array[],
        author: string | null,
        canSend?: (scope: string | null) => boolean,
    ): Promise<{ firstSeq: number; lastSeq: number }>
    /** Ops for a page with seq strictly greater than `sinceSeq`, in order.
     *  A checkpoint-stamped range with no authority header is distinguishable
     *  from a set of responses that disagreed on the authority. */
    opsSince?(
        doc: string,
        page: string,
        sinceSeq: number,
        snapshotSeq?: number,
        observeAuthority?: ObserveOperationAuthority,
        expectedAuthority?: string,
        expectedReadScope?: string,
    ): Promise<OpRecord[]>
    /** Latest whole-page snapshot, or null. `opSeq` is the op-log head folded
     *  into it: reconstruct = these bytes + opsSince(opSeq). `ifSeqGt` makes
     *  the fetch conditional: null when the latest seq is not greater, so
     *  steady-state pulls skip re-downloading a snapshot already held.
     *  observeAuthority receives the generation from this request, including
     *  when the reply carries no snapshot bytes. */
    getSnapshot?(
        doc: string,
        page: string,
        ifSeqGt?: number,
        observeAuthority?: ObservePageAuthority,
        expectedReadScope?: string,
    ): Promise<{ seq: number; opSeq: number; revert?: boolean; complete?: boolean; bytes: Uint8Array } | null>
    /** Send a previously staged publication, with no legacy fallback. */
    readonly usesRelayIncarnation?: boolean
    publishBrowserSave?(doc: string, page: string, save: BrowserPublication, canSend?: (scope: string | null) => boolean): Promise<BrowserReceipt>
    guardedTextAliases?(doc: string, page: string, seq: number, authority: string):
        Promise<Readonly<Record<string, string>> | undefined>
    /** Store a whole-page snapshot; returns its seq. */
    putSnapshot?(doc: string, page: string, bytes: Uint8Array, baseRevision?: string,
        canSend?: (scope: string | null) => boolean): Promise<{ seq: number; merged?: boolean; authority?: string }>
    putImageSnapshot?(doc: string, page: string, bytes: Uint8Array, identity: ImageSnapshotIdentity):
        Promise<{ seq: number; authority: string }>
}

/**
 * OfflineSession: local-first page session. Edits a local replica
 * ({ baseBytes, baseRevision, pendingOps, overlay }) persisted in
 * KeyValueStorage; reconcile() syncs with the tablet as a peer, tolerant of any offline duration.
 */

import { decodePublicationBytes, encodePublicationBytes, newPublicationId, type BrowserPublication } from './browser-publication'
import { assertNoOpaqueRootText, RmDocument, RootTextWireConflict, type CrdtId } from '@weft/rm-format'
import { NativeTextReferenceConflict, acceptedTextEdit, applyOps, hasLayer, captureTextReferences, mapRootTextReferences, nativeTextPlanBasis, publicationTextReferences, resolveAcceptedTextIds, type ApplyOptions, type ImageMoveOp, type LocalOp, type RootTextEdit } from './apply-ops'
import { diffPage, snapshotKnownState } from './differ'
import {
    applyInkDeltas,
    compareVersion,
    decodeOp,
    encodeOp,
    isRetainedInkEraseKey,
    MAX_RECENT_INK_ERASES,
    mergeOverlayOp,
    mergeOverlayDocuments,
    type AddItemOp,
    type Op,
    type TombstoneOp,
} from './ops'
import { decodeSnapshot, decodeSnapshotBatch, encodeSnapshot, encodeSnapshotBatch } from './snapshot'
import { applyMoveRewrites, auditOverlay, reconcile as reconcilePolicy } from './reconciler'
import { isImagePublicationAuthority, decodeImagePublication, encodeImagePublication, type ImagePublication, decodeImageIntent, encodeImageIntent, type ImageIntent, ImagePublicationRefused, holdImage, type HeldImage } from './image-publication'
import { sameBytes, type KeyValueStorage, type StoragePair } from './storage'
import type { ObservedCheckpoint, ObserveOperationAuthority, OpRecord, PageEvent, Transport } from './transport'
import {
    EngineFailure,
    type FailureReport,
    type ItemRef,
    type OverlayDocument,
    type OverlayShape,
    type ViewPatch,
} from './types'

interface OrdinarySnapshotDraft {
    id: string
    count: number
    payload: string
    baseRevision: string | undefined
    scope: string | undefined
}

function decodePending(bytes: Uint8Array): {
    ops: LocalOp[]; publication: BrowserPublication | undefined; authority: string | null | undefined
    snapshotScope?: string
    ordinarySnapshot: OrdinarySnapshotDraft | undefined
} {
    const saved = JSON.parse(new TextDecoder().decode(bytes))
    const ops = Array.isArray(saved) ? saved : saved?.version === 1 || saved?.version === 2 ? saved.ops : null
    if (!Array.isArray(ops) || !ops.every(op => op && typeof op.type === 'string')) {
        throw new Error('Invalid pending save queue')
    }
    const publication = Array.isArray(saved) ? undefined : saved.publication as BrowserPublication
    const snapshotScope = Array.isArray(saved) ? undefined : saved.snapshotScope
    if (snapshotScope !== undefined && typeof snapshotScope !== 'string') throw new Error('Invalid snapshot draft scope')
    const ordinarySnapshot: OrdinarySnapshotDraft | undefined = saved?.version === 2 ? saved.ordinarySnapshot : undefined
    const recoverable = publication?.recoverableSnapshot
    if (saved?.version === 2 && Boolean(ordinarySnapshot) === Boolean(recoverable)) {
        throw new Error('Invalid ordinary snapshot draft')
    }
    if (ordinarySnapshot && (publication ||
        !SNAPSHOT_DRAFT_RE.test(ordinarySnapshot.id) ||
        !Number.isSafeInteger(ordinarySnapshot.count) || ordinarySnapshot.count < 1 || ordinarySnapshot.count > ops.length ||
        typeof ordinarySnapshot.payload !== 'string' || !ordinarySnapshot.payload ||
        (ordinarySnapshot.baseRevision !== undefined && typeof ordinarySnapshot.baseRevision !== 'string') ||
        (ordinarySnapshot.scope !== undefined && typeof ordinarySnapshot.scope !== 'string'))) {
        throw new Error('Invalid ordinary snapshot draft')
    }
    if (publication && (
        typeof publication.id !== 'string' || typeof publication.payload !== 'string' ||
        (publication.kind !== 'ops' && publication.kind !== 'snapshot') ||
        !Number.isSafeInteger(publication.count) || publication.count < 1 || publication.count > ops.length ||
        !Number.isSafeInteger(publication.baseSeq) || publication.baseSeq < 0 ||
        (publication.scopedLayers !== undefined && (publication.scopedLayers !== true ||
            publication.kind !== 'snapshot' || !isImagePublicationAuthority(publication.relayEpoch) ||
            !ops.slice(0, publication.count).every(op => op.type === 'create-layer'))) ||
        (publication.scopedText !== undefined && (!publication.scopedText ||
            typeof publication.scopedText.bearerScope !== 'string' || !publication.scopedText.bearerScope ||
            typeof publication.scopedText.owner !== 'string' || !publication.scopedText.owner ||
            publication.scopedLayers || publication.textRefs || publication.kind !== 'snapshot' ||
            !isImagePublicationAuthority(publication.relayEpoch) || publication.count !== 1 ||
            ops[0]?.type !== 'edit-root-text' || !ops[0].textIntentId)) ||
        (recoverable !== undefined && (!recoverable || saved?.version !== 2 ||
            typeof recoverable.scope !== 'string' || !recoverable.scope ||
            !validOrdinaryBase(recoverable.baseRevision, publication.baseSeq) ||
            publication.scopedText || publication.scopedLayers ||
            (publication.textRefs !== undefined && (!publication.textRefs || typeof publication.textRefs !== 'object' ||
                Array.isArray(publication.textRefs) || !Object.values(publication.textRefs).every(value => typeof value === 'string'))) ||
            publication.kind !== 'snapshot' || !SNAPSHOT_DRAFT_RE.test(publication.id) ||
            !isImagePublicationAuthority(publication.relayEpoch) || !publication.payload))
    )) throw new Error('Invalid prepared save')
    const authority = Array.isArray(saved) ? undefined : saved.authority as unknown
    if (authority !== undefined && authority !== null && typeof authority !== 'string') {
        throw new Error('Invalid pending relay authority')
    }
    return { ops, publication, authority: authority === undefined && !isScopedPublication(publication)
        ? publication?.relayEpoch : authority, snapshotScope, ordinarySnapshot }
}

function isScopedPublication(publication: BrowserPublication | undefined): boolean {
    return !!(publication?.scopedLayers || publication?.scopedText || publication?.recoverableSnapshot)
}

function encodePending(ops: LocalOp[], publication?: BrowserPublication, authority?: string | null, snapshotScope?: string,
    ordinarySnapshot?: OrdinarySnapshotDraft): Uint8Array {
    return new TextEncoder().encode(JSON.stringify(ordinarySnapshot
        ? { version: 2, ops, authority, snapshotScope, ordinarySnapshot }
        : publication?.recoverableSnapshot ? { version: 2, ops, publication, authority, snapshotScope }
        : publication || authority !== undefined || snapshotScope !== undefined
        ? { version: 1, ops, publication, authority, snapshotScope } : ops))
}

const SNAPSHOT_DRAFT_RE = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/

function validOrdinaryBase(revision: unknown, snapshotSeq: number): boolean {
    if (typeof revision !== 'string') return false
    const parsed = /^ops:(0|[1-9]\d*)\+(0|[1-9]\d*)$/.exec(revision)
    return !!parsed && parsed[0] === revision && Number.isSafeInteger(Number(parsed[1])) && parsed[2] === String(snapshotSeq)
}
const ASSET_FREE_BLOCKS = new Set(['authorIds', 'migrationInfo', 'pageInfo', 'sceneTree', 'treeNode',
    'sceneGroupItem', 'sceneLineItem', 'sceneTombstoneItem', 'sceneInfo', 'rootText'])
const ASSET_FREE_SHAPES = new Set(['text', 'geo', 'arrow', 'line', 'draw-native', 'draw'])
const LEGACY_DRAFT_FENCE = new TextEncoder().encode('{"version":2,"legacyDraft":true}')
const SNAPSHOT_DRAFT_OPS = new Set<LocalOp['type']>([
    'edit-root-text', 'create-layer', 'set-layer-visible', 'upsert-shape', 'set-browser-index',
    'remove-shape', 'release-shape', 'remove-ink', 'transform-ink',
])

function needsRecoverableSnapshot(op: LocalOp): boolean {
    return op.type === 'edit-root-text' || op.type === 'create-layer'
}

function hasNativeTextAnchors(op: LocalOp): boolean {
    return op.type === 'edit-root-text' && !!(op.inserts?.some(insert => insert.afterKey !== null) ||
        op.deleteKeys?.length || op.styles?.length)
}

function isSingleTypedAction(op: RootTextEdit, base: RmDocument): boolean {
    // A recoverable relay may attach an ordinary fallback fence to a captured
    // edit. It still qualifies for scoped exact publication on that same basis.
    return !!op.textIntentId && (op.expectedTextBasis === undefined || op.expectedTextBasis === nativeTextPlanBasis(base)) &&
        (hasNativeTextAnchors(op) ? !op.create && !!base.rootTextBlock : !!op.create && !base.rootTextBlock)
}

interface ScopedImageAuthority {
    scope: string
    authority: string
}

/** In-memory evidence only. The scoped cache may belong to a restored relay. */
interface ScopedExactCheckpoint {
    scope: string
    authority: string
    snapshotSeq: number
    snapshotOpSeq: number
    cursor: number
    document: RmDocument
    overlayVersion: number
    complete: boolean
    admitted: boolean
    nativeTextConvergence: boolean
}

interface OrdinarySnapshotBasis {
    scope: string
    authority: string
    snapshotSeq: number
    snapshotOpSeq: number
    cursor: number
    document: RmDocument
    overlayVersion: number
}

interface PersistedState {
    baseRevision: string
    /** LEGACY: pending ops used to live in the state blob, where a second
     *  tab's persist could clobber them. Now under a per-author key
     *  (pendingKey); migrated once by the cache primary, never written again. */
    pendingOps?: LocalOp[]
    overlay: OverlayDocument
    /** Highest relay op seq folded into baseDoc/overlay. */
    opCursor?: number
    /** Highest snapshot seq applied (triggers re-bootstrap). */
    lastSnapshotSeq?: number
    relayAuthority?: string | null
    /** Snapshot seq adopted from a relay read, rather than a PUT receipt. */
    observedSnapshotSeq?: number
    /** The relay identity verified for this cached page and account. */
    imageAuthority?: ScopedImageAuthority
    inkEraseEvidence?: InkEraseEvidence
}

class CheckpointCacheConflict extends Error {}

interface InkEraseEvidence {
    scope: string
    authority: string
    snapshotSeq: number
    opCursor: number
    keys: string[]
}

function validInkEraseEvidence(evidence: InkEraseEvidence | undefined, snapshotSeq: number, opCursor: number): evidence is InkEraseEvidence {
    return !!evidence && typeof evidence.scope === 'string' && evidence.scope.length > 0 &&
        typeof evidence.authority === 'string' && evidence.authority.length > 0 &&
        Number.isSafeInteger(snapshotSeq) && snapshotSeq >= 0 && evidence.snapshotSeq === snapshotSeq &&
        Number.isSafeInteger(opCursor) && opCursor > 0 && evidence.opCursor === opCursor &&
        Array.isArray(evidence.keys) && evidence.keys.length > 0 && evidence.keys.length <= MAX_RECENT_INK_ERASES &&
        evidence.keys.every(isRetainedInkEraseKey)
}

export type SyncStatus =
    | { state: 'synced' }
    | { state: 'pending'; ops: number }
    | { state: 'offline'; ops: number }
    | { state: 'held'; ops: number; detail?: string }
    | { state: 'error'; detail: string }

type PageView = { revision: string; doc: RmDocument; overlay: OverlayDocument }

export interface PageJournal extends PageView {
    authorUuid: string
    commit(parent: string, ops: LocalOp[], photo?: Uint8Array): Promise<PageView & { imageMoves?: Map<ImageMoveOp, ItemRef> }>
}

export interface OfflineSessionOptions extends ApplyOptions {
    clientId: string
    onPatch: (patch: ViewPatch) => void
    /** Batch paint notifications from an op pull. Snapshots, standalone audits
     * and edits that initiate a local repair still use onPatch. */
    onPatchBatch?: (patches: readonly ViewPatch[]) => void
    onStatus?: (status: SyncStatus) => void
    onPageAvailable?: () => void
    /** Wait for the current relay checkpoint before making the page editable. */
    requireFreshBootstrap?: boolean
    /**
     * Multi-tab discipline: every tab edits with its own author uuid (two
     * sessions sharing an author would mint colliding (author, clock) CRDT
     * ids), and persists pending ops under a per-author key so tabs never
     * clobber each other. The cache primary (one session per page across
     * tabs, elected via cross-tab lock) additionally maintains the shared
     * base/state bootstrap cache and adopts orphaned pending queues.
     * Defaults to primary (single-context callers: tests, tools).
     */
    cachePrimary?: boolean
    /**
     * Run `fn` while exclusively holding the given author's cross-tab lock,
     * or return false if unavailable (that author's tab is alive). Orphan
     * adoption must happen under the lock: a query-then-adopt racing the
     * author's tab reopening could both flush the same queue with fresh
     * CRDT ids, doubling strokes. Absent = never adopt.
     */
    adoptOrphanAuthor?: (authorUuid: string, fn: () => Promise<void>) => Promise<boolean>
    /**
     * Opt-in failure reporting. The engine only REPORTS (redacted, no note
     * content); the caller decides whether to send (respecting the user's
     * telemetry toggle). DeviceUnreachable is intentionally NOT reported — it
     * is normal offline operation, not a bug.
     */
    onFailure?: (report: FailureReport) => void
    /** Background reconcile interval while unreachable (ms). */
    retryIntervalMs?: number
    /** Abandon a reconcile chain whose in-flight run exceeds this (ms);
     *  backstop for anything that slips past the transport timeouts. */
    reconcileWatchdogMs?: number
    /**
     * Human-readable author recorded on pushed ops for the history timeline
     * ("who made this edit"). Distinct from authorUuid, which is the CRDT
     * identity inside the .rm bytes. Defaults to authorUuid for callers that
     * never set it (third-party apps should pass their app name).
     */
    historyAuthor?: string
    /** Current account and relay, when they still own this editor. */
    eraseEvidenceScope?: () => string | null
    /** Enable only after the relay supports guarded save receipts. */
    guardedSaves?: boolean
    /** Confirmed account scope for local copies of newly authored ordinary snapshots. */
    snapshotRecoveryScope?: () => string | null
    /** Current bearer and relay scope for legacy text snapshot recovery. */
    ordinarySnapshotScope?: () => string | null
    /** Bearer/relay scope eligible for new exact saves in this ordinary notebook. */
    scopedExactSaveScope?: () => string | null
    /** The visible editor may still have an edit not yet staged in the engine. */
    canApplyGuardedRepair?: (basis: OverlayShape) => boolean
    /** Photo intents and exact requests remain accessible across editor modes. */
    imageStorage?: KeyValueStorage
    imagePublicationScope?: () => string | null
    /** Validate the actual bearer immediately before a scoped photo write. */
    imagePublicationBearerAllowed?: (bearer: string | null | undefined) => boolean
    onHeldImages?: (jobs: HeldImage[], legacy: boolean) => void
}

export class OfflineSession {
    private baseDoc!: RmDocument
    private baseRevision = ''
    private pendingOps: LocalOp[] = []
    private publication: BrowserPublication | undefined
    private ordinarySnapshot: OrdinarySnapshotDraft | undefined
    private sendingOrdinarySnapshot: OrdinarySnapshotDraft | undefined
    private liveRecoverableSnapshot: BrowserPublication | undefined
    private blockedOrdinarySuffix: BrowserPublication | undefined
    private ordinarySnapshotBasis: OrdinarySnapshotBasis | undefined
    private ordinarySnapshotOffered = false
    private ordinaryReadAuthority: { authority: string; scope: string | undefined } | undefined
    private checkpointRelayAuthority: string | null = null
    private admittingRelayAuthority: string | null = null
    private pendingRelayAuthority: string | null | undefined
    private pendingSnapshotScope: string | undefined
    private confirmedPrefix = 0
    private readonly parkedRepairs = new Set<string>()
    private deferredOrphan = false
    private imagePublication: { key: string; batch: ImagePublication } | undefined
    private readonly imageIntents = new Set<string>()
    private readonly heldImages = new Map<string, HeldImage>()
    private legacyImagesHeld = false
    private publishedImageNotice = ''
    private snapshotAuthority: string | null = null
    private cachedImageAuthority: ScopedImageAuthority | undefined
    private checkpointDirty = false
    private diskCheckpoint: StoragePair = [null, null]
    private pendingWrites = Promise.resolve()
    private pendingLocallyCommitted = true
    private overlay: OverlayDocument = { shapes: [] }
    private opCursor = 0
    /** Highest snapshot seq applied (bootstrapped from, or published). A newer
     *  snapshot.seq means re-bootstrap: covers compaction and ops with no
     *  replayable delta (image/layer), whose state lives only in the snapshot. */
    private lastSnapshotSeq = 0
    // A tombstone whose add has not arrived is absent from the native bytes.
    // Keep recent evidence between pulls from one live checkpoint and connection.
    private recentInkErases = new Set<string>()
    private recentInkConnection: object | undefined
    private recentInkAuthority: string | undefined
    private inkEraseEvidence: InkEraseEvidence | undefined
    private observedSnapshotSeq: number | undefined
    private bootstrapped = false
    private freshBootstrapRequired = false
    private inflight: Promise<void> | null = null
    private localEdit: Promise<unknown> | null = null
    private unsubscribe: (() => void) | null = null
    private retryTimer: ReturnType<typeof setInterval> | null = null
    private disposed = false
    private drainingWrites = false
    private readonly scopedTextOwner: string | null
    private readonly checkpointWrites = new Set<Promise<void>>()
    /** Mutable shadow of opts.cachePrimary: a queued cross-tab lock can
     *  promote this session when the previous primary's tab closes. */
    private cachePrimary = true

    private constructor(
        private readonly replica: { storage: KeyValueStorage; transport: Transport } | null,
        readonly docId: string,
        readonly pageId: string,
        private readonly opts: OfflineSessionOptions,
    ) {
        this.scopedTextOwner = opts.guardedSaves ? null : opts.snapshotRecoveryScope?.() ?? null
    }

    private get storage() {
        if (!this.replica) throw Error('This page stores its own revisions')
        return this.replica.storage
    }

    private get transport() {
        if (!this.replica) throw Error('This page syncs with its notebook')
        return this.replica.transport
    }

    /** A locally committed editor revision can still be waiting for sync. */
    get localRevision() { return this.journal ? this.baseRevision : undefined }

    private journal?: PageJournal
    private committedMoves: Map<ImageMoveOp, ItemRef> | undefined

    // The notebook owns persistence and sync. Use the same editor queue and
    // native text planner without opening a second page cache or connection.
    static fromJournal(docId: string, pageId: string, journal: PageJournal,
        { clientId, onPatch }: Pick<OfflineSessionOptions, 'clientId' | 'onPatch'>) {
        const session = new OfflineSession(null, docId, pageId, { clientId, onPatch, authorUuid: journal.authorUuid })
        session.journal = journal
        session.baseDoc = journal.doc
        session.baseRevision = journal.revision
        session.overlay = journal.overlay
        session.bootstrapped = true
        return session
    }

    private key(suffix: string): string {
        return `page/${this.docId}/${this.pageId}/${suffix}`
    }

    static async open(
        storage: KeyValueStorage,
        transport: Transport,
        docId: string,
        pageId: string,
        opts: OfflineSessionOptions,
    ): Promise<OfflineSession> {
        const session = new OfflineSession({ storage, transport }, docId, pageId, opts)
        session.cachePrimary = opts.cachePrimary ?? true
        session.freshBootstrapRequired = opts.requireFreshBootstrap === true
        await session.load()
        await session.adoptOrphanPending()
        // the page may have changed while NO session was watching (tablet
        // moves/erases of our rendered shapes): audit before the view binds
        if (!session.freshBootstrapRequired && session.runAudit(patch => {
            if ((opts.guardedSaves || session.publication) && patch.type === 'shape-edited') session.emitGuardedRepair(patch)
            else opts.onPatch(patch)
        })) await session.persist()
        if (!session.freshBootstrapRequired && (session.bootstrapped || session.pendingOps.length)) opts.onPageAvailable?.()
        session.unsubscribe = transport.subscribe((event) => void session.onRemote(event), () => void session.reconcile())
        session.retryTimer = setInterval(
            () => {
                if (session.opts.guardedSaves && session.cachePrimary) session.deferredOrphan = true
                void session.reconcile()
            },
            opts.retryIntervalMs ?? 15_000,
        )
        // first reconcile in the background; local state is usable immediately
        void session.reconcile()
        return session
    }

    private sealedPending = false
    private deferredOwnPending = false

    private legacyPendingKey(): string {
        return this.key(`pending/${this.opts.authorUuid}`)
    }

    private sealedPendingKey(): string {
        return this.key(`pending/v2/${this.opts.authorUuid}`)
    }

    private pendingKey(): string {
        return this.sealedPending ? this.sealedPendingKey() : this.legacyPendingKey()
    }

    private get tracksRelayAuthority(): boolean {
        return !!(this.opts.guardedSaves && this.transport.usesRelayIncarnation)
    }

    private exactCheckpoint: ScopedExactCheckpoint | undefined
    private readScopedExactCheckpoint = false
    private replayedEmptyExact: { authority: string; usable: boolean } | undefined
    private scopedViewAuthority: string | undefined

    private currentExactCheckpoint(scope = this.opts.scopedExactSaveScope?.()): ScopedExactCheckpoint | undefined {
        const proof = this.exactCheckpoint
        return proof && scope === proof.scope && proof.document === this.baseDoc &&
            proof.overlayVersion === this.overlayVersion && proof.snapshotSeq === this.lastSnapshotSeq &&
            proof.cursor === this.opCursor ? proof : undefined
    }

    private currentOrdinarySnapshotBasis(scope = this.opts.ordinarySnapshotScope?.()): OrdinarySnapshotBasis | undefined {
        const proof = this.ordinarySnapshotBasis
        return proof && scope === proof.scope && proof.document === this.baseDoc &&
            proof.overlayVersion === this.overlayVersion && proof.snapshotSeq === this.lastSnapshotSeq &&
            proof.cursor === this.opCursor ? proof : undefined
    }

    private eligibleExactCheckpoint(): ScopedExactCheckpoint | undefined {
        if (this.journal) return
        const proof = this.currentExactCheckpoint()
        return !this.opts.guardedSaves && !this.disposed && !this.pendingOps.length && !this.publication &&
            !!this.storage.setStrict && !!this.storage.commitSave && !!this.transport.publishBrowserSave &&
            proof?.complete && proof.admitted ? proof : undefined
    }

    get canStageExactLayer(): boolean { return !!this.eligibleExactCheckpoint() }

    /** The object is stable across reads at the same verified frontier. */
    get exactTypedSaveBasis(): object | undefined { return this.eligibleTypedCheckpoint() }

    private eligibleTypedCheckpoint(): ScopedExactCheckpoint | undefined {
        const proof = this.eligibleExactCheckpoint()
        return proof?.nativeTextConvergence && this.currentScopedTextOwner() &&
            !this.imagePublication && !this.imageIntents.size &&
            this.baseDoc.blocks.every(block => ASSET_FREE_BLOCKS.has(block.type)) &&
            this.overlay.shapes.every(shape => ASSET_FREE_SHAPES.has(shape?.kind)) ? proof : undefined
    }

    private heldForRelayAuthority(): EngineFailure {
        return new EngineFailure({ _tag: 'GuardedSaveHeld', cause: 'Native edits stay local until their relay authority can be verified' })
    }

    private imagePrefix(): string | null {
        const scope = this.opts.imagePublicationScope?.()
        return scope ? `image-publication-v1/${scope}/${this.docId}/${this.pageId}/` : null
    }

    private photoKey(key: string): string { return `image-photo-v1/${key}` }

    private photoBearerAllowed(bearer: string | null | undefined): boolean {
        return this.opts.imagePublicationBearerAllowed?.(bearer) ?? true
    }

    private get photoStorage(): KeyValueStorage {
        return this.opts.imageStorage ?? this.storage
    }

    private photoReady(gen: number): boolean {
        return !this.disposed && gen === this.generation && this.pendingLocallyCommitted &&
            !this.localEdit && !this.pendingOps.length && !this.publication
    }

    private publishHeldImages() {
        const jobs = this.imagePrefix() ? [...this.heldImages.values()] : []
        const value = JSON.stringify([jobs, this.legacyImagesHeld])
        if (this.publishedImageNotice === value) return
        this.publishedImageNotice = value
        this.opts.onHeldImages?.(jobs, this.legacyImagesHeld)
    }

    async stageImagePlacement(image: ImageIntent, original: Uint8Array): Promise<void> {
        const prefix = this.imagePrefix()
        const notSaved = 'This image was not saved in your browser. Keep the original and drop it again.'
        if (!prefix || !this.photoStorage.setPairStrict) throw new Error(notSaved)
        const key = `${prefix}${this.opts.authorUuid}/${image.assetUuid}`
        await this.writePending(async () => {
            try {
                await this.photoStorage.setPairStrict!([key, encodeImageIntent(image)], [this.photoKey(key), original])
            } catch (cause) {
                throw new Error(notSaved, { cause })
            }
            if (prefix !== this.imagePrefix()) throw new Error('This image is still saved in this browser under the original account')
            this.imageIntents.add(key)
        })
        this.status({ state: 'pending', ops: this.pendingCount })
        void this.reconcile()
    }

    private async lookupHeld(id: string) {
        const prefix = this.imagePrefix()
        if (!prefix || this.disposed || !/^[a-f0-9-]{36}$/.test(id)) throw new Error('Select the original account and relay')
        for (const key of await this.photoStorage.keys(prefix)) {
            if (!key.endsWith(`/${id}`)) continue
            const record = await this.photoStorage.get(key)
            if (record?.[0] === 2 && prefix === this.imagePrefix() && !this.disposed) return { prefix, key, record: record.subarray(2) }
        }
        throw new Error('That local image is no longer held')
    }

    async heldImageOriginal(id: string) {
        const { prefix, key, record } = await this.lookupHeld(id)
        const intent = record[0] === 0 ? decodeImageIntent(record) : decodeImagePublication(record).intent
        const photo = await this.photoStorage.get(this.photoKey(key))
        if (this.disposed || this.imagePrefix() !== prefix || !photo || !intent?.placementAssetHash) {
            throw new Error('The original photo bytes are not available in this browser')
        }
        return { photo, name: intent.filename, sha256: intent.placementAssetHash }
    }

    async removeHeldImage(id: string) {
        const { prefix, key } = await this.lookupHeld(id)
        if (this.disposed || this.imagePrefix() !== prefix) return
        await this.photoStorage.delete(key, this.photoKey(key))
        this.heldImages.delete(key)
        this.publishHeldImages()
        void this.reconcile()
    }

    private async pickImagePublication(gen: number): Promise<boolean> {
        const prefix = this.imagePrefix()
        if (!prefix || !this.transport.putImageSnapshot || !this.photoReady(gen)) return false
        const own = `${prefix}${this.opts.authorUuid}/`
        const active = () => !this.disposed && gen === this.generation && this.imagePrefix() === prefix
        const ready = () => active() && this.photoReady(gen)
        const hold = async (key: string, record: Uint8Array, uncommitted: boolean) => {
            if (!this.photoStorage.setStrict) throw new Error('Verified local image storage is required')
            await this.photoStorage.setStrict(key, holdImage(record, uncommitted))
            this.heldImages.set(key, { id: key.split('/').at(-1)!, uncommitted })
            this.imageIntents.delete(key)
            this.imagePublication = undefined
        }
        const send = async (key: string) => {
            if (this.heldImages.has(key) || !ready()) return false
            const record = await this.photoStorage.get(key)
            if (!record || !ready()) return false
            if (record[0] === 2) {
                this.heldImages.set(key, { id: key.split('/').at(-1)!, uncommitted: record[1] === 1 })
                return false
            }
            let exact = record
            if (record[0] === 0) {
                this.imageIntents.add(key)
                const image = decodeImageIntent(record)
                await this.pullOps(gen, 'photo')
                if (!ready()) return false
                const authority = this.snapshotAuthority
                if (!authority || authority !== image.placementAuthority || !this.photoStorage.setStrict ||
                    !this.transport.putPlacementAsset) {
                    await hold(key, record, true)
                    return false
                }
                if (image.layer && !hasLayer(this.baseDoc, image.layer)) {
                    await hold(key, record, true)
                    return false
                }
                const photo = await this.photoStorage.get(this.photoKey(key))
                if (!ready()) return false
                if (!photo) {
                    await hold(key, record, true)
                    return false
                }
                try {
                    await this.transport.putPlacementAsset(this.docId, this.pageId, image.filename, photo,
                        authority, image.placementAssetHash, bearer => ready() && this.photoBearerAllowed(bearer))
                } catch (error) {
                    if (!ready()) return false
                    if (!(error instanceof ImagePublicationRefused)) throw error
                    await hold(key, record, true)
                    return false
                }
                if (!ready()) return false
                const doc = RmDocument.parse(this.baseDoc.serialize())
                const overlay = structuredClone(this.overlay)
                const { complete, deltas } = applyOps(doc, overlay, [image], this.opts)
                if (complete || deltas.length) throw new Error('Invalid image-only publication')
                const batch = { id: image.assetUuid, authority, base: this.lastSnapshotSeq, intent: image,
                    assetHash: image.placementAssetHash, bytes: encodeSnapshot(doc.serialize(), overlay) }
                exact = encodeImagePublication(batch)
                await this.photoStorage.setStrict(key, exact)
                this.imageIntents.delete(key)
            }
            if (!ready()) return false
            const batch = decodeImagePublication(exact)
            if (exact[0] === 3) {
                if (!this.snapshotAuthority) await this.pullOps(gen, 'photo')
                if (!ready()) return false
                if (this.snapshotAuthority !== batch.authority || !this.photoStorage.setStrict) {
                    await hold(key, exact, true)
                    return false
                }
                // Persist uncertainty before invoking fetch. A crash can
                // overestimate uncertainty, never certify a send as unsent.
                exact[0] = 1
                await this.photoStorage.setStrict(key, exact)
                if (!ready()) return false
            }
            this.imagePublication = { key, batch }
            try {
                await this.sendImagePublication(gen, prefix, ready)
            } catch (error) {
                if (!active()) return false
                if (!(error instanceof ImagePublicationRefused)) throw error
                if (error.reason === 'uncommitted' && batch.intent && this.photoStorage.setStrict) {
                    // Only a positive non-acceptance proof from the same relay
                    // can replace a previously transmitted immutable packet.
                    await this.photoStorage.setStrict(key, encodeImageIntent(batch.intent))
                    this.imagePublication = undefined
                    this.imageIntents.add(key)
                    return true
                }
                await hold(key, exact, error.reason === 'uncommitted' || error.reason === 'asset' || error.reason === 'admission')
                return false
            }
            return true
        }
        try {
            const keys = new Set(await this.photoStorage.keys(prefix))
            for (const key of this.heldImages.keys()) if (!keys.has(key)) this.heldImages.delete(key)
            for (const key of this.imageIntents) if (!keys.has(key)) this.imageIntents.delete(key)
            if (this.imagePublication && !keys.has(this.imagePublication.key)) this.imagePublication = undefined
            for (const key of keys) if (key.startsWith(own) && await send(key)) return true
            if (!this.cachePrimary || !this.opts.adoptOrphanAuthor) return false
            for (const key of keys) {
                if (key.startsWith(own) || !active()) continue
                const author = key.slice(prefix.length).split('/')[0]!
                let sending: Promise<boolean> | undefined
                if (author) await this.opts.adoptOrphanAuthor(author, () => {
                    // Keep the lock through the attempt. Its helper treats
                    // callback exceptions as an unavailable lock.
                    sending = send(key)
                    return sending.then(() => {}, () => {})
                })
                if (sending && await sending) return true
            }
            return false
        } finally { this.publishHeldImages() }
    }

    private async sendImagePublication(gen: number, prefix: string, ready: () => boolean): Promise<void> {
        const publication = this.imagePublication!
        const active = () => !this.disposed && gen === this.generation &&
            this.imagePublication === publication && this.imagePrefix() === prefix
        if (!active() || !publication.key.startsWith(prefix)) return
        const receipt = await this.transport.putImageSnapshot!(this.docId, this.pageId, publication.batch.bytes, {
            ...publication.batch, canSend: bearer => active() && ready() && this.photoBearerAllowed(bearer),
        })
        if (!active()) return
        if (!Number.isSafeInteger(receipt.seq) || receipt.seq <= publication.batch.base) {
            throw new Error('The relay did not confirm this image publication')
        }
        // Only the acknowledged image is exposed to the normal editor. A
        // movable optimistic shape would let a later edit target an ID from
        // a speculative native document rather than the committed one.
        await this.pullOps(gen, 'photo')
        if (!active()) return
        if (this.snapshotAuthority !== receipt.authority || this.lastSnapshotSeq < receipt.seq) {
            throw new Error('The image publication is not yet readable from the same relay')
        }
        await this.photoStorage.delete(publication.key, this.photoKey(publication.key))
        if (this.imagePublication === publication) this.imagePublication = undefined
    }

    private async load(): Promise<void> {
        const [baseBytes, stateRaw] = this.diskCheckpoint = await this.storage.getPair(this.key('base'), this.key('state'))
        const cachedState = baseBytes && stateRaw ? JSON.parse(new TextDecoder().decode(stateRaw)) as PersistedState : undefined
        // per-author key: two tabs can never clobber each other's unflushed ops
        const [legacyQueue, sealedQueue] = await this.storage.getPair(this.legacyPendingKey(), this.sealedPendingKey())
        const fenced = sameBytes(sealedQueue, LEGACY_DRAFT_FENCE)
        const pendingRaw = fenced ? null : sealedQueue ?? legacyQueue
        this.sealedPending = sealedQueue !== null && !fenced
        this.deferredOwnPending = sealedQueue !== null && (legacyQueue !== null || !!cachedState?.pendingOps?.length)
        if (fenced && !this.deferredOwnPending) await this.storage.delete(this.sealedPendingKey())
        if (pendingRaw) {
            const saved = decodePending(pendingRaw)
            if (this.sealedPending && !saved.ordinarySnapshot && !saved.publication?.recoverableSnapshot) {
                throw new Error('Invalid sealed snapshot queue')
            }
            if (!this.sealedPending && (saved.ordinarySnapshot || saved.publication?.recoverableSnapshot) &&
                this.storage.setPairStrict) {
                this.sealedPending = await this.movePending(pendingRaw, this.legacyPendingKey(), this.sealedPendingKey(),
                    () => !this.disposed)
            }
            this.pendingOps = saved.ops
            this.publication = saved.publication
            this.ordinarySnapshot = saved.ordinarySnapshot
            this.pendingRelayAuthority = saved.authority
            this.pendingSnapshotScope = saved.snapshotScope
        }
        if (baseBytes && cachedState) {
            // local replica exists: offline-capable immediately
            this.baseDoc = RmDocument.parse(baseBytes)
            const state = cachedState
            this.baseRevision = state.baseRevision
            this.overlay = state.overlay
            this.opCursor = state.opCursor ?? 0
            this.lastSnapshotSeq = state.lastSnapshotSeq ?? 0
            this.checkpointRelayAuthority = state.relayAuthority ?? null
            if (state.observedSnapshotSeq === this.lastSnapshotSeq) {
                this.observedSnapshotSeq = state.observedSnapshotSeq
            }
            if (this.opts.eraseEvidenceScope &&
                validInkEraseEvidence(state.inkEraseEvidence, this.lastSnapshotSeq, this.opCursor) &&
                this.confirmedEraseCheckpoint(state.inkEraseEvidence.authority)) {
                this.inkEraseEvidence = state.inkEraseEvidence
            }
            if (typeof state.imageAuthority?.scope === 'string' && isImagePublicationAuthority(state.imageAuthority.authority)) {
                this.cachedImageAuthority = state.imageAuthority
            } else {
                const scope = this.imagePrefix()
                if (scope && this.tracksRelayAuthority && isImagePublicationAuthority(this.checkpointRelayAuthority)) {
                    this.cachedImageAuthority = { scope, authority: this.checkpointRelayAuthority }
                }
            }
            // LEGACY migration: pending ops used to live in the state blob.
            // Only the cache primary adopts them (a second tab adopting too
            // would double-flush; each applyOps run mints fresh ids, so the
            // strokes would duplicate). persist() below rewrites the state
            // without the field, so this runs at most once.
            if (this.cachePrimary && state.pendingOps?.length && !this.deferredOwnPending &&
                !this.ordinarySnapshot && !this.publication?.recoverableSnapshot) {
                this.pendingOps.push(...state.pendingOps)
                this.pendingSnapshotScope = undefined
                await this.persistPending()
                await this.persist()
            }
            // a persisted replica is already bootstrapped (it has a cursor +
            // base); pull resumes from opCursor.
            this.bootstrapped = true
            return
        }
        // First open: bootstrap = snapshot + replay, done lazily in the first
        // reconcile. Do NOT persist this empty placeholder: an interrupted
        // open would leave an empty replica that the next open treats as
        // already-bootstrapped, showing a blank page.
        this.baseDoc = RmDocument.empty(this.opts.authorUuid)
        this.baseRevision = ''
        this.overlay = { shapes: [] }
        this.opCursor = 0
    }

    private confirmedEraseCheckpoint(authority: string): boolean {
        return this.observedSnapshotSeq === this.lastSnapshotSeq ||
            (!!this.opts.guardedSaves && this.checkpointRelayAuthority === authority)
    }

    private checkpointEntries(nativeBytes?: Uint8Array) {
        const base = nativeBytes ?? this.baseDoc.serialize()
        const state: PersistedState = {
            baseRevision: this.baseRevision,
            overlay: this.overlay,
            opCursor: this.opCursor,
            lastSnapshotSeq: this.lastSnapshotSeq,
            ...(!this.opts.guardedSaves && this.observedSnapshotSeq !== undefined
                ? { observedSnapshotSeq: this.observedSnapshotSeq } : {}),
            ...(this.inkEraseEvidence ? { inkEraseEvidence: this.inkEraseEvidence } : {}),
            ...(this.tracksRelayAuthority && { relayAuthority: this.checkpointRelayAuthority }),
            ...(!this.opts.guardedSaves && this.cachedImageAuthority
                ? { imageAuthority: this.cachedImageAuthority } : {}),
        }
        const stateBytes = new TextEncoder().encode(JSON.stringify(state))
        return [[this.key('base'), base], [this.key('state'), stateBytes]] as const
    }

    /** All guarded cache writes share one exact-predecessor rule. A tab
     * that lost the race cannot clear its immutable journal or overwrite the
     * winning replica. Reopen from the winner rather than guessing lineage. */
    private async commitGuardedCheckpoint(
        checkpoint: ReturnType<OfflineSession['checkpointEntries']>,
        mayWrite: () => boolean,
        queue?: { key: string; bytes: Uint8Array | null },
    ): Promise<boolean> {
        if (!this.storage.commitSave) throw new Error('Atomic save storage unavailable')
        const expected = this.diskCheckpoint
        if (![this.lastSnapshotSeq, this.opCursor].every(value => Number.isSafeInteger(value) && value >= 0)) {
            throw new Error('Cannot replace incomplete checkpoint')
        }
        if ((expected[0] === null) !== (expected[1] === null)) {
            throw new CheckpointCacheConflict('Cannot replace incomplete checkpoint')
        }
        if (expected[1]) {
            const previous = JSON.parse(new TextDecoder().decode(expected[1])) as PersistedState
            const oldSnapshot = previous.lastSnapshotSeq ?? 0
            const oldCursor = previous.opCursor ?? 0
            const changedAuthority = this.tracksRelayAuthority && !!this.checkpointRelayAuthority &&
                previous.relayAuthority !== this.checkpointRelayAuthority
            const sameFrontier = this.lastSnapshotSeq === oldSnapshot && this.opCursor === oldCursor
            let sameState = !sameFrontier || sameBytes(checkpoint[1][1], expected[1])
            if (!sameState && queue && !this.opts.guardedSaves && this.publication) {
                // Confirming a retained request may verify the ordinary view's
                // existing snapshot and make an empty tombstone map explicit.
                const current = JSON.parse(new TextDecoder().decode(checkpoint[1][1])) as PersistedState
                const content = (state: PersistedState) => JSON.stringify({
                    ...state, observedSnapshotSeq: undefined,
                    overlay: { ...state.overlay, tombstones: state.overlay.tombstones ?? {} },
                })
                sameState = content(previous) === content(current)
            }
            if (![oldSnapshot, oldCursor].every(value => Number.isSafeInteger(value) && value >= 0) ||
                (!changedAuthority && (this.lastSnapshotSeq < oldSnapshot || this.opCursor < oldCursor ||
                    (sameFrontier && (!sameBytes(checkpoint[0][1], expected[0]) || !sameState))))) {
                throw new CheckpointCacheConflict('Cannot replace checkpoint: relay frontier changed')
            }
        }
        const result = await this.storage.commitSave({ expected, checkpoint, ...(queue ? { queue } : {}), mayWrite })
        if (result === 'conflict') throw new CheckpointCacheConflict('Another tab saved a newer checkpoint. Reopen this page to retry.')
        if (result === 'inactive') return false
        this.diskCheckpoint = [checkpoint[0][1], checkpoint[1][1]]
        return true
    }

    private async persist(gen = this.generation, nativeBytes?: Uint8Array): Promise<void> {
        // one maintainer per page across tabs (the cache primary); a second
        // writer would interleave a base from one tab with a cursor from
        // another. Pending ops live under per-author keys (persistPending).
        const active = () => gen === this.generation && (!this.disposed || this.drainingWrites) && this.cachePrimary
        if (this.disposed || !active()) return
        this.checkpointDirty = true
        const checkpoint = this.checkpointEntries(nativeBytes)
        const guarded = this.opts.guardedSaves || !!this.publication
        const write = guarded
            ? this.commitGuardedCheckpoint(checkpoint, active).then(() => {})
            : this.storage.setPair(...checkpoint, active)
        this.checkpointWrites.add(write)
        try {
            await write
            if (active()) {
                if (!guarded) this.diskCheckpoint = [checkpoint[0][1], checkpoint[1][1]]
                this.checkpointDirty = false
            }
        } finally {
            this.checkpointWrites.delete(write)
        }
    }

    /** Keep queue mutations ordered while a transfer waits for storage commit. */
    private writePending<T>(fn: () => Promise<T>): Promise<T> {
        if (this.journal && this.disposed) return Promise.reject(Error('Page closed'))
        const write = this.pendingWrites.then(fn)
        this.pendingWrites = write.then(() => {}, () => {})
        return write
    }

    /** Durably record this session's own unflushed ops (every session,
     *  primary or not — the key is per-author, so there is no contention).
     *  An empty queue DELETES the key: orphan scans and the replica sweep
     *  then see a clean page. */
    private async persistPending(ops = this.pendingOps): Promise<void> {
        if (ops.length === 0) {
            await this.storage.delete(this.pendingKey())
            return
        }
        await this.writePendingRecord(ops, this.pendingRelayAuthority, this.pendingSnapshotScope)
    }

    private async writePendingRecord(ops: LocalOp[], authority: string | null | undefined, snapshotScope?: string): Promise<void> {
        const bytes = encodePending(ops, this.publication, authority, snapshotScope, this.ordinarySnapshot)
        if (isScopedPublication(this.publication) || this.ordinarySnapshot) {
            if (!this.storage.setStrict) throw new Error('Verified local save storage is required')
            await this.storage.setStrict(this.pendingKey(), bytes)
        } else await this.storage.set(this.pendingKey(), bytes)
    }

    private async movePending(bytes: Uint8Array, from: string, to: string, active: () => boolean): Promise<boolean> {
        if (!this.storage.setPairStrict) throw new Error('Verified local save storage is required')
        let moved = false
        await this.storage.setPairStrict([to, bytes], [from, null], () => moved = active())
        return moved
    }

    /**
     * Fold closed tabs' queues into this author's queue under each orphan
     * author's lock. LocalOps can replay under any author (ids are minted at
     * apply time), so transfer the bytes before exposing the ops to reconcile.
     */
    private async adoptOrphanPending(): Promise<void> {
        const transfer = this.storage.setAndDelete?.bind(this.storage)
        if (!this.cachePrimary || !this.opts.adoptOrphanAuthor || !transfer) return
        this.deferredOrphan = false
        const prefix = this.key('pending/')
        const keys = new Set(await this.storage.keys(prefix))
        for (const key of keys) {
            if (this.disposed) return
            const path = key.slice(prefix.length)
            const sealed = path.startsWith('v2/')
            const author = sealed ? path.slice('v2/'.length) : path
            if (author === this.opts.authorUuid || (!sealed && keys.has(prefix + 'v2/' + author))) continue
            await this.opts.adoptOrphanAuthor(author, async () => {
                // Moving the sealed request would remove the only guard on
                // that tab's unattributed rollback queue.
                if (sealed && await this.storage.get(prefix + author)) return
                const raw = await this.storage.get(key)
                if (!raw) return
                if (sealed && sameBytes(raw, LEGACY_DRAFT_FENCE)) {
                    const stateRaw = await this.storage.get(this.key('state'))
                    let state: PersistedState | undefined
                    try { if (stateRaw) state = JSON.parse(new TextDecoder().decode(stateRaw)) }
                    catch { return } // The older checkpoint may still contain its queue.
                    if (!state?.pendingOps?.length) await this.storage.delete(key)
                    return
                }
                let saved: ReturnType<typeof decodePending>
                try { saved = decodePending(raw) } catch { return } // keep unreadable bytes
                if (saved.ordinarySnapshot || (sealed && !saved.publication?.recoverableSnapshot)) return
                const { ops, publication, authority, snapshotScope } = saved
                while (this.localEdit) await this.localEdit.catch(() => {})
                await this.writePending(async () => {
                    if (this.disposed || this.deferredOwnPending || this.ordinarySnapshot || this.publication?.recoverableSnapshot) return
                    if (ops.length === 0) {
                        await this.storage.delete(key)
                        return
                    }
                    // An immutable prefix cannot be inserted behind other edits.
                    // Keep the original authority even when this tab uses ordinary saves.
                    if (snapshotScope && snapshotScope !== this.opts.snapshotRecoveryScope?.()) return
                    if (publication?.scopedText && publication.scopedText.owner !== this.currentScopedTextOwner()) return
                    if (publication?.recoverableSnapshot && !this.canAccessRecoverableSnapshot(publication)) return
                    if (this.pendingOps.length && (publication || authority !== this.pendingRelayAuthority ||
                        snapshotScope !== this.pendingSnapshotScope)) {
                        this.deferredOrphan = true
                        return
                    }
                    const combined = [...this.pendingOps, ...ops]
                    const adopted = publication ?? this.publication
                    const combinedAuthority = this.pendingOps.length ? this.pendingRelayAuthority : authority
                    if (publication?.recoverableSnapshot) {
                        if (!this.storage.setPairStrict || !await this.movePending(raw, key, this.sealedPendingKey(),
                            () => this.canAccessRecoverableSnapshot(publication))) return
                        this.sealedPending = true
                    } else {
                        if (sealed) return
                        await transfer(this.pendingKey(), encodePending(combined, adopted, combinedAuthority, snapshotScope), key)
                    }
                    this.pendingRelayAuthority = combinedAuthority
                    this.pendingSnapshotScope = snapshotScope
                    this.pendingOps = combined
                    this.publication = adopted
                    this.pendingVersion++
                })
            })
        }
    }

    /** A queued cross-tab lock grant promotes this session to cache primary
     *  (the previous primary's tab closed): start maintaining the shared
     *  cache and sweep up any queues that tab orphaned. */
    async promoteToCachePrimary(): Promise<void> {
        if (this.cachePrimary || this.disposed) return
        this.cachePrimary = true
        await this.adoptOrphanPending()
        // The receipt fold owns the exact request's checkpoint. A promotion
        // must not try to write this tab's earlier cache first.
        if (!this.publication?.recoverableSnapshot) await this.persist()
        void this.reconcile()
    }

    dispose(): void {
        this.disposed = true
        this.unsubscribe?.()
        if (this.retryTimer) clearInterval(this.retryTimer)
        if (this.quickRetryTimer) clearTimeout(this.quickRetryTimer)
        if (this.localPublishTimer) clearTimeout(this.localPublishTimer)
    }

    /** Stop reconciliation while allowing already-started local writes to commit. */
    async disposeAndDrainLocalWrites(): Promise<void> {
        this.drainingWrites = true
        this.dispose()
        await Promise.allSettled([this.pendingWrites, ...this.checkpointWrites])
        this.drainingWrites = false
    }

    /**
     * Derived view = base + pending ops. Rebuilding it is expensive
     * (reserialize + reparse + clone + replay), so it's memoized on a key
     * that changes only when state does: baseRevision + two mutation
     * counters bumped at the sites that touch pendingOps / overlay.
     * Returned objects are read-only views — callers must not mutate them.
     */
    private pendingVersion = 0
    private overlayVersion = 0
    private viewCache: { key: string; doc: RmDocument; overlay: OverlayDocument; mintedText?: Map<string, CrdtId> } | null = null
    /** Working copy for the pending slow path: base+overlay identity it was
     *  built from, plus the exact pending ops already applied to it. */
    private viewIncr: {
        doc: RmDocument
        overlay: OverlayDocument
        base: RmDocument
        overlayVersion: number
        applied: LocalOp[]
        mintedText: Map<string, CrdtId>
        imageMoves: Map<ImageMoveOp, ItemRef> | undefined
    } | null = null

    /** Cheap change-detection key: any content-affecting mutation moves it.
     *  Callers may cache view-derived computations against it. */
    get viewKey(): string {
        const held = this.holdsOrdinarySnapshot() || this.holdsRecoverableSnapshot()
        return `${this.baseRevision}|${this.pendingVersion}|${this.overlayVersion}${held ? '|held' : ''}`
    }

    private buildView(): { doc: RmDocument; overlay: OverlayDocument; mintedText?: Map<string, CrdtId> } {
        try {
            return this.buildPendingView()
        } catch (error) {
            if (!(error instanceof NativeTextReferenceConflict || error instanceof RootTextWireConflict)) throw error
            // Pending replay can fail after changing its private working copy.
            // Never paint that partial result or remove the durable queue.
            this.viewIncr = null
            this.viewCache = {
                key: this.viewKey, doc: this.baseDoc, overlay: structuredClone(this.overlay),
            }
            return this.viewCache
        }
    }

    private buildPendingView(): { doc: RmDocument; overlay: OverlayDocument; mintedText?: Map<string, CrdtId> } {
        // Later ordinary edits must never target a provisional layer that
        // could get a different native ID when the relay rejects/rebases it.
        const pending = this.holdsOrdinarySnapshot() || this.holdsRecoverableSnapshot() ||
            (this.publication?.scopedText && this.publication.scopedText.owner !== this.currentScopedTextOwner()) ? []
            : this.publication?.scopedLayers ? this.pendingOps.slice(this.publication.count)
            : this.confirmedPrefix
            ? this.pendingOps.slice(this.confirmedPrefix).map(op => this.publication?.textRefs
                ? acceptedTextEdit(op, this.publication.textRefs) : op)
            : this.pendingOps
        this.verifyScopedTextAnchors(pending)
        const key = this.viewKey
        if (this.viewCache && this.viewCache.key === key) return this.viewCache
        // Fast path: with no pending local ops, the view IS the base — return
        // it directly instead of serialize()+parse(), which dominates first
        // render on a heavy page. Callers must treat the view as read-only;
        // freeze base (and its block list) so an accidental mutation throws
        // at the source instead of corrupting state that persists to
        // IndexedDB and pushes as ops. Shallow only: blocks hold typed arrays
        // which can't be frozen, but freezing the block array stops the main
        // add/remove/replace vector. Safe because base is only ever read or
        // replaced wholesale, never mutated in place.
        if (pending.length === 0) {
            if (!Object.isFrozen(this.baseDoc)) {
                Object.freeze(this.baseDoc.blocks)
                Object.freeze(this.baseDoc)
            }
            this.viewCache = { key, doc: this.baseDoc, overlay: structuredClone(this.overlay) }
            return this.viewCache
        }
        // Incremental slow path: pending ops only append between builds (a
        // push that drops a prefix also replaces baseDoc, caught by the
        // reference check above), and ops apply sequentially, so
        // apply(prefix) then apply(tail) == apply(all). Reuse the working
        // copy and apply only the tail; any mismatch falls back to a full
        // rebuild below.
        const incr = this.viewIncr
        if (
            incr &&
            incr.base === this.baseDoc &&
            incr.overlayVersion === this.overlayVersion &&
            incr.applied.length <= pending.length &&
            incr.applied.every((op, i) => op === pending[i])
        ) {
            const { imageMoves } = applyOps(incr.doc, incr.overlay, pending.slice(incr.applied.length), this.opts, incr.mintedText)
            if (imageMoves) {
                incr.imageMoves ??= new Map()
                for (const [op, ref] of imageMoves) incr.imageMoves.set(op, ref)
            }
            incr.applied = [...pending]
            this.viewCache = { key, doc: incr.doc, overlay: incr.overlay, mintedText: incr.mintedText }
            return this.viewCache
        }
        const doc = RmDocument.parse(this.baseDoc.serialize())
        const overlay = structuredClone(this.overlay)
        const mintedText = new Map<string, CrdtId>()
        const { imageMoves } = applyOps(doc, overlay, pending, this.opts, mintedText)
        this.viewIncr = {
            doc,
            overlay,
            base: this.baseDoc,
            overlayVersion: this.overlayVersion,
            applied: [...pending],
            mintedText,
            imageMoves,
        }
        this.viewCache = { key, doc, overlay, mintedText }
        return this.viewCache
    }

    /** Local view = base with pending ops applied. */
    get document(): RmDocument {
        return this.buildView().doc
    }

    /** The exact replacement minted for this pending gesture in the current view. */
    imageMoveTarget(op: ImageMoveOp): ItemRef | undefined {
        const { doc } = this.buildView()
        if (this.viewIncr?.doc === doc) return this.viewIncr.imageMoves?.get(op)
        return this.committedMoves?.get(op)
    }

    get currentOverlay(): OverlayDocument {
        return this.buildView().overlay
    }

    get pendingCount(): number {
        return this.pendingOps.length + this.imageIntents.size + Number(!!this.imagePublication)
    }

    /** Incarnation of the checkpoint currently supplying this editor view. */
    get relayViewAuthority(): string | null {
        return this.tracksRelayAuthority ? this.checkpointRelayAuthority : this.snapshotAuthority
    }

    get imagePlacementAuthority(): string | null {
        const prefix = this.imagePrefix()
        return prefix && this.cachedImageAuthority?.scope === prefix ? this.cachedImageAuthority.authority : null
    }

    private currentScopedTextOwner(): string | null {
        return !this.disposed && this.scopedTextOwner === this.opts.snapshotRecoveryScope?.()
            ? this.scopedTextOwner : null
    }

    private verifyScopedTextAnchors(ops: LocalOp[]): void {
        if (this.scopedTextOwner && ops.some(op => op.type === 'edit-root-text' && !op.textIntentId && hasNativeTextAnchors(op))) {
            throw new NativeTextReferenceConflict('An older native text draft has no verified character references')
        }
    }

    get hasScopedTextOutbox(): boolean {
        return !!this.currentScopedTextOwner() && this.pendingLocallyCommitted && this.pendingOps.some(op =>
            op.type === 'edit-root-text' && (op.expectedTextBasis !== undefined || hasNativeTextAnchors(op)))
    }

    /** Return this author's committed queue without retrying or clearing it. */
    async readGuardedOutbox(): Promise<Uint8Array | null> {
        if (this.ordinarySnapshot) {
            const attempt = this.ordinarySnapshot
            const bytes = this.canReadOrdinarySnapshot(attempt) ? await this.storage.get(this.pendingKey()) : null
            return this.ordinarySnapshot === attempt && this.canReadOrdinarySnapshot(attempt) ? bytes : null
        }
        const publication = this.publication
        if (publication?.recoverableSnapshot) {
            const bytes = this.canAccessRecoverableSnapshot(publication) ? await this.storage.get(this.pendingKey()) : null
            return this.publication === publication && this.canAccessRecoverableSnapshot(publication) ? bytes : null
        }
        if ((this.opts.guardedSaves || this.hasScopedLayerOutbox) && !this.disposed) return this.storage.get(this.pendingKey())
        if (this.publication?.scopedText && !this.hasScopedTypedOutbox) return null
        if (!this.hasScopedTextOutbox && !this.hasScopedTypedOutbox) return null
        const owner = this.currentScopedTextOwner()
        const bytes = await this.storage.get(this.pendingKey())
        return owner && this.currentScopedTextOwner() === owner ? bytes : null
    }

    get hasScopedLayerOutbox(): boolean { return this.publication?.scopedLayers === true }
    get hasOrdinarySnapshotOutbox(): boolean {
        return this.ordinarySnapshot ? this.canReadOrdinarySnapshot(this.ordinarySnapshot)
            : !!this.publication && this.canAccessRecoverableSnapshot(this.publication)
    }

    private canAccessRecoverableSnapshot(publication: BrowserPublication): boolean {
        return !this.disposed && !!publication.recoverableSnapshot &&
            publication.recoverableSnapshot.scope === this.opts.ordinarySnapshotScope?.()
    }

    private holdsRecoverableSnapshot(): boolean {
        const publication = this.publication
        return !!publication?.recoverableSnapshot &&
            (publication !== this.liveRecoverableSnapshot || !this.canAccessRecoverableSnapshot(publication))
    }

    private canReadOrdinarySnapshot(draft: OrdinarySnapshotDraft): boolean {
        return !this.disposed && (this.opts.ordinarySnapshotScope
            ? draft.scope !== undefined && draft.scope === this.opts.ordinarySnapshotScope()
            : draft.scope === undefined)
    }

    private holdsOrdinarySnapshot(): boolean {
        return !!this.ordinarySnapshot && (this.ordinarySnapshot !== this.sendingOrdinarySnapshot ||
            !this.canReadOrdinarySnapshot(this.ordinarySnapshot))
    }
    get hasScopedTypedOutbox(): boolean {
        return !!this.publication?.scopedText && this.pendingLocallyCommitted &&
            this.publication.scopedText.owner === this.currentScopedTextOwner()
    }

    private snapshotDraftPrefix(): string | null {
        const owner = this.opts.snapshotRecoveryScope?.()
        return owner && !this.disposed ? `snapshot-draft-v1/${owner}/${this.docId}/${this.pageId}/` : null
    }

    async localSnapshotDraftIds(): Promise<string[]> {
        return (await this.localSnapshotDrafts()).map(({ id }) => id)
    }

    async localSnapshotDrafts(): Promise<{ id: string; queued: boolean }[]> {
        const prefix = this.snapshotDraftPrefix()
        const keys = prefix ? await this.storage.keys(prefix) : []
        const ordinary = await this.ordinarySnapshotDrafts()
        return [...(prefix && this.snapshotDraftPrefix() === prefix
            ? keys.map(key => key.slice(prefix.length)).filter(id => SNAPSHOT_DRAFT_RE.test(id))
                .map(id => ({ id, queued: false })) : []),
            ...ordinary.map(({ id }) => ({ id, queued: true }))]
    }

    async readLocalSnapshotDraft(id: string): Promise<Uint8Array | null> {
        if (!SNAPSHOT_DRAFT_RE.test(id)) return null
        const prefix = this.snapshotDraftPrefix()
        if (prefix) {
            const bytes = await this.storage.get(prefix + id)
            if (this.snapshotDraftPrefix() === prefix && bytes) return bytes
        }
        const entry = (await this.ordinarySnapshotDrafts()).find(draft => draft.id === id)
        if (!entry || this.disposed || entry.scope !== this.opts.ordinarySnapshotScope?.()) return null
        const bytes = decodePublicationBytes(entry.payload)
        return entry.batch ? decodeSnapshotBatch(bytes).snapshot : bytes
    }

    async readLocalSnapshotDraftQueue(id: string): Promise<Uint8Array | null> {
        if (!SNAPSHOT_DRAFT_RE.test(id)) return null
        const entry = (await this.ordinarySnapshotDrafts()).find(draft => draft.id === id)
        return entry && !this.disposed && entry.scope === this.opts.ordinarySnapshotScope?.() ? entry.raw : null
    }

    private async ordinarySnapshotDrafts(): Promise<{
        id: string; scope: string; payload: string; batch: boolean; raw: Uint8Array
    }[]> {
        const scope = this.opts.ordinarySnapshotScope?.()
        if (this.disposed || !scope) return []
        const drafts: Awaited<ReturnType<OfflineSession['ordinarySnapshotDrafts']>> = []
        for (const key of await this.storage.keys(this.key('pending/'))) {
            const raw = await this.storage.get(key)
            if (!raw) continue
            let saved: ReturnType<typeof decodePending>
            try { saved = decodePending(raw) } catch { continue }
            const { ordinarySnapshot: draft, publication } = saved
            if (draft?.scope === scope) drafts.push({ id: draft.id, scope, payload: draft.payload, batch: false, raw })
            if (publication?.recoverableSnapshot?.scope === scope) {
                drafts.push({ id: publication.id, scope, payload: publication.payload, batch: true, raw })
            }
        }
        return !this.disposed && this.opts.ordinarySnapshotScope?.() === scope ? drafts : []
    }

    private snapshotScopeAfter(previousCount: number, next: LocalOp[]): string | undefined {
        const scope = this.opts.snapshotRecoveryScope?.() ?? undefined
        const prefix = isScopedPublication(this.publication) ? this.publication!.count : 0
        return scope && !this.opts.guardedSaves && (!this.publication || prefix > 0) &&
            (previousCount === prefix || this.pendingSnapshotScope === scope) &&
            next.every(op => SNAPSHOT_DRAFT_OPS.has(op.type))
            ? scope : undefined
    }

    // A photo and its placement commit together. Keep the bytes out of
    // the ordinary operation queue, including when storage is full.
    insertJournalImage(op: Extract<LocalOp, { type: 'insert-image' }>, bytes: Uint8Array) {
        return this.writePending(async () => {
            if (!this.journal || this.pendingOps.length) throw Error('Save pending edits before adding a photo')
            await this.commitJournal([op], bytes)
        })
    }

    private async commitJournal(ops: LocalOp[], photo?: Uint8Array) {
        const view = await this.journal!.commit(this.baseRevision, ops, photo)
        this.baseRevision = view.revision
        this.baseDoc = view.doc
        this.overlay = view.overlay
        this.committedMoves = view.imageMoves
        this.pendingOps = []
        this.pendingVersion++
        this.viewIncr = null
    }

    /** Reconcile must not publish the in-memory queue until its local write
     *  commits. A failed write leaves the edits for an explicit save retry or
     *  a later apply, both of which persist the entire queue. */
    private async commitPendingEdits(): Promise<void> {
        this.assertOrdinarySnapshotWritable()
        this.pendingLocallyCommitted = false
        if (this.journal) {
            if (this.pendingOps.length) await this.commitJournal(this.pendingOps)
        } else await this.persistPending()
        this.pendingLocallyCommitted = true
    }

    /** Retry saving a staged queue without reapplying its edits. */
    async savePending(): Promise<void> {
        await this.writePending(() => this.commitPendingEdits())
        if (!this.disposed && this.pendingOps.length > 0) {
            this.status({ state: 'pending', ops: this.pendingOps.length })
            void this.reconcile()
        }
    }

    private localPublishTimer: ReturnType<typeof setTimeout> | undefined

    // The controller may hold a captured edit while flushing ink. Keep that
    // edit addressable if a dependency is acknowledged before it gets queued.
    private capturedRootText = new Map<string, RootTextEdit>()
    private capturedRootTextAuthority = new Map<string, string | null>()
    private capturedExactTextBasis = new Map<string, ScopedExactCheckpoint>()

    /** Capture before any controller awaits: numeric slots belong to the current edited view. */
    captureRootTextEdit(edit: RootTextEdit, basis?: RootTextEdit): RootTextEdit {
        const scoped = this.currentScopedTextOwner()
        const recoverable = this.ordinarySnapshotOffered && !!this.opts.ordinarySnapshotScope?.()
        if (edit.textIntentId) return edit
        // An exact layer can enter the journal while this text command waits
        // for the editor or storage. Capture even before the pilot is ready to send.
        if (!this.opts.guardedSaves && !scoped && !recoverable && !basis?.textIntentId && !this.publication?.scopedLayers &&
            !this.opts.scopedExactSaveScope?.()) return edit
        const intent = newPublicationId()
        let captured: RootTextEdit
        if (basis?.textIntentId) {
            const held = this.capturedRootText.get(basis.textIntentId)
            if (!held) throw new NativeTextReferenceConflict('Rendered native text basis is unavailable')
            const inherited = this.scopedTextOwner || recoverable ? held.expectedTextBasis : undefined
            if (inherited !== undefined && edit.expectedTextBasis !== undefined && edit.expectedTextBasis !== inherited) {
                throw new NativeTextReferenceConflict('Rendered native text basis changed while the edit was open')
            }
            const references = new Map(basis.deleteKeys?.map((key, i) => [key, held.deleteKeys![i]!]))
            captured = {
                ...mapRootTextReferences(edit, key => {
                    const ref = references.get(key)
                    if (ref === undefined) throw new NativeTextReferenceConflict('Rendered native character is unavailable')
                    return ref
                }),
                textIntentId: intent,
                ...(inherited !== undefined && { expectedTextBasis: inherited }),
            }
        } else {
            const view = this.buildView()
            captured = captureTextReferences(view.doc, edit, intent, view.mintedText ?? new Map(),
                scoped ? this.baseDoc : undefined)
            if (recoverable && hasNativeTextAnchors(edit) && captured.expectedTextBasis === undefined) {
                captured.expectedTextBasis = nativeTextPlanBasis(view.doc)
            }
        }
        this.capturedRootText.set(captured.textIntentId!, captured)
        const exactBasis = basis?.textIntentId ? this.capturedExactTextBasis.get(basis.textIntentId) : this.eligibleTypedCheckpoint()
        if (exactBasis) this.capturedExactTextBasis.set(intent, exactBasis)
        if (this.tracksRelayAuthority) this.capturedRootTextAuthority.set(captured.textIntentId!, basis?.textIntentId
            ? this.capturedRootTextAuthority.get(basis.textIntentId) ?? null
            : this.checkpointRelayAuthority)
        return captured
    }

    captureRootTextBasis(keys: string[]): RootTextEdit {
        const source: RootTextEdit = { type: 'edit-root-text', deleteKeys: keys }
        const captured = this.captureRootTextEdit(source)
        return captured.textIntentId ? { ...source, textIntentId: captured.textIntentId } : source
    }

    /** Build dependent text, paragraph and mark writes on an isolated page.
     * The first write fences the entire semantic basis during later replay,
     * including a remote head that arrives while the journal is being saved. */
    planRootText(
        compose: (doc: RmDocument, add: (edit: RootTextEdit, basis?: RootTextEdit) => void) => void,
        authorityBasis?: RootTextEdit,
    ): RootTextEdit[] {
        if (!this.opts.guardedSaves) throw new Error('Guarded native text planning is unavailable')
        const view = this.buildView()
        const doc = RmDocument.parse(view.doc.serialize())
        const minted = new Map(view.mintedText)
        const overlay = { shapes: [] }
        const plan: RootTextEdit[] = []
        const expectedTextBasis = nativeTextPlanBasis(doc)
        try {
            compose(doc, (edit, basis) => {
                const fenced = !plan.length
                    ? { ...edit, expectedTextBasis } : edit
                const captured = basis ? this.captureRootTextEdit(fenced, basis)
                    : captureTextReferences(doc, fenced, newPublicationId(), minted)
                this.capturedRootText.set(captured.textIntentId!, captured)
                if (this.tracksRelayAuthority && !basis) this.capturedRootTextAuthority.set(captured.textIntentId!,
                    authorityBasis?.textIntentId
                        ? this.capturedRootTextAuthority.get(authorityBasis.textIntentId) ?? null
                        : this.checkpointRelayAuthority)
                plan.push(captured)
                applyOps(doc, overlay, [captured], this.opts, minted)
            })
            return plan
        } catch (error) {
            for (const edit of plan) this.releaseCapturedRootText(edit)
            throw error
        }
    }

    releaseCapturedRootText(edit: RootTextEdit): void {
        if (edit.textIntentId) {
            this.capturedRootText.delete(edit.textIntentId)
            this.capturedRootTextAuthority.delete(edit.textIntentId)
            this.capturedExactTextBasis.delete(edit.textIntentId)
        }
    }

    private validateLocalOp(op: LocalOp): void {
        if (this.journal && op.type === 'insert-image') throw Error('An image requires its file')
        if (op.type === 'edit-root-text' && op.create && !this.baseDoc.rootTextBlock) {
            assertNoOpaqueRootText(this.baseDoc)
        }
    }

    private assertOrdinarySnapshotWritable(): void {
        if (this.deferredOwnPending || this.holdsOrdinarySnapshot() || this.holdsRecoverableSnapshot()) {
            throw this.heldForRelayAuthority()
        }
    }

    /** Apply local edits: instant and durable, tablet not required. */
    async apply(ops: LocalOp[], beforeEnqueue?: () => void, publishDelayMs = 0): Promise<void> {
        // Capture the basis the caller edited, not whichever process answers
        // a later publication or whatever a peer has since pulled.
        const captured = ops.map(op => op.type === 'edit-root-text' ? this.captureRootTextEdit(op) : op)
        const authorities = new Set(captured.map(op => op.type === 'edit-root-text' && op.textIntentId
            ? this.capturedRootTextAuthority.get(op.textIntentId) ?? null : this.checkpointRelayAuthority))
        const authority = authorities.size === 1 ? authorities.values().next().value! : null
        try {
            await this.writePending(async () => {
                this.assertOrdinarySnapshotWritable()
                for (const op of captured) this.validateLocalOp(op)
                beforeEnqueue?.()
                if (this.canStageExactLayer && captured.length && captured.every(op => op.type === 'create-layer')) {
                    const proof = this.currentExactCheckpoint()!
                    this.publication = this.scopedLayerPublication(captured, proof)
                    this.pendingOps = captured
                    this.pendingVersion++
                    await this.commitPendingEdits()
                    return
                }
                let pendingAuthority = this.pendingRelayAuthority
                if (this.tracksRelayAuthority) {
                    if (!this.pendingOps.length) pendingAuthority = authority
                    else if (pendingAuthority !== authority) pendingAuthority = null
                }
                const next = captured.map(op => op.type === 'edit-root-text' && op.textIntentId
                    ? this.capturedRootText.get(op.textIntentId) ?? op : op)
                const snapshotScope = this.snapshotScopeAfter(this.pendingOps.length, next)
                const only = next.length === 1 ? next[0] : undefined
                if (only?.type === 'edit-root-text' && only.textIntentId) {
                    const typed = this.scopedTypedPublication(only, this.capturedExactTextBasis.get(only.textIntentId))
                    if (typed) {
                        this.publication = typed
                        this.pendingSnapshotScope = snapshotScope
                        this.pendingOps = next
                        this.pendingVersion++
                        await this.commitPendingEdits()
                        return
                    }
                }
                // Guard the first use of each original basis in an ordinary batch.
                // Subsequent commands on the same basis see that batch's own edits.
                const fenced = new Set<ScopedExactCheckpoint>()
                for (const [index, op] of next.entries()) {
                    if (op.type !== 'edit-root-text' || !op.textIntentId) continue
                    const basis = this.capturedExactTextBasis.get(op.textIntentId)
                    if (!basis || fenced.has(basis) || !isSingleTypedAction(op, basis.document)) continue
                    fenced.add(basis)
                    next[index] = { ...op, expectedTextBasis: nativeTextPlanBasis(basis.document) }
                }
                if (!this.journal && next.some(op => op.type === 'edit-root-text' && op.expectedTextBasis !== undefined)) {
                    // A failed write must not leave a partially enqueued rich
                    // plan in memory for the next commit to enqueue again.
                    const pending = [...this.pendingOps, ...next]
                    await this.writePendingRecord(pending, pendingAuthority, snapshotScope)
                    this.pendingRelayAuthority = pendingAuthority
                    this.pendingSnapshotScope = snapshotScope
                    this.pendingOps = pending
                    this.pendingLocallyCommitted = true
                    this.pendingVersion++
                } else {
                    this.pendingRelayAuthority = pendingAuthority
                    this.pendingSnapshotScope = snapshotScope
                    this.pendingOps.push(...next)
                    this.pendingVersion++
                    await this.commitPendingEdits()
                }
            })
        } finally {
            for (const op of captured) if (op.type === 'edit-root-text') this.releaseCapturedRootText(op)
        }
        if (this.disposed || this.journal) return
        this.status({ state: 'pending', ops: this.pendingOps.length })
        if (this.localPublishTimer) clearTimeout(this.localPublishTimer)
        if (publishDelayMs > 0) {
            this.localPublishTimer = setTimeout(() => {
                this.localPublishTimer = undefined
                void this.reconcile()
            }, publishDelayMs)
        } else {
            this.localPublishTimer = undefined
            void this.reconcile()
        }
    }

    private status(s: SyncStatus): void {
        this.opts.onStatus?.(s)
    }

    /** Emit a redacted failure report (no note content). Best-effort: a
     *  throwing handler must never break reconcile. */
    private reportFailure(
        kind: FailureReport['kind'],
        tag: string,
        message: string,
        context?: FailureReport['context'],
    ): void {
        if (!this.opts.onFailure) return
        try {
            this.opts.onFailure({
                kind,
                tag,
                message: message.slice(0, 500),
                doc: this.docId,
                page: this.pageId,
                ...(context ? { context } : {}),
                occurredAt: Date.now(),
            })
        } catch {
            // a broken telemetry sink must not affect sync
        }
    }

    private async onRemote(event: PageEvent): Promise<void> {
        if (event.doc !== this.docId || event.page !== this.pageId) return
        if (event.type === 'page.changed' && event.originClientId === this.opts.clientId) return
        // revisions are op markers, not rm hashes — always pull (cheap,
        // idempotent; opsSince(cursor) returns nothing when we're current).
        await this.reconcile()
    }

    private inflightAt = 0
    private generation = 0

    /** Plan against a stable local view, then commit the entire journal once.
     * Each staged op is visible to the next planning step. A failed write
     * rolls back this edit only. In-flight relay replies wait to change the
     * view, but the local edit never waits for the relay. */
    async applyStableLocalBatch<T>(plan: (stage: (op: LocalOp) => void) => T,
        nativeText?: { renderedBasis: string; exactBasis?: object }): Promise<T> {
        // Reserve the same queue slot as apply() before another edit or close.
        const work = this.writePending(async () => {
            this.assertOrdinarySnapshotWritable()
            const start = this.pendingOps.length
            const wasCommitted = this.pendingLocallyCommitted
            const previousSnapshotScope = this.pendingSnapshotScope
            const previousPublication = this.publication
            const exactBasis = nativeText?.exactBasis
            const mayStageTyped = !!exactBasis && this.exactTypedSaveBasis === exactBasis
            try {
                const result = plan((op) => {
                    this.validateLocalOp(op)
                    if (op.type === 'edit-root-text' && !op.textIntentId &&
                        (this.currentScopedTextOwner() || this.publication?.scopedLayers ||
                            (this.ordinarySnapshotOffered && this.opts.ordinarySnapshotScope?.()))) {
                        op = this.captureRootTextEdit(op)
                        this.releaseCapturedRootText(op)
                    }
                    this.pendingOps.push(op)
                    this.pendingVersion++
                })
                const changed = this.pendingOps.length !== start
                if (changed) {
                    const staged = this.pendingOps.slice(start)
                    this.pendingSnapshotScope = this.snapshotScopeAfter(start, staged)
                    const only = staged.length === 1 ? staged[0] : undefined
                    const exact = mayStageTyped && only?.type === 'edit-root-text'
                        ? this.scopedTypedPublication(only, exactBasis, this.currentExactCheckpoint()) : undefined
                    if (exact) this.publication = exact
                    else if (nativeText) {
                        // A later ordinary pull must not reinterpret the rendered
                        // character identities at the start of this local plan.
                        const index = staged.findIndex(op => op.type === 'edit-root-text')
                        const first = staged[index]
                        if (first?.type === 'edit-root-text' && first.expectedTextBasis === undefined) {
                            this.pendingOps[start + index] = { ...first, expectedTextBasis: nativeText.renderedBasis }
                        }
                    }
                    await this.commitPendingEdits()
                }
                return { result, changed }
            } catch (error) {
                this.pendingOps.splice(start)
                this.pendingSnapshotScope = previousSnapshotScope
                this.publication = previousPublication
                this.pendingVersion++
                this.pendingLocallyCommitted = wasCommitted
                throw error
            }
        })
        const gate = work.finally(() => {
            if (this.localEdit === gate) this.localEdit = null
        })
        this.localEdit = gate
        const { result, changed } = await gate
        if (changed && !this.disposed && !this.journal) {
            this.status({ state: 'pending', ops: this.pendingOps.length })
            void this.reconcile()
        }
        return result
    }

    /** Push local edits and pull peer changes, serialized for this page. */
    reconcile(): Promise<void> {
        if (this.disposed || this.journal) return Promise.resolve()
        if (this.localEdit) {
            return this.localEdit.catch(() => {}).then(() => this.reconcile())
        }
        // Watchdog backstop: transport calls hard-timeout (20s), but if
        // `inflight` ever stays pending past the watchdog, abandon the chain
        // instead of queueing behind it forever. The generation counter
        // prevents an abandoned push from changing the local queue and base.
        const watchdog = this.opts.reconcileWatchdogMs ?? 60_000
        if (this.inflight && Date.now() - this.inflightAt > watchdog) {
            this.generation++
            this.inflight = null
        }
        if (!this.inflight) this.inflightAt = Date.now()
        const gen = this.generation
        const chained = (this.inflight ?? Promise.resolve()).then(() => {
            if (this.disposed || gen !== this.generation) return
            return this.runReconcileOps(gen)
        })
        this.inflight = chained.finally(() => {
            if (this.inflight === wrapped) this.inflight = null
        })
        const wrapped = this.inflight
        return wrapped
    }

    // ----- the commutative op channel (the sole sync path) -----

    private holdUnpreparedGuardedDraft(): boolean {
        if (this.ordinarySnapshot) {
            const visible = this.hasOrdinarySnapshotOutbox
            this.status({ state: 'held', ops: visible ? this.pendingOps.length : 0, detail: visible
                ? 'A text save needs recovery. Download the saved draft to keep a copy of your changes.'
                : 'This browser has a saved draft for a different account or relay.' })
            return true
        }
        if (this.deferredOwnPending && !this.publication) {
            this.status({ state: 'held', ops: 0, detail: 'This tab also has edits saved by an older browser. Open that version to recover its draft.' })
            return true
        }
        if (this.publication || !this.pendingOps.length) return false
        const guardedDraft = !this.opts.guardedSaves && this.pendingRelayAuthority !== undefined
        const otherSnapshotScope = this.pendingSnapshotScope && this.pendingSnapshotScope !== this.opts.snapshotRecoveryScope?.()
        if (!guardedDraft && !otherSnapshotScope) return false
        this.status({ state: 'held', ops: this.pendingOps.length })
        return true
    }

    /**
     * Op-mode reconcile: bootstrap (snapshot + replay) once, push pending local
     * ops as deltas, then pull foreign ops. No CAS, no 409, no rebase loop —
     * ops commute, so the relay only ever appends and merge is local.
     */
    private async runReconcileOps(gen = this.generation): Promise<void> {
        const t = this.transport
        if (!t.appendOps || !t.opsSince || !t.getSnapshot || !t.putSnapshot) {
            this.status({ state: 'error', detail: 'transport lacks the op channel' })
            return
        }
        try {
            // A watchdog replacement can start while a prior push is waiting
            // to record its acknowledgement behind a storage transfer.
            await this.pendingWrites
            if (gen !== this.generation || this.disposed || !this.pendingLocallyCommitted) return
            if (this.blockedOrdinarySuffix && this.publication === this.blockedOrdinarySuffix) {
                const visible = this.canAccessRecoverableSnapshot(this.blockedOrdinarySuffix)
                this.status({ state: 'held', ops: visible ? this.pendingOps.length : 0, detail: visible
                    ? 'The saved checkpoint changed the basis of later edits. Download the saved draft to recover them.'
                    : 'This browser has a saved draft for a different account or relay.' })
                return
            }
            if (this.ordinarySnapshot) {
                this.sendingOrdinarySnapshot = undefined
                if (this.hasOrdinarySnapshotOutbox) await this.pullOps(gen)
                if (gen === this.generation && !this.disposed) this.holdUnpreparedGuardedDraft()
                return
            }
            // A previously guarded draft cannot become an ordinary write
            // when a client reopens its journal with the option disabled.
            // An already prepared request can still resolve its exact receipt.
            if (this.holdUnpreparedGuardedDraft()) return
            await this.quarantineLegacyImages()
            if (gen !== this.generation || this.disposed || !this.pendingLocallyCommitted) return
            const hadOrdinaryEdits = this.pendingOps.length > 0
            // A saved request may already have committed. Resolve it before
            // observing new state and minting more IDs from raw actions.
            const guarded = !!(this.publication || this.opts.guardedSaves)
            if (guarded) {
                if (!this.transport.publishBrowserSave || !this.storage.commitSave) {
                    throw new Error('Guarded save support unavailable')
                }
                if (!this.pendingOps.length && this.deferredOrphan) await this.adoptOrphanPending()
                if (!this.publication) {
                    const skipped = await this.pullOps(gen)
                    await this.pendingWrites
                    if (skipped && this.pendingOps.length && gen === this.generation && !this.disposed) {
                        await this.pullOps(gen, true)
                    }
                    if (!this.pendingLocallyCommitted) return
                    await this.preparePublication(gen)
                }
                const retry = await this.deliverPublication(gen)
                if (gen !== this.generation || this.disposed) return
                if (this.holdUnpreparedGuardedDraft()) return
                if (retry || this.pendingOps.length || this.publication || this.deferredOrphan) {
                    this.status(this.pendingCount ? { state: 'pending', ops: this.pendingCount } : { state: 'synced' })
                    if (retry) this.scheduleQuickRetry()
                    else void this.reconcile()
                    return
                }
            } else {
                if (!hadOrdinaryEdits && await this.pickImagePublication(gen)) {
                    if (!this.disposed) void this.reconcile()
                    return
                }
                // Catch up before publishing a snapshot for an incomplete op.
                const tail = await this.pullOps(gen)
                await this.pendingWrites
                // The first view may use a coherent tail fetched while the
                // checkpoint streamed. Close that observation window before
                // publishing local work or reporting the page as synced.
                if (tail && (tail !== 'live' || this.pendingOps.length) && gen === this.generation && !this.disposed) {
                    const scope = tail === 'live' ? undefined : tail.scope
                    await this.pullOps(gen, false, undefined, true, scope)
                    await this.pendingWrites
                    this.verifyPullScope(scope)
                }
                if (gen !== this.generation || this.disposed || !this.pendingLocallyCommitted) return
                // Cache-primary promotion can adopt a guarded queue during the pull.
                if (this.holdUnpreparedGuardedDraft()) return
                if (this.publication) {
                    void this.reconcile()
                    return
                }
                await this.pushPendingOps(gen)
                if (gen !== this.generation || this.disposed) return
                if (this.ordinarySnapshot && this.holdUnpreparedGuardedDraft()) return
                if (this.publication) {
                    void this.reconcile()
                    return
                }
                if (!this.pendingOps.length && this.deferredOrphan) {
                    await this.adoptOrphanPending()
                    if (gen !== this.generation || this.disposed) return
                    if (this.pendingOps.length) {
                        void this.reconcile()
                        return
                    }
                }
            }
            // A reopened page may have both ordinary edits and a photo job.
            // Resolve the general journal before touching the photo receipt.
            if ((guarded || hadOrdinaryEdits) && await this.pickImagePublication(gen)) {
                if (!this.disposed) void this.reconcile()
                return
            }
            if (gen !== this.generation || this.disposed) return
            this.quickRetryBackoff = 1_000
            const pending = this.pendingCount
            this.status(
                pending
                    ? { state: 'pending', ops: pending }
                    : this.heldImages.size || this.legacyImagesHeld
                        ? { state: 'error', detail: 'Some images are held on this browser. See the image notice to review them.' }
                        : { state: 'synced' },
            )
        } catch (e) {
            if (gen !== this.generation || this.disposed || !this.pendingLocallyCommitted) return
            if (this.ordinarySnapshot) {
                this.sendingOrdinarySnapshot = undefined
                this.holdUnpreparedGuardedDraft()
                const patch = { type: 'document-replaced' } as const
                try {
                    if (this.opts.onPatchBatch) this.opts.onPatchBatch([patch])
                    else this.opts.onPatch(patch)
                } catch {
                    this.reportFailure('codec', 'ViewPatch', 'Snapshot draft view observer failed')
                }
                return
            }
            if (this.publication?.recoverableSnapshot && this.liveRecoverableSnapshot) {
                // The relay may already hold this packet. Never replay its
                // raw actions over a checkpoint until its receipt is folded.
                this.liveRecoverableSnapshot = undefined
                this.pendingVersion++
                const patch = { type: 'document-replaced' } as const
                try {
                    if (this.opts.onPatchBatch) this.opts.onPatchBatch([patch])
                    else this.opts.onPatch(patch)
                } catch {
                    this.reportFailure('codec', 'ViewPatch', 'Snapshot draft view observer failed')
                }
            }
            const relayUnavailable = e instanceof EngineFailure && e.error._tag === 'DeviceUnreachable'
            if (e instanceof NativeTextReferenceConflict && this.hasScopedTextOutbox) {
                this.status({ state: 'error', detail: 'Native text changed or could not be verified. Download queued changes to recover this draft' })
            } else if (e instanceof EngineFailure && e.error._tag === 'GuardedSaveHeld' && this.pendingOps.length) {
                this.status({ state: 'held', ops: this.pendingOps.length })
            } else if (relayUnavailable || (e instanceof EngineFailure && e.error._tag === 'GuardedSaveHeld')) {
                this.status({ state: 'offline', ops: this.pendingCount })
            } else {
                this.status({ state: 'error', detail: String(e) })
                const tag = e instanceof EngineFailure ? e.error._tag : 'Unknown'
                const kind = e instanceof EngineFailure ? 'engine' : 'codec'
                this.reportFailure(kind, tag, errorMessage(e), { pendingOps: this.pendingOps.length })
            }
            // A page without a local checkpoint and edits waiting to be sent
            // can both use the bounded retry ahead of the regular poll.
            if (this.pendingCount > 0 || ((!this.bootstrapped || this.freshBootstrapRequired) && relayUnavailable)) {
                this.scheduleQuickRetry()
            }
        }
    }

    private quickRetryBackoff = 1_000
    private quickRetryTimer: ReturnType<typeof setTimeout> | null = null
    private scheduleQuickRetry(): void {
        if (this.disposed) return
        const delay = this.quickRetryBackoff
        // the fuse targets BLIPS; once it reaches the retry interval the
        // regular tick owns the cadence (no double-ticking a long outage)
        if (delay >= 15_000) return
        if (this.quickRetryTimer) clearTimeout(this.quickRetryTimer)
        this.quickRetryBackoff = Math.min(delay * 2, 15_000)
        this.quickRetryTimer = setTimeout(() => {
            this.quickRetryTimer = null
            void this.reconcile()
        }, delay)
    }

    private scopedLayerPublication(ops: LocalOp[], proof: ScopedExactCheckpoint): BrowserPublication {
        const doc = RmDocument.parse(this.baseDoc.serialize())
        const overlay = structuredClone(this.overlay)
        const { complete, deltas } = applyOps(doc, overlay, ops, this.opts)
        if (complete || deltas.length) throw new Error('Independent layers require a snapshot-only save')
        return {
            id: newPublicationId(), kind: 'snapshot', scopedLayers: true,
            relayEpoch: proof.authority, baseSeq: proof.snapshotSeq, count: ops.length,
            payload: encodePublicationBytes(encodeSnapshotBatch({
                snapshot: encodeSnapshot(doc.serialize(), overlay), deltas: [],
                author: this.opts.historyAuthor ?? this.opts.authorUuid,
            })),
        }
    }

    private scopedTypedPublication(op: RootTextEdit, basis: object | undefined,
        proof = this.eligibleTypedCheckpoint()): BrowserPublication | undefined {
        const owner = this.currentScopedTextOwner()
        if (!owner || !proof || proof !== basis || !isSingleTypedAction(op, this.baseDoc)) return
        const doc = RmDocument.parse(this.baseDoc.serialize())
        const overlay = structuredClone(this.overlay)
        applyOps(doc, overlay, [op], this.opts)
        return { id: newPublicationId(), kind: 'snapshot', scopedText: { bearerScope: proof.scope, owner },
            relayEpoch: proof.authority, baseSeq: proof.snapshotSeq, count: 1,
            payload: this.snapshotPublicationPayload(doc, overlay, []) }
    }

    private snapshotPublicationPayload(doc: RmDocument, overlay: OverlayDocument, deltas: Uint8Array[]): string {
        return encodePublicationBytes(encodeSnapshotBatch({
            snapshot: encodeSnapshot(doc.serialize(), overlay), deltas,
            author: this.opts.historyAuthor ?? this.opts.authorUuid,
        }))
    }

    private async preparePublication(gen: number): Promise<void> {
        // Reading a clean page needs no write capability; only a durable
        // draft needs a guarded relay before it can leave this browser.
        if (this.disposed || gen !== this.generation || !this.pendingOps.length || this.publication) return
        await this.writePending(async () => {
            if (this.disposed || gen !== this.generation || !this.pendingOps.length || this.publication) return
            if (!this.storage.setStrict) throw new Error('Verified local save storage is required')
            const relayEpoch = this.checkpointRelayAuthority
            if (this.tracksRelayAuthority && (!relayEpoch || this.pendingRelayAuthority !== relayEpoch ||
                this.admittingRelayAuthority !== relayEpoch)) {
                throw this.heldForRelayAuthority()
            }
            if (this.pendingOps.some(op => op.type === 'edit-root-text' && !op.textIntentId && (
                op.inserts?.some(insert => insert.afterKey !== null) || op.deleteKeys?.length || op.styles?.length
            ))) throw new Error('Legacy native text references need recovery before publishing')
            const doc = RmDocument.parse(this.baseDoc.serialize())
            const overlay = structuredClone(this.overlay)
            const mintedText = new Map<string, CrdtId>()
            const { deltas, complete } = applyOps(doc, overlay, this.pendingOps, this.opts, mintedText)
            const blobs = deltas.map(encodeOp)
            const baseSeq = this.lastSnapshotSeq
            const author = this.opts.historyAuthor ?? this.opts.authorUuid
            const isOps = complete && blobs.length > 0
            const publication: BrowserPublication = {
                id: newPublicationId(), baseSeq, count: this.pendingOps.length,
                ...(relayEpoch ? { relayEpoch } : {}),
                kind: isOps ? 'ops' : 'snapshot',
                ...(mintedText.size ? { textRefs: publicationTextReferences(doc, mintedText) } : {}),
                payload: isOps ? JSON.stringify({ baseSeq, batch: { ops: blobs.map(encodePublicationBytes), author } })
                    : this.snapshotPublicationPayload(doc, overlay, blobs),
            }
            // The relay may commit before the browser sees its reply. A
            // power loss must restore this exact request instead of its raw ops.
            await this.storage.setStrict(this.pendingKey(), encodePending(this.pendingOps, publication, this.pendingRelayAuthority))
            this.publication = publication
        })
    }

    /** true means retry with backoff; only an explicit unaccepted stale
     * response permits throwing away wire bytes or preparing a new request. */
    private async deliverPublication(gen: number): Promise<boolean> {
        const publication = this.publication
        const typed = publication?.scopedText
        const ordinary = publication?.recoverableSnapshot
        const bearerScope = typed?.bearerScope ?? ordinary?.scope
        const active = () => !this.disposed && gen === this.generation && this.publication === publication &&
            (!typed || typed.owner === this.currentScopedTextOwner()) &&
            (!ordinary || this.canAccessRecoverableSnapshot(publication!))
        if (!publication) return false
        if ((typed || ordinary) && !active()) throw this.heldForRelayAuthority()
        if (!active()) return false
        const receipt = await this.transport.publishBrowserSave!(this.docId, this.pageId, publication,
            bearerScope ? scope => active() && bearerScope === scope : undefined)
        if (!active()) return false
        if (ordinary && (receipt.kind !== 'snapshot' || !isImagePublicationAuthority(receipt.authority) ||
            !Number.isSafeInteger(receipt.seq) || receipt.seq <= publication.baseSeq ||
            typeof receipt.merged !== 'boolean')) throw this.heldForRelayAuthority()
        if (typed && receipt.kind !== 'snapshot') throw new EngineFailure({ _tag: 'GuardedSaveHeld',
            cause: 'The exact native text save can no longer be applied to its original checkpoint' })
        const verifyTypedSuffix = (seq: number) => {
            if (typed && receipt.kind === 'snapshot' && seq > receipt.seq &&
                (this.pendingOps.slice(publication.count).some(op => op.type === 'edit-root-text') ||
                    this.capturedRootText.size > 0)) {
                // A later checkpoint can reuse the same author and clock after a rewind.
                // Its text cannot establish ancestry for edits of the optimistic prefix.
                throw new NativeTextReferenceConflict('Native text changed beyond the accepted checkpoint')
            }
        }
        const originalDraft = ordinary ? publication.payload : undefined
        let foldedSnapshotCursor: number | undefined
        let ordinaryCheckpointMatches: boolean | undefined
        const matchesOrdinaryCheckpoint = (snapshotCursor?: number, nativeBytes?: Uint8Array) => {
            if (!originalDraft || snapshotCursor !== this.opCursor || receipt.kind !== 'snapshot' ||
                receipt.merged !== false || this.lastSnapshotSeq !== receipt.seq) return false
            if (ordinaryCheckpointMatches !== undefined) return ordinaryCheckpointMatches
            const { snapshot } = decodeSnapshotBatch(decodePublicationBytes(originalDraft))
            const authored = decodeSnapshot(snapshot)
            const overlayState = (value: OverlayDocument) => JSON.stringify([
                value.shapes, value.tombstones ?? {},
            ])
            ordinaryCheckpointMatches = sameBytes(authored.rm, nativeBytes ?? this.baseDoc.serialize()) &&
                overlayState(authored.overlay) === overlayState(this.overlay)
            return ordinaryCheckpointMatches
        }
        const verifyOrdinarySuffix = () => !ordinary ||
            (this.pendingOps.length === publication.count && !this.capturedRootText.size) ||
            matchesOrdinaryCheckpoint(foldedSnapshotCursor)
        let aliases: Readonly<Record<string, string>> | undefined
        if (receipt.kind === 'stale' && this.pendingOps.some(op =>
            op.type === 'edit-root-text' && !op.textIntentId && (
                op.inserts?.some(insert => insert.afterKey !== null) ||
                op.deleteKeys?.length || op.styles?.length
            )
        )) {
            // These intents still contain file-local author indexes. A
            // replacement can reorder authors; do not write to a wrong anchor.
            throw new Error('Cannot yet rebase pending native text anchors safely')
        }
        if (receipt.kind === 'stale') {
            // A conflicting reply cannot establish a new basis on its own.
            // Keep the exact old request until its successor is readable
            // with a complete tail from the authority that saw the request.
            await this.pullOps(gen, true, {
                requireSnapshot: true,
                ...(publication.relayEpoch !== undefined && { authority: publication.relayEpoch }),
                verify: (seq, cursor, observed) => {
                    const sameCheckpointAuthority = publication.relayEpoch === undefined ||
                        this.checkpointRelayAuthority === observed
                    if (!Number.isSafeInteger(receipt.currentSeq) || receipt.currentSeq <= publication.baseSeq ||
                        seq < receipt.currentSeq || (sameCheckpointAuthority &&
                            (seq < this.lastSnapshotSeq || cursor < this.opCursor))) {
                        throw new Error('Relay replacement checkpoint is not yet readable')
                    }
                },
            }, false)
        } else {
            if (publication.relayEpoch !== undefined && receipt.authority === undefined) {
                throw this.heldForRelayAuthority()
            }
            await this.pullOps(gen, true, {
                // An exact receipt may survive a relay restart. Scope the
                // read to the authority that returned it, so an unrelated
                // replacement cannot satisfy the same numeric cursor.
                ...(receipt.authority !== undefined && { authority: receipt.authority }),
                ...(bearerScope && { scope: bearerScope, active, requireSnapshot: true }),
                verify: (seq, cursor) => {
                    const present = receipt.kind === 'ops' ? cursor >= receipt.lastSeq : seq >= receipt.seq
                    if (!present) throw new Error('Relay save is not yet readable')
                    verifyTypedSuffix(seq)
                },
                ...(ordinary && { skipReplacement: (snapshotCursor: number, nativeBytes: Uint8Array | undefined) =>
                    this.liveRecoverableSnapshot === publication && matchesOrdinaryCheckpoint(snapshotCursor, nativeBytes) }),
                complete: (snapshotOpSeq) => {
                    // Hide the optimistic copy only after the authority has
                    // been folded successfully, before the view is notified.
                    foldedSnapshotCursor = snapshotOpSeq
                    if (ordinary && !verifyOrdinarySuffix()) this.liveRecoverableSnapshot = undefined
                    this.confirmedPrefix = publication.count
                    this.pendingVersion++
                },
            }, false)
            if (!ordinary && active() && receipt.kind === 'snapshot' && receipt.authority && publication.textRefs &&
                (this.pendingOps.length > publication.count || this.capturedRootText.size > 0) &&
                this.transport.guardedTextAliases) {
                // The validated receipt and operation tail established this
                // exact checkpoint. Resolve its native ID projection before
                // retiring the accepted prefix or rewriting later intents.
                aliases = await this.transport.guardedTextAliases(
                    this.docId, this.pageId, this.lastSnapshotSeq, receipt.authority,
                )
            }
        }
        await this.writePending(async () => {
            if (!active()) return
            verifyTypedSuffix(this.lastSnapshotSeq)
            if (!verifyOrdinarySuffix()) {
                this.blockedOrdinarySuffix = publication
                throw new NativeTextReferenceConflict('The accepted snapshot changed the basis of later local edits')
            }
            const resolve = aliases ? resolveAcceptedTextIds(this.baseDoc, aliases) : undefined
            const accept = (edit: LocalOp) => publication.textRefs ? acceptedTextEdit(edit, publication.textRefs, resolve) : edit
            const rest = receipt.kind === 'stale' ? this.pendingOps : this.pendingOps.slice(publication.count)
                .map(accept)
            const captured = receipt.kind !== 'stale' && publication.textRefs
                ? [...this.capturedRootText].map(([id, edit]) => ({ id, edit, remapped: accept(edit) as RootTextEdit })) : []
            let replacement: BrowserPublication | undefined
            if (publication.scopedLayers && receipt.kind === 'stale') {
                const proof = this.currentExactCheckpoint()
                if (!proof?.complete || !proof.admitted || proof.authority !== publication.relayEpoch) {
                    throw this.heldForRelayAuthority()
                }
                replacement = this.scopedLayerPublication(rest.slice(0, publication.count), proof)
            }
            const queueOnly = !!ordinary && (!this.cachePrimary || this.deferredOwnPending)
            if (ordinary && rest.length) {
                // The next batch carries its verified basis and account
                // across a reload, under either cache writer.
                const proof = this.currentOrdinarySnapshotBasis()
                if (!proof || receipt.kind !== 'snapshot' || proof.authority !== receipt.authority ||
                    !this.storage.setStrict || (this.opts.imagePublicationScope &&
                        rest.some(op => op.type === 'insert-image'))) throw this.heldForRelayAuthority()
                replacement = this.recoverablePublication(rest, proof)
            }
            const queue = rest.length ? encodePending(rest, replacement, this.pendingRelayAuthority,
                isScopedPublication(publication) ? this.pendingSnapshotScope : undefined)
                : ordinary && this.deferredOwnPending ? LEGACY_DRAFT_FENCE : null
            let refreshCheckpoint = false
            if (!queueOnly) {
                try {
                    // Persist the proven basis and its dependent queue together.
                    if (!await this.commitGuardedCheckpoint(this.checkpointEntries(), active, {
                        key: this.pendingKey(), bytes: queue,
                    })) return
                } catch (e) {
                    if (!ordinary || !(e instanceof CheckpointCacheConflict)) throw e
                    refreshCheckpoint = true
                }
            }
            if (queueOnly || refreshCheckpoint) {
                if (!active()) return
                if (queue) await this.storage.setStrict!(this.pendingKey(), queue)
                else await this.storage.delete(this.pendingKey())
            }
            this.checkpointDirty = refreshCheckpoint
            for (const { id, edit, remapped } of captured) {
                if (this.capturedRootText.get(id) === edit) this.capturedRootText.set(id, remapped)
            }
            this.pendingOps = rest
            if (!rest.length) {
                this.pendingRelayAuthority = undefined
                this.pendingSnapshotScope = undefined
            }
            this.publication = replacement
            if (ordinary) {
                this.liveRecoverableSnapshot = this.liveRecoverableSnapshot === publication ? replacement : undefined
                if (!replacement) this.sealedPending = false
            }
            this.confirmedPrefix = 0
            this.pendingVersion++
            if (refreshCheckpoint && !replacement) void this.reconcile()
        })
        return receipt.kind === 'stale'
    }

    private async quarantineLegacyImages(): Promise<void> {
        if (!this.opts.imagePublicationScope || this.opts.guardedSaves || this.publication) return
        const key = `legacy-image-holds-v1/${this.docId}/${this.pageId}/${this.opts.authorUuid}`
        await this.writePending(async () => {
            const first = this.pendingOps.findIndex(op => op.type === 'insert-image')
            if (this.disposed || !this.pendingLocallyCommitted || this.publication ||
                this.pendingRelayAuthority !== undefined || first < 0) return
            const prior = await this.storage.get(key)
            const older = prior ? JSON.parse(new TextDecoder().decode(prior)) as LocalOp[] : []
            const held: LocalOp[] = [], remaining: LocalOp[] = []
            for (const [i, op] of this.pendingOps.entries()) {
                // These later native IDs may refer to a speculative legacy
                // placement. Retain them with that draft, not as new writes.
                if (op.type === 'insert-image' || (i >= first && (op.type === 'move-image' || op.type === 'remove-ink'))) held.push(op)
                else remaining.push(op)
            }
            const json = (ops: LocalOp[]) => new TextEncoder().encode(JSON.stringify(ops))
            // Legacy records contain no reliable owner metadata. Keep them
            // unassigned; do not enroll them into the active owner's outbox.
            await this.storage.setPair([key, json([...older, ...held])], [this.pendingKey(), json(remaining)])
            this.pendingOps = remaining
            this.pendingVersion++
            this.legacyImagesHeld = true
        })
        if (!this.legacyImagesHeld && await this.storage.get(key)) this.legacyImagesHeld = true
        this.publishHeldImages()
    }

    private recoverablePublication(ops: LocalOp[], proof: OrdinarySnapshotBasis): BrowserPublication {
        this.verifyScopedTextAnchors(ops)
        if (ops.some(op => op.type === 'edit-root-text' && hasNativeTextAnchors(op) &&
            !op.textIntentId && op.expectedTextBasis === undefined)) {
            throw new NativeTextReferenceConflict('An older native text draft has no verified character references')
        }
        const doc = RmDocument.parse(this.baseDoc.serialize())
        const overlay = structuredClone(this.overlay)
        const minted = new Map<string, CrdtId>()
        const { deltas } = applyOps(doc, overlay, ops, this.opts, minted)
        return {
            id: newPublicationId(), kind: 'snapshot', baseSeq: proof.snapshotSeq,
            relayEpoch: proof.authority, count: ops.length,
            recoverableSnapshot: { scope: proof.scope, baseRevision: `ops:${proof.cursor}+${proof.snapshotSeq}` },
            ...(minted.size && { textRefs: publicationTextReferences(doc, minted) }),
            payload: this.snapshotPublicationPayload(doc, overlay, deltas.map(encodeOp)),
        }
    }

    /** Push pending local ops as commutative deltas. opCursor is NOT advanced
     *  here: pullOps replays our own ops idempotently (so an interleaved foreign
     *  op with a lower seq is never skipped). */
    private async pushPendingOps(gen: number): Promise<void> {
        if (this.pendingOps.length === 0) return
        const predecessor = this.lastSnapshotSeq
        const baseRevision = this.observedSnapshotSeq === this.lastSnapshotSeq
            && (this.opCursor > 0 || this.lastSnapshotSeq > 0)
            ? `ops:${this.opCursor}+${this.lastSnapshotSeq}`
            : undefined
        const ops = [...this.pendingOps]
        const recoverable = this.ordinarySnapshotOffered && !!this.opts.ordinarySnapshotScope &&
            ops.some(needsRecoverableSnapshot)
        const proof = recoverable ? this.currentOrdinarySnapshotBasis() : undefined
        if (recoverable && (!proof || !this.storage.setPairStrict || !this.storage.commitSave ||
            !this.transport.publishBrowserSave)) throw this.heldForRelayAuthority()
        if (proof) {
            const publication = this.recoverablePublication(ops, proof)
            while (this.localEdit) await this.localEdit.catch(() => {})
            await this.writePending(async () => {
                if (gen !== this.generation || this.disposed || !this.pendingLocallyCommitted ||
                    this.publication || this.ordinarySnapshot || this.currentOrdinarySnapshotBasis() !== proof ||
                    !ops.every((op, index) => this.pendingOps[index] === op)) return
                const bytes = encodePending(
                    this.pendingOps, publication, this.pendingRelayAuthority, this.pendingSnapshotScope,
                )
                if (!await this.movePending(bytes, this.legacyPendingKey(), this.sealedPendingKey(),
                    () => !this.disposed && gen === this.generation && this.canAccessRecoverableSnapshot(publication))) return
                this.sealedPending = true
                this.liveRecoverableSnapshot = this.publication = publication
            })
            if (this.publication === publication) await this.deliverPublication(gen)
            return
        }
        this.verifyScopedTextAnchors(ops)
        const doc = RmDocument.parse(this.baseDoc.serialize())
        const overlay = structuredClone(this.overlay)
        const { deltas, complete } = applyOps(doc, overlay, ops, this.opts)
        const blobs = deltas.map(encodeOp)
        const owner = this.pendingSnapshotScope
        const prefix = !complete && owner && owner === this.opts.snapshotRecoveryScope?.() &&
            overlay.shapes.every(shape => ASSET_FREE_SHAPES.has(shape?.kind)) &&
            doc.blocks.every(block => ASSET_FREE_BLOCKS.has(block.type))
            ? this.snapshotDraftPrefix() : null
        const recovery = prefix ? { key: prefix + newPublicationId(), bytes: encodeSnapshot(doc.serialize(), overlay) } : null
        const active = () => gen === this.generation && !this.disposed && (!recovery || this.snapshotDraftPrefix() === prefix)
        const append = (canSend?: (scope: string | null) => boolean) => this.transport.appendOps!(
            this.docId, this.pageId, blobs, this.opts.historyAuthor ?? this.opts.authorUuid,
            canSend,
        )
        let ordinaryReply: Awaited<ReturnType<NonNullable<Transport['putSnapshot']>>> | undefined
        let attempt: OrdinarySnapshotDraft | undefined
        let mayRetireMerged: (() => boolean) | undefined
        if (!complete && !recovery && ops.some(op => op.type === 'edit-root-text')) {
            const scope = this.opts.ordinarySnapshotScope?.() ?? undefined
            if (this.opts.ordinarySnapshotScope && !scope) throw this.heldForRelayAuthority()
            const basisAuthority = this.ordinaryReadAuthority?.authority
            const bytes = encodeSnapshot(doc.serialize(), overlay)
            const draft = { id: newPublicationId(), count: ops.length, payload: encodePublicationBytes(bytes), baseRevision, scope }
            const maySend = () => active() && this.canReadOrdinarySnapshot(draft)
            while (this.localEdit) await this.localEdit.catch(() => {})
            await this.writePending(async () => {
                if (!maySend() || this.publication || this.ordinarySnapshot || !this.pendingLocallyCommitted ||
                    !ops.every((op, index) => this.pendingOps[index] === op)) return
                const record = encodePending(
                    this.pendingOps, undefined, this.pendingRelayAuthority, this.pendingSnapshotScope, draft,
                )
                if (!await this.movePending(record, this.legacyPendingKey(), this.sealedPendingKey(), maySend)) return
                this.sealedPending = true
                this.sendingOrdinarySnapshot = this.ordinarySnapshot = attempt = draft
            })
            if (!attempt || !maySend()) return
            const canSend = (bearerScope: string | null) => maySend() && (!scope || bearerScope === scope)
            if (blobs.length) await append(canSend)
            if (!maySend()) return
            ordinaryReply = await this.transport.putSnapshot!(this.docId, this.pageId, bytes, baseRevision, canSend)
            if (!Number.isSafeInteger(ordinaryReply.seq) || ordinaryReply.seq <= predecessor || !maySend() ||
                (basisAuthority && ordinaryReply.authority && basisAuthority !== ordinaryReply.authority)) {
                throw this.heldForRelayAuthority()
            }
            if (ordinaryReply.merged) {
                const { seq } = ordinaryReply
                const authority = ordinaryReply.authority ?? basisAuthority
                const ready = () => maySend() && this.pendingOps.length === ops.length && !this.capturedRootText.size
                if (!ready() || (this.transport.usesRelayIncarnation && !authority)) throw this.heldForRelayAuthority()
                let verified = false
                await this.pullOps(gen, true, {
                    requireSnapshot: true, active: ready, ...(scope && { scope }), ...(authority && { authority }),
                    verify: (snapshotSeq, _cursor, observedAuthority) => {
                        if (snapshotSeq < seq || (authority && observedAuthority !== authority)) throw this.heldForRelayAuthority()
                    },
                    complete: () => {
                        verified = true
                        // The relay's copy now supplies the visible text.
                        this.confirmedPrefix = ops.length
                    },
                })
                if (!verified || !ready()) throw this.heldForRelayAuthority()
                mayRetireMerged = ready
            }
        } else if (blobs.length > 0 && !recovery) await append()
        let committed = false
        while (this.localEdit) await this.localEdit.catch(() => {})
        await this.writePending(async () => {
            // The watchdog may have replaced this run during the relay call
            // or while this acknowledgement waited for a queue transfer.
            if (!active() || (attempt && (!this.canReadOrdinarySnapshot(attempt) || !this.pendingLocallyCommitted))) return
            if (mayRetireMerged && !mayRetireMerged()) throw this.heldForRelayAuthority()
            const remaining = this.pendingOps.slice(ops.length)
            if (recovery) {
                const store = this.storage.setPairStrict?.bind(this.storage)
                if (!store) throw new Error('Verified local snapshot storage is required')
                let sealed = false
                await store([recovery.key, recovery.bytes], [this.pendingKey(), remaining.length
                    ? encodePending(remaining, undefined, undefined, this.pendingSnapshotScope) : null], () => {
                    sealed = active()
                    return sealed
                })
                if (!sealed) return
            }
            // With no accepted deltas the snapshot is still wholly pending.
            // Keep the live queue retryable if the local write fails.
            if (attempt) {
                // Only the very attempt that received a valid response may
                // retire this prefix. Reloaded drafts are never replayed.
                if (remaining.length) {
                    if (attempt.scope) {
                        throw new NativeTextReferenceConflict('Later edits still need an account-bound checkpoint')
                    }
                    const savedAttempt = attempt
                    const bytes = encodePending(
                        remaining, undefined, this.pendingRelayAuthority, this.pendingSnapshotScope,
                    )
                    if (!await this.movePending(bytes, this.pendingKey(), this.legacyPendingKey(),
                        () => active() && this.canReadOrdinarySnapshot(savedAttempt))) return
                } else await this.storage.delete(this.pendingKey())
                this.sealedPending = false
                this.sendingOrdinarySnapshot = this.ordinarySnapshot = undefined
                this.confirmedPrefix = 0
            } else if (blobs.length === 0 && !recovery) await this.persistPending(remaining)
            // An archived edit must not become the base for a later ordinary
            // save unless this publication actually advanced the relay.
            if (!recovery && !ordinaryReply?.merged) {
                this.baseDoc = doc
                this.overlay = overlay
                this.overlayVersion++
            }
            this.pendingOps = remaining
            if (!remaining.length) this.pendingSnapshotScope = undefined
            if (this.opts.scopedExactSaveScope && this.admittingRelayAuthority) {
                // An ordinary projection may replace the certified base. The
                // next normal pull can qualify the real checkpoint again.
                this.readScopedExactCheckpoint = false
                if (this.replayedEmptyExact?.usable) this.replayedEmptyExact = undefined
            }
            this.pendingVersion++
            committed = true
            if (blobs.length > 0 && !recovery && !attempt) await this.persistPending()
        })
        if (!committed || ordinaryReply?.merged) return
        let appended = false
        let confirmed = false
        try {
            await this.persist(gen)
            if (complete || !active()) return
            if (recovery && blobs.length > 0) {
                // Preserve the complete authored snapshot before the first
                // request. An ambiguous append cannot safely be replayed as
                // fresh intents, and a successful append cannot carry text.
                await append()
                appended = true
                if (!active()) return
            }
            // A snapshot with effects the delta log cannot carry lets peers
            // catch up. Leave the frontier unchanged after a merged reply so
            // the next pull reads the relay's full result.
            const { seq, merged } = ordinaryReply ?? await this.transport.putSnapshot!(
                this.docId, this.pageId, recovery?.bytes ?? encodeSnapshot(doc.serialize(), overlay), baseRevision,
            )
            if (merged || (recovery && seq <= predecessor) || !active()) return
            if (recovery) {
                this.baseDoc = doc
                this.overlay = overlay
                this.overlayVersion++
                confirmed = true
            }
            if (seq > this.lastSnapshotSeq) {
                this.recentInkErases.clear()
                this.inkEraseEvidence = undefined
            }
            this.lastSnapshotSeq = Math.max(this.lastSnapshotSeq, seq)
            await this.persist(gen)
            if (recovery && active()) {
                await this.storage.delete(recovery.key)
            }
        } finally {
            if (recovery && !confirmed && active()) {
                if (appended) {
                    // Paint acknowledged ink from the relay even when the
                    // snapshot failed. This read never drains the raw suffix.
                    try { await this.pullOps(gen) } catch { /* a later pull can recover the accepted ink */ }
                }
                // Clear any optimistic paint without discarding newer queued edits.
                if (active()) {
                    const patch = { type: 'document-replaced' } as const
                    try {
                        if (this.opts.onPatchBatch) this.opts.onPatchBatch([patch])
                        else this.opts.onPatch(patch)
                    } catch {
                        this.reportFailure('codec', 'ViewPatch', 'Snapshot draft view observer failed')
                    }
                }
            }
        }
    }

    /** A semantic inverse is only valid against the shape that produced its
     * glyph indices. Park a blocked repair until the next authoritative audit;
     * never replay stale indices over a newer optimistic local projection. */
    private emitGuardedRepair(patch: Extract<ViewPatch, { type: 'shape-edited' }>): void {
        const basis = this.overlay.shapes.find(shape => shape.shapeId === patch.shapeId)
        const visible = this.currentOverlay.shapes.find(shape => shape.shapeId === patch.shapeId)
        if (!basis || !visible || compareVersion(basis.version, visible.version) !== 0 ||
            basis.renderRevision !== visible.renderRevision || basis.state !== visible.state ||
            this.opts.canApplyGuardedRepair?.(basis) === false) {
            this.parkedRepairs.add(patch.shapeId)
            return
        }
        this.opts.onPatch(patch)
        this.parkedRepairs.delete(patch.shapeId)
    }

    private verifyPullScope(scope?: string): void {
        if (scope !== undefined && this.opts.eraseEvidenceScope?.() !== scope) throw this.heldForRelayAuthority()
    }

    /** Stage the snapshot and its operation tail before replacing the current page. */
    private async pullOps(
        gen: number,
        forceTail: boolean | 'photo' = false,
        receiptFold?: {
            requireSnapshot?: true
            authority?: string
            scope?: string
            active?: () => boolean
            verify: (snapshotSeq: number, cursor: number, authority: string | null | undefined) => void
            skipReplacement?: (snapshotCursor: number, nativeBytes: Uint8Array | undefined) => boolean
            complete?: (snapshotOpSeq: number) => void
        },
        persistCheckpoint = true,
        readScope?: string,
    ): Promise<false | 'live' | { scope: string | undefined }> {
        this.verifyPullScope(readScope)
        const active = () => gen === this.generation && !this.disposed && receiptFold?.active?.() !== false
        const connection = this.transport.pageEventsConnection
        const imageScope = this.imagePrefix()
        const cachedAuthority = this.imagePlacementAuthority
        const scopeAtStart = this.opts.eraseEvidenceScope?.()
        const freshBootstrap = this.freshBootstrapRequired
        if (freshBootstrap && this.opts.eraseEvidenceScope) {
            if (!scopeAtStart) throw this.heldForRelayAuthority()
            readScope = scopeAtStart
        }
        const exactScope = this.opts.scopedExactSaveScope?.()
        const previousExact = this.currentExactCheckpoint(exactScope)
        const ordinaryScope = this.opts.ordinarySnapshotScope?.()
        const previousOrdinary = this.currentOrdinarySnapshotBasis(ordinaryScope)
        const wantsOrdinaryBasis = !!ordinaryScope && !receiptFold && !this.opts.guardedSaves &&
            !this.publication && !this.ordinarySnapshot && this.pendingOps.some(needsRecoverableSnapshot)
        const previousEvidence = this.inkEraseEvidence
        const forcePhotoCheckpoint = forceTail === 'photo'
        let snapshotAuthority: string | undefined
        let snapshotScope: string | undefined
        let checkpoint: ObservedCheckpoint | undefined
        let mayStageExact = false
        let tailAuthority: string | undefined
        let legacyPhotoTail = false
        let tailScope: string | undefined
        let observed: string | null | undefined
        let admittingAuthority: string | null = null
        const expectedAuthority = receiptFold?.authority
        const trackGuardedAuthority = this.tracksRelayAuthority || expectedAuthority !== undefined
        const observeSnapshot = (stamp: string | undefined, scope?: string, guardedSave?: boolean,
            observedCheckpoint?: ObservedCheckpoint) => {
            snapshotAuthority = stamp
            snapshotScope = scope
            checkpoint = observedCheckpoint
            mayStageExact = !!exactScope && exactScope === scope && guardedSave === true && isImagePublicationAuthority(stamp)
            if (!trackGuardedAuthority) return
            // A paused relay can prove a receipt or keep a clean, already
            // confirmed checkpoint current. Neither path enables fresh writes.
            const sameCleanCheckpoint = !this.pendingOps.length && stamp === this.checkpointRelayAuthority
            const authority = guardedSave || expectedAuthority !== undefined || sameCleanCheckpoint ? stamp ?? null : null
            if ((expectedAuthority !== undefined && authority !== expectedAuthority) ||
                (observed !== undefined && observed !== authority)) throw this.heldForRelayAuthority()
            observed = authority
            admittingAuthority = guardedSave ? authority : null
        }
        const observeTail = (stamp: string | undefined, scope?: string, legacyWithoutAuthority = false) => {
            tailAuthority = stamp
            tailScope = scope
            legacyPhotoTail = legacyWithoutAuthority
        }
        const belongsToNewImageAuthority = () => {
            // Leave a guarded draft on its stored basis while checking its
            // general-save authority, including on photo-only relays.
            if (this.publication || (this.opts.guardedSaves && this.pendingOps.length)) return false
            const eraseAuthority = previousEvidence && snapshotScope === previousEvidence.scope &&
                snapshotScope === this.opts.eraseEvidenceScope?.() && (!scopeAtStart || scopeAtStart === snapshotScope)
                ? previousEvidence.authority : undefined
            return imageScope !== null && isImagePublicationAuthority(snapshotAuthority) &&
                snapshotAuthority !== (cachedAuthority ?? eraseAuthority)
        }
        const belongsToNewExactAuthority = () => !receiptFold && !!exactScope && !!this.scopedViewAuthority && !!checkpoint &&
            exactScope === snapshotScope && this.opts.scopedExactSaveScope?.() === exactScope &&
            isImagePublicationAuthority(snapshotAuthority) && snapshotAuthority !== this.scopedViewAuthority
        const verifyLegacySnapshot = !forcePhotoCheckpoint && !this.opts.guardedSaves && !receiptFold && !this.publication &&
            this.lastSnapshotSeq > 0 && this.observedSnapshotSeq !== this.lastSnapshotSeq
        let sinceSnapshot = this.bootstrapped && !freshBootstrap && !receiptFold?.requireSnapshot && !forcePhotoCheckpoint
            ? this.lastSnapshotSeq - Number(verifyLegacySnapshot) : undefined
        const verifyWarmExactCheckpoint = !!exactScope && !this.readScopedExactCheckpoint && !previousExact &&
            this.bootstrapped && !this.pendingOps.length && this.lastSnapshotSeq > 0
        if (verifyWarmExactCheckpoint) sinceSnapshot = undefined
        // On a clean first open without a live socket, the snapshot's headers
        // identify the required tail before the potentially large body arrives.
        // Stage its records and proof together until we can accept both reads.
        let coldTail: { seq: number; opSeq: number; take: () => Promise<OpRecord[]> } | undefined
        const readSnapshot = (since?: number, overlapTail = false) => this.transport.getSnapshot!(
            this.docId, this.pageId, since, (stamp, scope, guardedSave, basis) => {
                observeSnapshot(stamp, scope, guardedSave, basis)
                if (!overlapTail || !active() || coldTail || basis?.kind !== 'snapshot' ||
                    (this.opts.eraseEvidenceScope && scope !== scopeAtStart)) return
                let evidence: Parameters<ObserveOperationAuthority> | undefined
                const tail = this.transport.opsSince!(this.docId, this.pageId, basis.opSeq, basis.seq,
                    (...proof) => { evidence = proof }, undefined, scopeAtStart ?? undefined)
                // The download can fail before the snapshot body is ready.
                void tail.catch(() => {})
                coldTail = { seq: basis.seq, opSeq: basis.opSeq, take: async () => {
                    const records = await tail
                    if (evidence) observeTail(...evidence)
                    return records
                } }
            }, readScope)
        // Account binding and exact-save admission need their original
        // checkpoint read, followed by its fully scoped operation proof.
        const overlapColdTail = !this.bootstrapped && !connection && !forceTail && !receiptFold && !exactScope &&
            (!this.opts.eraseEvidenceScope || !!scopeAtStart) &&
            !this.opts.guardedSaves && !this.publication && !this.ordinarySnapshot &&
            !this.imagePublication && !this.pendingOps.length
        let snap = await readSnapshot(sinceSnapshot, overlapColdTail)
        if (!active()) return false
        if (wantsOrdinaryBasis && checkpoint?.recoverableSnapshot && checkpoint.kind === 'unchanged' &&
            sinceSnapshot !== undefined && (!previousOrdinary ||
                previousOrdinary.authority !== snapshotAuthority || previousOrdinary.snapshotSeq !== checkpoint.seq ||
                previousOrdinary.snapshotOpSeq !== checkpoint.opSeq)) {
            // A cached body can draw an immediate view but cannot prove a
            // write. Fetch its checkpoint when a pending save needs that proof.
            sinceSnapshot = undefined
            snap = await readSnapshot()
            if (!active()) return false
        }
        if (exactScope && sinceSnapshot === undefined) this.readScopedExactCheckpoint = true
        const verifyAuthority = () => {
            if (this.tracksRelayAuthority && (
                (this.checkpointRelayAuthority && !observed) ||
                (!receiptFold && this.pendingOps.length &&
                    (this.pendingRelayAuthority ?? null) !== (observed ?? null))
            )) throw this.heldForRelayAuthority()
        }
        verifyAuthority()
        const knownAuthority = this.checkpointRelayAuthority ??
            (receiptFold?.scope && previousOrdinary?.scope === receiptFold.scope ? previousOrdinary.authority : null)
        const newAuthority = !!observed && knownAuthority !== observed
        let resetExactAuthority = belongsToNewExactAuthority()
        let resetInkHistory = (freshBootstrap || newAuthority || belongsToNewImageAuthority() || resetExactAuthority) && this.bootstrapped
        let reset = resetInkHistory || (forcePhotoCheckpoint && this.bootstrapped)
        if (reset && sinceSnapshot !== undefined) {
            // Sequence counters are meaningful only in their own incarnation.
            // After an authoritative restart read all data, never merge the old cached page.
            sinceSnapshot = undefined
            snap = await readSnapshot()
        }
        if (!active()) return false
        if (resetExactAuthority && (!checkpoint || !isImagePublicationAuthority(snapshotAuthority) ||
            exactScope !== snapshotScope)) throw this.heldForRelayAuthority()
        // An unseeded legacy blob has no stored checkpoint sequence. A
        // zero-cursor body can still carry current bytes while storage is paused.
        if (snap && sinceSnapshot !== undefined && snap.seq <= sinceSnapshot && !(snap.seq === 0 && sinceSnapshot === 0)) {
            resetInkHistory = true
            snap = null
        }
        // An ops-only page has no snapshot body to reread after reopening.
        // Rebuild it from the beginning of its stamped log on this same GET.
        const warmEmptyReplacement = verifyWarmExactCheckpoint && checkpoint?.kind === 'empty' && !snap &&
            !!exactScope && exactScope === snapshotScope && isImagePublicationAuthority(snapshotAuthority)
        const reverifyEmpty = warmEmptyReplacement || (this.bootstrapped && !previousExact && !this.lastSnapshotSeq &&
            !this.pendingOps.length && mayStageExact && checkpoint?.kind === 'empty' && !snap &&
            this.replayedEmptyExact?.authority !== snapshotAuthority)
        const reverifyOrdinaryEmpty = wantsOrdinaryBasis && this.bootstrapped && checkpoint?.recoverableSnapshot &&
            checkpoint.kind === 'empty' && !snap &&
            (!previousOrdinary || previousOrdinary.snapshotSeq !== 0 || previousOrdinary.authority !== snapshotAuthority)
        let replayedFromStart = !this.bootstrapped || reset || reverifyEmpty || !!reverifyOrdinaryEmpty
        // A live socket covers edits accepted after this checkpoint was read.
        const skipTail = !freshBootstrap && !forceTail && !reset && !verifyWarmExactCheckpoint && sinceSnapshot === undefined && snap?.complete === true &&
            connection !== undefined && connection === this.transport.pageEventsConnection &&
            this.pendingOps.length === 0
        let records: OpRecord[]
        let earlyTail = false
        try {
            const tailAuthorityExpected = expectedAuthority ?? observed ?? (resetExactAuthority ? snapshotAuthority : undefined)
            if (skipTail) records = []
            else if (snap && coldTail?.seq === snap.seq && coldTail.opSeq === snap.opSeq && tailAuthorityExpected === undefined) {
                readScope = scopeAtStart ?? readScope
                records = await coldTail.take()
                this.verifyPullScope(readScope)
                earlyTail = true
            } else {
                records = await this.transport.opsSince!(this.docId, this.pageId,
                    snap?.opSeq ?? (replayedFromStart ? 0 : this.opCursor), snap?.seq ?? (replayedFromStart ? 0 : this.lastSnapshotSeq),
                    observeTail, tailAuthorityExpected, readScope)
            }
        } catch (e) {
            if (!active()) return false
            this.verifyPullScope(readScope)
            if (!(e instanceof EngineFailure) || (e.error._tag !== 'OpsTruncated' && e.error._tag !== 'CheckpointChanged')) throw e
            // The checkpoint may have advanced between the snapshot and tail requests.
            resetInkHistory = true
            snapshotAuthority = snapshotScope = tailAuthority = tailScope = undefined
            checkpoint = undefined
            mayStageExact = false
            legacyPhotoTail = false
            replayedFromStart = true
            snap = await readSnapshot()
            if (!active()) return false
            resetExactAuthority ||= belongsToNewExactAuthority()
            reset ||= this.bootstrapped && (belongsToNewImageAuthority() || resetExactAuthority)
            records = await this.transport.opsSince!(this.docId, this.pageId, snap?.opSeq ?? 0, snap?.seq ?? 0,
                observeTail, expectedAuthority ?? observed ?? (resetExactAuthority ? snapshotAuthority : undefined), readScope)
        }
        while (this.localEdit) await this.localEdit.catch(() => {})
        if (!active()) return false
        this.verifyPullScope(readScope)
        if (freshBootstrap && !snap && checkpoint?.kind !== 'empty') {
            throw new EngineFailure({ _tag: 'DeviceUnreachable', cause: 'Could not confirm the current page' })
        }
        if (forcePhotoCheckpoint && !this.imagePublication && !this.photoReady(gen)) return false
        if (receiptFold?.scope && (snapshotScope !== receiptFold.scope || tailScope !== receiptFold.scope ||
            snapshotAuthority !== tailAuthority ||
            (expectedAuthority !== undefined && tailAuthority !== expectedAuthority))) throw this.heldForRelayAuthority()
        if (resetExactAuthority && (this.pendingOps.length || exactScope !== tailScope || exactScope !== snapshotScope ||
            this.opts.scopedExactSaveScope?.() !== exactScope || !isImagePublicationAuthority(snapshotAuthority) ||
            snapshotAuthority !== tailAuthority || !(checkpoint?.kind === 'snapshot' && snap || checkpoint?.kind === 'empty' && !snap))) {
            throw this.heldForRelayAuthority()
        }
        verifyAuthority()

        const inkAuthority = snapshotAuthority === tailAuthority ? snapshotAuthority : undefined
        const ordinaryReadAuthority = isImagePublicationAuthority(inkAuthority) && snapshotScope === tailScope
            ? { authority: inkAuthority, scope: snapshotScope } : undefined
        // Earlier photo relays can prove an empty numeric range separately.
        // Their unstamped operations must never become part of a photo.
        const checkpointAlone = skipTail || (legacyPhotoTail && records.length === 0)
        const imageAuthority = checkpointAlone ? snapshotAuthority : inkAuthority
        const verifiedSnapshotScope = snapshotScope === this.opts.eraseEvidenceScope?.() &&
            (!scopeAtStart || scopeAtStart === snapshotScope) ? snapshotScope : undefined
        const scope = verifiedSnapshotScope === tailScope ? verifiedSnapshotScope : undefined
        const photoReadScope = skipTail ? verifiedSnapshotScope : scope
        const verifiedPhotoOwner = !this.opts.eraseEvidenceScope || photoReadScope !== undefined
        if (forcePhotoCheckpoint && (!verifiedPhotoOwner || !isImagePublicationAuthority(imageAuthority))) {
            this.snapshotAuthority = null
            return false
        }
        const cleanExactRead = !!exactScope && (!!previousExact || mayStageExact || warmEmptyReplacement) && exactScope === snapshotScope &&
            exactScope === this.opts.scopedExactSaveScope?.() &&
            (!this.pendingOps.length || (!!receiptFold && isScopedPublication(this.publication)))
        const batch = records.map((r) => decodeOp(r.op))
        const stampedExactTail = cleanExactRead && !skipTail && snapshotAuthority === tailAuthority && exactScope === tailScope
        const completeExactTail = stampedExactTail && batch.every(op => op?.op === 'add' || op?.op === 'tombstone' ||
                op?.op === 'upsert-object' || op?.op === 'delete-object')
        const offeredOrdinary = checkpoint?.recoverableSnapshot === true
        const stampedOrdinaryTail = offeredOrdinary && !!ordinaryScope &&
            ordinaryScope === this.opts.ordinarySnapshotScope?.() && ordinaryScope === snapshotScope &&
            ordinaryScope === tailScope && !skipTail && snapshotAuthority === tailAuthority &&
            isImagePublicationAuthority(snapshotAuthority) && batch.every(op => op?.op === 'add' || op?.op === 'tombstone' ||
                op?.op === 'upsert-object' || op?.op === 'delete-object')
        const freshOrdinarySnapshot = stampedOrdinaryTail && checkpoint?.kind === 'snapshot' && !!snap &&
            checkpoint.seq === snap.seq && checkpoint.opSeq === snap.opSeq
        // A verified checkpoint can qualify an exact save without replacing
        // local ink repairs made from this same account and relay authority.
        // A receipt fold still needs the actual accepted overlay.
        const canonicalOrdinaryOverlay = freshOrdinarySnapshot && (receiptFold !== undefined ||
            this.ordinaryReadAuthority?.scope !== ordinaryScope ||
            this.ordinaryReadAuthority?.authority !== snapshotAuthority)
        const freshOrdinaryEmpty = stampedOrdinaryTail && checkpoint?.kind === 'empty' && !snap && replayedFromStart
        const renewedOrdinaryBasis = stampedOrdinaryTail && !snap && !reset && !!previousOrdinary &&
            previousOrdinary.authority === snapshotAuthority && previousOrdinary.snapshotSeq === checkpoint?.seq &&
            previousOrdinary.snapshotOpSeq === checkpoint?.opSeq &&
            (checkpoint.kind === 'empty' || (checkpoint.kind === 'unchanged' && sinceSnapshot === checkpoint.seq))
        if (reverifyOrdinaryEmpty && !freshOrdinaryEmpty) throw this.heldForRelayAuthority()
        if (freshOrdinaryEmpty && this.bootstrapped) reset = resetInkHistory = true
        if (mayStageExact && isImagePublicationAuthority(snapshotAuthority) && checkpoint?.kind === 'empty' &&
            (reverifyEmpty || !this.bootstrapped || resetExactAuthority)) {
            this.replayedEmptyExact = { authority: snapshotAuthority, usable: completeExactTail }
        }
        const freshExactSnapshot = cleanExactRead && checkpoint?.kind === 'snapshot' && !!snap &&
            checkpoint.seq === snap.seq && checkpoint.opSeq === snap.opSeq
        const freshExactEmpty = stampedExactTail && checkpoint?.kind === 'empty' && !snap &&
            (!this.bootstrapped || reverifyEmpty || resetExactAuthority)
        if (warmEmptyReplacement && !snap && !freshExactEmpty) {
            // A verified empty snapshot that replaced a cached nonempty
            // page cannot be folded with the old cached revision.
            this.readScopedExactCheckpoint = false
            throw this.heldForRelayAuthority()
        }
        if (reverifyEmpty && !snap && !freshExactEmpty && !freshOrdinaryEmpty && !reset) {
            // A concurrent ordinary edit or a mismatched proof still uses
            // the original ordinary cursor, even if we requested more rows.
            const seen = records.findIndex(record => record.seq > this.opCursor)
            records = seen < 0 ? [] : records.slice(seen)
            batch.splice(0, seen < 0 ? batch.length : seen)
        }
        if (freshExactEmpty && this.bootstrapped) reset = resetInkHistory = true
        const renewedExactSnapshot = cleanExactRead && !reset && !snap && !!previousExact &&
            previousExact.authority === snapshotAuthority && checkpoint?.seq === previousExact.snapshotSeq &&
            checkpoint.opSeq === previousExact.snapshotOpSeq &&
            (checkpoint.kind === 'empty' || (checkpoint.kind === 'unchanged' && sinceSnapshot === checkpoint.seq))
        const candidateSnapshot = snap?.seq ?? (reset ? 0 : this.lastSnapshotSeq)
        const candidateCursor = records.at(-1)?.seq ?? snap?.opSeq ?? (reset ? 0 : this.opCursor)
        const unchangedPhotoFrontier = forcePhotoCheckpoint && !resetInkHistory &&
            candidateSnapshot === this.lastSnapshotSeq && candidateCursor === this.opCursor
        const replacement = snap ? decodeSnapshot(snap.bytes) : null
        let replace = !!snap
        const checkSnapshotEcho = freshOrdinarySnapshot ? !canonicalOrdinaryOverlay : verifyLegacySnapshot || snap?.seq === 0
        if (checkSnapshotEcho && !reset && !freshExactSnapshot &&
            snap && replacement && snap.seq === this.lastSnapshotSeq && !snap.revert) {
            const local = this.baseDoc.serialize()
            // A full read can verify an already accepted local checkpoint
            // without rounding the visible pose again. For an exact basis
            // compare the remote overlay itself, before any local merge.
            const observedOverlay = freshOrdinarySnapshot
                ? replacement.overlay : mergeOverlayDocuments(this.overlay, replacement.overlay)
            replace = replacement.rm.length !== local.length || replacement.rm.some((byte, index) => byte !== local[index]) ||
                JSON.stringify(observedOverlay.shapes) !== JSON.stringify(this.overlay.shapes) ||
                JSON.stringify(observedOverlay.tombstones ?? {}) !== JSON.stringify(this.overlay.tombstones ?? {})
        }
        const replacementDoc = replace && replacement ? RmDocument.parse(replacement.rm) : null
        receiptFold?.verify(snap?.seq ?? (reset || receiptFold.requireSnapshot ? 0 : this.lastSnapshotSeq),
            records.at(-1)?.seq ?? snap?.opSeq ?? (reset ? 0 : this.opCursor), observed)
        // A receipt proves remote durability, not successful local folding.
        // Defer observers and keep a rollback copy until the complete
        // authoritative state exists. A failed fold leaves the outbox visible.
        const guardedView = !!(this.opts.guardedSaves || receiptFold)
        const canonicalGuarded = guardedView && (reset || !!snap || records.length > 0 || this.parkedRepairs.size > 0)
        const liveConnection = connection === this.transport.pageEventsConnection ? connection : undefined
        const resumed = ((!snap && !forcePhotoCheckpoint) || unchangedPhotoFrontier) &&
            !resetInkHistory && previousEvidence && scope && inkAuthority &&
            previousEvidence.scope === scope && previousEvidence.authority === inkAuthority &&
            previousEvidence.snapshotSeq === this.lastSnapshotSeq && previousEvidence.opCursor === this.opCursor &&
            this.confirmedEraseCheckpoint(inkAuthority)
        const scopedCarry = !this.opts.eraseEvidenceScope || (scope !== undefined && (!resetInkHistory || snap !== null))
        const carryErases = (liveConnection !== undefined && inkAuthority !== undefined && scopedCarry) ||
            Boolean(resumed) || (freshExactEmpty && scope !== undefined && inkAuthority !== undefined)
        const prior = canonicalGuarded ? {
            baseDoc: this.baseDoc,
            overlay: this.overlay,
            opCursor: this.opCursor,
            lastSnapshotSeq: this.lastSnapshotSeq,
            overlayVersion: this.overlayVersion,
            authority: this.checkpointRelayAuthority,
            recentInkErases: this.recentInkErases,
            recentInkConnection: this.recentInkConnection,
            recentInkAuthority: this.recentInkAuthority,
        } : null
        const notifications: Array<() => void> = []
        const notify = (fn: () => void) => {
            if (guardedView) notifications.push(fn)
            else fn()
        }
        const notifyPatch = (patch: ViewPatch) => notify(() => this.opts.onPatch(patch))
        const notifyBatch = this.opts.onPatchBatch
            ? (patches: readonly ViewPatch[]) => notify(() => this.opts.onPatchBatch!(patches))
            : undefined
        let nativeBytes: Uint8Array | undefined
        let repaired: boolean
        const repairs: Array<Extract<ViewPatch, { type: 'shape-edited' }>> = []
        if (prior) this.overlay = structuredClone(prior.overlay)
        try {
            if (resumed) {
                this.recentInkErases = new Set(previousEvidence.keys)
            } else if (this.opts.eraseEvidenceScope || resetInkHistory || snap ||
                liveConnection !== this.recentInkConnection || inkAuthority !== this.recentInkAuthority) {
                this.recentInkErases = new Set()
            }
            this.recentInkConnection = liveConnection
            this.recentInkAuthority = inkAuthority
            // Follow one canonical guarded projection. Queued upsert objects
            // can be mutated by native move audit; replaying their mirror move
            // after a post-audit upsert would translate the same shape twice.
            const publishReplacement = replace && !canonicalGuarded ? this.opts.onPatchBatch : undefined
            const auditFolded = replace || canonicalGuarded
            const collectReplacement = auditFolded ? (patch: ViewPatch) => {
                if (patch.type === 'shape-edited') repairs.push(patch)
                else if (!publishReplacement && !canonicalGuarded) notifyPatch(patch)
            } : undefined
            const previous = auditFolded && !snap?.revert && !reset && this.bootstrapped ? this.baseDoc : null
            if (reset) {
                this.baseDoc = RmDocument.empty(this.opts.authorUuid)
                this.overlay = { shapes: [] }
                this.opCursor = this.lastSnapshotSeq = 0
                this.overlayVersion++
            }
            if (trackGuardedAuthority) this.checkpointRelayAuthority = observed ?? null
            if (snap) {
                if (replacement && replacementDoc) {
                    const { rm, overlay } = replacement
                    this.baseDoc = replacementDoc
                    nativeBytes = rm
                    // The explicit revert can rewind versions. Ordinary checkpoints merge
                    // with the existing overlay to retain already-known newer records.
                    this.overlay = snap.revert || reset || freshExactSnapshot || canonicalOrdinaryOverlay
                        ? overlay : mergeOverlayDocuments(this.overlay, overlay)
                    this.overlayVersion++
                }
                this.opCursor = snap.opSeq
                this.lastSnapshotSeq = snap.seq
            }
            const snapshotBase = replace ? this.baseDoc : null
            // A single-patch subscriber also observes the individual changes since
            // this checkpoint. Compare ink after the tail has established ownership.
            const priorInk = replace && !publishReplacement && !canonicalGuarded &&
                batch.some(op => op.op === 'add' || op.op === 'tombstone')
                ? snapshotKnownState(this.baseDoc) : null
            if (records.length) {
                this.applyOpBatch(batch, carryErases, collectReplacement, notifyPatch, notifyBatch)
                this.opCursor = records[records.length - 1]!.seq
            }
            const replayedInk = snapshotBase && snapshotBase !== this.baseDoc
            repaired = auditFolded ? this.runAudit(collectReplacement, {
                previous: replayedInk ? snapshotBase : previous,
                beforeSnapshot: replayedInk ? previous : null,
            }) : false
            if (priorInk) {
                const diff = diffPage(priorInk, this.baseDoc, this.overlay)
                if (diff.foreignAdds.length) notifyPatch({ type: 'ink-added', items: diff.foreignAdds })
                if (diff.foreignDeletes.length) notifyPatch({ type: 'ink-removed', items: diff.foreignDeletes })
            }
            const unchangedEcho = !reset && !snap?.revert && !records.length && !repaired && !repairs.length && snap &&
                receiptFold?.skipReplacement?.(snap.opSeq, nativeBytes)
            if ((replace || reset || canonicalGuarded) && !unchangedEcho) {
                const patch = { type: 'document-replaced' } as const
                if (notifyBatch) notifyBatch([patch])
                else notifyPatch(patch)
            }
            if (!guardedView) for (const repair of repairs) notifyPatch(repair)
        } catch (error) {
            if (prior) {
                this.baseDoc = prior.baseDoc
                this.overlay = prior.overlay
                this.opCursor = prior.opCursor
                this.lastSnapshotSeq = prior.lastSnapshotSeq
                this.overlayVersion = prior.overlayVersion
                this.checkpointRelayAuthority = prior.authority
                this.recentInkErases = prior.recentInkErases
                this.recentInkConnection = prior.recentInkConnection
                this.recentInkAuthority = prior.recentInkAuthority
            }
            throw error
        }
        this.ordinaryReadAuthority = ordinaryReadAuthority
        if (snap || this.lastSnapshotSeq === 0) this.observedSnapshotSeq = this.lastSnapshotSeq
        this.inkEraseEvidence = scope && inkAuthority && this.recentInkErases.size && this.confirmedEraseCheckpoint(inkAuthority)
            ? { scope, authority: inkAuthority, snapshotSeq: this.lastSnapshotSeq, opCursor: this.opCursor, keys: [...this.recentInkErases] }
            : undefined
        const sameImageScope = !!imageScope && this.imagePrefix() === imageScope
        this.snapshotAuthority = sameImageScope && verifiedPhotoOwner && isImagePublicationAuthority(imageAuthority)
            ? imageAuthority : null
        const oldImageAuthority = this.cachedImageAuthority
        this.cachedImageAuthority = imageScope && this.snapshotAuthority
            ? { scope: imageScope, authority: this.snapshotAuthority }
            : undefined
        const photoMetadataChanged = !guardedView &&
            (oldImageAuthority?.scope !== this.cachedImageAuthority?.scope ||
                oldImageAuthority?.authority !== this.cachedImageAuthority?.authority)
        this.admittingRelayAuthority = admittingAuthority ?? (mayStageExact ? snapshotAuthority ?? null : null)
        this.ordinarySnapshotOffered = offeredOrdinary
        this.ordinarySnapshotBasis = ordinaryScope && isImagePublicationAuthority(snapshotAuthority) && checkpoint &&
            (freshOrdinarySnapshot || freshOrdinaryEmpty || renewedOrdinaryBasis)
            ? { scope: ordinaryScope, authority: snapshotAuthority, snapshotSeq: checkpoint.seq,
                snapshotOpSeq: checkpoint.opSeq, cursor: this.opCursor, document: this.baseDoc,
                overlayVersion: this.overlayVersion }
            : undefined
        // A verified snapshot can be retained through the cold socket shortcut.
        // A later stamped tail for the same boundary qualifies it for a write.
        const nextExact = exactScope && isImagePublicationAuthority(snapshotAuthority) && checkpoint &&
            ((freshExactSnapshot && skipTail) || (completeExactTail &&
                (freshExactSnapshot || freshExactEmpty || renewedExactSnapshot)))
            ? { scope: exactScope, authority: snapshotAuthority, snapshotSeq: checkpoint.seq,
                snapshotOpSeq: checkpoint.opSeq, cursor: this.opCursor, document: this.baseDoc,
                overlayVersion: this.overlayVersion, complete: !skipTail, admitted: mayStageExact,
                nativeTextConvergence: checkpoint.nativeTextConvergence === true }
            : undefined
        this.exactCheckpoint = previousExact && nextExact && previousExact.scope === nextExact.scope &&
            previousExact.authority === nextExact.authority && previousExact.snapshotSeq === nextExact.snapshotSeq &&
            previousExact.snapshotOpSeq === nextExact.snapshotOpSeq && previousExact.cursor === nextExact.cursor &&
            previousExact.document === nextExact.document && previousExact.overlayVersion === nextExact.overlayVersion &&
            previousExact.complete === nextExact.complete && previousExact.admitted === nextExact.admitted &&
            previousExact.nativeTextConvergence === nextExact.nativeTextConvergence ? previousExact : nextExact
        if (this.exactCheckpoint) this.scopedViewAuthority = this.exactCheckpoint.authority
        else if (resetExactAuthority || freshExactEmpty) this.scopedViewAuthority = snapshotAuthority
        receiptFold?.complete?.(snap?.opSeq ?? this.opCursor)
        let repaintNeeded = false
        const observeConfirmed = (callback: () => void) => {
            try {
                callback()
            } catch {
                // A paint failure cannot unwind an accepted publication or
                // stop its exact checkpoint and journal retirement. Exceptions
                // from view code can embed note text; don't report their detail.
                this.reportFailure('codec', 'ViewPatch', 'Guarded view observer failed')
                repaintNeeded = true
            }
        }
        for (const callback of notifications) observeConfirmed(callback)
        if (canonicalGuarded) {
            // A superseding projection or native edit can eliminate the old
            // repair. The final audit, not this in-memory set, is authoritative.
            const repairIds = new Set(repairs.map(repair => repair.shapeId))
            for (const id of this.parkedRepairs) if (!repairIds.has(id)) this.parkedRepairs.delete(id)
            for (const repair of repairs) observeConfirmed(() => this.emitGuardedRepair(repair))
        }
        const first = !this.bootstrapped || freshBootstrap
        const clearedEvidence = !this.opts.guardedSaves && previousEvidence && !this.inkEraseEvidence
        const changedCheckpoint = newAuthority || reset || snap || records.length || clearedEvidence || photoMetadataChanged
        if (persistCheckpoint && (first || this.checkpointDirty ||
            (changedCheckpoint && !(guardedView && unchangedPhotoFrontier)))) {
            await this.persist(gen, records.length || repaired ? undefined : nativeBytes)
        }
        if (!active()) return false
        if (first) {
            this.bootstrapped = true
            this.freshBootstrapRequired = false
            if (guardedView) observeConfirmed(() => this.opts.onPageAvailable?.())
            else this.opts.onPageAvailable?.()
        }
        if (repaintNeeded && active()) {
            // One bounded full reconciliation of the visible page. Never retry
            // a partial semantic repair or use repaint as an ack requirement.
            const patch = { type: 'document-replaced' } as const
            observeConfirmed(() => this.opts.onPatchBatch
                ? this.opts.onPatchBatch([patch])
                : this.opts.onPatch(patch))
        }
        this.verifyPullScope(readScope)
        return earlyTail ? { scope: readScope } : skipTail ? 'live' : false
    }

    /** Apply a decoded op batch: ink via the proven differ/reconcile path
     *  (foreign-only patches, overlay repair/detach), overlay via the wall-clock
     *  LWW register (mergeOverlayOp, D7). A patch is emitted only when the merge
     *  actually changed the live overlay — a STALE op (lower version) or our own
     *  echo (equal version) is dropped, so the view never churns or "flips back"
     *  to an older edit. */
    private applyOpBatch(
        batch: Op[],
        carryErases: boolean,
        capture?: (patch: ViewPatch) => void,
        notifyPatch = this.opts.onPatch,
        notifyBatch = this.opts.onPatchBatch,
    ): void {
        const patches: ViewPatch[] = []
        const publish = () => {
            if (patches.length) notifyBatch?.(patches.splice(0))
        }
        const emit = capture ?? ((patch: ViewPatch) => {
            if (notifyBatch && patch.type !== 'shape-edited') {
                patches.push(patch)
                return
            }
            // A repair projects a local write using the state at this point in
            // the pull. Apply earlier paints before handing off the repair.
            publish()
            notifyPatch(patch)
        })
        const inkOps = batch.filter(
            (o): o is AddItemOp | TombstoneOp => o.op === 'add' || o.op === 'tombstone',
        )
        if (inkOps.length > 0) {
            const remote = this.baseDoc.forkForInkEdits()
            const erases = carryErases ? new Set(this.recentInkErases) : undefined
            applyInkDeltas(remote, inkOps, erases)
            if (erases) this.recentInkErases = erases
            if (capture) {
                // Checkpoint replacement audits only after the native and
                // overlay sides of the tail are both present.
                this.baseDoc = remote
                this.overlayVersion++
            } else {
                this.integrateRemote(remote, emit)
            }
        }
        for (const op of batch) {
            if (op.op !== 'upsert-object' && op.op !== 'delete-object') continue
            const before = this.overlay.shapes.find((s) => s.shapeId === op.id)
            const deletedAt = this.overlay.tombstones?.[op.id]
            const result = mergeOverlayOp(this.overlay, op)
            if (deletedAt !== this.overlay.tombstones?.[op.id]) this.overlayVersion++
            if (result.kind === 'none') continue // stale / idempotent echo: no churn
            if (result.kind === 'upsert') {
                // suppress a no-op echo: the winning upsert is value-identical to
                // what we already render (our own edit round-tripping back).
                if (before && shapesEqual(before, result.shape)) continue
                this.overlayVersion++
                emit({ type: 'shape-upserted', shape: result.shape })
            } else {
                if (!result.existed) continue // tombstone recorded, nothing to un-render
                this.overlayVersion++
                emit({ type: 'shape-removed', shapeId: result.shapeId })
            }
        }
        publish()
    }

    /** Diff a fresh remote doc against our base; ADOPT it; then emit patches. */
    private integrateRemote(remote: RmDocument, emit: (patch: ViewPatch) => void): void {
        const known = snapshotKnownState(this.baseDoc)
        // device MOVES (tombstone + re-add with moveId) first: rewrite the
        // overlay refs to the successors so the diff below never classifies
        // a move as an erase (text truncation, spurious detach)
        const rewrites = applyMoveRewrites(this.baseDoc, remote, this.overlay)
        for (const [shapeId, delta] of rewrites.moved) {
            emit({ type: 'shape-moved', shapeId, dx: delta.dx, dy: delta.dy })
        }
        const diff = diffPage(known, remote, this.overlay)
        // Adopt before emitting: the ink-added handler re-walks
        // session.document to render new items, so emitting while the
        // session still exposed the old base would find nothing and the
        // stroke would silently never render.
        this.baseDoc = remote
        this.overlayVersion++
        for (const shapeId of rewrites.detached) emit({ type: 'shape-detached', shapeId })
        if (diff.foreignAdds.length > 0) emit({ type: 'ink-added', items: diff.foreignAdds })
        if (diff.foreignDeletes.length > 0) {
            emit({ type: 'ink-removed', items: diff.foreignDeletes })
        }
        for (const decision of reconcilePolicy(diff, this.overlay)) {
            if (decision.type === 'repair') {
                emit({ type: 'shape-edited', shapeId: decision.shapeId, edit: decision.edit })
            } else if (decision.type === 'remove') {
                this.overlay.shapes = this.overlay.shapes.filter((s) => s.shapeId !== decision.shapeId)
                emit({ type: 'shape-removed', shapeId: decision.shapeId })
            } else {
                const shape = this.overlay.shapes.find((s) => s.shapeId === decision.shapeId)
                if (shape) shape.state = 'detached'
                emit({ type: 'shape-detached', shapeId: decision.shapeId })
            }
        }
        this.runAudit(emit, { reconciledMoves: rewrites })
    }

    /**
     * Absolute overlay-vs-document consistency (see auditOverlay). Returns
     * true when the overlay was mutated and should be persisted.
     */
    private runAudit(
        emit = (patch: ViewPatch) => this.opts.onPatch(patch),
        { previous = null, beforeSnapshot, reconciledMoves }: {
            previous?: RmDocument | null
            beforeSnapshot?: RmDocument | null
            reconciledMoves?: ReturnType<typeof applyMoveRewrites>
        } = {},
    ): boolean {
        let changed = false
        const rewrites = reconciledMoves ?? applyMoveRewrites(previous, this.baseDoc, this.overlay, beforeSnapshot)
        if (!reconciledMoves) {
            if (rewrites.changed) {
                changed = true
                this.overlayVersion++
            }
            for (const [shapeId, delta] of rewrites.moved) {
                emit({ type: 'shape-moved', shapeId, dx: delta.dx, dy: delta.dy })
            }
            for (const shapeId of rewrites.detached) emit({ type: 'shape-detached', shapeId })
        }
        for (const decision of auditOverlay(this.baseDoc, this.overlay)) {
            if (decision.type === 'remove') {
                this.overlay.shapes = this.overlay.shapes.filter(
                    (s) => s.shapeId !== decision.shapeId,
                )
                changed = true
                this.overlayVersion++
                emit({ type: 'shape-removed', shapeId: decision.shapeId })
            } else if (decision.type === 'detach') {
                const shape = this.overlay.shapes.find((s) => s.shapeId === decision.shapeId)
                if (shape) {
                    shape.state = 'detached'
                    changed = true
                    this.overlayVersion++
                }
                emit({ type: 'shape-detached', shapeId: decision.shapeId })
            } else {
                emit({
                    type: 'shape-edited',
                    shapeId: decision.shapeId,
                    edit: decision.edit,
                })
            }
        }
        if (rewrites.rebindDetached()) {
            changed = true
            this.overlayVersion++
        }
        return changed
    }
}

/** A bounded message string for a failure report — never note content. */
function errorMessage(e: unknown): string {
    if (e instanceof Error) return e.message
    return String(e)
}

/** Deep value-equality of two overlay shapes (stable field order, so JSON is a
 *  safe comparison) — used to suppress echoes of our own upserts without
 *  dropping a genuinely-different concurrent edit to the same id. */
function shapesEqual(a: OverlayShape, b: OverlayShape): boolean {
    const tuple = (s: OverlayShape) =>
        JSON.stringify([s.kind, s.props, s.x, s.y, s.rotation, s.coordinateSpace, s.opacity, s.opacityVersion, s.rendered, s.renderRevision, s.state, s.browserIndex, s.browserIndexVersion])
    return tuple(a) === tuple(b)
}

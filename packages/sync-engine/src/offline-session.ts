/**
 * OfflineSession: local-first page session. Edits a local replica
 * ({ baseBytes, baseRevision, pendingOps, overlay }) persisted in
 * KeyValueStorage; reconcile() syncs with the tablet as a peer, tolerant of any offline duration.
 */

import { encodePublicationBytes, newPublicationId, type BrowserPublication } from './browser-publication'
import { RmDocument, type CrdtId } from '@weft/rm-format'
import { NativeTextReferenceConflict, acceptedTextEdit, applyOps, captureTextReferences, mapRootTextReferences, nativeTextPlanBasis, publicationTextReferences, type ApplyOptions, type ImageMoveOp, type LocalOp, type RootTextEdit } from './apply-ops'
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
import { decodeSnapshot, encodeSnapshot, encodeSnapshotBatch } from './snapshot'
import { applyMoveRewrites, auditOverlay, reconcile as reconcilePolicy } from './reconciler'
import { sameBytes, type KeyValueStorage, type StoragePair } from './storage'
import type { OpRecord, PageEvent, Transport } from './transport'
import {
    EngineFailure,
    type FailureReport,
    type ItemRef,
    type OverlayDocument,
    type OverlayShape,
    type ViewPatch,
} from './types'

function decodePending(bytes: Uint8Array): {
    ops: LocalOp[]; publication: BrowserPublication | undefined; authority: string | null | undefined
} {
    const saved = JSON.parse(new TextDecoder().decode(bytes))
    const ops = Array.isArray(saved) ? saved : saved?.version === 1 ? saved.ops : null
    if (!Array.isArray(ops) || !ops.every(op => op && typeof op.type === 'string')) {
        throw new Error('Invalid pending save queue')
    }
    const publication = Array.isArray(saved) ? undefined : saved.publication as BrowserPublication
    if (publication && (
        typeof publication.id !== 'string' || typeof publication.payload !== 'string' ||
        (publication.kind !== 'ops' && publication.kind !== 'snapshot') ||
        !Number.isSafeInteger(publication.count) || publication.count < 1 || publication.count > ops.length ||
        !Number.isSafeInteger(publication.baseSeq) || publication.baseSeq < 0
    )) throw new Error('Invalid prepared save')
    const authority = Array.isArray(saved) ? undefined : saved.authority as unknown
    if (authority !== undefined && authority !== null && typeof authority !== 'string') {
        throw new Error('Invalid pending relay authority')
    }
    return { ops, publication, authority: authority === undefined ? publication?.relayEpoch : authority }
}

function encodePending(ops: LocalOp[], publication?: BrowserPublication, authority?: string | null): Uint8Array {
    return new TextEncoder().encode(JSON.stringify(publication || authority !== undefined
        ? { version: 1, ops, publication, authority } : ops))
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
    inkEraseEvidence?: InkEraseEvidence
}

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
    | { state: 'held'; ops: number }
    | { state: 'error'; detail: string }

export interface OfflineSessionOptions extends ApplyOptions {
    clientId: string
    onPatch: (patch: ViewPatch) => void
    /** Batch paint notifications from an op pull. Snapshots, standalone audits
     * and edits that initiate a local repair still use onPatch. */
    onPatchBatch?: (patches: readonly ViewPatch[]) => void
    onStatus?: (status: SyncStatus) => void
    onPageAvailable?: () => void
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
    /** The visible editor may still have an edit not yet staged in the engine. */
    canApplyGuardedRepair?: (basis: OverlayShape) => boolean
}

export class OfflineSession {
    private baseDoc!: RmDocument
    private baseRevision = ''
    private pendingOps: LocalOp[] = []
    private publication: BrowserPublication | undefined
    private checkpointRelayAuthority: string | null = null
    private pendingRelayAuthority: string | null | undefined
    private confirmedPrefix = 0
    private readonly parkedRepairs = new Set<string>()
    private deferredOrphan = false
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
    // Carry unmatched erases only within one live checkpoint and connection.
    private recentInkErases = new Set<string>()
    private recentInkConnection: object | undefined
    private recentInkAuthority: string | undefined
    private inkEraseEvidence: InkEraseEvidence | undefined
    private observedSnapshotSeq: number | undefined
    private bootstrapped = false
    private inflight: Promise<void> | null = null
    private localEdit: Promise<unknown> | null = null
    private unsubscribe: (() => void) | null = null
    private retryTimer: ReturnType<typeof setInterval> | null = null
    private disposed = false
    private drainingWrites = false
    private readonly checkpointWrites = new Set<Promise<void>>()
    /** Mutable shadow of opts.cachePrimary: a queued cross-tab lock can
     *  promote this session when the previous primary's tab closes. */
    private cachePrimary = true

    private constructor(
        private readonly storage: KeyValueStorage,
        private readonly transport: Transport,
        readonly docId: string,
        readonly pageId: string,
        private readonly opts: OfflineSessionOptions,
    ) {}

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
        const session = new OfflineSession(storage, transport, docId, pageId, opts)
        session.cachePrimary = opts.cachePrimary ?? true
        await session.load()
        await session.adoptOrphanPending()
        // the page may have changed while NO session was watching (tablet
        // moves/erases of our rendered shapes): audit before the view binds
        if (session.runAudit(patch => {
            if ((opts.guardedSaves || session.publication) && patch.type === 'shape-edited') session.emitGuardedRepair(patch)
            else opts.onPatch(patch)
        })) await session.persist()
        if (session.bootstrapped || session.pendingOps.length) opts.onPageAvailable?.()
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

    private pendingKey(): string {
        return this.key(`pending/${this.opts.authorUuid}`)
    }

    private get tracksRelayAuthority(): boolean {
        return !!(this.opts.guardedSaves && this.transport.usesRelayIncarnation)
    }

    private heldForRelayAuthority(): EngineFailure {
        return new EngineFailure({ _tag: 'GuardedSaveHeld', cause: 'Native edits stay local until their relay authority can be verified' })
    }

    private async load(): Promise<void> {
        const [baseBytes, stateRaw] = this.diskCheckpoint = await this.storage.getPair(this.key('base'), this.key('state'))
        // per-author key: two tabs can never clobber each other's unflushed ops
        const pendingRaw = await this.storage.get(this.pendingKey())
        if (pendingRaw) {
            const saved = decodePending(pendingRaw)
            this.pendingOps = saved.ops
            this.publication = saved.publication
            this.pendingRelayAuthority = saved.authority
        }
        if (baseBytes && stateRaw) {
            // local replica exists: offline-capable immediately
            this.baseDoc = RmDocument.parse(baseBytes)
            const state = JSON.parse(new TextDecoder().decode(stateRaw)) as PersistedState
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
            // LEGACY migration: pending ops used to live in the state blob.
            // Only the cache primary adopts them (a second tab adopting too
            // would double-flush; each applyOps run mints fresh ids, so the
            // strokes would duplicate). persist() below rewrites the state
            // without the field, so this runs at most once.
            if (this.cachePrimary && state.pendingOps?.length) {
                this.pendingOps.push(...state.pendingOps)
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
            ...(!this.opts.guardedSaves && !this.publication && this.observedSnapshotSeq !== undefined
                ? { observedSnapshotSeq: this.observedSnapshotSeq } : {}),
            ...(this.inkEraseEvidence ? { inkEraseEvidence: this.inkEraseEvidence } : {}),
            ...(this.tracksRelayAuthority && { relayAuthority: this.checkpointRelayAuthority }),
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
        if ((expected[0] === null) !== (expected[1] === null) ||
            ![this.lastSnapshotSeq, this.opCursor].every(value => Number.isSafeInteger(value) && value >= 0)) {
            throw new Error('Cannot replace incomplete checkpoint')
        }
        if (expected[1]) {
            const previous = JSON.parse(new TextDecoder().decode(expected[1])) as PersistedState
            const oldSnapshot = previous.lastSnapshotSeq ?? 0
            const oldCursor = previous.opCursor ?? 0
            const changedAuthority = this.tracksRelayAuthority && !!this.checkpointRelayAuthority &&
                previous.relayAuthority !== this.checkpointRelayAuthority
            if (![oldSnapshot, oldCursor].every(value => Number.isSafeInteger(value) && value >= 0) ||
                (!changedAuthority && (this.lastSnapshotSeq < oldSnapshot || this.opCursor < oldCursor ||
                    (this.lastSnapshotSeq === oldSnapshot && this.opCursor === oldCursor &&
                        (!sameBytes(checkpoint[0][1], expected[0]) || !sameBytes(checkpoint[1][1], expected[1])))))) {
                throw new Error('Cannot replace checkpoint: relay frontier changed')
            }
        }
        const result = await this.storage.commitSave({ expected, checkpoint, ...(queue ? { queue } : {}), mayWrite })
        if (result === 'conflict') throw new Error('Another tab saved a newer checkpoint. Reopen this page to retry.')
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
        const write = (this.opts.guardedSaves || this.publication)
            ? this.commitGuardedCheckpoint(checkpoint, active).then(() => {})
            : this.storage.setPair(...checkpoint, active)
        this.checkpointWrites.add(write)
        try {
            await write
            if (active()) this.checkpointDirty = false
        } finally {
            this.checkpointWrites.delete(write)
        }
    }

    /** Keep queue mutations ordered while a transfer waits for storage commit. */
    private writePending<T>(fn: () => Promise<T>): Promise<T> {
        const write = this.pendingWrites.then(fn)
        this.pendingWrites = write.then(() => {}, () => {})
        return write
    }

    /** Durably record this session's own unflushed ops (every session,
     *  primary or not — the key is per-author, so there is no contention).
     *  An empty queue DELETES the key: orphan scans and the replica sweep
     *  then see a clean page. */
    private async persistPending(): Promise<void> {
        if (this.pendingOps.length === 0) {
            await this.storage.delete(this.pendingKey())
            return
        }
        await this.storage.set(
            this.pendingKey(),
            encodePending(this.pendingOps, this.publication, this.pendingRelayAuthority),
        )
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
        for (const key of await this.storage.keys(prefix)) {
            if (this.disposed) return
            const author = key.slice(prefix.length)
            if (author === this.opts.authorUuid) continue
            await this.opts.adoptOrphanAuthor(author, async () => {
                const raw = await this.storage.get(key)
                if (!raw) return
                let saved: ReturnType<typeof decodePending>
                try { saved = decodePending(raw) } catch { return } // keep unreadable bytes
                const { ops, publication, authority } = saved
                while (this.localEdit) await this.localEdit.catch(() => {})
                await this.writePending(async () => {
                    if (this.disposed) return
                    if (ops.length === 0) {
                        await this.storage.delete(key)
                        return
                    }
                    // An immutable prefix cannot be inserted behind other edits.
                    if (this.pendingOps.length && (publication ||
                        (this.tracksRelayAuthority && authority !== this.pendingRelayAuthority))) {
                        this.deferredOrphan = true
                        return
                    }
                    const combined = [...this.pendingOps, ...ops]
                    const adopted = publication ?? this.publication
                    const combinedAuthority = this.pendingOps.length ? this.pendingRelayAuthority : authority
                    await transfer(this.pendingKey(), encodePending(combined, adopted, combinedAuthority), key)
                    this.pendingRelayAuthority = combinedAuthority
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
        await this.persist()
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
        return `${this.baseRevision}|${this.pendingVersion}|${this.overlayVersion}`
    }

    private buildView(): { doc: RmDocument; overlay: OverlayDocument; mintedText?: Map<string, CrdtId> } {
        try {
            return this.buildPendingView()
        } catch (error) {
            if (!(error instanceof NativeTextReferenceConflict)) throw error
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
        const pending = this.confirmedPrefix
            ? this.pendingOps.slice(this.confirmedPrefix).map(op => this.publication?.textRefs
                ? acceptedTextEdit(op, this.publication.textRefs) : op)
            : this.pendingOps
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
    }

    get currentOverlay(): OverlayDocument {
        return this.buildView().overlay
    }

    get pendingCount(): number {
        return this.pendingOps.length
    }

    /** Return only this author's committed outbox. Reading does not retry,
     * clear or interpret the immutable publication. */
    async readGuardedOutbox(): Promise<Uint8Array | null> {
        return this.opts.guardedSaves && !this.disposed ? this.storage.get(this.pendingKey()) : null
    }

    /** Reconcile must not publish the in-memory queue until its local write
     *  commits. A failed write leaves the edits for an explicit save retry or
     *  a later apply, both of which persist the entire queue. */
    private async commitPendingEdits(): Promise<void> {
        this.pendingLocallyCommitted = false
        await this.persistPending()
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

    /** Capture before any controller awaits: numeric slots belong to the current edited view. */
    captureRootTextEdit(edit: RootTextEdit, basis?: RootTextEdit): RootTextEdit {
        if (!this.opts.guardedSaves || edit.textIntentId) return edit
        const intent = newPublicationId()
        let captured: RootTextEdit
        if (basis?.textIntentId) {
            const held = this.capturedRootText.get(basis.textIntentId)
            if (!held) throw new NativeTextReferenceConflict('Rendered native text basis is unavailable')
            const references = new Map(basis.deleteKeys?.map((key, i) => [key, held.deleteKeys![i]!]))
            captured = {
                ...mapRootTextReferences(edit, key => {
                    const ref = references.get(key)
                    if (ref === undefined) throw new NativeTextReferenceConflict('Rendered native character is unavailable')
                    return ref
                }),
                textIntentId: intent,
            }
        } else {
            const view = this.buildView()
            captured = captureTextReferences(view.doc, edit, intent, view.mintedText ?? new Map())
        }
        this.capturedRootText.set(captured.textIntentId!, captured)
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
                beforeEnqueue?.()
                let pendingAuthority = this.pendingRelayAuthority
                if (this.tracksRelayAuthority) {
                    if (!this.pendingOps.length) pendingAuthority = authority
                    else if (pendingAuthority !== authority) pendingAuthority = null
                }
                const next = captured.map(op => op.type === 'edit-root-text' && op.textIntentId
                    ? this.capturedRootText.get(op.textIntentId) ?? op : op)
                if (next.some(op => op.type === 'edit-root-text' && op.expectedTextBasis !== undefined)) {
                    // A failed write must not leave a partially enqueued rich
                    // plan in memory for the next commit to enqueue again.
                    const pending = [...this.pendingOps, ...next]
                    await this.storage.set(this.pendingKey(), encodePending(pending, this.publication, pendingAuthority))
                    this.pendingRelayAuthority = pendingAuthority
                    this.pendingOps = pending
                    this.pendingLocallyCommitted = true
                    this.pendingVersion++
                } else {
                    this.pendingRelayAuthority = pendingAuthority
                    this.pendingOps.push(...next)
                    this.pendingVersion++
                    await this.commitPendingEdits()
                }
            })
        } finally {
            for (const op of captured) if (op.type === 'edit-root-text') this.releaseCapturedRootText(op)
        }
        if (this.disposed) return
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
    async applyStableLocalBatch<T>(plan: (stage: (op: LocalOp) => void) => T): Promise<T> {
        const previous = this.localEdit ?? this.pendingWrites
        const work = previous.catch(() => {}).then(() => this.writePending(async () => {
            const start = this.pendingOps.length
            const wasCommitted = this.pendingLocallyCommitted
            try {
                const result = plan((op) => {
                    this.pendingOps.push(op)
                    this.pendingVersion++
                })
                const changed = this.pendingOps.length !== start
                if (changed) await this.commitPendingEdits()
                return { result, changed }
            } catch (error) {
                this.pendingOps.splice(start)
                this.pendingVersion++
                this.pendingLocallyCommitted = wasCommitted
                throw error
            }
        }))
        const gate = work.finally(() => {
            if (this.localEdit === gate) this.localEdit = null
        })
        this.localEdit = gate
        const { result, changed } = await gate
        if (changed && !this.disposed) {
            this.status({ state: 'pending', ops: this.pendingOps.length })
            void this.reconcile()
        }
        return result
    }

    /** Push local edits and pull peer changes, serialized for this page. */
    reconcile(): Promise<void> {
        if (this.disposed) return Promise.resolve()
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
            // A saved request may already have committed. Resolve it before
            // observing new state and minting more IDs from raw actions.
            if (this.publication || this.opts.guardedSaves) {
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
                this.status(this.pendingOps.length ? { state: 'pending', ops: this.pendingOps.length } : { state: 'synced' })
                if (retry) this.scheduleQuickRetry()
                else if (this.pendingOps.length || this.deferredOrphan) void this.reconcile()
                else this.quickRetryBackoff = 1_000
                return
            }
            // pull BEFORE push: caught up to the head first means a snapshot we
            // publish for an incomplete op reflects all foreign state, and the
            // common case (foreign changes, no local pending) is one round-trip.
            const skippedTail = await this.pullOps(gen)
            await this.pendingWrites
            if (skippedTail && this.pendingOps.length && gen === this.generation && !this.disposed) {
                await this.pullOps(gen)
                await this.pendingWrites
            }
            if (gen !== this.generation || this.disposed || !this.pendingLocallyCommitted) return
            await this.pushPendingOps(gen)
            if (gen !== this.generation || this.disposed || !this.pendingLocallyCommitted) return
            this.quickRetryBackoff = 1_000
            this.status(
                this.pendingOps.length
                    ? { state: 'pending', ops: this.pendingOps.length }
                    : { state: 'synced' },
            )
        } catch (e) {
            if (gen !== this.generation || this.disposed || !this.pendingLocallyCommitted) return
            if (e instanceof EngineFailure && e.error._tag === 'GuardedSaveHeld' && this.pendingOps.length) {
                this.status({ state: 'held', ops: this.pendingOps.length })
            } else if (e instanceof EngineFailure &&
                (e.error._tag === 'DeviceUnreachable' || e.error._tag === 'GuardedSaveHeld')) {
                this.status({ state: 'offline', ops: this.pendingOps.length })
            } else {
                this.status({ state: 'error', detail: String(e) })
                const tag = e instanceof EngineFailure ? e.error._tag : 'Unknown'
                const kind = e instanceof EngineFailure ? 'engine' : 'codec'
                this.reportFailure(kind, tag, errorMessage(e), { pendingOps: this.pendingOps.length })
            }
            // Un-pushed local edits must not sit out the full 15s retry tick;
            // retry on a short exponential fuse instead. Success resets it above.
            if (this.pendingOps.length > 0) this.scheduleQuickRetry()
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

    private async preparePublication(gen: number): Promise<void> {
        // Reading a clean page needs no write capability; only a durable
        // draft needs a guarded relay before it can leave this browser.
        if (this.disposed || gen !== this.generation || !this.pendingOps.length || this.publication) return
        await this.writePending(async () => {
            if (this.disposed || gen !== this.generation || !this.pendingOps.length || this.publication) return
            const relayEpoch = this.checkpointRelayAuthority
            if (this.tracksRelayAuthority && (!relayEpoch || this.pendingRelayAuthority !== relayEpoch)) {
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
                    : encodePublicationBytes(encodeSnapshotBatch({ snapshot: encodeSnapshot(doc.serialize(), overlay), deltas: blobs, author })),
            }
            await this.storage.set(this.pendingKey(), encodePending(this.pendingOps, publication, this.pendingRelayAuthority))
            this.publication = publication
        })
    }

    /** true means retry with backoff; only an explicit unaccepted stale
     * response permits throwing away wire bytes or preparing a new request. */
    private async deliverPublication(gen: number): Promise<boolean> {
        const publication = this.publication
        const active = () => !this.disposed && gen === this.generation && this.publication === publication
        if (!publication || !active()) return false
        const receipt = await this.transport.publishBrowserSave!(this.docId, this.pageId, publication)
        if (!active()) return false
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
                verify: (seq, cursor) => {
                    const present = receipt.kind === 'ops' ? cursor >= receipt.lastSeq : seq >= receipt.seq
                    if (!present) throw new Error('Relay save is not yet readable')
                },
                complete: () => {
                    // Hide the optimistic copy only after the authority has
                    // been folded successfully, before the view is notified.
                    this.confirmedPrefix = publication.count
                    this.pendingVersion++
                },
            }, false)
        }
        await this.writePending(async () => {
            if (!active()) return
            const rest = receipt.kind === 'stale' ? this.pendingOps : this.pendingOps.slice(publication.count)
                .map(op => publication.textRefs ? acceptedTextEdit(op, publication.textRefs) : op)
            const queue = rest.length ? encodePending(rest, undefined, this.pendingRelayAuthority) : null
            // Persist the proven replacement basis and retire the request in
            // the same transaction, including when the request was rejected.
            if (!await this.commitGuardedCheckpoint(this.checkpointEntries(), active, {
                key: this.pendingKey(), bytes: queue,
            })) return
            this.checkpointDirty = false
            if (receipt.kind !== 'stale' && publication.textRefs) {
                for (const [id, edit] of this.capturedRootText) {
                    this.capturedRootText.set(id, acceptedTextEdit(edit, publication.textRefs) as RootTextEdit)
                }
            }
            this.pendingOps = rest
            if (!rest.length) this.pendingRelayAuthority = undefined
            this.publication = undefined
            this.confirmedPrefix = 0
            this.pendingVersion++
        })
        return receipt.kind === 'stale'
    }

    /** Push pending local ops as commutative deltas. opCursor is NOT advanced
     *  here: pullOps replays our own ops idempotently (so an interleaved foreign
     *  op with a lower seq is never skipped). */
    private async pushPendingOps(gen: number): Promise<void> {
        if (this.pendingOps.length === 0) return
        const baseRevision = this.observedSnapshotSeq === this.lastSnapshotSeq
            && (this.opCursor > 0 || this.lastSnapshotSeq > 0)
            ? `ops:${this.opCursor}+${this.lastSnapshotSeq}`
            : undefined
        const ops = [...this.pendingOps]
        const doc = RmDocument.parse(this.baseDoc.serialize())
        const overlay = structuredClone(this.overlay)
        const { deltas, complete } = applyOps(doc, overlay, ops, this.opts)
        const blobs = deltas.map(encodeOp)
        if (blobs.length > 0) {
            await this.transport.appendOps!(
                this.docId,
                this.pageId,
                blobs,
                this.opts.historyAuthor ?? this.opts.authorUuid,
            )
        }
        let committed = false
        while (this.localEdit) await this.localEdit.catch(() => {})
        await this.writePending(async () => {
            // The watchdog may have replaced this run during the relay call
            // or while this acknowledgement waited for a queue transfer.
            if (gen !== this.generation || this.disposed) return
            this.baseDoc = doc
            this.overlay = overlay
            this.pendingOps = this.pendingOps.slice(ops.length)
            this.pendingVersion++
            this.overlayVersion++
            committed = true
            // Drop acknowledged ops durably before publishing the snapshot.
            await this.persistPending()
        })
        if (!committed) return
        await this.persist(gen)
        if (gen !== this.generation || this.disposed) return
        // Ops with no replayable delta (image/layer) can't ride the op log:
        // publish a full snapshot so peers re-bootstrap. Record our published
        // seq so we don't re-bootstrap from our own snapshot.
        //
        // Except when the server reports `merged`: the stored snapshot is
        // then a superset of what we sent (a concurrent tablet edit was
        // union-merged server-side). Recording that seq as our own would hide
        // the tablet's content forever (zero ops to carry it, no later
        // snapshot would out-seq ours). Leave lastSnapshotSeq behind instead,
        // so the next pullOps re-bootstraps from the merged snapshot; pending
        // ops queued meanwhile survive (replay onto the new base).
        if (!complete) {
            const { seq, merged } = await this.transport.putSnapshot!(
                this.docId,
                this.pageId,
                encodeSnapshot(doc.serialize(), overlay),
                baseRevision,
            )
            if (!merged && gen === this.generation && !this.disposed) {
                if (seq > this.lastSnapshotSeq) {
                    this.recentInkErases.clear()
                    this.inkEraseEvidence = undefined
                }
                this.lastSnapshotSeq = Math.max(this.lastSnapshotSeq, seq)
                await this.persist(gen) // record the published seq durably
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

    /** Stage the snapshot and its operation tail before replacing the current page. */
    private async pullOps(
        gen: number,
        forceTail = false,
        receiptFold?: {
            requireSnapshot?: true
            authority?: string
            verify: (snapshotSeq: number, cursor: number, authority: string | null | undefined) => void
            complete?: () => void
        },
        persistCheckpoint = true,
    ): Promise<boolean> {
        const active = () => gen === this.generation && !this.disposed
        const connection = this.transport.pageEventsConnection
        const scopeAtStart = this.opts.eraseEvidenceScope?.()
        let snapshotAuthority: string | undefined
        let snapshotScope: string | undefined
        let tailAuthority: string | undefined
        let tailScope: string | undefined
        let observed: string | null | undefined
        const expectedAuthority = receiptFold?.authority
        const trackGuardedAuthority = this.tracksRelayAuthority || expectedAuthority !== undefined
        const observeSnapshot = (stamp: string | undefined, scope?: string, guardedSave?: boolean) => {
            snapshotAuthority = stamp
            snapshotScope = scope
            if (!trackGuardedAuthority) return
            const authority = guardedSave ? stamp ?? null : null
            if ((expectedAuthority !== undefined && authority !== expectedAuthority) ||
                (observed !== undefined && observed !== authority)) throw this.heldForRelayAuthority()
            observed = authority
        }
        const observeTail = (stamp: string | undefined, scope?: string) => {
            tailAuthority = stamp
            tailScope = scope
        }
        let sinceSnapshot = this.bootstrapped && !receiptFold?.requireSnapshot ? this.lastSnapshotSeq : undefined
        const readSnapshot = (since?: number) => this.transport.getSnapshot!(this.docId, this.pageId, since, observeSnapshot)
        let snap = await readSnapshot(sinceSnapshot)
        if (!active()) return false
        const verifyAuthority = () => {
            if (this.tracksRelayAuthority && (
                (this.checkpointRelayAuthority && !observed) ||
                (!receiptFold && this.pendingOps.length &&
                    (this.pendingRelayAuthority ?? null) !== (observed ?? null))
            )) throw this.heldForRelayAuthority()
        }
        verifyAuthority()
        const newAuthority = !!observed && this.checkpointRelayAuthority !== observed
        const reset = newAuthority && this.bootstrapped
        if (reset) {
            // Sequence counters are meaningful only in their own incarnation.
            // After an authoritative restart read all data, never merge the old cached page.
            sinceSnapshot = undefined
            snap = await readSnapshot()
        }
        if (!active()) return false
        let resetInkHistory = reset
        if (snap && sinceSnapshot !== undefined && snap.seq <= sinceSnapshot) {
            resetInkHistory = true
            snap = null
        }
        // A live socket covers edits accepted after this checkpoint was read.
        const skipTail = !forceTail && sinceSnapshot === undefined && snap?.complete === true &&
            connection !== undefined && connection === this.transport.pageEventsConnection &&
            this.pendingOps.length === 0
        let records: OpRecord[]
        try {
            records = skipTail ? [] : await this.transport.opsSince!(this.docId, this.pageId,
                snap?.opSeq ?? (reset ? 0 : this.opCursor), snap?.seq ?? (reset ? 0 : this.lastSnapshotSeq),
                observeTail, expectedAuthority ?? observed ?? undefined)
        } catch (e) {
            if (!active()) return false
            if (!(e instanceof EngineFailure) || (e.error._tag !== 'OpsTruncated' && e.error._tag !== 'CheckpointChanged')) throw e
            // The checkpoint may have advanced between the snapshot and tail requests.
            resetInkHistory = true
            snapshotAuthority = snapshotScope = tailAuthority = tailScope = undefined
            snap = await readSnapshot()
            if (!active()) return false
            records = await this.transport.opsSince!(this.docId, this.pageId, snap?.opSeq ?? 0, snap?.seq ?? 0,
                observeTail, expectedAuthority ?? observed ?? undefined)
        }
        while (this.localEdit) await this.localEdit.catch(() => {})
        if (!active()) return false
        verifyAuthority()

        const batch = records.map((r) => decodeOp(r.op))
        const replacement = snap ? decodeSnapshot(snap.bytes) : null
        const replacementDoc = replacement ? RmDocument.parse(replacement.rm) : null
        receiptFold?.verify(snap?.seq ?? (reset || receiptFold.requireSnapshot ? 0 : this.lastSnapshotSeq),
            records.at(-1)?.seq ?? snap?.opSeq ?? (reset ? 0 : this.opCursor), observed)
        // A receipt proves remote durability, not successful local folding.
        // Defer observers and keep a rollback copy until the complete
        // authoritative state exists. A failed fold leaves the outbox visible.
        const guardedView = !!(this.opts.guardedSaves || receiptFold)
        const canonicalGuarded = guardedView && (reset || !!snap || records.length > 0 || this.parkedRepairs.size > 0)
        const liveConnection = connection === this.transport.pageEventsConnection ? connection : undefined
        const inkAuthority = snapshotAuthority === tailAuthority ? snapshotAuthority : undefined
        const scope = snapshotScope === tailScope && snapshotScope === this.opts.eraseEvidenceScope?.() &&
            (!scopeAtStart || scopeAtStart === snapshotScope) ? snapshotScope : undefined
        const previousEvidence = this.inkEraseEvidence
        const resumed = !snap && !resetInkHistory && previousEvidence && scope && inkAuthority &&
            previousEvidence.scope === scope && previousEvidence.authority === inkAuthority &&
            previousEvidence.snapshotSeq === this.lastSnapshotSeq && previousEvidence.opCursor === this.opCursor &&
            this.confirmedEraseCheckpoint(inkAuthority)
        const scopedCarry = !this.opts.eraseEvidenceScope || (scope !== undefined && (!resetInkHistory || snap !== null))
        const carryErases = (liveConnection !== undefined && inkAuthority !== undefined && scopedCarry) || Boolean(resumed)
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
            const publishReplacement = snap && !canonicalGuarded ? this.opts.onPatchBatch : undefined
            const auditFolded = !!snap || canonicalGuarded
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
            if (snap && replacement && replacementDoc) {
                const { rm, overlay } = replacement
                this.baseDoc = replacementDoc
                nativeBytes = rm
                // The explicit revert can rewind versions. Ordinary checkpoints merge
                // with the existing overlay to retain already-known newer records.
                this.overlay = snap.revert ? overlay : mergeOverlayDocuments(this.overlay, overlay)
                this.opCursor = snap.opSeq
                this.lastSnapshotSeq = snap.seq
                this.overlayVersion++
            }
            const snapshotBase = snap ? this.baseDoc : null
            // A single-patch subscriber also observes the individual changes since
            // this checkpoint. Compare ink after the tail has established ownership.
            const priorInk = snap && !publishReplacement && !canonicalGuarded &&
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
            if (snap || canonicalGuarded) {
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
        if (snap || this.lastSnapshotSeq === 0) this.observedSnapshotSeq = this.lastSnapshotSeq
        this.inkEraseEvidence = scope && inkAuthority && this.recentInkErases.size && this.confirmedEraseCheckpoint(inkAuthority)
            ? { scope, authority: inkAuthority, snapshotSeq: this.lastSnapshotSeq, opCursor: this.opCursor, keys: [...this.recentInkErases] }
            : undefined
        receiptFold?.complete?.()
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
        const first = !this.bootstrapped
        const clearedEvidence = !this.opts.guardedSaves && previousEvidence && !this.inkEraseEvidence
        if (persistCheckpoint && (first || newAuthority || snap || records.length || this.checkpointDirty || clearedEvidence)) {
            await this.persist(gen, records.length || repaired ? undefined : nativeBytes)
        }
        if (!active()) return false
        if (first) {
            this.bootstrapped = true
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
        return skipTail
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

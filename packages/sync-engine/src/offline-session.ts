import { assertNoOpaqueRootText, imageCorners, RmDocument } from '@weft/rm-format'
import { applyOps, hasUnresolvedLayer, type ApplyResult, type InkTransform, type NativeReplacement, type LocalOp } from './apply-ops'
import { checkText, requireTextLayout, textFits } from './page-text'
import { itemRefKey, type ItemRef, type OverlayDocument } from './types'
import { startTiming, type Timing } from './local-timing'

type PageView = { revision: string; doc: RmDocument; overlay: OverlayDocument }

export interface PageJournal extends PageView {
    authorUuid: string
    commit(parent: string, ops: LocalOp[], photo?: Uint8Array, timing?: Timing): Promise<PageView & ApplyResult & { rebased?: OverlayDocument }>
}

/** Serializes canvas edits against the displayed revision. Only the notebook
 * journal owns durable state, encryption and exchange with other writers. */
export class OfflineSession {
    private writes = Promise.resolve()
    private queued = 0
    private closed = false
    private pending: LocalOp[] = []
    private generation = 0
    private view?: PageView & ApplyResult
    private base: PageView & ApplyResult
    private provisional: ApplyResult['nativeIds']

    constructor(
        private readonly journal: PageJournal,
        private readonly onPatch: (before: OverlayDocument, received: OverlayDocument, remapped?: ReadonlyMap<string, ItemRef>) => void,
        private readonly committed?: (revision: string) => void,
    ) {
        this.base = journal
    }

    get localRevision() { return this.base.revision }
    get pendingCount() { return this.pending.length }
    /** A background reader would have to build a second copy of the edit
     * the journal is already applying. Failed drafts remain readable. */
    get applyingDraft() { return this.queued > 0 && this.pending.length > 0 && !this.view }
    get viewKey() { return this.generation }
    get document() { return this.current().doc }
    get canEditText() { return !this.document.readOnly && textFits(this.document) }
    get visibleText() { return textFits(this.document) ? this.document.rootTextBlock?.text : undefined }
    get currentOverlay() { return this.current().overlay }
    /** Already accepted page. Never materializes speculative local operations. */
    get savedPage(): Readonly<PageView> { return this.base }

    nativeTarget(op: NativeReplacement | InkTransform): ItemRef | undefined {
        const ids = this.current().nativeIds
        // A failed save can expose newly allocated IDs to the canvas. Keep
        // their operations even if a later gesture invalidates the view.
        if (this.pending.length) this.provisional = ids
        return ids?.get(op)
    }

    // Formatting refers to the newly inserted characters. Plan against just
    // the writable column. A pending pen edit can also allocate IDs, so the
    // combined draft must include it in the original order.
    textForFormatting() {
        if (this.view || !this.pending.length || this.pending.some(op => op.type !== 'edit-root-text')) {
            return requireTextLayout(this.document)
        }
        const doc = this.base.doc.forkForTextEdits()
        applyOps(doc, { shapes: [] }, this.pending, { authorUuid: this.journal.authorUuid })
        return requireTextLayout(doc)
    }

    private current() {
        if (!this.pending.length) return this.base
        if (!this.view) {
            const { revision } = this.base
            const doc = RmDocument.parse(this.base.doc.serialize())
            const overlay = structuredClone(this.base.overlay)
            const result = applyOps(doc, overlay, this.pending, { authorUuid: this.journal.authorUuid })
            this.view = { revision, doc, overlay, ...result }
        }
        return this.view
    }

    private invalidate() {
        this.generation++
        delete this.view
    }

    private enqueue<T>(work: () => Promise<T>, timing?: Timing): Promise<T> {
        if (this.closed || this.base.doc.readOnly) {
            timing?.finish('failed', 'localQueue')
            return Promise.reject(Error(this.closed ? 'Page closed' : 'Read-only page'))
        }
        this.queued++
        const write = this.writes.then(work).finally(() => { this.queued-- })
        this.writes = write.then(() => {}, () => {
            timing?.finish(timing.durable ? 'savedBeforeError' : 'failed', 'finish')
        })
        return write
    }

    disposeAndDrainLocalWrites(): Promise<void> {
        this.closed = true
        return this.writes
    }

    refreshJournal(parent: string, view: PageView) {
        if (this.closed || this.queued || this.pending.length || this.localRevision !== parent) {
            throw Error('Page changed during refresh')
        }
        // Reopen through the read-only viewer before adopting a page
        // whose layer controls can no longer use portable identities.
        this.base.doc.assertWritable()
        view.doc.assertWritable()
        if (hasUnresolvedLayer(view.doc)) throw Error('Layer author unavailable')
        const before = this.base.overlay
        this.base = view
        this.invalidate()
        this.onPatch(before, view.overlay)
    }

    private validate(op: LocalOp) {
        if (op.type === 'insert-image') {
            if (!op.file?.byteLength) throw Error('An image requires its file')
            if (!imageCorners(op.vertices, [0, 1, 2, 2, 3, 0])) throw Error('Invalid image placement')
        }
        if (op.type === 'edit-root-text') {
            requireTextLayout(this.base.doc)
            if (op.create && !this.base.doc.rootTextBlock) assertNoOpaqueRootText(this.base.doc)
            for (const run of op.inserts ?? []) if (run.text !== undefined) checkText(run.text)
        }
    }

    private async commit(ops = this.pending, photo?: Uint8Array, onApplied?: () => void, timing?: Timing) {
        if (!ops.length) return onApplied?.()
        const parent = this.localRevision
        const before = this.base.overlay
        let saved
        try {
            saved = await this.journal.commit(parent, ops, photo, timing)
            this.base = saved
            this.pending = []
            this.invalidate()
        } finally {
            // Reconcile only after the canvas knows the new native IDs.
            onApplied?.()
        }
        const provisional = this.provisional
        this.provisional = undefined
        if (saved.revision !== parent) this.committed?.(saved.revision)
        if (saved.rebased || provisional) {
            // Another tab can take a provisional clock. Match the saved
            // placement by operation, before rendering any peer records.
            const remapped = new Map<string, ItemRef>()
            if (provisional) for (const [op, old] of provisional) {
                const actual = saved.nativeIds?.get(op)
                if (actual && itemRefKey(actual) !== itemRefKey(old)) remapped.set(itemRefKey(old), actual)
            }
            // The writer reservation can advance independently of the page
            // displayed by this tab. Its own saved overlay is authoritative
            // even when there are no peer shapes to render yet.
            if (saved.rebased || remapped.size) this.onPatch(before, saved.rebased ?? saved.overlay, remapped)
        }
        timing?.finish(saved.revision === parent ? 'unchanged' : 'saved', 'rebind', { count: ops.length })
    }

    insertJournalImage(op: Extract<LocalOp, { type: 'insert-image' }>, bytes: Uint8Array, timing = startTiming('image')) {
        return this.enqueue(() => {
            timing?.end('localQueue')
            if (this.pending.length) throw Error('Save pending edits before adding a photo')
            return this.commit([op], bytes, undefined, timing)
        }, timing)
    }

    /** Rebind native shapes before the next gesture can refer to them. A failed
     * save leaves the same replacement IDs in the pending view for retry. */
    apply(ops: LocalOp[], onApplied?: () => void, timing = startTiming('edit')) {
        return this.enqueue(async () => {
            timing?.end('localQueue')
            for (const op of ops) this.validate(op)
            this.pending.push(...ops)
            this.invalidate()
            await this.commit(this.pending, undefined, onApplied, timing)
        }, timing)
    }

    savePending() {
        const timing = startTiming('edit')
        return this.enqueue(() => {
            timing?.end('localQueue')
            return this.commit(this.pending, undefined, undefined, timing)
        }, timing)
    }

    /** The controller retains the rich text draft for retry. Roll back only
     * its provisional operations if planning or the atomic write fails. */
    applyStableLocalBatch<T>(plan: (stage: (op: LocalOp) => void) => T) {
        const timing = startTiming('text')
        return this.enqueue(async () => {
            timing?.end('localQueue')
            const start = this.pending.length
            try {
                const before = this.document
                const result = plan(op => {
                    this.validate(op)
                    this.pending.push(op)
                    this.invalidate()
                })
                if (this.pending.length === start) return { result }
                timing?.end('project')
                await this.commit(this.pending, undefined, undefined, timing)
                // A concurrent tab can force a different writer at commit.
                // Only this saved pair contains the final character IDs.
                return { result, saved: { before, after: this.base.doc } }
            } catch (error) {
                this.pending.splice(start)
                this.invalidate()
                throw error
            }
        }, timing)
    }
}

import type { TLShape } from 'tldraw'
import type { KeyValueStorage } from '@weft/sync-engine'

/** Editable shape inputs that haven't produced a relay op. Old copies are
 * offered only for download. Opening a page never turns a copy into an edit. */
export type LabelDraftState = 'none' | 'saving' | 'saved' | 'failed'

type LabelDraft = {
    shape: TLShape
    baseline: string
    // A second distinct alternate cannot be explained by one accepted predecessor.
    alternateBaseline: string | null | undefined
}

const savedDraft = ({ shape, baseline }: LabelDraft) => ({ shape, baseline })

export class LabelDrafts {
    private readonly live = new Map<string, LabelDraft>()
    private readonly saved = new Set<string>()
    private readonly latest = new Map<string, symbol>()
    private writes: Promise<void> = Promise.resolve()
    private readonly failed = new Set<string>()
    private readonly writer: string
    constructor(private readonly storage: KeyValueStorage, private readonly prefix: string, writer: string,
        readonly isCurrent: () => boolean, private readonly notify: (state: LabelDraftState) => void) {
        this.writer = prefix + writer + '/'
    }

    async open(): Promise<void> {
        for (const key of await this.storage.keys(this.prefix)) this.saved.add(key)
        this.changed()
    }

    private changed(): void {
        if (this.isCurrent()) this.notify(this.failed.size ? 'failed' : this.latest.size ? 'saving' : this.saved.size ? 'saved' : 'none')
    }

    private write(key: string, task: () => Promise<void>): void {
        const generation = Symbol()
        this.latest.set(key, generation)
        this.changed()
        this.writes = this.writes.then(async () => {
            if (this.latest.get(key) !== generation) return
            try {
                await task()
                this.failed.delete(key)
            } catch {
                this.failed.add(key)
            } finally {
                if (this.latest.get(key) === generation) this.latest.delete(key)
                this.changed()
            }
        })
    }

    capture(shape: TLShape, baseline: string): void {
        const key = this.writer + encodeURIComponent(shape.id)
        const previous = this.live.get(shape.id)
        if (!this.isCurrent() || (previous?.shape === shape && !this.failed.has(key))) return
        let alternateBaseline = previous?.alternateBaseline
        if (previous && baseline !== previous.baseline && baseline !== alternateBaseline) {
            alternateBaseline = alternateBaseline === undefined ? baseline : null
        }
        const draft = { shape, baseline: previous?.baseline ?? baseline, alternateBaseline }
        this.live.set(shape.id, draft)
        this.persist(key, draft)
    }

    private persist(key: string, draft: LabelDraft): void {
        const bytes = new TextEncoder().encode(JSON.stringify(savedDraft(draft)))
        this.write(key, async () => {
            if (this.storage.setStrict) await this.storage.setStrict(key, bytes)
            else await this.storage.set(key, bytes)
            this.saved.add(key)
        })
    }

    active(id: string) { return this.live.get(id) }

    rebaseAfterConfirmed(id: string, predecessor: LabelDraft, baseline: string): boolean {
        const latest = this.live.get(id)
        if (!this.isCurrent() || !latest || latest === predecessor || latest.baseline !== predecessor.baseline ||
            (latest.alternateBaseline !== undefined && latest.alternateBaseline !== baseline)) return false
        const rebased = { shape: latest.shape, baseline, alternateBaseline: undefined }
        this.live.set(id, rebased)
        this.persist(this.writer + encodeURIComponent(id), rebased)
        return true
    }

    confirmed(id: string, draft: ReturnType<LabelDrafts['active']>): void {
        if (!draft || this.live.get(id) !== draft) return
        this.live.delete(id)
        const key = this.writer + encodeURIComponent(id)
        this.write(key, async () => {
            await this.storage.delete(key)
            this.saved.delete(key)
        })
    }

    async download(): Promise<Uint8Array | null> {
        if (!this.isCurrent()) return null
        await this.writes
        const rows = new Map<string, unknown>()
        let storageReadFailed = false
        try {
            for (const key of await this.storage.keys(this.prefix)) {
                const bytes = await this.storage.get(key)
                if (bytes) rows.set(key, JSON.parse(new TextDecoder().decode(bytes)))
            }
        } catch {
            storageReadFailed = true
        }
        // A full disk may have refused the newest edit. Prefer the exact live
        // record over an older durable copy while this editing tab still exists.
        for (const [id, draft] of this.live) rows.set(this.writer + encodeURIComponent(id), savedDraft(draft))
        if (!this.isCurrent() || !rows.size) return null
        return new TextEncoder().encode(JSON.stringify({ drafts: [...rows.values()], storageReadFailed }))
    }
}

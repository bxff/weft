import { RmDocument, tombstoneItem } from '../../packages/rm-format/src/index'
import { guest_ink, type ClientLog } from '../target/revisions/weft_revisions.js'
import { withBlobs, type Connection } from './stream'

export type GuestEdit = { revision: string; number: number }
export type GuestCopy = { number: number; file?: Blob }
export type GuestRecovery = GuestCopy[] | 'unavailable'
type LocalGuest = {
    main: { connection: Pick<Connection, 'guest'>; log: Pick<ClientLog, 'read'> }
    pending(): Promise<string[]>
}

// A native page can name an external image or quote a PDF selection.
// Keep the highlight geometry and sequence positions, not the source data.
function recoveryInk(ink: Uint8Array) {
    const doc = RmDocument.parse(ink, { strictFraming: true })
    let changed = false
    for (const block of doc.blocks) {
        if (block.type === 'sceneImageItem' && block.image) {
            tombstoneItem(block)
            changed = true
        } else if (block.type === 'sceneGlyphItem' && block.glyph?.text) {
            block.glyph.text = ''
            changed = true
        }
    }
    // The same projection used when publishing a page drops orphan image
    // registrations and detached layers, and rejects hidden or opaque data.
    return guest_ink(changed ? doc.serialize() : ink)
}

// Only a live, previously authorized tab supplies these commit IDs. The
// browser outbox is shared across tabs and cannot establish authorship alone.
export async function guestCopies(book: LocalGuest, edited: ReadonlyMap<string, GuestEdit>, signal: AbortSignal) {
    const copies: GuestCopy[] = []
    if (!edited.size || signal.aborted || book.main.connection.guest !== 'edit') return copies
    const pending = new Set(await book.pending())
    if (signal.aborted) return copies
    for (const [page, { revision, number }] of edited) {
        if (!pending.has(revision)) continue
        try {
            // A commit selects exactly the observed state plus this edit.
            // Never call Stream.read here. It can fetch missing originals.
            const ink = withBlobs(new Map(), blobs => book.main.log.read(revision, page + '/ink', blobs))
            if (!ink) throw Error('Missing local page')
            const file = new Blob([recoveryInk(ink).slice()], { type: 'application/octet-stream' })
            copies.push({ number, file })
        } catch {
            // Failure on one sheet must not hide other recoverable pages.
            copies.push({ number })
        }
    }
    return copies.sort((a, b) => a.number - b.number)
}

// A failed final flush must not strand other, already committed pages.
// The caller keeps the editor blocked for a retry until the flush succeeds.
export async function recoverOnDenial(book: LocalGuest, edited: ReadonlyMap<string, GuestEdit>,
    signal: AbortSignal, save: () => Promise<void>) {
    if (signal.aborted) return
    let saved = false
    try { await save(); saved = true } catch { /* offer the last durable state */ }
    if (signal.aborted) return
    const copies = await guestCopies(book, edited, signal).catch(() => 'unavailable' as const)
    if (!signal.aborted) return { saved, copies }
}

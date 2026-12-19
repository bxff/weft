// Read a frozen v1 snapshot on the owner's machine. No source credentials
// or network access are needed while converting a page.
import { resolve } from 'node:path'
import { decodeSnapshot, recoveryPage } from '../../packages/sync-engine/src/snapshot'
import { isPageOverlay, itemRefKey, type OverlayDocument } from '../../packages/sync-engine/src/types'
import { sameBytes } from '../../packages/sync-engine/src/storage'

type Address = [user: string, document: string, page: string]
type Point = { kind: 'op' | 'revert' | 'snapshot'; seq: number; snapSeq?: number }
type Page = { rm: Uint8Array; overlay: OverlayDocument }
type Head = { nativeBase64: string | null; nativeSha256: string; overlay: OverlayDocument; missingAssets: string[] }

// Only this error can reach the terminal. Parser errors can include notebook contents.
export class Invalid extends Error {}

export interface PageReader {
    historyPoints(...args: [...Address, number]): Point[]
    truncationFloor(...args: Address): number
    getSnapshotBytes(...args: [...Address, number, true]): Uint8Array | null
    stateWithErasesAt(...args: [...Address, number, true]): Page & { metadata: { unmatchedErases?: unknown[] } }
    opsInRange(...args: [...Address, number, number, true]): { op: string }[]
    readRecoveryPage(...args: [...Address, null, null]): { body: Head | null } | null
    assetCatalogue(...args: Address): { files: string[]; digests: Record<string, string> }
    getAsset(...args: [...Address, string]): Uint8Array | null
    getOverlay(...args: Address): string | null
}

export const json = (value: unknown) => Buffer.from(JSON.stringify(value))
export const digest = (bytes: Uint8Array) => new Bun.CryptoHasher('sha256').update(bytes).digest('hex')
export function record(files: [string, Uint8Array][]) {
    return JSON.stringify(files.map(([name, bytes]) => [name, Buffer.from(bytes).toString('base64')])) + '\n'
}

// Some v1 checkpoints repeat an already erased line across rendered parts.
// Retain the original with the source checkpoint. The editable projection
// may claim each native line only once, including in older versions.
function checkSnapshot(overlay: OverlayDocument, live: Set<string>) {
    const checked = structuredClone(overlay)
    const seen = new Set<string>()
    for (const shape of checked.shapes) for (const part of shape.rendered) {
        part.items = part.items.filter(item => {
            if (typeof item.authorUuid !== 'string' || typeof item.clock !== 'number')
                throw Error('Invalid browser stroke reference')
            const key = itemRefKey(item)
            if (seen.has(key) && !live.has(key)) return false
            seen.add(key)
            return true
        })
    }
    if (!isPageOverlay(checked)) throw Error('Invalid overlay')
}

// A v1 browser shape can outlive the lines it drew on the tablet.
// An unrelated tablet edit must not turn that old gap into a fresh erase.
function unbindMissing(live: Set<string>, overlay: OverlayDocument) {
    const copy = structuredClone(overlay)
    let changed = false
    for (const shape of copy.shapes) {
        shape.rendered = shape.rendered.filter(part => {
            const remaining = part.items.filter(item => {
                if (item.clock < 0 || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(item.authorUuid))
                    throw Error('Invalid browser stroke reference')
                return live.has(itemRefKey(item))
            })
            if (remaining.length === part.items.length) return true
            changed = true
            part.items = remaining
            part.contentHash = ''
            return remaining.length > 0
        })
    }
    if (changed) return copy
}

// Use the pinned v1 applier for the whole checkpoint interval. Serializing
// and re-parsing each intermediate result would forget unmatched erases.
function replay(db: PageReader, address: Address, seq: number) {
    const root = resolve(process.env.WEFT_LEGACY_ROOT!, 'packages')
    const { RmDocument } = require(resolve(root, 'rm-format/src/index.ts'))
    const { InkDeltaApplier, foldOverlayOps } = require(resolve(root, 'sync-engine/src/ops.ts'))
    const base = db.stateWithErasesAt(...address, seq, true)
    const doc = RmDocument.parse(base.rm)
    const ink = new InkDeltaApplier(doc, undefined, base.metadata.unmatchedErases)
    let rm = base.rm
    return {
        seq,
        advance(target: number): Page {
            if (target !== this.seq) {
                const ops = db.opsInRange(...address, this.seq, target, true)
                let changed = false
                for (const op of ops) {
                    if (op.op === 'add' || op.op === 'tombstone') {
                        ink.apply(op)
                        changed = true
                    }
                }
                if (changed) rm = doc.serialize()
                foldOverlayOps(base.overlay, ops)
                this.seq = target
            }
            return { rm, overlay: base.overlay }
        },
    }
}

export function* history(db: PageReader, address: Address, fallback?: Uint8Array | 'sparse',
    tabletImage?: (name: string) => Uint8Array | undefined) {
    const [, document, page] = address
    const floor = db.truncationFloor(...address)
    const { files, digests } = db.assetCatalogue(...address)
    const photos = new Map<string, Uint8Array>()
    for (const file of files) {
        const bytes = db.getAsset(...address, file)
        if (!bytes || photos.has(file) || digests[file] && digest(bytes) !== digests[file])
            throw Error('Invalid image in the snapshot')
        photos.set(file, bytes)
    }

    let previous: Page | undefined
    function save(point: Point | null, state: Page, fromTablet = false) {
        // Early v1 clients wrote tldraw's own name for a pen stroke.
        for (const shape of state.overlay.shapes)
            if (String(shape.kind) === 'draw') shape.kind = 'draw-native'
        const native = recoveryPage(state.rm, state.overlay.shapes.some(s => s.rendered.length))
        if (!isPageOverlay(state.overlay)) checkSnapshot(state.overlay, native.lines)
        const projection = state.overlay.shapes.length ? unbindMissing(native.lines, state.overlay) ?? state.overlay : state.overlay
        if (!isPageOverlay(projection)) throw Error('Invalid active overlay')
        const original = projection === state.overlay ? undefined : state.overlay
        for (const name of native.images) {
            const saved = photos.get(name)
            const bytes = fromTablet ? tabletImage?.(name) : saved
            if (!bytes) throw Error('Missing image in page history')
            if (fromTablet && saved && !sameBytes(bytes, saved)) throw Error('Tablet image differs from snapshot')
            if (!saved) photos.set(name, bytes)
        }
        const items: [string, Uint8Array][] = [
            ['origin/point', json({ document, page, floor, point, overlay: original })],
            [page + '/ink', state.rm], [page + '/overlay', json(projection)],
        ]
        // v1 retained only the latest bytes for each filename.
        if (!previous) for (const [file, bytes] of photos) items.push([page + '/' + file, bytes])
        previous = state
        return record(items)
    }

    // SQLite LIMIT -1 includes the complete retained log. Checkpoints have
    // their own identities, even if several share the same operation number.
    const points = db.historyPoints(...address, -1)
    const checkpoints = new Set(points.filter(p => p.kind === 'snapshot').map(p => p.seq))
    const newestFirst = [...checkpoints].sort((a, b) => b - a)
    let cursor: ReturnType<typeof replay> | undefined
    for (const point of points) {
        if (point.kind === 'snapshot') {
            const data = point.snapSeq === undefined ? null : db.getSnapshotBytes(...address, point.snapSeq, true)
            if (!data) throw Error('Missing checkpoint')
            yield save(point, decodeSnapshot(data))
        } else {
            // The old reader's default replay silently skips unknown operations.
            let state: Page
            try {
                // The latest snapshot at the same cursor already includes
                // this op, including reverts. A clock jump can reorder the
                // timeline, so restart from the reader on any sequence gap.
                if (checkpoints.has(point.seq)) cursor = replay(db, address, point.seq)
                else if (!cursor || point.seq !== cursor.seq + 1) {
                    if (point.seq < floor) throw Error('Edit below retention floor')
                    cursor = replay(db, address, newestFirst.find(seq => seq < point.seq) ?? floor)
                }
                state = cursor.advance(point.seq)
            } catch { throw new Invalid('The pinned reader cannot replay a saved edit. Keep the original backup.') }
            yield save(point, state)
        }
    }
    const head = db.readRecoveryPage(...address, null, null)?.body
    if (head && (!head.nativeBase64 || head.missingAssets.length)) throw Error('Incomplete page')
    const rm = head?.nativeBase64 ? Buffer.from(head.nativeBase64, 'base64') : fallback
    const overlay = head?.overlay ?? JSON.parse(db.getOverlay(...address) ?? '{"shapes":[]}')
    if (rm === 'sparse' && !previous && !photos.size && isPageOverlay(overlay) &&
        !overlay.shapes.length && !overlay.tombstones) return
    if (!rm || rm === 'sparse' || head && digest(rm) !== head.nativeSha256) throw Error('Missing or damaged page')
    if (!previous || !sameBytes(previous.rm, rm) || !sameBytes(json(previous.overlay), json(overlay)))
        // A tablet photo can accompany its own page, never a historical save.
        yield save(null, { rm, overlay }, !head && !previous)
}

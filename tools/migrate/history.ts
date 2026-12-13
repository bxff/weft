// Read a frozen v1 snapshot on the owner's machine. No source credentials
// or network access are needed while converting a page.
import { decodeSnapshot, recoveryImageReferences } from '../../packages/sync-engine/src/snapshot'
import { isPageOverlay, type OverlayDocument } from '../../packages/sync-engine/src/types'
import { sameBytes } from '../../packages/sync-engine/src/storage'

type Address = [user: string, document: string, page: string]
type Point = { kind: 'op' | 'revert' | 'snapshot'; seq: number; snapSeq?: number }
type Page = { rm: Uint8Array; overlay: OverlayDocument }
type Head = { nativeBase64: string | null; nativeSha256: string; overlay: OverlayDocument; missingAssets: string[] }

export interface PageReader {
    historyPoints(...args: [...Address, number]): Point[]
    truncationFloor(...args: Address): number
    getSnapshotBytes(...args: [...Address, number, true]): Uint8Array | null
    stateAt(...args: [...Address, number]): Page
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
        if (!isPageOverlay(state.overlay)) throw Error('Invalid overlay')
        for (const name of new Set(recoveryImageReferences(state.rm, true))) {
            if (!name) throw Error('Missing image name')
            const saved = photos.get(name)
            const bytes = fromTablet ? tabletImage?.(name) : saved
            if (!bytes) throw Error('Missing image in page history')
            if (fromTablet && saved && !sameBytes(bytes, saved)) throw Error('Tablet image differs from snapshot')
            if (!saved) photos.set(name, bytes)
        }
        const items: [string, Uint8Array][] = [
            ['origin/point', json({ document, page, floor, point })],
            [page + '/ink', state.rm], [page + '/overlay', json(state.overlay)],
        ]
        // v1 retained only the latest bytes for each filename.
        if (!previous) for (const [file, bytes] of photos) items.push([page + '/' + file, bytes])
        previous = state
        return record(items)
    }

    // SQLite LIMIT -1 includes the complete retained log. Checkpoints have
    // their own identities, even if several share the same operation number.
    for (const point of db.historyPoints(...address, -1)) {
        if (point.kind === 'snapshot') {
            const data = point.snapSeq === undefined ? null : db.getSnapshotBytes(...address, point.snapSeq, true)
            if (!data) throw Error('Missing checkpoint')
            yield save(point, decodeSnapshot(data))
        } else {
            yield save(point, db.stateAt(...address, point.seq))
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

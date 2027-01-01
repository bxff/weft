import {
    HEADER_V6, writeBlocks, crdtId, crdtIdEquals, isEndMarker,
    type CrdtId, type RmBlock, type RmDocument, type SceneLineItemBlock,
} from '../../packages/rm-format/src/index'
import { exactBytes, exactByteRange } from './exact-proof-bytes'

/**
 * A structural snapshot of the *ordinary parsed* old page. The caller
 * must already have proved its full normal roundtrip against before
 * (or reused the exact accepted byte certificate for that check).
 * This alone never certifies a changed native page.
 */
export interface NativeAppendBasis {
    readonly before: Uint8Array
    readonly count: number
    readonly writer: number
    readonly layer: CrdtId
    readonly last: CrdtId
    readonly authors: ReadonlyMap<number, string>
}

function knownLine(block: RmBlock): block is SceneLineItemBlock {
    return block.type === 'sceneLineItem' && block.version.min === 0 &&
        block.version.current === 2 && !block.headerExtension?.length && !block.extraData.length &&
        !block.extraValueData.length && !block.deletedLength && !block.emptyMoveId &&
        !!block.line && block.line.moveId === null &&
        crdtIdEquals(block.line.timestamp, block.itemId) && isEndMarker(block.rightId)
}

/** Cost is a bounded block-metadata walk, never a second point encode. */
export function nativeAppendBasis(
    doc: RmDocument, before: Uint8Array, authorUuid: string,
): NativeAppendBasis | undefined {
    try {
        if (doc.readOnly || !exactBytes(before.subarray(0, HEADER_V6.length), HEADER_V6)) return
        const authors = doc.authorTable()
        const layers = doc.layers()
        const last = doc.blocks.at(-1)
        if (layers.length !== 1 || !last || !knownLine(last)) return
        const layer = layers[0]!.nodeId
        const writer = last.itemId.part1
        // resolveAuthor must have an already registered writer: no table
        // extension or insertion can be postulated as a line append.
        if (!writer || authors.get(writer)?.toLowerCase() !== authorUuid.toLowerCase() ||
            !crdtIdEquals(last.parentId, layer)) return
        for (const block of doc.blocks) {
            switch (block.type) {
                case 'sceneLineItem':
                    if (!knownLine(block) || block.itemId.part1 !== writer ||
                        !crdtIdEquals(block.parentId, layer)) return
                    break
                case 'treeNode':
                    if (block.anchorId) return
                    break
                case 'authorIds':
                case 'migrationInfo':
                case 'pageInfo':
                case 'sceneTree':
                case 'sceneGroupItem':
                case 'sceneInfo':
                    break
                default:
                    // Text, pictures, opaque and arbitrary scene records
                    // keep their original complete roundtrip check.
                    return
            }
        }
        return { before, count: doc.blocks.length, writer, layer: crdtId(layer.part1, layer.part2),
            last: crdtId(last.itemId.part1, last.itemId.part2), authors }
    } catch { return }
}

/**
 * Full ordinary after serialization and full parseTextPage have already run.
 * Encoder writes independent native records. Decoder's leading-frame
 * context is migration-only; fresh type-5 records never add authors,
 * root text or scene/layout records. Exact, previously roundtripped old
 * bytes therefore decode and reserialize identically. Verify the actual
 * newly decoded suffix with the normal block encoder, including packed
 * point normalization and exact framing. Keep the actual full saved doc.
 */
export function verifiedNativeTail(
    basis: NativeAppendBasis, before: Uint8Array, after: Uint8Array, saved: RmDocument, added: number,
): boolean {
    if (basis.before !== before || saved.readOnly || !Number.isSafeInteger(added) || added < 1 ||
        after.length <= before.length || !exactByteRange(before, 0, after, 0, before.length) ||
        saved.blocks.length !== basis.count + added) return false
    try {
        const authors = saved.authorTable()
        if (authors.size !== basis.authors.size ||
            [...basis.authors].some(([slot, uuid]) => authors.get(slot) !== uuid)) return false
        const suffix = saved.blocks.slice(basis.count)
        let left = basis.last
        for (const block of suffix) {
            if (!knownLine(block) || block.itemId.part1 !== basis.writer ||
                !crdtIdEquals(block.parentId, basis.layer) || !crdtIdEquals(block.leftId, left) ||
                block.itemId.part2 !== left.part2 + 1) return false
            left = block.itemId
        }
        // The exact byte comparison also excludes any unsupported trailing
        // fragment that the forgiving ordinary full decoder might ignore.
        const encoded = writeBlocks(suffix)
        return exactBytes(encoded.subarray(0, HEADER_V6.length), HEADER_V6) &&
            exactBytes(encoded.subarray(HEADER_V6.length), after.subarray(before.length))
    } catch { return false } // The original full reserialization reports errors.
}

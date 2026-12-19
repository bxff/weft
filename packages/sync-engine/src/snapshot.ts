/** V1 import container: magic, version, native byte length (u32 LE), .rm bytes, overlay JSON. */
import { BlockType, buildTree, crdtIdKey, readBlocks } from '@weft/rm-format'
import { itemRefKey, type OverlayDocument } from './types'
import { SYSTEM_AUTHOR } from './refs'

const knownBlocks = new Set<number>(Object.values(BlockType))

// Keep unknown blocks verbatim. A known block that failed to parse can
// hide ink or an image from the migration reader.
export function recoveryPage(bytes: Uint8Array, withProjections = false) {
    const blocks = [...readBlocks(bytes, { strictFraming: true })]
    if (blocks.some(b => b.type === 'raw' && knownBlocks.has(b.blockType)))
        throw Error('Unreadable native block')
    const authors = new Map<number, string>()
    if (withProjections) {
        const seen = new Set<string>()
        for (const block of blocks) {
            if (block.type === 'authorIds') {
                for (const [slot, id] of block.authors) {
                    if (authors.has(slot) && authors.get(slot) !== id) throw Error('Ambiguous page author')
                    authors.set(slot, id)
                }
            } else if (block.type === 'sceneLineItem') {
                const id = crdtIdKey(block.itemId)
                if (seen.has(id)) throw Error('Duplicate page stroke')
                seen.add(id)
            }
        }
        if (new Set(authors.values()).size !== authors.size) throw Error('Ambiguous page author')
    }
    const images = new Set<string>(), lines = new Set<string>()
    for (const [id, item] of buildTree(blocks).walk()) {
        if (item.kind === 'image') {
            if (!item.filename) throw Error('Missing image name')
            images.add(item.filename)
        }
        if (withProjections && item.kind === 'line') {
            const authorUuid = id.part1 === 0 ? SYSTEM_AUTHOR : authors.get(id.part1)
            if (!authorUuid) throw Error('Missing page author')
            lines.add(itemRefKey({ authorUuid, clock: id.part2 }))
        }
    }
    return { images, lines }
}

const MAGIC = 0x57464e53 // 'WFNS' (weft snapshot)
const VERSION = 1
const HEADER = 12 // magic(4) + version(4) + rmLen(4)

export function decodeSnapshot(bytes: Uint8Array): { rm: Uint8Array; overlay: OverlayDocument } {
    if (bytes.length < HEADER) throw new Error('decodeSnapshot: truncated header')
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    if (view.getUint32(0, true) !== MAGIC) throw new Error('decodeSnapshot: bad magic')
    const version = view.getUint32(4, true)
    if (version !== VERSION) throw new Error(`decodeSnapshot: unsupported version ${version}`)
    const rmLen = view.getUint32(8, true)
    if (HEADER + rmLen > bytes.length) throw new Error('decodeSnapshot: rmLen exceeds buffer')
    const rm = bytes.slice(HEADER, HEADER + rmLen)
    const overlayBytes = bytes.slice(HEADER + rmLen)
    const overlay =
        overlayBytes.length === 0
            ? { shapes: [] }
            : (JSON.parse(new TextDecoder().decode(overlayBytes)) as OverlayDocument)
    return { rm, overlay }
}

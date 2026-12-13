/** V1 import container: magic, version, native byte length (u32 LE), .rm bytes, overlay JSON. */
import { BlockType, buildTree, readBlocks } from '@weft/rm-format'
import type { OverlayDocument } from './types'

const knownBlocks = new Set<number>(Object.values(BlockType))

// Keep unknown blocks verbatim. A known block that failed to parse can
// hide ink or an image from the migration reader.
export function recoveryImageReferences(bytes: Uint8Array, strict = false) {
    const blocks = [...readBlocks(bytes, { strictFraming: strict })]
    if (strict && blocks.some(b => b.type === 'raw' && knownBlocks.has(b.blockType)))
        throw Error('Unreadable native block')
    const names = []
    for (const [, item] of buildTree(blocks).walk()) if (item.kind === 'image') names.push(item.filename)
    return names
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

import {
    type RmBlock, type RootTextBlock, type TextItem, storedTextSequence, textActors,
} from './blocks.js'
import { type CrdtId, crdtId, END_MARKER } from './crdt-id.js'
import { runLength, sequenceAuthors } from './crdt-sequence.js'
import { EMPTY, transfer } from './codec.js'
import { DataStream } from './bytes.js'

const encoder = new TextEncoder()

export class RootTextAuthorConflict extends Error {}

export class RootTextIdentityConflict extends RootTextAuthorConflict {}

export class RootTextWireConflict extends Error {}

/** The native UTF-8 reader strips one leading byte-order mark on each
 * open. Prepending another only postpones the loss until the next save.
 * Interior U+FEFF is ordinary text until an edit would expose it. */
export function checkTextBoundary(value: string, start: number): void {
    if (value.charCodeAt(start) === 0xfeff) {
        throw new RootTextWireConflict('The tablet would drop U+FEFF at the start of this text run')
    }
}

/** A new suffix can shift an existing character across a decoder boundary. */
export function checkTextPiece(value: string, signature = false): void {
    checkTextBoundary(value, 0)
    // Each UTF-16 unit contributes at most three bytes. Avoid a WASM call
    // for small pieces, including individual characters.
    if (value.length < 2048) return
    try {
        transfer(encoder.encode(signature ? '\uFEFF' + value : value), [], api => api.check_text_piece())
    } catch (error) {
        throw new RootTextWireConflict((error as Error).message)
    }
}

/** Project a stored UTF-16 run for display or editing. As in Runs::align,
 * only the final piece keeps its right origin. The initial piece owns any
 * UTF-8 signature. A deletion has no value subblock, even an empty one. */
export function sliceStoredText(item: TextItem, lo: number, hi: number, mode: 'keep' | 'erase' | 'preview' = 'keep'): TextItem {
    const erase = mode === 'erase'
    const last = hi === runLength(item, 1)
    if (!lo && last && !erase) return item
    const { part1, part2 } = item.itemId
    const deleted = erase || item.deletedLength > 0
    const value = !deleted && typeof item.value === 'string' ? item.value.slice(lo, hi) : null
    if (value) {
        if (/[\ud800-\udfff]/u.test(value)) {
            throw new RootTextIdentityConflict('The split would divide a native Unicode character')
        }
        if (mode === 'preview') checkTextBoundary(value, 0)
        else checkTextPiece(value, !lo && item.valueWire?.decoded === item.value)
    }
    const piece: TextItem = {
        itemId: lo ? crdtId(part1, part2 + lo) : item.itemId,
        leftId: lo ? crdtId(part1, part2 + lo - 1) : item.leftId,
        rightId: last ? item.rightId : END_MARKER,
        deletedLength: deleted ? hi - lo : 0,
        value,
    }
    if (!lo && value && item.valueWire?.decoded === item.value) {
        const payload = encoder.encode('\uFEFF' + value)
        const bytes = transfer(payload, [], api => api.text_value(false)).data.slice()
        piece.valueWire = { decoded: value, bytes }
    }
    return piece
}

/** Repeated root records describe a single column. Project the rows selected
 * by the native merger without changing physical records on a read or ink edit. */
export function displayedRootTextBlock(blocks: readonly RmBlock[], readOnly = false): RootTextBlock | null {
    const roots = blocks.filter(block => block.type === 'rootText')
    const first = roots[0]
    if (!first || roots.length === 1) return first ?? null
    const version = { ...first.version }
    const authors = sequenceAuthors(blocks)
    const { table, actor } = textActors(authors)
    const contents = new DataStream()
    const numbers = [0, first.text.posX, first.text.posY, first.widthData?.legacy ?? first.text.width]
    const id = (key: CrdtId) => {
        const index = actor(key.part1)
        if (index === undefined) throw new Error('Missing native text author')
        numbers.push(index, key.part2)
    }
    const paragraphs = roots.map(root => [...root.text.styles])
    for (const [i, root] of roots.entries()) {
        version.min = Math.max(version.min, root.version.min)
        version.current = Math.max(version.current, root.version.current)
        const width = root.widthData?.register
        // Unknown fields cannot be assigned to one of several competing
        // snapshots. Preserve all original records pending a newer reader.
        if (root.headerExtension?.length || root.extraData.length || root.widthData?.extraData.length ||
            width?.extraData.length || width?.timestampMissing || width?.valueMissing || root.textItems.some(row => row.valueWire)) {
            throw new Error('Unsupported repeated native text fields')
        }
        numbers.push(root.textItems.length, root.text.styles.size, Number(!!width))
        if (width) {
            id(width.timestamp)
            numbers.push(width.value)
        }
        for (const row of root.textItems) {
            id(row.itemId)
            id(row.leftId)
            id(row.rightId)
            // Never turn an invalid JS surrogate into matching U+FFFD bytes.
            if (typeof row.value === 'string' && /[\ud800-\udfff]/u.test(row.value)) {
                throw new Error('Invalid native text value')
            }
            const bytes = typeof row.value === 'string' ? encoder.encode(row.value) : EMPTY
            contents.writeBytes(bytes)
            numbers.push(row.deletedLength ? -row.deletedLength : runLength(row, 1), bytes.length)
        }
        for (const [target, style] of paragraphs[i]!) {
            if (style.extra?.length) transfer(style.extra, [], api => api.style(true))
            const [slot, clock] = target.split(':').map(Number)
            id(crdtId(slot!, clock!))
            id(style.timestamp)
        }
    }
    // Actor indices above populate the dense UUID table on demand.
    numbers[0] = contents.tell()
    contents.writeBytes(table)
    const { data, numbers: selection } = transfer(contents.getBytes(), numbers, api => api.roots())
    if (data[0] === 1) {
        if (!readOnly) throw new RootTextIdentityConflict('These native text copies require a read-only preview')
        return { ...first, version }
    }
    // Validating a long slice can reuse the scratch buffer or grow WASM memory.
    const selected = selection.slice()
    let cursor = 0
    const next = () => selected[cursor++]!
    const posX = next(), posY = next(), legacy = next(), width = next()
    const register = roots[next()]?.widthData?.register
    const styles: RootTextBlock['text']['styles'] = new Map()
    for (let count = next(); count > 0; count--) {
        const [key, value] = paragraphs[next()]![next()]!
        styles.set(key, value)
    }
    const textItems: TextItem[] = []
    while (cursor < selected.length) {
        const row = roots[next()]!.textItems[next()]!
        const lo = next(), hi = lo + next()
        // Native repeated-root assembly partitions every source, including
        // a cut where the winning row comes from another root.
        if (typeof row.value === 'string') checkTextBoundary(row.value, hi)
        textItems.push(sliceStoredText(row, lo, hi, readOnly ? 'preview' : 'keep'))
    }
    const text = { ...first.text, styles, posX, posY, width, items: storedTextSequence(textItems, authors) }
    const result: RootTextBlock = { ...first, version, textItems, text, storedTextOrder: true }
    if (register) result.widthData = { legacy, register, extraData: EMPTY }
    else delete result.widthData
    return result
}

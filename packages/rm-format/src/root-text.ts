import {
    type RmBlock, type RootTextBlock, type TextItem, effectiveRootTextWidth, storedTextSequence, uuidToBytesLE,
} from './blocks.js'
import { type CrdtId, crdtId } from './crdt-id.js'
import { sequenceAuthors } from './crdt-sequence.js'
import { EMPTY, transfer } from './codec.js'

function length(item: TextItem) {
    return item.deletedLength || (typeof item.value === 'string' ? item.value.length : Number(item.value !== null))
}

function slice(item: TextItem, offset: number, size: number): TextItem {
    if (!offset && length(item) === size) return item
    const { part1, part2 } = item.itemId
    const value = typeof item.value === 'string' ? item.value.slice(offset, offset + size) : null
    // A string slice beginning with a BOM loses its first character on a
    // native reopen. Never substitute U+FFFD for half a surrogate, either.
    if (value && /^\uFEFF|[\ud800-\udfff]/u.test(value)) {
        throw new Error('Cannot safely split a native text value')
    }
    return {
        itemId: crdtId(part1, part2 + offset),
        leftId: offset ? crdtId(part1, part2 + offset - 1) : item.leftId,
        rightId: item.rightId, deletedLength: item.deletedLength ? size : 0, value,
    }
}

/** Repeated root records describe a single column. Project the rows selected
 * by the native merger without changing physical records on a read or ink edit. */
export function displayedRootTextBlock(blocks: readonly RmBlock[]): RootTextBlock | null {
    const roots = blocks.filter(block => block.type === 'rootText')
    const first = roots[0]
    if (!first || roots.length === 1) return first ?? null
    const version = { ...first.version }
    const authors = sequenceAuthors(blocks)
    const table = new Uint8Array((authors.size + 1) * 16)
    const actors = new Map([[0, 0]])
    for (const [slot, uuid] of authors) {
        if (!slot) continue
        table.set(uuidToBytesLE(uuid), actors.size * 16)
        actors.set(slot, actors.size)
    }
    const numbers: number[] = []
    const id = (key: CrdtId) => {
        const actor = actors.get(key.part1)
        if (actor === undefined) throw new Error('Missing native text author')
        numbers.push(actor, key.part2)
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
            numbers.push(row.deletedLength ? -row.deletedLength : length(row))
        }
        for (const [target, style] of paragraphs[i]!) {
            if (style.extra?.length) transfer(style.extra, [], api => api.style(true))
            const [slot, clock] = target.split(':').map(Number)
            id(crdtId(slot!, clock!))
            id(style.timestamp)
        }
    }
    const selected = transfer(table, numbers, api => api.roots()).numbers
    let cursor = 0
    const next = () => selected[cursor++]!
    const register = roots[next()]?.widthData?.register
    const center = next()
    const styles: RootTextBlock['text']['styles'] = new Map()
    for (let count = next(); count > 0; count--) {
        const [key, value] = paragraphs[next()]![next()]!
        styles.set(key, value)
    }
    const textItems: TextItem[] = []
    while (cursor < selected.length) {
        const row = roots[next()]!.textItems[next()]!
        textItems.push(slice(row, next(), next()))
    }
    const fallback = first.widthData?.legacy ?? first.text.width
    const width = center ? register?.value ?? 0 : effectiveRootTextWidth(fallback, register?.value)
    const text = {
        ...first.text, styles, width, items: storedTextSequence(textItems, authors),
        ...(center && { posX: -width / 2, posY: 234 }),
    }
    const result: RootTextBlock = { ...first, version, textItems, text, storedTextOrder: true }
    if (register) result.widthData = { legacy: width, register, extraData: EMPTY }
    else delete result.widthData
    return result
}

/** Page-local IDs stay attached to their values. Only the Rust sequence
 * engine converts them to stable author identities to decide display order. */
import { type CrdtId, crdtIdKey } from './crdt-id.js'
import { type RmBlock, uuidToBytesLE } from './blocks.js'
import { sequence_order } from './codec.js'

export type AuthorMap = ReadonlyMap<number, string>
type Precedes = (a: CrdtId, b: CrdtId) => boolean

/** New authors can be registered in later blocks. A subsequent declaration
 * of an occupied slot cannot reassign the original author's marks. */
export function sequenceAuthors(blocks: readonly RmBlock[]): Map<number, string> {
    const authors = new Map<number, string>()
    for (const block of blocks) {
        if (block.type === 'authorIds') {
            for (const [slot, uuid] of block.authors) if (!authors.has(slot)) authors.set(slot, uuid)
        }
    }
    return authors
}

export interface CrdtSequenceItem<T> {
    itemId: CrdtId
    leftId: CrdtId
    rightId: CrdtId
    /** Original marker links when the display sequence supplies its own neighbours. */
    formatOrigins?: { leftId: CrdtId; rightId: CrdtId }
    /** > 0 marks a tombstone: the item is deleted but must be kept forever. */
    deletedLength: number
    value: T
}

/** An absent value contributes no displayed characters. Its physical row
 * still owns one ID. Strings use UTF-16 units, including surrogate tails. */
export function runLength({ deletedLength, value }: CrdtSequenceItem<unknown>, absent = 0): number {
    return deletedLength || (typeof value === 'string' ? value.length || absent : value === null ? absent : 1)
}

export class CrdtSequence<T> {
    private items = new Map<string, CrdtSequenceItem<T>>()

    constructor(items?: Iterable<CrdtSequenceItem<T>>, public authors?: AuthorMap, private readonly scene = false) {
        if (items) for (const item of items) this.merge(item)
    }

    /**
     * CRDT merge of an incoming item:
     * - unseen id → insert
     * - seen id with incoming tombstone → mark deleted (deletion is permanent)
     * - seen id otherwise → keep existing (first write wins for values)
     */
    merge(item: CrdtSequenceItem<T>): void {
        const key = crdtIdKey(item.itemId)
        const existing = this.items.get(key)
        if (!existing) {
            this.items.set(key, { ...item })
            return
        }
        if (item.deletedLength > 0) {
            existing.deletedLength = Math.max(existing.deletedLength, item.deletedLength)
            existing.value = item.value ?? existing.value
        }
    }

    has(id: CrdtId): boolean {
        return this.items.has(crdtIdKey(id))
    }

    getItem(id: CrdtId): CrdtSequenceItem<T> | undefined {
        return this.items.get(crdtIdKey(id))
    }

    get(id: CrdtId): T | undefined {
        return this.items.get(crdtIdKey(id))?.value
    }

    get size(): number {
        return this.items.size
    }

    /** All items, unordered (includes tombstones). */
    allItems(): CrdtSequenceItem<T>[] {
        return [...this.items.values()]
    }

    /** Document-ordered ids (includes tombstoned ids). */
    orderedIds(): CrdtId[] {
        return toposortItems(this.allItems(), this.authors, { scene: this.scene })
    }

    /** Document-ordered [id, value] pairs, tombstones excluded. */
    entries(): [CrdtId, T][] {
        const out: [CrdtId, T][] = []
        for (const id of this.orderedIds()) {
            const item = this.items.get(crdtIdKey(id))!
            if (item.deletedLength === 0) out.push([id, item.value])
        }
        return out
    }

    values(): T[] {
        return this.entries().map(([, v]) => v)
    }

    *[Symbol.iterator](): Iterator<CrdtId> {
        yield* this.orderedIds()
    }
}

/** Each WebAssembly call transfers one complete sequence. The high word
 * packs a 16-bit author slot and the high 16 bits of a 48-bit clock. */
export function toposortItems<T>(
    items: readonly CrdtSequenceItem<T>[],
    authors?: AuthorMap | Precedes,
    { rejectCycles = false, scene = false }: {
        scene?: boolean
        rejectCycles?: boolean
    } = {},
): CrdtId[] {
    if (!items.length) return []
    // The public SDK also accepts a caller-defined topological priority.
    // Pass ranks to Rust for that mode. The native page path uses UUIDs.
    let ranks: Map<string, number> | undefined
    if (typeof authors === 'function') {
        const precedes = authors
        const sorted = items.map(row => row.itemId)
            .sort((a, b) => precedes(a, b) ? -1 : precedes(b, a) ? 1 : 0)
        ranks = new Map(sorted.map((id, i) => [crdtIdKey(id), i + 1]))
        authors = undefined
    }
    const rows = new Uint32Array(items.length * 7)
    const table = new Uint8Array((authors?.size ?? 0) * 18)
    let offset = 0
    if (authors) {
        for (const [slot, uuid] of authors) {
            table[offset++] = slot
            table[offset++] = slot >>> 8
            table.set(uuidToBytesLE(uuid), offset)
            offset += 16
        }
    }
    let cursor = 0
    const put = (id: CrdtId) => {
        if (ranks) {
            rows[cursor++] = 0
            rows[cursor++] = ranks.get(crdtIdKey(id)) ?? 0
            return
        }
        const clock = id.part2
        if (id.part1 !== (id.part1 & 0xffff) || !Number.isSafeInteger(clock) || clock < 0 || clock >= 2 ** 48) {
            throw new Error('Invalid native sequence ID')
        }
        rows[cursor++] = (id.part1 << 16) | Math.floor(clock / 2 ** 32)
        rows[cursor++] = clock
    }
    for (const item of items) {
        put(item.itemId)
        put(item.leftId)
        put(item.rightId)
        rows[cursor++] = ranks ? 1 : runLength(item, 1)
    }
    const indices = sequence_order(rows, table, rejectCycles, !!ranks, scene)
    return Array.from(indices, i => items[i]!.itemId)
}

import { type RmBlock, type SceneLineItemBlock, writeBlocks } from './blocks.js'
import { type CrdtId, crdtIdEquals, crdtIdKey, END_MARKER, isEndMarker, RESERVED_CLOCK_FLOOR } from './crdt-id.js'
import { RmDocument } from './document.js'
import { Pen, PenColor } from './scene-items.js'
import { ROOT_ID } from './scene-tree.js'

type MergeResult = { status: 'merged'; bytes: Uint8Array } | { status: 'held'; reason: string }

class HeldPage extends Error {}

function requireProof(condition: unknown, reason: string): asserts condition {
    if (!condition) throw new HeldPage(reason)
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
    return left.length === right.length && left.every((byte, index) => byte === right[index])
}

function exactPage(bytes: Uint8Array): RmDocument {
    const doc = RmDocument.parse(bytes)
    requireProof(doc.blocks.length > 0 && !doc.blocks.some(block => block.type === 'raw') && sameBytes(doc.serialize(), bytes), 'unsupported-page-format')
    return doc
}

function checkedAuthors(doc: RmDocument): Map<number, string> {
    const authors = new Map<number, string>()
    const slots = new Map<string, number>()
    for (const block of doc.blocks) {
        if (block.type !== 'authorIds') continue
        requireProof(block.extraData.length === 0 && block.version.current <= 1, 'unsupported-author-table')
        for (const [slot, uuid] of block.authors) {
            const key = uuid.toLowerCase()
            requireProof(slot > 0 && slot <= 255 &&
                (!authors.has(slot) || authors.get(slot) === key) &&
                (!slots.has(key) || slots.get(key) === slot), 'ambiguous-author-table')
            authors.set(slot, key)
            slots.set(key, slot)
        }
    }
    return authors
}

function stableBlocks(blocks: readonly RmBlock[], retainedLines: ReadonlySet<string>): Uint8Array {
    const stable: RmBlock[] = []
    for (const block of blocks) {
        if (block.type === 'authorIds') continue
        if (block.type === 'sceneLineItem' && !retainedLines.has(crdtIdKey(block.itemId))) continue
        // Application load and merge counters carry no page content.
        stable.push(block.type === 'pageInfo' ? { ...block, loadsCount: 0, mergesCount: 0 } : block)
    }
    return writeBlocks(stable)
}

/** Native appends use the last scene item in file order, even when preserved
 * older tombstones make the layer's render order differ from its file order. */
function layerFrontiers(doc: RmDocument): Map<string, CrdtId> {
    const anchored = new Set(doc.anchoredGroups().map(({ nodeId }) => crdtIdKey(nodeId)))
    const baseTree = doc.tree()
    const frontiers = new Map<string, CrdtId | null>()
    for (const { nodeId, itemId, visible } of doc.layers()) {
        const key = crdtIdKey(nodeId)
        const rootItem = baseTree.root.children.getItem(itemId)
        if (visible && baseTree.get(nodeId)?.label && !anchored.has(key) && rootItem?.deletedLength === 0) {
            frontiers.set(key, END_MARKER)
        }
    }
    for (const block of doc.blocks) {
        if (!('itemId' in block)) continue
        const key = crdtIdKey(block.parentId)
        if (!frontiers.has(key)) continue
        if (block.type === 'sceneLineItem') {
            frontiers.set(key, block.deletedLength === 0 && block.line ? block.itemId : null)
        } else if (block.type === 'sceneTombstoneItem' && !('__wireType' in block) && block.deletedLength > 0) {
            frontiers.set(key, null)
        } else {
            // Mixed text, group, and asset sequences are outside plain ink.
            frontiers.delete(key)
        }
    }
    return new Map([...frontiers].flatMap(([layer, frontier]) => frontier ? [[layer, frontier]] : []))
}

function advanceFrontier(frontiers: Map<string, CrdtId>, block: SceneLineItemBlock): void {
    const parent = crdtIdKey(block.parentId)
    const frontier = frontiers.get(parent)
    requireProof(frontier && crdtIdEquals(block.leftId, frontier) && block.itemId.part2 > frontier.part2,
        'unproven-stroke-placement')
    frontiers.set(parent, block.itemId)
}

function ordinaryInk(block: SceneLineItemBlock, authors: ReadonlyMap<number, string>, baseClock: number): boolean {
    const line = block.line
    return !!line && block.deletedLength === 0 && !block.extraData.length && !block.extraValueData.length &&
        [1, 2].includes(block.version.current) && block.version.min <= block.version.current &&
        authors.has(block.itemId.part1) && block.itemId.part2 > baseClock && block.itemId.part2 < RESERVED_CLOCK_FLOOR &&
        isEndMarker(block.rightId) && !line.moveId &&
        (crdtIdEquals(line.timestamp, block.itemId) || crdtIdEquals(line.timestamp, ROOT_ID)) &&
        Pen[line.tool] !== undefined && line.tool !== Pen.ERASER && line.tool !== Pen.ERASER_AREA &&
        PenColor[line.color] !== undefined && line.points.length > 0 &&
        Number.isFinite(line.thicknessScale) && Number.isFinite(line.startingLength) &&
        line.points.every(point => Object.values(point).every(Number.isFinite))
}

function readAdditions(base: RmDocument, branch: RmDocument, baseAuthors: ReadonlyMap<number, string>,
    authors: ReadonlyMap<number, string>, frontiers: Map<string, CrdtId>): SceneLineItemBlock[] {
    for (const [slot, uuid] of baseAuthors) {
        requireProof(authors.get(slot) === uuid, 'changed-base-author-slots')
    }
    const baseLines = new Set(base.blocks.flatMap(block =>
        block.type === 'sceneLineItem' ? [crdtIdKey(block.itemId)] : []))
    requireProof(sameBytes(stableBlocks(base.blocks, baseLines), stableBlocks(branch.blocks, baseLines)),
        'changed-or-missing-base-content')

    const baseClock = base.maxClock()
    const additions: SceneLineItemBlock[] = []
    const seen = new Set<string>()
    for (const block of branch.blocks) {
        if (block.type !== 'sceneLineItem') continue
        const id = crdtIdKey(block.itemId)
        requireProof(!seen.has(id), 'duplicate-stroke-id')
        seen.add(id)
        if (baseLines.has(id)) continue
        requireProof(ordinaryInk(block, authors, baseClock), 'unsupported-new-ink')
        advanceFrontier(frontiers, block)
        additions.push(block)
    }
    return additions
}

function remapLine(block: SceneLineItemBlock, remap: (id: CrdtId) => CrdtId): SceneLineItemBlock {
    return {
        ...block,
        itemId: remap(block.itemId), parentId: remap(block.parentId),
        leftId: remap(block.leftId), rightId: remap(block.rightId),
        line: block.line && { ...block.line, timestamp: remap(block.line.timestamp) },
    }
}

/**
 * Exchange a proved shared v6 base and two head snapshots of the same page.
 * Existing native blocks are retained. New ordinary lines may be appended
 * under unchanged visible flat layers if their original origins are adjacent
 * in both the source and the resulting stock page. Weft additions must also
 * advance the current stock clock in publication order. Only file-local author
 * slots are remapped. Same-ID additions must agree on payload and origins.
 *
 * The calling transport must prove page/document identity and compare the
 * catalogue, assets, and revisions separately before publishing these bytes.
 */
export function mergePairedPage(base: Uint8Array, stock: Uint8Array, weft: Uint8Array): MergeResult {
    try {
        const basePage = exactPage(base)
        const stockPage = exactPage(stock)
        const weftPage = exactPage(weft)
        const baseAuthors = checkedAuthors(basePage)
        const stockAuthors = checkedAuthors(stockPage)
        const weftAuthors = checkedAuthors(weftPage)
        const frontiers = layerFrontiers(basePage)
        const stockFrontiers = new Map(frontiers)
        const stockAdds = readAdditions(basePage, stockPage, baseAuthors, stockAuthors, stockFrontiers)
        const weftAdds = readAdditions(basePage, weftPage, baseAuthors, weftAuthors, frontiers)

        const byItem = new Map(stockAdds.map(block => [crdtIdKey(block.itemId), block]))
        const occupiedClocks = new Set(stockAdds.map(block => block.itemId.part2))
        requireProof(occupiedClocks.size === stockAdds.length, 'concurrent-stroke-clock')
        const stockSlots = new Map([...stockAuthors].map(([slot, author]) => [author, slot]))
        const remap = (id: CrdtId) => {
            if (id.part1 === 0) return id
            const uuid = weftAuthors.get(id.part1)
            requireProof(uuid, 'unresolved-stroke-author')
            let part1 = stockSlots.get(uuid)
            if (part1 === undefined) {
                part1 = stockPage.resolveAuthor(uuid)
                stockSlots.set(uuid, part1)
            }
            return { part1, part2: id.part2 }
        }
        let stockClock = stockPage.maxClock()
        let changed = false
        for (const block of weftAdds) {
            const mapped = remapLine(block, remap)
            const existing = byItem.get(crdtIdKey(mapped.itemId))
            if (existing) {
                requireProof(sameBytes(writeBlocks([existing]), writeBlocks([mapped])), 'divergent-stroke-id')
                continue
            }
            requireProof(!occupiedClocks.has(mapped.itemId.part2), 'concurrent-stroke-clock')
            advanceFrontier(stockFrontiers, mapped)
            requireProof(mapped.itemId.part2 > stockClock, 'unproven-stock-clock')
            stockClock = mapped.itemId.part2
            occupiedClocks.add(mapped.itemId.part2)
            stockPage.blocks.push(mapped)
            changed = true
        }

        return { status: 'merged', bytes: changed ? stockPage.serialize() : stock.slice() }
    } catch (error) {
        return { status: 'held', reason: error instanceof HeldPage ? error.message : 'unsupported-page-format' }
    }
}

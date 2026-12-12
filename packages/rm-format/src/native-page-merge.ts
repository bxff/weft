import {
    readBlocks, writeBlocks, bytesToUuidLE, uuidToBytesLE,
    type ImageInfoEntry, type RmBlock, type RootTextBlock, type SceneImageInfoBlock,
    type SceneImageItemBlock, type SceneInfoBlock, type TextItem, type TreeNodeBlock,
} from './blocks.js'
import {
    ANCHOR_TEXT_END, ANCHOR_TEXT_START, type CrdtId, type LwwValue, crdtId, crdtIdEquals,
    crdtIdKey, isEndMarker, RESERVED_CLOCK_FLOOR,
} from './crdt-id.js'
import { toposortItems } from './crdt-sequence.js'
import { ROOT_ID } from './scene-tree.js'
import { expandItem } from './text-doc.js'

export type NativePageMergeResult =
    | { ok: true; bytes: Uint8Array }
    | { ok: false; reason: string }

export interface NativePageMergeOptions {
    /** Names independently verified against the incoming revision's asset bytes. */
    verifiedImageAssets?: ReadonlySet<string>
}

type SceneItem = Extract<RmBlock, { itemId: CrdtId }>
type AuthorTable = ReadonlyMap<number, string>
type IdMapper = (id: CrdtId) => CrdtId

const systemUuid = '00000000-0000-0000-0000-000000000000'
const empty = new Uint8Array(0)
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

class NativeMergeConflict extends Error {}

function requireProof(condition: unknown, reason: string): asserts condition {
    if (!condition) throw new NativeMergeConflict(reason)
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
    return a.length === b.length && a.every((byte, i) => byte === b[i])
}

function equalBlock(a: RmBlock | undefined, b: RmBlock | undefined): boolean {
    return a === b || !!(a && b && a.type === b.type && equalBytes(writeBlocks([a]), writeBlocks([b])))
}

/** Only use the codec's known, enumerable record fields. Opaque bytes stay bytes. */
function mapIds<T>(value: T, map: IdMapper): T {
    if (typeof value !== 'object' || value === null || value instanceof Uint8Array) return value
    if ('part1' in value && 'part2' in value) return map(value as CrdtId) as T
    if (Array.isArray(value)) {
        const mapped = value.map(item => mapIds(item, map))
        return mapped.every((item, i) => item === value[i]) ? value : mapped as T
    }
    let mapped: Record<string, unknown> | undefined
    for (const [key, item] of Object.entries(value)) {
        const next = mapIds(item, map)
        if (next !== item) {
            mapped ??= { ...(value as Record<string, unknown>) }
            mapped[key] = next
        }
    }
    return mapped ? mapped as T : value
}

function mapBlock(block: RmBlock, map: IdMapper): RmBlock {
    if (block.type === 'authorIds' || block.type === 'raw') return block
    if (block.type !== 'rootText') return mapIds(block, map)
    const styles = new Map([...block.text.styles].map(([key, style]) => [
        crdtIdKey(map(idFromKey(key))), mapIds(style, map),
    ]))
    return {
        ...block,
        blockId: map(block.blockId),
        textItems: mapIds(block.textItems, map),
        text: { ...block.text, styles },
        ...(block.widthData && { widthData: mapIds(block.widthData, map) }),
    }
}

function idFromKey(key: string): CrdtId {
    const [slot, clock] = key.split(':').map(Number)
    return crdtId(slot!, clock!)
}

function parsePage(bytes: Uint8Array): RmBlock[] {
    const blocks = [...readBlocks(bytes, { strictFraming: true })]
    requireProof(equalBytes(bytes, writeBlocks(blocks)), 'Native page has records that cannot round-trip')
    return blocks
}

function readAuthors(blocks: RmBlock[]): Map<number, string> {
    const authors = new Map<number, string>()
    const slots = new Map<string, number>()
    for (const block of blocks) {
        if (block.type !== 'authorIds') continue
        requireProof(block.extraData.length === 0 && block.version.current <= 1, 'Unsupported native author table')
        for (const [slot, uuid] of block.authors) {
            requireProof(slot > 0 && slot <= 255 && uuidPattern.test(uuid) && uuid !== systemUuid,
                'Invalid native author identity')
            requireProof((!authors.has(slot) || authors.get(slot) === uuid)
                && (!slots.has(uuid) || slots.get(uuid) === slot), 'Ambiguous native author table')
            authors.set(slot, uuid)
            slots.set(uuid, slot)
        }
    }
    return authors
}

function idMapper(source: AuthorTable, slots: ReadonlyMap<string, number>): IdMapper {
    return id => {
        if (id.part1 === 0) return id
        const author = source.get(id.part1)
        const slot = author && slots.get(author)
        requireProof(slot, 'Unresolved native author identity')
        return slot === id.part1 ? id : crdtId(slot, id.part2)
    }
}

function makeSlotTable(head: AuthorTable, local: AuthorTable, base: AuthorTable): Map<string, number> {
    const slots = new Map([...head].map(([slot, uuid]) => [uuid, slot]))
    const occupied = new Set(head.keys())
    for (const uuid of [...new Set([...local.values(), ...base.values()])].sort()) {
        if (slots.has(uuid)) continue
        let slot = 1
        while (occupied.has(slot)) slot++
        requireProof(slot <= 255, 'Native author slots are exhausted')
        occupied.add(slot)
        slots.set(uuid, slot)
    }
    return slots
}

function compareUuid(a: Uint8Array, b: Uint8Array): number {
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) return a[i]! - b[i]!
    }
    return 0
}

function clockOrder(authors: AuthorTable): (left: CrdtId, right: CrdtId) => number {
    const wire = new Map([...authors].map(([slot, uuid]) => [slot, uuidToBytesLE(uuid)]))
    wire.set(0, uuidToBytesLE(systemUuid))
    return (left, right) => left.part2 - right.part2 || compareUuid(wire.get(left.part1)!, wire.get(right.part1)!)
}

function sameValue(a: unknown, b: unknown): boolean {
    return JSON.stringify(a) === JSON.stringify(b)
}

function mergeRegister<T extends LwwValue<unknown>>(
    head: T | null, local: T | null, base: T | null, order: ReturnType<typeof clockOrder>,
): T | null {
    if (local === null || sameValue(local, base) || sameValue(local, head)) return head
    if (base) {
        const sameStamp = crdtIdEquals(local.timestamp, base.timestamp)
        requireProof(!sameStamp && local.timestamp.part2 >= base.timestamp.part2,
            'Native register changed without a newer timestamp')
    }
    if (!head) return local
    requireProof(!crdtIdEquals(head.timestamp, local.timestamp), 'Conflicting native register values at the same timestamp')
    if (head.timestamp.part2 !== local.timestamp.part2) {
        return head.timestamp.part2 > local.timestamp.part2 ? head : local
    }
    // Native registers prefer the smaller wire UUID at equal clocks.
    return order(head.timestamp, local.timestamp) < 0 ? head : local
}

const anchorKeys = ['anchorId', 'anchorType', 'anchorOriginX', 'anchorThreshold'] as const
const sameAnchor = (a: TreeNodeBlock, b: TreeNodeBlock) => anchorKeys.every(key => sameValue(a[key], b[key]))

function mergeTreeNode(
    head: TreeNodeBlock, local: TreeNodeBlock, base: TreeNodeBlock | undefined, order: ReturnType<typeof clockOrder>,
    exact: boolean,
): TreeNodeBlock {
    requireProof(sameValue(head.version, local.version) && sameValue(head.extraData, local.extraData),
        'Conflicting native layer record formats')
    // The tablet can advance anchor clocks when adding ink without moving the group.
    requireProof(sameAnchor(head, local) || (base && sameAnchor(base, local))
        || (exact && anchorKeys.every(k => sameValue(head[k]?.value, local[k]?.value))), 'Native text anchor changed')
    const anchor = <K extends typeof anchorKeys[number]>(key: K) => {
        const a = head[key], b = local[key]
        if (!exact || !a || !b) return a
        return mergeRegister<NonNullable<TreeNodeBlock[K]>>(a, b, base?.[key] ?? null, order)
    }
    return {
        ...head,
        anchorId: anchor('anchorId'), anchorType: anchor('anchorType'),
        anchorOriginX: anchor('anchorOriginX'), anchorThreshold: anchor('anchorThreshold'),
        label: mergeRegister(head.label, local.label, base?.label ?? null, order)!,
        visible: mergeRegister(head.visible, local.visible, base?.visible ?? null, order)!,
    }
}

function mergeSceneInfo(
    head: SceneInfoBlock, local: SceneInfoBlock, base: SceneInfoBlock | undefined, order: ReturnType<typeof clockOrder>,
): SceneInfoBlock {
    const shape = ({ version, extraData, paperSize }: SceneInfoBlock) => ({ version, extraData, paperSize })
    requireProof(sameValue(shape(head), shape(local)) || (base && sameValue(shape(base), shape(local))),
        'Native page geometry changed')
    return {
        ...head,
        currentLayer: mergeRegister(head.currentLayer, local.currentLayer, base?.currentLayer ?? null, order)!,
        backgroundVisible: mergeRegister(head.backgroundVisible, local.backgroundVisible, base?.backgroundVisible ?? null, order),
        rootDocumentVisible: mergeRegister(head.rootDocumentVisible, local.rootDocumentVisible, base?.rootDocumentVisible ?? null, order),
    }
}

function sceneItems(blocks: RmBlock[]): Map<string, SceneItem> {
    const items = new Map<string, SceneItem>()
    for (const block of blocks) {
        if (!('itemId' in block)) continue
        const key = crdtIdKey(block.itemId)
        requireProof(!items.has(key) && !isEndMarker(block.itemId), 'Duplicate or reserved native scene item identity')
        requireProof(block.itemId.part2 + Math.max(1, block.deletedLength) <= RESERVED_CLOCK_FLOOR,
            'Native scene item crosses the reserved clock range')
        items.set(key, block)
    }
    return items
}

function itemEnd(item: SceneItem): number {
    return item.itemId.part2 + Math.max(1, item.deletedLength)
}

function sceneRanges(items: Iterable<SceneItem>): Map<number, SceneItem[]> {
    const ranges = new Map<number, SceneItem[]>()
    for (const item of items) {
        const list = ranges.get(item.itemId.part1) ?? []
        if (!ranges.has(item.itemId.part1)) ranges.set(item.itemId.part1, list)
        list.push(item)
    }
    for (const list of ranges.values()) {
        list.sort((a, b) => a.itemId.part2 - b.itemId.part2)
        requireProof(list.every((item, i) => i === 0 || itemEnd(list[i - 1]!) <= item.itemId.part2),
            'Overlapping native scene item identities')
    }
    return ranges
}

function coveringIndex(items: SceneItem[], clock: number): number {
    let low = 0
    let high = items.length
    while (low < high) {
        const middle = (low + high) >>> 1
        if (items[middle]!.itemId.part2 <= clock) low = middle + 1
        else high = middle
    }
    return low - 1
}

function coveringItem(ranges: ReadonlyMap<number, SceneItem[]>, id: CrdtId): SceneItem | undefined {
    const list = ranges.get(id.part1) ?? []
    const candidate = list[coveringIndex(list, id.part2)]
    return candidate && itemEnd(candidate) > id.part2 ? candidate : undefined
}

function isErase(item: SceneItem): boolean {
    if (item.deletedLength === 0 || item.extraData.length || item.extraValueData.length) return false
    switch (item.type) {
        case 'sceneTombstoneItem': return !('__wireType' in item)
        case 'sceneLineItem': return item.line === null
        case 'sceneGroupItem': return item.nodeId === null
        default: return false
    }
}

function mergeSceneItems(
    base: Map<string, SceneItem>, local: Map<string, SceneItem>, head: Map<string, SceneItem>, draft?: RmBlock[],
): { items: Map<string, SceneItem>; additions: SceneItem[] } {
    const result = new Map(head)
    const additions: SceneItem[] = []
    const baseRanges = sceneRanges(base.values())
    const headRanges = sceneRanges(head.values())
    const localRanges = sceneRanges(local.values())
    if (draft) {
        const parents: CrdtId[] = []
        // A native undo can remove the line record entirely. Only the writer's
        // own predecessor proves which of the missing lines it actually saw.
        for (const [key, item] of base) {
            if (item.deletedLength || coveringItem(localRanges, item.itemId)) continue
            requireProof(item.type === 'sceneLineItem' && item.line, 'Missing native scene item')
            if (head.has(key)) {
                parents.push(item.parentId)
                local.set(key, { ...item, deletedLength: 1, line: null })
            }
        }
        verifyScene(draft, local, [], [], parents)
    }
    for (const [key, incoming] of local) {
        const original = coveringItem(baseRanges, incoming.itemId)
        const current = coveringItem(headRanges, incoming.itemId)
        if (equalBlock(incoming, current) || equalBlock(incoming, original)) continue
        requireProof(incoming.extraData.length === 0 && incoming.extraValueData.length === 0
            && !('__wireType' in incoming)
            && incoming.version.current <= (incoming.type === 'sceneLineItem' || incoming.type === 'sceneImageItem' ? 2 : 1)
            && (incoming.type === 'sceneLineItem' || incoming.type === 'sceneGroupItem'
                || incoming.type === 'sceneTombstoneItem' || incoming.type === 'sceneImageItem'),
            'Unsupported native scene item changed')
        if (incoming.deletedLength > 0) {
            requireProof(isErase(incoming), 'Unsupported native erase payload')
            if (current && isErase(current) && itemEnd(current) >= itemEnd(incoming)
                && crdtIdEquals(current.parentId, incoming.parentId)) continue
            if (current) {
                const peers = headRanges.get(incoming.itemId.part1)!
                let index = coveringIndex(peers, incoming.itemId.part2)
                let clock = incoming.itemId.part2
                while (clock < itemEnd(incoming)) {
                    const peer = peers[index++]
                    requireProof(peer && peer.itemId.part2 <= clock && itemEnd(peer) > clock
                        && crdtIdEquals(peer.parentId, incoming.parentId), 'Native erase range has a missing target')
                    if (!isErase(peer)) {
                        const previous = base.get(crdtIdKey(peer.itemId))
                        requireProof(peer.deletedLength === 0
                            && (peer.type === 'sceneLineItem' || peer.type === 'sceneGroupItem')
                            && (incoming.type === 'sceneTombstoneItem' || incoming.type === peer.type)
                            && peer.extraData.length === 0 && peer.extraValueData.length === 0
                            && equalBlock(previous, peer), 'Native erase cannot be matched to a unique live item')
                        result.set(crdtIdKey(peer.itemId), {
                            ...incoming, itemId: peer.itemId, leftId: peer.leftId, rightId: peer.rightId, deletedLength: 1,
                        })
                    }
                    clock = itemEnd(peer)
                }
                continue
            }
            requireProof(!original || (crdtIdEquals(original.parentId, incoming.parentId) && incoming.deletedLength === 1),
                'Unverified native erase range')
        } else {
            requireProof(!original, 'Native item changed without a new identity')
            requireProof(!current, 'Concurrent native items reused an identity')
            requireProof((incoming.type === 'sceneLineItem' && incoming.line)
                || (incoming.type === 'sceneGroupItem' && incoming.nodeId)
                || (incoming.type === 'sceneImageItem' && incoming.image), 'Native scene item is missing its value')
        }
        result.set(key, incoming)
        additions.push(incoming)
    }
    sceneRanges(result.values())
    return { items: result, additions }
}

// A group erase can leave new ink in the file but outside the visible tree.
// Keep the original membership only if the other writer added a stroke
// through that link and the erasing writer had not seen it.
function keepEditedLayers(
    base: Map<string, SceneItem>, draft: Map<string, SceneItem>, head: Map<string, SceneItem>,
    result: Map<string, SceneItem>, previousBlocks: RmBlock[], tablet: RmBlock[], headBlocks: RmBlock[],
): CrdtId[] {
    const erased = new Map<string, SceneItem>()
    for (const [key, item] of base) {
        if (item.type === 'sceneGroupItem' && item.nodeId && !item.deletedLength && result.get(key)?.deletedLength) {
            erased.set(crdtIdKey(item.nodeId), item)
        }
    }
    if (!erased.size) return []
    const attached = new Map<string, CrdtId>()
    for (const item of result.values()) {
        if (item.type === 'sceneGroupItem' && item.nodeId && !item.deletedLength) {
            attached.set(crdtIdKey(item.nodeId), item.parentId)
        }
    }
    const touched: CrdtId[] = []
    for (const [side, other, blocks] of [[draft, head, tablet], [head, draft, headBlocks]] as const) {
        const fresh = [...side.values()].filter(item => {
            const key = crdtIdKey(item.itemId)
            return item.type === 'sceneLineItem' && item.line && !item.deletedLength && !base.has(key) && !other.has(key)
        })
        if (!fresh.length) continue
        verifyScene(blocks, side, fresh, [], [])
        const visited = new Set([crdtIdKey(ROOT_ID)])
        for (const { parentId } of fresh) {
            touched.push(parentId)
            let node = crdtIdKey(parentId)
            while (!visited.has(node)) {
                visited.add(node)
                // Follow a move before considering the old parent.
                const parent = attached.get(node)
                if (parent) {
                    node = crdtIdKey(parent)
                    continue
                }
                const link = erased.get(node)
                requireProof(link, 'Missing native layer')
                const key = crdtIdKey(link.itemId)
                const erase = result.get(key)!
                requireProof(equalBlock(side.get(key), link) && isErase(erase) && erase.deletedLength === 1
                    && crdtIdEquals(link.parentId, erase.parentId), 'Ambiguous native layer erase')
                result.set(key, link)
                attached.set(node, link.parentId)
                node = crdtIdKey(link.parentId)
            }
        }
    }
    const removed: CrdtId[] = []
    for (const [key, item] of head) {
        if (item.type === 'sceneGroupItem' && item.deletedLength === 0 && item.nodeId
            && result.get(key)!.deletedLength > 0 && !attached.has(crdtIdKey(item.nodeId))) removed.push(item.nodeId)
    }
    if (removed.length === 0) return touched
    const children = byNode([...head.values()].filter(item => item.deletedLength === 0), item => item.parentId)
    const previousLayers = layerRecords(previousBlocks)
    const currentLayers = layerRecords(headBlocks)
    const seen = new Set<string>()
    while (removed.length > 0) {
        const node = crdtIdKey(removed.pop()!)
        if (seen.has(node)) continue
        seen.add(node)
        requireProof(equivalentBlocks(previousLayers.get(node) ?? [], currentLayers.get(node) ?? []),
            'Native layer erase would hide a concurrent edit')
        for (const child of children.get(node) ?? []) {
            if (child.type === 'sceneGroupItem' && child.nodeId && result.get(crdtIdKey(child.itemId))?.deletedLength
                && attached.has(crdtIdKey(child.nodeId))) continue
            requireProof(equalBlock(base.get(crdtIdKey(child.itemId)), child),
                'Native layer erase would hide a concurrent edit')
            if (child.type === 'sceneGroupItem' && child.nodeId) removed.push(child.nodeId)
        }
    }
    return touched
}

function equivalentBlocks(a: RmBlock[], b: RmBlock[]): boolean {
    return a.length === b.length && a.every((block, i) => equalBlock(block, b[i]))
}

function singleton<K extends RmBlock['type']>(blocks: RmBlock[], type: K): Extract<RmBlock, { type: K }> | undefined {
    const found = blocks.filter((block): block is Extract<RmBlock, { type: K }> => block.type === type)
    requireProof(found.length <= 1, `Multiple native ${type} records`)
    return found[0]
}

function byNode<T extends RmBlock>(blocks: T[], id: (block: T) => CrdtId): Map<string, T[]> {
    const records = new Map<string, T[]>()
    for (const block of blocks) {
        const key = crdtIdKey(id(block))
        const chain = records.get(key)
        if (chain) chain.push(block)
        else records.set(key, [block])
    }
    return records
}

function treeRecords(blocks: RmBlock[]) {
    return byNode(blocks.filter(block => block.type === 'sceneTree'), block => block.treeId)
}

function layerRecords(blocks: RmBlock[]) {
    return byNode(blocks.filter(block => block.type === 'treeNode'), block => block.nodeId)
}

// Validate both sides. Either writer can win the race to publish first.
function verifyAnchors(
    base: RmBlock[], previous: Map<string, SceneItem>, side: RmBlock[], items: Map<string, SceneItem>,
    text: RootTextBlock | undefined,
) {
    const before = layerRecords(base)
    const priorTrees = treeRecords(base)
    const trees = treeRecords(side)
    const links = byNode(side.filter(b => b.type === 'sceneGroupItem').filter(b => b.nodeId && !b.deletedLength),
        b => b.nodeId!)
    let chars: ReturnType<typeof textHistory> | undefined
    const changed: TreeNodeBlock[] = []
    for (const [key, nodes] of layerRecords(side)) {
        const prior = before.get(key)?.[0]
        const node = nodes[0]!
        if (!prior?.anchorId && !nodes.some(n => n.anchorId)) continue
        requireProof(nodes.length === 1 && (!prior || (before.get(key)?.length === 1
            && equivalentBlocks(priorTrees.get(key) ?? [], trees.get(key) ?? []))), 'Ambiguous native text anchor')
        const live = links.get(key)
        const tree = trees.get(key)?.[0]
        if (live) requireProof(tree && live.length === 1 && crdtIdEquals(live[0]!.parentId, tree.parentId),
            'Native anchor parent changed')
        if (prior && sameAnchor(prior, node)) continue
        requireProof(text && trees.get(key)?.length === 1 && node.version.current === 2
            && !node.extraData.length && node.anchorId && node.anchorType && node.anchorType.value <= 2
            && node.anchorOriginX && Number.isFinite(node.anchorOriginX.value)
            && node.anchorThreshold && Number.isFinite(node.anchorThreshold.value)
            && anchorKeys.every(k => node[k]!.timestamp.part2 < RESERVED_CLOCK_FLOOR && (!prior
                || (sameValue(node[k]!.value, prior[k]?.value) && node[k]!.timestamp.part2 >= prior[k]!.timestamp.part2))),
            'Invalid native text anchor')
        const target = node.anchorId.value
        requireProof(crdtIdEquals(target, ANCHOR_TEXT_START) || crdtIdEquals(target, ANCHOR_TEXT_END)
            || (chars ??= textHistory(text.textItems)).get(crdtIdKey(target))?.deleted === false,
            'Missing native text anchor target')
        changed.push(node)
    }
    const added = [...items.values()].filter(item => !previous.has(crdtIdKey(item.itemId)))
    verifyScene(side, items, added, changed, [])
}

function mergeStructure(
    base: RmBlock[], local: RmBlock[], head: RmBlock[], order: ReturnType<typeof clockOrder>, exact: boolean,
) {
    const additions: RmBlock[] = []
    const replacements = new Map<RmBlock, RmBlock>()
    const baseTrees = treeRecords(base)
    const headTrees = treeRecords(head)
    for (const [key, incoming] of treeRecords(local)) {
        const before = baseTrees.get(key) ?? []
        const current = headTrees.get(key) ?? []
        if (equivalentBlocks(incoming, current) || equivalentBlocks(incoming, before)) continue
        requireProof(before.length === 0 && current.length === 0
            && incoming.length === 1 && incoming[0]!.version.current === 1 && incoming[0]!.extraData.length === 0,
            'Conflicting native scene tree ancestry')
        additions.push(...incoming)
    }

    const baseLayers = layerRecords(base)
    const headLayers = layerRecords(head)
    for (const [key, incoming] of layerRecords(local)) {
        const before = baseLayers.get(key) ?? []
        const current = headLayers.get(key) ?? []
        if (equivalentBlocks(incoming, current) || equivalentBlocks(incoming, before)) continue
        requireProof(incoming.length === 1 && current.length <= 1 && before.length <= 1,
            'Ambiguous native layer updates')
        const layer = incoming[0]!
        requireProof(layer.version.current <= 2 && layer.extraData.length === 0, 'Unsupported native layer update')
        if (!current[0]) {
            requireProof(!before[0] && (!layer.anchorId || (exact && !headTrees.has(key) && !baseTrees.has(key))),
                'Native layer has no provable ancestry')
            additions.push(layer)
        } else {
            replacements.set(current[0], mergeTreeNode(current[0], layer, before[0], order, exact))
        }
    }

    const before = singleton(base, 'sceneInfo')
    const incoming = singleton(local, 'sceneInfo')
    const current = singleton(head, 'sceneInfo')
    if (incoming && !equalBlock(incoming, current) && !equalBlock(incoming, before)) {
        requireProof(incoming.version.current <= 1, 'Unsupported native scene information')
        if (current) {
            replacements.set(current, mergeSceneInfo(current, incoming, before, order))
        } else {
            requireProof(!before && incoming.extraData.length === 0 && incoming.paperSize === null,
                'Native scene information has no provable ancestry')
            additions.push(incoming)
        }
    }
    return { replacements, additions }
}

function opaqueRecords(blocks: RmBlock[]): RmBlock[] {
    return blocks.filter(block => block.type === 'raw' || block.type === 'migrationInfo'
        || block.type === 'sceneGlyphItem' || '__wireType' in block)
}

interface ImageRegistration {
    block: SceneImageInfoBlock
    entry: ImageInfoEntry
}

function imageRegistrations(blocks: SceneImageInfoBlock[]) {
    const registrations = new Map<string, ImageRegistration>()
    const filenames = new Set<string>()
    for (const block of blocks) {
        for (const entry of block.images) {
            const name = entry.filename.value.toLowerCase()
            requireProof(!registrations.has(entry.uuid) && !filenames.has(name), 'Ambiguous native image registry')
            registrations.set(entry.uuid, { block, entry })
            filenames.add(name)
        }
    }
    return { registrations, filenames }
}

function sameRegistration(a: ImageRegistration, b: ImageRegistration | undefined): boolean {
    return !!b && equalBlock({ ...a.block, images: [a.entry] }, { ...b.block, images: [b.entry] })
}

/** A native page can prove placement and registry identity. Its caller must prove asset bytes. */
function mergeImageRegistry(
    base: RmBlock[], local: RmBlock[], head: RmBlock[], additions: SceneItem[],
    verifiedAssets: ReadonlySet<string> | undefined,
): { replace?: SceneImageInfoBlock; with?: SceneImageInfoBlock } {
    const registries = (blocks: RmBlock[]) => blocks.filter(block => block.type === 'sceneImageInfo')
    const oldBlocks = registries(base)
    const localBlocks = registries(local)
    const headBlocks = registries(head)
    const images = additions.filter((item): item is SceneImageItemBlock => item.type === 'sceneImageItem')
    if (images.length === 0 && (equivalentBlocks(localBlocks, oldBlocks) || equivalentBlocks(localBlocks, headBlocks))) return {}
    requireProof(![base, local, head].some(blocks => blocks.some(block => block.type === 'raw')),
        'Opaque native records prevent verification of image additions')
    for (const block of localBlocks) {
        if (block.images.length > 0 && !block.extraData.length) continue
        requireProof([...oldBlocks, ...headBlocks].some(previous => equalBlock(previous, block)),
            'Unsupported native image registry block')
    }
    const before = imageRegistrations(oldBlocks)
    const incoming = imageRegistrations(localBlocks)
    const current = imageRegistrations(headBlocks)
    for (const uuid of before.registrations.keys()) {
        requireProof(incoming.registrations.has(uuid), 'Native image registry entry was removed')
    }
    const added = new Map<string, ImageRegistration>()
    for (const [uuid, registration] of incoming.registrations) {
        if (sameRegistration(registration, before.registrations.get(uuid))
            || sameRegistration(registration, current.registrations.get(uuid))) continue
        const filename = registration.entry.filename.value
        requireProof(!before.registrations.has(uuid) && !current.registrations.has(uuid)
            && !before.filenames.has(filename.toLowerCase()) && !current.filenames.has(filename.toLowerCase()),
            'Native image registration would overwrite an earlier asset')
        requireProof(uuidPattern.test(uuid) && uuid !== systemUuid
            && [`${uuid}.png`, `${uuid}.jpg`, `${uuid}.jpeg`].includes(filename)
            && registration.block.version.min === 3 && registration.block.version.current === 3
            && !registration.block.extraData.length
            && equalBytes(registration.entry.flags.value, Uint8Array.of(17, 0)),
            'Unsupported native image registry entry')
        requireProof(verifiedAssets?.has(filename), 'Native image asset bytes are unverified')
        added.set(uuid, registration)
    }

    const placed = new Set<string>()
    for (const item of images) {
        const image = item.image!
        requireProof(item.version.min === 2 && item.version.current === 2 && item.itemId.part1 !== 0
            && isEndMarker(item.rightId) && (isEndMarker(item.leftId) || item.leftId.part2 < item.itemId.part2)
            && image.uuid.value.length === 16 && image.vertices.length === 16 && image.vertices.every(Number.isFinite)
            && sameValue(image.indices, [0, 1, 2, 2, 3, 0]), 'Unsupported native image placement')
        const uuid = bytesToUuidLE(image.uuid.value)
        requireProof(added.has(uuid) && !placed.has(uuid), 'Native image requires its own new registration and placement')
        placed.add(uuid)
    }
    requireProof(placed.size === added.size, 'Native image registry addition has no placement')
    if (added.size === 0) return {}
    const replace = headBlocks.find(block => !block.extraData.length && block.version.min === 3 && block.version.current === 3)
    requireProof(replace || headBlocks.length === 0, 'Unsupported current native image registry')
    const additionalEntries = [...added.values()].map(({ entry }) => entry)
    if (replace) return { replace, with: { ...replace, images: [...replace.images, ...additionalEntries] } }
    return { with: { type: 'sceneImageInfo', version: { min: 3, current: 3 }, extraData: empty, images: additionalEntries } }
}

function textItemLength(item: TextItem): number {
    return item.deletedLength || (typeof item.value === 'string'
        ? Math.max(1, [...item.value].length) : 1)
}

function textHistory(items: TextItem[]) {
    const chars = new Map<string, {
        itemId: CrdtId
        leftId: CrdtId
        rightId: CrdtId
        deleted: boolean
        value: string | number | null
    }>()
    let size = 0
    for (const item of items) {
        const count = textItemLength(item)
        size += count
        requireProof(size <= 500_000 && item.itemId.part2 + count <= RESERVED_CLOCK_FLOOR,
            'Native text history exceeds the merge limit')
        const values = typeof item.value === 'string' ? [...item.value] : [item.value]
        for (let offset = 0; offset < count; offset++) {
            const itemId = crdtId(item.itemId.part1, item.itemId.part2 + offset)
            const key = crdtIdKey(itemId)
            requireProof(!isEndMarker(itemId) && !chars.has(key), 'Overlapping native text identities')
            chars.set(key, {
                itemId,
                leftId: offset === 0 ? item.leftId : crdtId(itemId.part1, itemId.part2 - 1),
                rightId: offset === count - 1 ? item.rightId : crdtId(itemId.part1, itemId.part2 + 1),
                deleted: item.deletedLength > 0,
                value: values[offset] ?? null,
            })
        }
    }
    return chars
}

function verifyTextOrigins(
    items: TextItem[], original: TextItem[], chars: ReturnType<typeof textHistory>,
): void {
    const previous = new Map(original.map(item => [crdtIdKey(item.itemId), item]))
    for (const item of items) {
        if (sameValue(item, previous.get(crdtIdKey(item.itemId)))) continue
        for (const id of [item.leftId, item.rightId]) {
            requireProof(isEndMarker(id) || chars.has(crdtIdKey(id)), 'Native text insertion has a missing origin')
        }
    }
    verifyOrigins(items.flatMap(item => [...expandItem({ ...item, value: item.value ?? '' })]))
}

function assertTextDescent(original: TextItem[], descendant: TextItem[]): void {
    const source = textHistory(original)
    const next = textHistory(descendant)
    for (const [key, before] of source) {
        const after = next.get(key)
        requireProof(after && (after.deleted || (!before.deleted && after.value === before.value)),
            'Native text history lost or reused an identity')
        const adjacent = crdtId(before.itemId.part1, before.itemId.part2 + 1)
        const continuation = next.get(crdtIdKey(adjacent))
        const split = crdtIdEquals(before.rightId, adjacent) && isEndMarker(after.rightId)
            && continuation && crdtIdEquals(continuation.leftId, before.itemId)
        requireProof(crdtIdEquals(before.leftId, after.leftId)
            && (crdtIdEquals(before.rightId, after.rightId) || split), 'Native text rewrote an existing origin')
    }
    const nextRuns = new Map(descendant.map(item => [crdtIdKey(item.itemId), item]))
    for (const item of original) {
        if (!item.valueWire) continue
        requireProof(sameValue(item, nextRuns.get(crdtIdKey(item.itemId))), 'Opaque native text value changed')
    }
    verifyTextOrigins(descendant, original, next)
}

function verifyTextOrder(before: TextItem[], after: TextItem[]): void {
    const original = textHistory(before)
    const current = textHistory(after)
    const surviving = [...current.keys()].filter(key => original.has(key))
    requireProof([...original.keys()].every((key, index) => key === surviving[index]),
        'Materialized native text reordered existing identities')
}

function textShell(block: RootTextBlock) {
    return {
        blockId: block.blockId, version: block.version, extraData: block.extraData,
        posX: block.text.posX, posY: block.text.posY, width: block.text.width, widthData: block.widthData,
    }
}

function mergeRootText(
    base: RootTextBlock | undefined, local: RootTextBlock | undefined, head: RootTextBlock | undefined,
    order: ReturnType<typeof clockOrder>,
): RootTextBlock | undefined {
    if (!local || equalBlock(local, head) || equalBlock(local, base)) return head
    requireProof(local.version.current <= 1, 'Unsupported native root text version')
    if (!head && !base) {
        requireProof(!local.extraData.length && !local.widthData?.extraData.length
            && !local.widthData?.register?.extraData.length, 'Unsupported native root text metadata')
        verifyTextOrigins(local.textItems, [], textHistory(local.textItems))
        return local
    }
    requireProof(head && (!base || sameValue(textShell(base), textShell(local)))
        && (base || sameValue(textShell(local), textShell(head))),
        'Native text geometry or identity changed')
    requireProof(crdtIdEquals(head.blockId, local.blockId), 'Native root text identity changed')

    const before = base?.textItems ?? []
    const incoming = local.textItems
    const current = head.textItems
    let textItems = current
    if (sameValue(incoming, current) || sameValue(incoming, before)) {
        verifyTextOrigins(incoming, before, textHistory(incoming))
    }
    if (!sameValue(incoming, current) && !sameValue(incoming, before)) {
        assertTextDescent(before, incoming)
        if (sameValue(current, before)) {
            if (base?.storedTextOrder) {
                requireProof(local.storedTextOrder, 'Native text lost materialized order')
                verifyTextOrder(before, incoming)
            }
            textItems = incoming
        } else {
            assertTextDescent(before, current)
            requireProof(!head.storedTextOrder && !local.storedTextOrder,
                'Concurrent materialized native text requires lineage')
            const merged = new Map(current.map(item => [crdtIdKey(item.itemId), item]))
            const originals = new Map(before.map(item => [crdtIdKey(item.itemId), item]))
            for (const item of incoming) {
                const key = crdtIdKey(item.itemId)
                const peer = merged.get(key)
                if (sameValue(item, peer) || sameValue(item, originals.get(key))) continue
                if (peer) {
                    const original = originals.get(key)
                    requireProof(original && textItemLength(peer) === textItemLength(item)
                        && crdtIdEquals(peer.leftId, item.leftId) && crdtIdEquals(peer.rightId, item.rightId)
                        && (peer.deletedLength > 0 || (item.deletedLength > 0 && sameValue(peer, original))),
                        'Concurrent native text reuses or splits an identity')
                    if (peer.deletedLength > 0) continue
                }
                merged.set(key, item)
            }
            textItems = [...merged.values()].sort((a, b) => order(a.itemId, b.itemId))
            const chars = textHistory(textItems)
            verifyTextOrigins(textItems, before, chars)
        }
    }
    const styles = new Map(head.text.styles)
    let characters: ReturnType<typeof textHistory> | undefined
    for (const [key, style] of local.text.styles) {
        const previous = styles.get(key) ?? null
        const winner = mergeRegister(previous, style, base?.text.styles.get(key) ?? null, order)
        if (winner && winner !== previous) {
            if (!isEndMarker(idFromKey(key))) {
                characters ??= textHistory(textItems)
                const anchor = characters.get(key)
                requireProof(anchor && !anchor.deleted && anchor.value === '\n', 'Native paragraph style lost its text anchor')
            }
            styles.set(key, winner)
        }
    }
    // Derived items are reindexed by the reader when the page is serialized.
    return { ...head, textItems, text: { ...head.text, styles } }
}

function verifyOrigins(items: { itemId: CrdtId; leftId: CrdtId; rightId: CrdtId; deletedLength: number }[]) {
    try {
        toposortItems(items.map(item => ({ ...item, value: null })), undefined, { rejectCycles: true })
    } catch {
        throw new NativeMergeConflict('Native sequence origins would form a cycle')
    }
}

function verifyDistinctIdentities(blocks: RmBlock[]): void {
    const ranges = new Map<number, { start: number; end: number; kind: 'scene' | 'text' | 'tree' }[]>()
    const add = (id: CrdtId, length: number, kind: 'scene' | 'text' | 'tree') => {
        if (id.part1 === 0) return
        const spans = ranges.get(id.part1) ?? []
        if (!ranges.has(id.part1)) ranges.set(id.part1, spans)
        spans.push({ start: id.part2, end: id.part2 + length, kind })
    }
    for (const block of blocks) {
        if ('itemId' in block) add(block.itemId, Math.max(1, block.deletedLength), 'scene')
        else if (block.type === 'treeNode') add(block.nodeId, 1, 'tree')
        else if (block.type === 'sceneTree') add(block.treeId, 1, 'tree')
        else if (block.type === 'rootText') {
            for (const item of block.textItems) add(item.itemId, textItemLength(item), 'text')
        }
    }
    for (const spans of ranges.values()) {
        const ends = { scene: 0, text: 0, tree: 0 }
        spans.sort((a, b) => a.start - b.start)
        for (const { start, end, kind } of spans) {
            requireProof(Object.keys(ends).every(other => other === kind || ends[other as keyof typeof ends] <= start),
                'Native operations reused an author clock across record types')
            ends[kind] = Math.max(ends[kind], end)
        }
    }
}

function verifyScene(
    blocks: RmBlock[], items: Map<string, SceneItem>, additions: SceneItem[], newBlocks: RmBlock[],
    touchedLayers: CrdtId[],
): void {
    if (additions.length === 0 && newBlocks.length === 0 && touchedLayers.length === 0) return
    const ranges = sceneRanges(items.values())
    const trees = treeRecords(blocks)
    const nodes = layerRecords(blocks)
    const root = crdtIdKey(ROOT_ID)
    const groups = new Map<string, string[]>()
    const sequences = new Map<string, SceneItem[]>()
    for (const item of items.values()) {
        const parent = crdtIdKey(item.parentId)
        const sequence = sequences.get(parent) ?? []
        if (!sequences.has(parent)) sequences.set(parent, sequence)
        sequence.push(item)
        if (item.type !== 'sceneGroupItem' || !item.nodeId || item.deletedLength !== 0) continue
        const key = crdtIdKey(item.nodeId)
        const parents = groups.get(key) ?? []
        if (!groups.has(key)) groups.set(key, parents)
        parents.push(parent)
    }

    const verified = new Set([root])
    const verifyNode = (key: string) => {
        const path = new Set<string>()
        while (!verified.has(key)) {
            const parents = groups.get(key)
            requireProof(!path.has(key) && parents?.length === 1 && trees.has(key) && nodes.has(key),
                'Native edit refers to an unreachable or ambiguous layer')
            path.add(key)
            key = parents[0]!
        }
        for (const visited of path) verified.add(visited)
    }
    const touchedSequences = new Set<string>()
    for (const item of additions) {
        const parent = crdtIdKey(item.parentId)
        verifyNode(parent)
        touchedSequences.add(parent)
        if (item.type === 'sceneGroupItem' && item.nodeId) verifyNode(crdtIdKey(item.nodeId))
        for (const id of [item.leftId, item.rightId]) {
            const origin = coveringItem(ranges, id)
            requireProof(isEndMarker(id) || (origin && crdtIdEquals(origin.parentId, item.parentId)),
                'Native scene insertion has a missing origin')
        }
    }
    for (const block of newBlocks) {
        if (block.type === 'sceneTree') verifyNode(crdtIdKey(block.treeId))
        if (block.type === 'treeNode') verifyNode(crdtIdKey(block.nodeId))
        if (block.type === 'sceneInfo' && !isEndMarker(block.currentLayer.value)) {
            verifyNode(crdtIdKey(block.currentLayer.value))
        }
    }
    for (const id of touchedLayers) verifyNode(crdtIdKey(id))
    for (const key of touchedSequences) verifyOrigins(sequences.get(key)!)
}

/**
 * Reconcile edits in the tablet page against the current relay head, with the
 * tablet's previous checkpoint as evidence of which IDs and values predate
 * the upload. Preserve the relay's native history and author slots. A missing
 * record is never interpreted as an erase.
 */
export function mergeNativePages(
    base: Uint8Array, local: Uint8Array, remote: Uint8Array, options: NativePageMergeOptions = {},
): NativePageMergeResult {
    return mergeScenes(base, local, remote, options, false)
}

/** The draft is a complete save descended from this writer's exact previous file. */
export function mergeNativeEdits(base: Uint8Array, draft: Uint8Array, live: Uint8Array) {
    return mergeScenes(base, draft, live, {}, true)
}

function mergeScenes(
    base: Uint8Array, local: Uint8Array, remote: Uint8Array, { verifiedImageAssets }: NativePageMergeOptions, exact: boolean,
): NativePageMergeResult {
    try {
        const rawBase = parsePage(base)
        const rawLocal = parsePage(local)
        const rawHead = parsePage(remote)
        const baseAuthors = readAuthors(rawBase)
        const localAuthors = readAuthors(rawLocal)
        const headAuthors = readAuthors(rawHead)
        if (equalBytes(local, remote) || equalBytes(local, base)) return { ok: true, bytes: remote }
        const slots = makeSlotTable(headAuthors, localAuthors, baseAuthors)
        const authors = new Map([...slots].map(([uuid, slot]) => [slot, uuid]))
        const order = clockOrder(authors)
        const mapPage = (blocks: RmBlock[], table: AuthorTable) => {
            const map = idMapper(table, slots)
            return blocks.map(block => mapBlock(block, map))
        }
        const previous = mapPage(rawBase, baseAuthors)
        const tablet = mapPage(rawLocal, localAuthors)
        const head = mapPage(rawHead, headAuthors)

        requireProof(equivalentBlocks(opaqueRecords(tablet), opaqueRecords(previous))
            || equivalentBlocks(opaqueRecords(tablet), opaqueRecords(head)), 'Opaque native records changed')
        const page = singleton(tablet, 'pageInfo')
        const oldPage = singleton(previous, 'pageInfo')
        const headPage = singleton(head, 'pageInfo')
        const pageFormat = (block: typeof page) => block && [block.version, block.extraData, block.typeFolioUseCount !== null]
        requireProof(sameValue(pageFormat(page), pageFormat(oldPage)) || sameValue(pageFormat(page), pageFormat(headPage)),
            'Native page information format changed')

        const oldText = singleton(previous, 'rootText')
        const headText = singleton(head, 'rootText')
        const draftText = singleton(tablet, 'rootText')
        if (exact && oldText) requireProof(draftText, 'Missing native root text')
        const mergedText = mergeRootText(oldText, draftText, headText, order)
        const previousItems = sceneItems(previous)
        const headItems = sceneItems(head)
        const draftItems = sceneItems(tablet)
        if (exact && [previous, tablet, head].some(page => page.some(b => b.type === 'treeNode' && b.anchorId))) {
            const text = equalBlock(oldText, draftText) && equalBlock(oldText, headText) ? oldText : undefined
            verifyAnchors(previous, previousItems, tablet, draftItems, text)
            verifyAnchors(previous, previousItems, head, headItems, text)
        }
        const { replacements, additions: structure } = mergeStructure(previous, tablet, head, order, exact)
        if (headText && mergedText) replacements.set(headText, mergedText)
        const { items, additions } = mergeSceneItems(previousItems, draftItems, headItems, exact ? tablet : undefined)
        const touchedLayers = keepEditedLayers(previousItems, draftItems, headItems, items, previous, tablet, head)
        const imageRegistry = mergeImageRegistry(previous, tablet, head, additions, verifiedImageAssets)
        if (imageRegistry.replace && imageRegistry.with) replacements.set(imageRegistry.replace, imageRegistry.with)
        else if (imageRegistry.with) structure.push(imageRegistry.with)
        for (const [before, after] of replacements) {
            if (after.type === 'treeNode' && !equalBlock(before, after)) touchedLayers.push(after.nodeId)
            if (before.type === 'sceneInfo' && after.type === 'sceneInfo'
                && !crdtIdEquals(before.currentLayer.value, after.currentLayer.value) && !isEndMarker(after.currentLayer.value)) {
                touchedLayers.push(after.currentLayer.value)
            }
        }

        const result = head.map(block => 'itemId' in block ? items.get(crdtIdKey(block.itemId))! : replacements.get(block) ?? block)
        // Native loaders process declarations and metadata before the new sequence operations.
        const firstItem = result.findIndex(block => 'itemId' in block)
        result.splice(firstItem < 0 ? result.length : firstItem, 0, ...structure, ...(!headText && mergedText ? [mergedText] : []))
        result.push(...additions)
        verifyScene(result, items, additions, structure, touchedLayers)
        verifyDistinctIdentities(result)

        const addedAuthors = new Map<number, string>()
        const observe: IdMapper = id => {
            if (id.part1 && !headAuthors.has(id.part1)) addedAuthors.set(id.part1, authors.get(id.part1)!)
            return id
        }
        for (const block of result) mapBlock(block, observe)
        if (addedAuthors.size > 0) result.unshift({
            type: 'authorIds', version: { min: 0, current: 1 }, extraData: empty, authors: addedAuthors,
        })
        const bytes = writeBlocks(result)
        parsePage(bytes)
        return { ok: true, bytes: equalBytes(bytes, remote) ? remote : bytes }
    } catch (error) {
        return { ok: false, reason: error instanceof NativeMergeConflict ? error.message : 'Native page cannot be verified' }
    }
}

/**
 * Whole-document API: the unit of read-mutate-serialize (ARCHITECTURE §5).
 *
 * An RmDocument is the parsed block list plus indexed views. Mutations are
 * block-level (append line items, tombstone items, register authors); writing
 * re-serializes everything in xochitl's layout. Blocks we could not parse
 * round-trip verbatim as RawBlocks.
 */

import { type CrdtId, crdtId, crdtIdEquals, crdtIdKey, END_MARKER, RESERVED_CLOCK_FLOOR } from './crdt-id.js'
import {
    type RmBlock,
    type ReadOptions,
    type SceneLineItemBlock,
    type SceneImageItemBlock,
    type AuthorIdsBlock,
    canonicalAuthor,
    toSequenceItem,
    readBlocks,
    writeBlocks,
} from './blocks.js'
import { type Line, type Image } from './scene-items.js'
import { lww, type LwwValue } from './crdt-id.js'
import { ROOT_ID, SceneTree, buildTree, displayedRootTextBlock, resolvedNodes } from './scene-tree.js'
import { CrdtSequence, sequenceAuthors } from './crdt-sequence.js'
import { imageMoveOrigin, sceneStamps } from './codec.js'

/** Check a whole edit before allocating its first ID. */
function nextClock(previous: number, count = 1): number {
    if (!Number.isSafeInteger(count) || count < 1 || previous + count >= RESERVED_CLOCK_FLOOR) throw new Error('Page clock exhausted')
    return previous + 1
}

export class RmDocument {
    readonly blocks: RmBlock[]

    private constructor(blocks: RmBlock[], private clockFloor = 0) {
        this.blocks = blocks
    }

    static parse(data: ArrayBuffer | Uint8Array): RmDocument
    static parse(data: ArrayBuffer | Uint8Array, options?: ReadOptions): RmDocument
    static parse(data: ArrayBuffer | Uint8Array, options?: ReadOptions): RmDocument {
        return new RmDocument([...readBlocks(data, options)])
    }

    /** Create the minimal valid empty page (mirrors xochitl's structure). */
    static empty(authorUuid: string): RmDocument {
        const layer = crdtId(0, 11)
        const blocks: RmBlock[] = [
            {
                type: 'authorIds', version: { min: 0, current: 0 },
                extraData: EMPTY, authors: new Map([[1, canonicalAuthor(authorUuid)]]),
            },
            {
                // migrationId is the schema vintage marker: real device
                // files carry (1,1); older stamps can make xochitl treat the
                // file as pre-current-schema (breaks layer parsing).
                type: 'migrationInfo', version: { min: 1, current: 1 },
                extraData: EMPTY, migrationId: crdtId(1, 1), isDevice: true, unknown: false,
            },
            {
                type: 'pageInfo', version: { min: 0, current: 1 },
                extraData: EMPTY, loadsCount: 1, mergesCount: 0,
                textCharsCount: 0, textLinesCount: 0, typeFolioUseCount: 0,
            },
            {
                type: 'sceneTree', version: { min: 1, current: 1 },
                extraData: EMPTY, treeId: layer, nodeId: crdtId(0, 0),
                isUpdate: true, parentId: crdtId(0, 1),
            },
            {
                type: 'treeNode', version: { min: 1, current: 2 },
                extraData: EMPTY, nodeId: crdtId(0, 1),
                label: { timestamp: crdtId(0, 0), value: '' },
                visible: { timestamp: crdtId(0, 0), value: true },
                anchorId: null, anchorType: null, anchorThreshold: null, anchorOriginX: null,
            },
            {
                type: 'treeNode', version: { min: 1, current: 2 },
                extraData: EMPTY, nodeId: layer,
                label: { timestamp: crdtId(0, 12), value: 'Layer 1' },
                visible: { timestamp: crdtId(0, 0), value: true },
                anchorId: null, anchorType: null, anchorThreshold: null, anchorOriginX: null,
            },
            {
                type: 'sceneGroupItem', version: { min: 1, current: 1 },
                extraData: EMPTY, parentId: crdtId(0, 1), itemId: crdtId(0, 13),
                leftId: END_MARKER, rightId: END_MARKER, deletedLength: 0,
                nodeId: layer, extraValueData: EMPTY,
            },
        ]
        return new RmDocument(blocks)
    }

    serialize(): Uint8Array {
        return writeBlocks(this.blocks)
    }

    /** The displayed column. With repeated roots this is a projection.
     * Use the text edit operations to commit changes to its physical rows. */
    get rootTextBlock() {
        return displayedRootTextBlock(this.blocks)
    }

    /** Fork for line additions and item tombstones. Ink replay only mutates
     * item block fields and the author maps. Payloads remain shared. */
    forkForInkEdits(): RmDocument {
        return new RmDocument(this.blocks.map((block) => {
            if (block.type === 'authorIds') return { ...block, authors: new Map(block.authors) }
            return 'itemId' in block ? { ...block } : block
        }), this.clockFloor)
    }

    /** Keep new IDs above reservations made by another tab or draft.
     * The journal owns this floor. It is never written into the native file. */
    reserveThrough(clock: number): void {
        if (!Number.isSafeInteger(clock) || clock < 0 || clock >= RESERVED_CLOCK_FLOOR) {
            throw new RangeError('Invalid page clock reservation')
        }
        this.clockFloor = Math.max(this.clockFloor, clock)
    }

    tree(): SceneTree {
        return buildTree(this.blocks)
    }

    // --- authors (numbers are file-local; resolve by UUID per document) ---

    authorTable(): Map<number, string> {
        // Keep the leading author table authoritative. Old Weft files may
        // also declare previously unknown slots in later blocks.
        return sequenceAuthors(this.blocks)
    }

    /** First ID for the next edit. Check the full span before registering
     * the author. Adding the edit to this page advances the clock. */
    nextId(uuid: string, count = 1): CrdtId {
        const clock = nextClock(this.maxClock(), count)
        return crdtId(this.resolveAuthor(uuid), clock)
    }

    /** Author index for `uuid`, registering it in the table if missing.
     *  Scans EVERY authorIds block (see authorTable) both to find an
     *  existing registration and to avoid index collisions with authors
     *  registered in later blocks. */
    resolveAuthor(uuid: string, reservedSlots?: ReadonlySet<number>): number {
        const author = canonicalAuthor(uuid)
        const merged = this.authorTable()
        for (const [index, existing] of merged) {
            if (index > 0 && (existing === author || canonicalAuthor(existing) === author)) return index
        }
        // A later registration must not give unresolved old references a
        // new owner. This includes stamps, style keys and image move links.
        const stamps = new Set<number>()
        this.visitIds(id => stamps.add(id.part1))
        let index = 1
        while (merged.has(index) || reservedSlots?.has(index) || stamps.has(index)) index++
        if (index > 0xffff) throw new Error('No author slots remain in the page')
        let table: AuthorIdsBlock | null = null
        for (const block of this.blocks) {
            if (block.type === 'authorIds') {
                table = block
                break
            }
        }
        if (!table) {
            table = {
                type: 'authorIds', version: { min: 0, current: 0 },
                extraData: EMPTY, authors: new Map(),
            }
            this.blocks.unshift(table)
        }
        table.authors.set(index, author)
        return index
    }

    /** The next edit must dominate every ID on this page, including
     * implicit IDs within text and deleted runs. Slot zero reserves the two
     * text anchors. Neither is part of the allocation clock. */
    maxClock(_authorIndex?: number): number {
        let max = this.clockFloor
        this.visitIds((id, count = 1) => {
            if (id.part1 === 0 && id.part2 >= RESERVED_CLOCK_FLOOR) return
            max = Math.max(max, id.part2 + Math.max(1, count) - 1)
        })
        return max
    }

    private visitIds(visit: (id: CrdtId, count?: number) => void): void {
        for (const block of this.blocks) {
            if ('itemId' in block) {
                visit(block.parentId)
                visit(block.itemId, block.deletedLength)
                if (block.leftId) visit(block.leftId)
                if (block.rightId) visit(block.rightId)
            }
            switch (block.type) {
                case 'migrationInfo':
                    visit(block.migrationId)
                    break
                case 'sceneTree':
                    visit(block.treeId)
                    visit(block.nodeId)
                    visit(block.parentId)
                    break
                case 'treeNode':
                    visit(block.nodeId)
                    visit(block.label.timestamp)
                    visit(block.visible.timestamp)
                    if (block.anchorId) {
                        visit(block.anchorId.timestamp)
                        visit(block.anchorId.value)
                    }
                    if (block.anchorType) visit(block.anchorType.timestamp)
                    if (block.anchorThreshold) visit(block.anchorThreshold.timestamp)
                    if (block.anchorOriginX) visit(block.anchorOriginX.timestamp)
                    break
                case 'sceneInfo':
                    visit(block.currentLayer.timestamp)
                    visit(block.currentLayer.value)
                    if (block.backgroundVisible) visit(block.backgroundVisible.timestamp)
                    if (block.rootDocumentVisible) visit(block.rootDocumentVisible.timestamp)
                    for (const stamp of sceneStamps(block.extraData)) visit(stamp)
                    break
                case 'sceneGroupItem':
                    if (block.nodeId) visit(block.nodeId)
                    break
                case 'sceneLineItem':
                    if (block.line) {
                        visit(block.line.timestamp)
                        if (block.line.moveId) visit(block.line.moveId)
                    }
                    break
                case 'sceneImageInfo':
                    for (const image of block.images) {
                        visit(image.filename.timestamp)
                        visit(image.flags.timestamp)
                    }
                    break
                case 'sceneImageItem':
                    if (block.image) {
                        visit(block.image.timestamp)
                        visit(block.image.uuid.timestamp)
                        const first = imageMoveOrigin(block.extraValueData)
                        if (first) visit(first)
                    }
                    break
                case 'rootText':
                    visit(block.blockId)
                    if (block.widthData?.register) visit(block.widthData.register.timestamp)
                    for (const item of block.textItems) {
                        visit(item.itemId, item.deletedLength || (typeof item.value === 'string' ? item.value.length : 1))
                        visit(item.leftId)
                        visit(item.rightId)
                    }
                    for (const [key, style] of block.text.styles) {
                        const [slot, clock] = key.split(':').map(Number)
                        visit(crdtId(slot!, clock!))
                        visit(style.timestamp)
                    }
                    break
            }
        }
    }

    /** Resolve just the root sequence without building an entire stroke tree. */
    private rootItems(authors = this.authorTable()): [CrdtId, CrdtId | null][] {
        const sequence = new CrdtSequence<CrdtId | null>(undefined, authors, true)
        for (const block of this.blocks) {
            if ('itemId' in block && crdtIdEquals(block.parentId, ROOT_ID)) {
                sequence.merge(toSequenceItem(block, block.type === 'sceneGroupItem' ? block.nodeId : null))
            }
        }
        return sequence.entries()
    }

    /** Layers: live group items under the ROOT, with treeNode metadata.
     *  The parent check is load-bearing: web-drawn shapes wrap their strokes
     *  in groups nested UNDER a layer, so without it a heavily edited page
     *  lists hundreds of "layers", one per shape. Only root children are
     *  layers. */
    layers(): { nodeId: CrdtId; itemId: CrdtId; label: string; visible: boolean }[] {
        const authors = this.authorTable()
        const meta = resolvedNodes(this.blocks, authors)
        const out: { nodeId: CrdtId; itemId: CrdtId; label: string; visible: boolean }[] = []
        for (const [itemId, nodeId] of this.rootItems(authors)) {
            if (!nodeId) continue
            const m = meta.get(crdtIdKey(nodeId))
            out.push({
                nodeId,
                itemId,
                label: m?.label.value ?? '',
                visible: m?.visible.value ?? true,
            })
        }
        return out
    }

    /** Text-anchored groups: handwriting written near typed text is wrapped
     *  in a group whose treeNode carries an anchor — a character id in the
     *  root text (or a start/end-of-text sentinel, see ANCHOR_TEXT_START/
     *  ANCHOR_TEXT_END) plus the anchor's X at write time. The device
     *  renders those groups RELATIVE to the anchor's current laid-out
     *  position; a renderer that ignores this scatters the ink. */
    anchoredGroups(): { nodeId: CrdtId; anchorId: CrdtId; anchorType: number | null; originX: number | null }[] {
        const out: { nodeId: CrdtId; anchorId: CrdtId; anchorType: number | null; originX: number | null }[] = []
        for (const block of resolvedNodes(this.blocks).values()) {
            if (!block.anchorId) continue
            out.push({
                nodeId: block.nodeId,
                anchorId: block.anchorId.value,
                anchorType: block.anchorType?.value ?? null,
                originX: block.anchorOriginX?.value ?? null,
            })
        }
        return out
    }

    /** Flip a layer's visibility (treeNode visible LWW; fresh timestamp). */
    setLayerVisible(nodeId: CrdtId, visible: boolean, opts: { authorUuid: string }): boolean {
        for (const block of this.blocks) {
            if (block.type === 'treeNode' && crdtIdKey(block.nodeId) === crdtIdKey(nodeId)) {
                const ts = this.nextId(opts.authorUuid)
                block.visible = lww(ts, visible) as LwwValue<boolean>
                return true
            }
        }
        return false
    }

    /**
     * Create a new layer: the same sceneTree + treeNode + sceneGroupItem
     * trio xochitl writes, ids from the caller's author clock, group item
     * chained at the ROOT's frontier (the append-adjacency rule below
     * applies to the root sequence too).
     */
    createLayer(label: string, opts: { authorUuid: string }): CrdtId {
        const root = crdtId(0, 1)
        const nodeId = this.nextId(opts.authorUuid, 4)
        const author = nodeId.part1
        const labelTs = crdtId(author, nodeId.part2 + 1)
        const itemId = crdtId(author, nodeId.part2 + 2)
        const currentTs = crdtId(author, nodeId.part2 + 3)

        // device-mirrored structure: versions sceneTree(1,1)/treeNode(1,2)/
        // groupItem(1,1), blocks grouped BY TYPE next to their kin, and
        // sceneInfo.currentLayer pointing at the new layer (xochitl switches
        // to it on create)
        const insertAfterLast = (type: RmBlock['type'], block: RmBlock) => {
            let at = -1
            for (let i = 0; i < this.blocks.length; i++) {
                if (this.blocks[i]!.type === type) at = i
            }
            if (at >= 0) this.blocks.splice(at + 1, 0, block)
            else this.blocks.push(block)
        }
        insertAfterLast('sceneTree', {
            type: 'sceneTree', version: { min: 1, current: 1 },
            extraData: EMPTY, treeId: nodeId, nodeId: crdtId(0, 0),
            isUpdate: true, parentId: root,
        })
        insertAfterLast('treeNode', {
            type: 'treeNode', version: { min: 1, current: 2 },
            extraData: EMPTY, nodeId,
            label: lww(labelTs, label),
            visible: lww(crdtId(0, 0), true),
            anchorId: null, anchorType: null, anchorThreshold: null, anchorOriginX: null,
        })
        insertAfterLast('sceneGroupItem', {
            type: 'sceneGroupItem', version: { min: 1, current: 1 },
            extraData: EMPTY, parentId: root, itemId,
            leftId: this.appendFrontier(root),
            rightId: END_MARKER, deletedLength: 0,
            nodeId, extraValueData: EMPTY,
        })

        // sceneInfo.currentLayer -> the new layer
        let info = this.blocks.find((b) => b.type === 'sceneInfo')
        if (info && info.type === 'sceneInfo') {
            info.currentLayer = lww(currentTs, nodeId)
        } else {
            // after authorIds/migrationInfo, before tree blocks (real layout)
            const at = this.blocks.findIndex((b) => b.type === 'sceneTree')
            const block: RmBlock = {
                type: 'sceneInfo', version: { min: 0, current: 1 },
                extraData: EMPTY,
                currentLayer: lww(currentTs, nodeId),
                backgroundVisible: null, rootDocumentVisible: null, paperSize: null,
            }
            if (at >= 0) this.blocks.splice(at, 0, block)
            else this.blocks.push(block)
        }
        return nodeId
    }

    /** First non-tombstoned layer (group) node id to parent new strokes under. */
    defaultLayerId(): CrdtId | null {
        return this.rootItems().find(([, nodeId]) => nodeId)?.[1] ?? null
    }

    /**
     * Append frontier: the final ID of the last item block in FILE order under
     * `parentId`. This — not toposort order — is the only safe `leftId` for
     * end-appends.
     *
     * DEVICE-CRITICAL: xochitl's merge requires insertion origins to be
     * adjacent in its own sequence view. Deriving `leftId` from toposorted
     * document order can produce a non-adjacent (left, END) pair, which
     * hard-hangs the tablet until the watchdog reboots it. Real files
     * contain tombstones with degenerate (0,0) origins preserved by
     * xochitl, so toposort order != append order. Toposort is for RENDER
     * order only.
     */
    appendFrontier(parentId: CrdtId): CrdtId {
        let last: CrdtId = END_MARKER
        const parentKey = crdtIdKey(parentId)
        for (const block of this.blocks) {
            switch (block.type) {
                case 'sceneLineItem':
                case 'sceneGlyphItem':
                case 'sceneTombstoneItem':
                // image AND group items share their parent's sequence:
                // skipping either hands out a non-adjacent leftId (see the
                // device-hang warning on appendFrontier above). Group items
                // matter for the ROOT's child sequence (layers).
                case 'sceneImageItem':
                case 'sceneGroupItem':
                    if (crdtIdKey(block.parentId) === parentKey) {
                        const { itemId, deletedLength } = block
                        last = deletedLength > 1 ? crdtId(itemId.part1, itemId.part2 + deletedLength - 1) : itemId
                    }
                    break
                default:
                    break
            }
        }
        return last
    }

    /**
     * Append a new stroke at the end of `parentId`'s children: leftId =
     * append frontier in file order, timestamp = the item's own id.
     */
    appendLine(line: Line, opts: { authorUuid: string; parentId?: CrdtId }): SceneLineItemBlock {
        return this.appendLines([line], opts)[0]!
    }

    /**
     * Batch append: computes the expensive global clock + append frontier
     * ONCE, then mints sequential ids chaining each new item onto the
     * previous (preserving frontier-adjacency and the global Lamport clock).
     * O(n) for the whole batch instead of O(n·k) — the per-stroke
     * maxClock/appendFrontier rescan was an O(n^2) page-build hot path.
     */
    appendLines(lines: Line[], opts: { authorUuid: string; parentId?: CrdtId }): SceneLineItemBlock[] {
        if (lines.length === 0) return []
        const parentId = opts.parentId ?? this.defaultLayerId()
        if (!parentId) throw new Error('document has no layer group to append into')
        const first = this.nextId(opts.authorUuid, lines.length)
        let left = this.appendFrontier(parentId)
        const out: SceneLineItemBlock[] = []
        for (const line of lines) {
            const itemId = crdtId(first.part1, first.part2 + out.length)
            out.push(this.pushLine(line, parentId, itemId, left))
            left = itemId // next item chains onto this one (frontier advances)
        }
        return out
    }

    /** Reuse the clock and frontiers during a synchronous run of appends.
     * Other writes may only tombstone existing items without changing IDs. */
    withLineAppender<T>(
        authorUuid: string,
        write: (
            append: (line: Line, parentId: CrdtId) => SceneLineItemBlock,
            appendBatch: (lines: Line[], parentId: CrdtId) => SceneLineItemBlock[],
        ) => T,
    ): T {
        let state: { author: number; clock: number } | undefined
        const frontiers = new Map<string, CrdtId>()
        let active = true
        const prepare = (count = 1) => {
            if (!active) throw new Error('stroke append scope has ended')
            const clock = state ? Math.max(state.clock, this.clockFloor) : this.maxClock()
            nextClock(clock, count)
            if (!state) state = { author: this.resolveAuthor(authorUuid), clock }
            else state.clock = clock
            return state
        }
        const append = (line: Line, parentId: CrdtId) => {
            const allocation = prepare()
            const key = crdtIdKey(parentId)
            const left = frontiers.get(key) ?? this.appendFrontier(parentId)
            const itemId = crdtId(allocation.author, ++allocation.clock)
            frontiers.set(key, itemId)
            return this.pushLine(line, parentId, itemId, left)
        }
        const appendBatch = (lines: Line[], parentId: CrdtId) => {
            if (lines.length === 0) return []
            prepare(lines.length)
            return lines.map((line) => append(line, parentId))
        }
        try {
            return write(append, appendBatch)
        } finally {
            active = false
        }
    }

    private pushLine(line: Line, parentId: CrdtId, itemId: CrdtId, leftId: CrdtId): SceneLineItemBlock {
        const block: SceneLineItemBlock = {
            type: 'sceneLineItem', version: { min: 0, current: 2 },
            extraData: EMPTY, extraValueData: EMPTY,
            parentId, itemId, leftId,
            rightId: END_MARKER,
            deletedLength: 0,
            line: { ...line, timestamp: itemId },
        }
        this.blocks.push(block)
        return block
    }

    /**
     * REAL-ADJACENT origins for a mid-sequence insert (the z-order
     * integrator's core): given the desired position in the parent's
     * RENDER order (tree walk), return the (leftId, rightId) pair of the
     * items that are actually adjacent there in the document's CURRENT
     * sequence view. Origins must be adjacency-valid in xochitl's view;
     * these are, by construction, since they come from that view.
     * `beforeIndex` counts live items only; 0 = bottom, length = top
     * (equivalent to a frontier append).
     */
    originsAt(parentId: CrdtId, beforeIndex: number): { leftId: CrdtId; rightId: CrdtId } {
        const tree = this.tree()
        const parent = tree.get(parentId)
        if (!parent) return { leftId: this.appendFrontier(parentId), rightId: END_MARKER }
        let leftId = END_MARKER
        let live = 0
        for (const id of parent.children.orderedIds()) {
            const { deletedLength } = parent.children.getItem(id)!
            if (!deletedLength && live++ >= beforeIndex) return { leftId, rightId: id }
            leftId = deletedLength > 1 ? crdtId(id.part1, id.part2 + deletedLength - 1) : id
        }
        return { leftId, rightId: END_MARKER }
    }

    /**
     * Insert a stroke at a chosen depth in the parent's render order.
     * GATED: the adjacency rules this relies on are verified, but live
     * xochitl-merge acceptance is not — do not default UI re-stacking onto
     * this until that's confirmed.
     */
    insertLineAt(
        line: Line,
        opts: { authorUuid: string; parentId?: CrdtId; beforeIndex: number },
    ): SceneLineItemBlock {
        const parentId = opts.parentId ?? this.defaultLayerId()
        if (!parentId) throw new Error('document has no layer group to insert into')
        const { leftId, rightId } = this.originsAt(parentId, opts.beforeIndex)
        const itemId = this.nextId(opts.authorUuid)
        const block: SceneLineItemBlock = {
            type: 'sceneLineItem', version: { min: 0, current: 2 },
            extraData: EMPTY, extraValueData: EMPTY,
            parentId, itemId, leftId, rightId,
            deletedLength: 0,
            line: { ...line, timestamp: itemId },
        }
        this.blocks.push(block)
        return block
    }

    /**
     * Append an image placement with the same append semantics as
     * appendLine: frontier leftId, timestamp = own id. The caller is
     * responsible for the SceneImageInfo registry entry and the asset file
     * at <doc>/<page>/<filename>.
     */
    appendImage(image: Image, opts: { authorUuid: string; parentId?: CrdtId }): SceneImageItemBlock {
        const parentId = opts.parentId ?? this.defaultLayerId()
        if (!parentId) throw new Error('document has no layer group to append into')
        const itemId = this.nextId(opts.authorUuid)
        const block: SceneImageItemBlock = {
            type: 'sceneImageItem', version: { min: 2, current: 2 },
            extraData: EMPTY, extraValueData: EMPTY,
            parentId, itemId,
            leftId: this.appendFrontier(parentId),
            rightId: END_MARKER,
            deletedLength: 0,
            image: { ...image, timestamp: itemId },
        }
        this.blocks.push(block)
        return block
    }

    /**
     * Tombstone an existing item in place (the CRDT deletion form xochitl
     * itself uses after merging: same id, deletedLength=1, no value).
     */
    /** The scene-line block carrying `itemId`, tombstoned or live, or null.
     *  Callers check `deletedLength` for liveness (per-part reuse needs the
     *  parent layer too, so the block itself is returned, not a boolean). */
    findLineItem(itemId: CrdtId): SceneLineItemBlock | null {
        const key = crdtIdKey(itemId)
        for (const block of this.blocks) {
            if (block.type === 'sceneLineItem' && crdtIdKey(block.itemId) === key) return block
        }
        return null
    }

    tombstone(itemId: CrdtId): boolean {
        let found = false
        const key = crdtIdKey(itemId)
        for (const block of this.blocks) {
            if ((block.type === 'sceneLineItem' || block.type === 'sceneGlyphItem' || block.type === 'sceneImageItem') &&
                crdtIdKey(block.itemId) === key) {
                tombstoneItem(block)
                found = true
            }
        }
        return found
    }

    /**
     * Normalize block layout to xochitl's serialization convention: metadata
     * blocks first (original relative order), then item blocks sorted by
     * (author, clock). Optional — files are valid either way.
     */
    normalizeLayout(): void {
        const isItem = (b: RmBlock) =>
            b.type === 'sceneLineItem' ||
            b.type === 'sceneGlyphItem' ||
            b.type === 'sceneTombstoneItem' ||
            b.type === 'sceneImageItem'
        const meta = this.blocks.filter((b) => !isItem(b))
        const items = this.blocks.filter(isItem) as Extract<
            RmBlock,
            { itemId: CrdtId }
        >[]
        items.sort((a, b) => a.itemId.part1 - b.itemId.part1 || a.itemId.part2 - b.itemId.part2)
        this.blocks.length = 0
        this.blocks.push(...meta, ...items)
    }
}

/** Erase one resolved item, keeping its ID and insertion origins. */
export function tombstoneItem(block: Extract<RmBlock, { type: 'sceneLineItem' | 'sceneGlyphItem' | 'sceneImageItem' }>) {
    block.deletedLength = Math.max(1, block.deletedLength)
    if (block.type === 'sceneLineItem') block.line = null
    else if (block.type === 'sceneImageItem') block.image = null
    else block.glyph = null
    block.extraValueData = EMPTY
}

const EMPTY = new Uint8Array(0)

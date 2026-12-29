/**
 * Read-side scene tree: assembles blocks into the layer/item hierarchy.
 *
 * The block list (see document.ts) remains the unit of mutation and
 * serialization; the tree is a derived view for rendering and ordering.
 */

import { type CrdtId, type LwwValue, crdtId, crdtIdKey, isEndMarker } from './crdt-id.js'
import { CrdtSequence, sequenceAuthors, toposortItems, type AuthorMap, type CrdtSequenceItem } from './crdt-sequence.js'
import { imageMoveOrigin, membershipWins, stampWins } from './codec.js'
import { displayedRootTextBlock } from './root-text.js'
import { type Group, type Text, type Image, type SceneItem, isGroup } from './scene-items.js'
import { type ImageInfoEntry, type RmBlock, type TreeNodeBlock, toSequenceItem, bytesToUuidLE, compareAuthors } from './blocks.js'

export const ROOT_ID: CrdtId = crdtId(0, 1)

/** The 3.29 reader preserves scene text (tag 6) as a raw frame. Its IDs
 * remain reserved, but it never participates in scene order or placement. */
export function isSceneChild(block: RmBlock): block is Extract<RmBlock, { itemId: CrdtId }> {
    return 'itemId' in block && (block.type !== 'sceneTombstoneItem' || block.__wireType === undefined)
}

export class SceneTree {
    private nodes = new Map<string, Group>()
    rootText: Text | null = null
    readonly imageRegistry = new Map<string, ImageInfoEntry>()

    constructor(private readonly authors?: AuthorMap, private readonly display = false) {
        this.nodes.set(crdtIdKey(ROOT_ID), emptyGroup(ROOT_ID, authors, display))
    }

    get root(): Group {
        return this.nodes.get(crdtIdKey(ROOT_ID))!
    }

    get(nodeId: CrdtId): Group | undefined {
        return this.nodes.get(crdtIdKey(nodeId))
    }

    ensureNode(nodeId: CrdtId): Group {
        const key = crdtIdKey(nodeId)
        let node = this.nodes.get(key)
        if (!node) {
            node = emptyGroup(nodeId, this.authors, this.display)
            this.nodes.set(key, node)
        }
        return node
    }

    /** Depth-first walk in document (CRDT) order, tombstones excluded. */
    *walk(group: Group = this.root): Generator<[CrdtId, SceneItem]> {
        for (const [id, item] of group.children.entries()) {
            yield [id, item]
            if (isGroup(item)) yield* this.walk(item)
        }
    }
}

/** Resolve competing memberships only within this parent, after exact
 * and compact erasures. Keep every link as a sequence anchor and on disk. */
export class SceneSequence<T> extends CrdtSequence<T> {
    constructor(authors: AuthorMap | undefined, private readonly groupId: (value: T) => CrdtId | null, private readonly display = false) {
        super(undefined, authors, true)
    }

    override orderedIds(): CrdtId[] {
        if (!this.display) return super.orderedIds()
        const items = this.allItems()
        // The native writer stores memberships with the page metadata,
        // ahead of their pen origins. Reopen those mixed parents in file
        // order. A layer of marks alone still uses chronological replay.
        const mixed = items.some(i => i.value && this.groupId(i.value))
            && items.some(i => i.value && !this.groupId(i.value))
        return toposortItems(items, this.authors, { scene: mixed ? 'file' : true })
    }

    override entries(): [CrdtId, T][] {
        const entries = super.entries()
        const selected = new Map<string, CrdtId>()
        const hidden = new Set<CrdtId>()
        for (const [id, value] of entries) {
            const target = this.groupId(value)
            if (!target) continue
            const key = crdtIdKey(target)
            const prior = selected.get(key)
            if (prior) {
                const order = this.authors && id.part2 === prior.part2 ? compareAuthors(this.authors, id.part1, prior.part1) : 0
                const wins = membershipWins(id.part2, prior.part2, order)
                hidden.add(wins ? prior : id)
                if (!wins) continue
            }
            selected.set(key, id)
        }
        return hidden.size ? entries.filter(([id]) => !hidden.has(id)) : entries
    }
}

function emptyGroup(nodeId: CrdtId, authors?: AuthorMap, display = false): Group {
    return {
        kind: 'group',
        nodeId,
        children: new SceneSequence<SceneItem>(authors, item => isGroup(item) ? item.nodeId : null, display),
        label: null,
        visible: null,
        anchorId: null,
        anchorType: null,
        anchorThreshold: null,
        anchorOriginX: null,
    }
}

export { displayedRootTextBlock }

/** Resolve file-local slots only for a tie. Rust ranks the register
 * identically to text fields and linked moves in the native journal. */
function newer(authors: AuthorMap, a: CrdtId, b: CrdtId) {
    return stampWins(a.part2, b.part2, a.part2 === b.part2 ? compareAuthors(authors, a.part1, b.part1) : 0)
}

function latest<T extends LwwValue<unknown> | null>(authors: AuthorMap, current: T, incoming: T): T {
    if (!incoming) return current
    if (!current) return incoming
    return newer(authors, incoming.timestamp, current.timestamp) ? incoming : current
}

/** A node can have several physical records with independently stamped
 * fields. Resolve the view without replacing any original record. */
export function resolvedNodes(blocks: readonly RmBlock[], authors = sequenceAuthors(blocks)) {
    const nodes = new Map<string, TreeNodeBlock>()
    for (const row of blocks) {
        if (row.type !== 'treeNode') continue
        const key = crdtIdKey(row.nodeId)
        const old = nodes.get(key)
        nodes.set(key, old ? {
            ...row,
            label: latest(authors, old.label, row.label),
            visible: latest(authors, old.visible, row.visible),
            anchorId: latest(authors, old.anchorId, row.anchorId),
            anchorType: latest(authors, old.anchorType, row.anchorType),
            anchorThreshold: latest(authors, old.anchorThreshold, row.anchorThreshold),
            anchorOriginX: latest(authors, old.anchorOriginX, row.anchorOriginX),
        } : row)
    }
    return nodes
}

export function buildTree(input: Iterable<RmBlock>, readOnly = false, display = false): SceneTree {
    const blocks: readonly RmBlock[] = Array.isArray(input) ? input : [...input]
    const authors = sequenceAuthors(blocks)
    const tree = new SceneTree(authors, display)
    tree.rootText = displayedRootTextBlock(blocks, readOnly)?.text ?? null

    for (const block of resolvedNodes(blocks, authors).values()) {
        const node = tree.ensureNode(block.nodeId)
        node.label = block.label
        node.visible = block.visible
        node.anchorId = block.anchorId
        node.anchorType = block.anchorType
        node.anchorThreshold = block.anchorThreshold
        node.anchorOriginX = block.anchorOriginX
    }
    // Pen and image placements compete across layers by the first ID
    // recorded on the move itself. Keep even an erased winner in the map:
    // deleting it must not reveal an older placement. Only the derived
    // sequence is tombstoned, preserving the raw records and their anchors.
    const moves = new Map<string, CrdtSequenceItem<SceneItem>>()
    function moved(origin: CrdtId, parent: CrdtId, id: CrdtId) {
        if (isEndMarker(origin)) return
        const key = crdtIdKey(origin)
        const item = tree.get(parent)!.children.getItem(id)!
        const previous = moves.get(key)
        if (previous === item) return
        if (!previous || newer(authors, id, previous.itemId)) {
            if (previous) previous.deletedLength ||= 1
            moves.set(key, item)
        } else item.deletedLength ||= 1
    }

    const imageItems: Image[] = []
    for (const block of blocks) {
        switch (block.type) {
            case 'sceneTree':
                tree.ensureNode(block.treeId)
                break
            case 'sceneGroupItem': {
                if (block.nodeId === null) {
                    // tombstoned group reference: keep ordering info on the parent
                    tree.ensureNode(block.parentId).children.merge(
                        toSequenceItem<SceneItem>(block, null as unknown as SceneItem),
                    )
                    break
                }
                const child = tree.ensureNode(block.nodeId)
                tree.ensureNode(block.parentId).children.merge(toSequenceItem<SceneItem>(block, child))
                break
            }
            case 'sceneLineItem':
                tree.ensureNode(block.parentId).children.merge(
                    toSequenceItem<SceneItem>(block, block.line as SceneItem),
                )
                if (block.line?.moveId) moved(block.line.moveId, block.parentId, block.itemId)
                break
            case 'sceneGlyphItem':
                tree.ensureNode(block.parentId).children.merge(
                    toSequenceItem<SceneItem>(block, block.glyph as SceneItem),
                )
                break
            case 'sceneTombstoneItem':
                if (!isSceneChild(block)) break
                tree.ensureNode(block.parentId).children.merge(
                    toSequenceItem<SceneItem>(block, null as unknown as SceneItem),
                )
                break
            case 'sceneImageInfo': {
                // Within a registry the last physical row wins. Between
                // registries each property has its own native timestamp.
                const rows = new Map(block.images.map(row => [row.uuid, row]))
                for (const [uuid, entry] of rows) {
                    const old = tree.imageRegistry.get(uuid)
                    tree.imageRegistry.set(uuid, old ? {
                        uuid, filename: latest(authors, old.filename, entry.filename),
                        flags: latest(authors, old.flags, entry.flags),
                    } : { ...entry })
                }
                break
            }
            case 'sceneImageItem': {
                // Registry filenames are view data, not a mutation of the source block.
                const image = block.image ? { ...block.image } : null
                if (image) imageItems.push(image)
                tree.ensureNode(block.parentId).children.merge(
                    toSequenceItem<SceneItem>(block, image as SceneItem),
                )
                const origin = image && imageMoveOrigin(block.extraValueData)
                if (origin) moved(origin, block.parentId, block.itemId)
                break
            }
            default:
                break
        }
    }
    for (const image of imageItems) {
        const uuid = image.uuid.value
        image.filename = uuid.length === 16 ? tree.imageRegistry.get(bytesToUuidLE(uuid))?.filename.value ?? null : null
    }
    return tree
}

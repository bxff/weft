import { END_MARKER, crdtId, lww, type RmDocument, type TreeNodeBlock } from '../packages/rm-format/src/index'

/** A group under a layer, as in the tablet's text-attached ink. Set the
 * anchor on this node, and use its nodeId as the stroke's parentId. */
export function addInkGroup(doc: RmDocument, authorUuid: string): TreeNodeBlock {
    const parentId = doc.defaultLayerId()!
    const nodeId = doc.nextId(authorUuid, 2)
    const header = { version: { min: 1, current: 1 }, extraData: new Uint8Array() }
    const group: TreeNodeBlock = {
        ...header, type: 'treeNode', version: { min: 1, current: 2 }, nodeId,
        label: lww(END_MARKER, ''), visible: lww(END_MARKER, true),
        anchorId: null, anchorType: null, anchorOriginX: null, anchorThreshold: null,
    }
    doc.blocks.push(
        { ...header, type: 'sceneTree', parentId, treeId: nodeId, nodeId: END_MARKER, isUpdate: true },
        group,
        {
            ...header, type: 'sceneGroupItem', parentId, nodeId, itemId: crdtId(nodeId.part1, nodeId.part2 + 1),
            leftId: doc.appendFrontier(parentId), rightId: END_MARKER, deletedLength: 0, extraValueData: new Uint8Array(),
        },
    )
    return group
}

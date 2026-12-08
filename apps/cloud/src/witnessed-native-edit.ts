import {
  ANCHOR_TEXT_START, Pen, PenColor, RmDocument, ROOT_ID, crdtIdEquals, crdtIdKey,
  isEndMarker, writeBlocks, type RmBlock, type SceneLineItemBlock,
} from "@weft/rm-format";
import { idToOpRef, lineBlockToAddOp, type AddItemOp, type TombstoneOp } from "@weft/sync-engine";

export type WitnessedNativeEdit =
  | { kind: "add" | "redo"; operation: AddItemOp }
  | { kind: "undo"; operation: TombstoneOp };

const sameBlocks = (a: RmBlock[], b: RmBlock[]) => Buffer.compare(writeBlocks(a), writeBlocks(b)) === 0;

function exactNativePage(bytes: Uint8Array) {
  const doc = RmDocument.parse(bytes);
  if (doc.blocks.some(block => block.type === "raw") || Buffer.compare(doc.serialize(), bytes) !== 0) return null;
  const authors = doc.blocks.filter(block => block.type === "authorIds");
  if (authors.length !== 1 || authors[0]!.extraData.length) return null;
  const canonical = [...authors[0]!.authors.values()].map(id => id.toLowerCase());
  if (new Set(canonical).size !== canonical.length) return null;
  const items = doc.blocks.flatMap(block => "itemId" in block ? [crdtIdKey(block.itemId)] : []);
  if (new Set(items).size !== items.length) return null;
  return doc;
}

function supportedLiveLine(doc: RmDocument, block: SceneLineItemBlock) {
  const { line } = block;
  const authors = doc.authorTable();
  if (!line || block.deletedLength !== 0 || block.version.min !== 2 || block.version.current !== 2 ||
      block.extraData.length || block.extraValueData.length || !authors.has(block.itemId.part1) ||
      [block.parentId, block.leftId].some(id => id.part1 !== 0 && !authors.has(id.part1)) ||
      !isEndMarker(block.rightId) || !crdtIdEquals(line.timestamp, ROOT_ID) ||
      typeof Pen[line.tool] !== "string" || line.tool === Pen.ERASER || line.tool === Pen.ERASER_AREA ||
      typeof PenColor[line.color] !== "string" || !line.points.length ||
      !Number.isFinite(line.thicknessScale) || !Number.isFinite(line.startingLength) ||
      !line.points.every(point => Number.isFinite(point.x) && Number.isFinite(point.y))) return false;

  // Accept only ordinary visible top-level layers. A native anchor or
  // ambiguous link changes how the marks attach to the document.
  const layers = doc.layers().filter(layer => crdtIdEquals(layer.nodeId, block.parentId));
  const links = doc.blocks.filter(link => link.type === "sceneGroupItem" &&
    link.nodeId && crdtIdEquals(link.nodeId, block.parentId));
  const nodes = doc.blocks.filter(node => node.type === "treeNode" && crdtIdEquals(node.nodeId, block.parentId));
  const node = nodes[0];
  if (layers.length !== 1 || !layers[0]!.visible || links.length !== 1 || nodes.length !== 1 || node?.type !== "treeNode" ||
      node.anchorId || node.anchorType || node.anchorThreshold || node.anchorOriginX) return false;
  const visible = doc.tree().get(block.parentId)?.children.get(block.itemId);
  return visible?.kind === "line";
}

function undoLine(before: RmDocument, after: RmDocument): SceneLineItemBlock | null {
  if (before.blocks.length !== after.blocks.length) return null;
  let undone: SceneLineItemBlock | null = null;
  for (const [i, block] of before.blocks.entries()) {
    const next = after.blocks[i]!;
    if (sameBlocks([block], [next])) continue;
    if (undone || block.type !== "sceneLineItem" || !supportedLiveLine(before, block) ||
        !sameBlocks([{ ...block, deletedLength: 1, line: null }], [next])) return null;
    undone = block;
  }
  return undone;
}

/** Classify an already witnessed editor save. This does not authenticate the
 * writer or attest ancestry. Redo requires the preimage of the immediately
 * preceding witnessed Undo, since its native tombstone stores no geometry.
 * Operations describe the semantic change; the caller must keep the exact
 * after bytes because replay can encode native line timestamps differently. */
export function classifyWitnessedNativeEdit(
  beforeBytes: Uint8Array, afterBytes: Uint8Array, beforeUndoBytes?: Uint8Array,
): WitnessedNativeEdit | null {
  try {
    const before = exactNativePage(beforeBytes);
    const after = exactNativePage(afterBytes);
    if (!before || !after) return null;
    if (before.blocks.length === after.blocks.length) {
      const undone = undoLine(before, after);
      return undone ? { kind: "undo", operation: { op: "tombstone", id: idToOpRef(before, undone.itemId) } } : null;
    }

    const line = after.blocks.at(-1);
    if (after.blocks.length !== before.blocks.length + 1 || line?.type !== "sceneLineItem" ||
        !line.line || !supportedLiveLine(after, line) || !sameBlocks(before.blocks, after.blocks.slice(0, -1)) ||
        line.itemId.part2 <= before.maxClock() || line.itemId.part2 >= ANCHOR_TEXT_START.part2) return null;
    const beforeOrder = before.tree().get(line.parentId)?.children.orderedIds();
    const afterOrder = after.tree().get(line.parentId)?.children.orderedIds();
    if (!beforeOrder || !afterOrder || afterOrder.length !== beforeOrder.length + 1 ||
        !beforeOrder.every((id, i) => crdtIdEquals(id, afterOrder[i]!)) ||
        !crdtIdEquals(afterOrder.at(-1)!, line.itemId)) return null;
    const previous = beforeOrder.at(-1);
    if (previous ? !crdtIdEquals(line.leftId, previous) : !isEndMarker(line.leftId)) return null;

    if (!line.line.moveId) return { kind: "add", operation: lineBlockToAddOp(after, line) };
    if (!beforeUndoBytes) return null;
    const beforeUndo = exactNativePage(beforeUndoBytes);
    const original = beforeUndo && undoLine(beforeUndo, before);
    if (!original?.line || original.itemId.part1 !== line.itemId.part1 ||
        !crdtIdEquals(line.leftId, original.itemId) || !crdtIdEquals(line.line.moveId, original.itemId) ||
        !sameBlocks([original], [{ ...line, itemId: original.itemId, leftId: original.leftId,
          line: { ...line.line, moveId: original.line.moveId } }])) return null;
    return { kind: "redo", operation: lineBlockToAddOp(after, line) };
  } catch {
    return null;
  }
}

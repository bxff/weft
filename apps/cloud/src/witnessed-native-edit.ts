import {
  ANCHOR_TEXT_START, Pen, PenColor, RmDocument, ROOT_ID, crdtIdEquals, crdtIdKey,
  isEndMarker, writeBlocks, type RmBlock, type SceneLineItemBlock, type SceneTree,
} from "@weft/rm-format";
import { idToOpRef, lineBlockToAddOp, type AddItemOp, type TombstoneOp } from "@weft/sync-engine";

export type WitnessedNativeEdit =
  | { kind: "add" | "redo"; operation: AddItemOp }
  | { kind: "undo"; operation: TombstoneOp };

const sameBlocks = (a: RmBlock[], b: RmBlock[]) => Buffer.compare(writeBlocks(a), writeBlocks(b)) === 0;

function exactNativePage(bytes: Uint8Array) {
  const doc = RmDocument.parse(bytes);
  if (doc.blocks.some(block => block.type === "raw") || Buffer.compare(doc.serialize(), bytes) !== 0) return null;
  return unambiguousPage(doc) ? doc : null;
}

function unambiguousPage(doc: RmDocument): boolean {
  const authors = doc.blocks.filter(block => block.type === "authorIds");
  if (authors.length !== 1 || authors[0]!.extraData.length) return false;
  const canonical = [...authors[0]!.authors.values()].map(id => id.toLowerCase());
  if (new Set(canonical).size !== canonical.length) return false;
  const items = new Set<string>();
  for (const block of doc.blocks) {
    if (!("itemId" in block)) continue;
    const key = crdtIdKey(block.itemId);
    if (items.has(key)) return false;
    items.add(key);
  }
  return true;
}

function supportedLiveLine(doc: RmDocument, block: SceneLineItemBlock, tree?: SceneTree) {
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
  const visible = (tree ?? doc.tree()).get(block.parentId)?.children.get(block.itemId);
  return visible?.kind === "line";
}

export function nativeInkTombstone(block: SceneLineItemBlock): SceneLineItemBlock {
  return { ...block, deletedLength: 1, line: null };
}

/** Shape identity independent of author-table slot numbers and redo lineage. */
export function nativeInkGeometry(block: SceneLineItemBlock): string | null {
  if (!block.line) return null;
  const normalized = {
    ...block, itemId: ROOT_ID, leftId: ROOT_ID, rightId: ROOT_ID, parentId: ROOT_ID,
    line: { ...block.line, moveId: null },
  };
  return new Bun.CryptoHasher("sha256").update(writeBlocks([normalized])).digest("hex");
}

function undoLine(before: RmDocument, after: RmDocument): SceneLineItemBlock | null {
  if (before.blocks.length !== after.blocks.length) return null;
  let undone: SceneLineItemBlock | null = null;
  for (const [i, block] of before.blocks.entries()) {
    const next = after.blocks[i]!;
    if (sameBlocks([block], [next])) continue;
    if (undone || block.type !== "sceneLineItem" || !supportedLiveLine(before, block) ||
        !sameBlocks([nativeInkTombstone(block)], [next])) return null;
    undone = block;
  }
  return undone;
}

// The caller supplies the same exact pages it already parsed and round-tripped.
function trailingNativeLine(
  beforeBytes: Uint8Array, afterBytes: Uint8Array, before: RmDocument, after: RmDocument,
): SceneLineItemBlock | null {
  const line = after.blocks.at(-1);
  if (after.blocks.length !== before.blocks.length + 1 || line?.type !== "sceneLineItem" ||
      !line.line || afterBytes.length <= beforeBytes.length ||
      Buffer.compare(beforeBytes, afterBytes.subarray(0, beforeBytes.length)) !== 0 ||
      line.itemId.part2 <= before.maxClock() || line.itemId.part2 >= ANCHOR_TEXT_START.part2) return null;
  const afterTree = after.tree();
  if (!supportedLiveLine(after, line, afterTree)) return null;
  const beforeOrder = before.tree().get(line.parentId)?.children.orderedIds();
  const afterOrder = afterTree.get(line.parentId)?.children.orderedIds();
  if (!beforeOrder || !afterOrder || afterOrder.length !== beforeOrder.length + 1 ||
      !beforeOrder.every((id, i) => crdtIdEquals(id, afterOrder[i]!)) ||
      !crdtIdEquals(afterOrder.at(-1)!, line.itemId)) return null;
  const previous = beforeOrder.at(-1);
  return (previous ? crdtIdEquals(line.leftId, previous) : isEndMarker(line.leftId)) ? line : null;
}

/** Validate a native pen append on already round-tripped pages without
 * decoding them a second time or allocating a semantic copy of its points. */
export function exactTrailingNativeInk(
  beforeBytes: Uint8Array, afterBytes: Uint8Array, before: RmDocument, after: RmDocument,
): SceneLineItemBlock | null {
  if (!unambiguousPage(before) || !unambiguousPage(after)) return null;
  const line = trailingNativeLine(beforeBytes, afterBytes, before, after);
  return line?.line && !line.line.moveId ? line : null;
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

    const line = trailingNativeLine(beforeBytes, afterBytes, before, after);
    if (!line?.line) return null;
    if (!line.line.moveId) return { kind: "add", operation: lineBlockToAddOp(after, line) };
    if (!beforeUndoBytes) return null;
    const beforeUndo = exactNativePage(beforeUndoBytes);
    const original = beforeUndo && undoLine(beforeUndo, before);
    if (!original?.line || original.itemId.part1 !== line.itemId.part1 ||
        !crdtIdEquals(line.leftId, original.itemId) || !crdtIdEquals(line.line.moveId, original.itemId) ||
        !crdtIdEquals(original.parentId, line.parentId) ||
        nativeInkGeometry(original) !== nativeInkGeometry(line)) return null;
    return { kind: "redo", operation: lineBlockToAddOp(after, line) };
  } catch {
    return null;
  }
}

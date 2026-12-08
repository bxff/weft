import {
  ANCHOR_TEXT_START, Pen, PenColor, RmDocument, ROOT_ID, crdtIdEquals, crdtIdKey,
  isEndMarker, writeBlocks, type SceneLineItemBlock, type SceneTree,
} from "@weft/rm-format";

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

function samePrefixAfterNativeBookkeeping(beforeBytes: Uint8Array, before: RmDocument, after: RmDocument): boolean {
  if (before.blocks.filter(block => block.type === "pageInfo").length > 1) return false;
  const carried = after.blocks.slice(0, -1).map((block, i) => {
    const prior = before.blocks[i];
    if (block.type === "authorIds" && prior?.type === "authorIds" &&
        block.authors.size === prior.authors.size &&
        [...prior.authors].every(([slot, author]) => block.authors.get(slot) === author)) {
      return { ...block, authors: prior.authors };
    }
    if (block.type === "pageInfo" && prior?.type === "pageInfo" && block.loadsCount >= prior.loadsCount) {
      return { ...block, loadsCount: prior.loadsCount };
    }
    return block;
  });
  return Buffer.compare(beforeBytes, writeBlocks(carried)) === 0;
}

/** The exact-base checkpoint route also permits xochitl's author record
 * order and page load counter changes. Retained wire is otherwise exact. */
export function exactTrailingNativeInk(
  beforeBytes: Uint8Array, afterBytes: Uint8Array, before: RmDocument, after: RmDocument,
): SceneLineItemBlock | null {
  if (!unambiguousPage(before) || !unambiguousPage(after)) return null;
  const line = after.blocks.at(-1);
  if (after.blocks.length !== before.blocks.length + 1 || line?.type !== "sceneLineItem" ||
      !line.line || line.line.moveId || afterBytes.length <= beforeBytes.length ||
      line.itemId.part2 <= before.maxClock() || line.itemId.part2 >= ANCHOR_TEXT_START.part2) return null;
  const bytePrefix = Buffer.compare(beforeBytes, afterBytes.subarray(0, beforeBytes.length)) === 0;
  if (!bytePrefix && !samePrefixAfterNativeBookkeeping(beforeBytes, before, after)) return null;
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

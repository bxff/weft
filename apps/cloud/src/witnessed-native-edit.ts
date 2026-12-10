import {
  ANCHOR_TEXT_START, Pen, PenColor, RmDocument, ROOT_ID, crdtIdEquals, crdtIdKey,
  isEndMarker, writeBlocks, type CrdtId, type SceneLineItemBlock, type SceneTree,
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

function supportedLiveLine(
  authors: ReadonlyMap<number, string>, block: SceneLineItemBlock, tree: SceneTree,
) {
  const { line } = block;
  if (!line || block.deletedLength !== 0 || block.version.min !== 2 || block.version.current !== 2 ||
      block.extraData.length || block.extraValueData.length || !authors.has(block.itemId.part1) ||
      [block.parentId, block.leftId].some(id => id.part1 !== 0 && !authors.has(id.part1)) ||
      !isEndMarker(block.rightId) || !crdtIdEquals(line.timestamp, ROOT_ID) || line.moveId ||
      typeof Pen[line.tool] !== "string" || line.tool === Pen.ERASER || line.tool === Pen.ERASER_AREA ||
      typeof PenColor[line.color] !== "string" || !line.points.length ||
      !Number.isFinite(line.thicknessScale) || !Number.isFinite(line.startingLength) ||
      !line.points.every(point => Number.isFinite(point.x) && Number.isFinite(point.y))) return false;
  return tree.get(block.parentId)?.children.get(block.itemId)?.kind === "line";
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
  const carried = after.blocks.slice(0, before.blocks.length).map((block, i) => {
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

/** Prove a native pen suffix while allowing the editor's bookkeeping changes. */
export function exactTrailingNativeInk(
  beforeBytes: Uint8Array, afterBytes: Uint8Array, before: RmDocument, after: RmDocument,
): SceneLineItemBlock[] | null {
  if (after.blocks.length <= before.blocks.length || afterBytes.length <= beforeBytes.length ||
      !unambiguousPage(before) || !unambiguousPage(after)) return null;
  const bytePrefix = Buffer.compare(beforeBytes, afterBytes.subarray(0, beforeBytes.length)) === 0;
  if (!bytePrefix && !samePrefixAfterNativeBookkeeping(beforeBytes, before, after)) return null;

  const beforeTree = before.tree(), afterTree = after.tree(), authors = after.authorTable();
  const layers = Map.groupBy(after.layers(), layer => crdtIdKey(layer.nodeId));
  const links = Map.groupBy(after.blocks.filter(block => block.type === "sceneGroupItem"),
    block => block.nodeId ? crdtIdKey(block.nodeId) : "");
  const nodes = Map.groupBy(after.blocks.filter(block => block.type === "treeNode"), block => crdtIdKey(block.nodeId));
  const tails = new Map<string, { beforeCount: number; added: number; order: readonly CrdtId[] }>();
  const lines: SceneLineItemBlock[] = [];
  let clock = before.maxClock();
  for (const block of after.blocks.slice(before.blocks.length)) {
    if (block.type !== "sceneLineItem" || block.itemId.part2 <= clock || block.itemId.part2 >= ANCHOR_TEXT_START.part2 ||
        !supportedLiveLine(authors, block, afterTree)) return null;
    const key = crdtIdKey(block.parentId);
    let tail = tails.get(key);
    if (!tail) {
      const layer = layers.get(key), node = nodes.get(key), link = links.get(key);
      if (layer?.length !== 1 || !layer[0]!.visible || link?.length !== 1 || node?.length !== 1 ||
          node[0]!.anchorId || node[0]!.anchorType || node[0]!.anchorThreshold || node[0]!.anchorOriginX) return null;
      const reachable = afterTree.root.children.get(link[0]!.itemId);
      if (reachable?.kind !== "group" || !crdtIdEquals(reachable.nodeId, block.parentId)) return null;
      const retained = beforeTree.get(block.parentId)?.children.orderedIds();
      const order = afterTree.get(block.parentId)?.children.orderedIds();
      if (!retained || !order || !retained.every((id, i) => order[i] && crdtIdEquals(id, order[i]!))) return null;
      tail = { beforeCount: retained.length, added: 0, order };
      tails.set(key, tail);
    }
    const index = tail.beforeCount + tail.added;
    const previous = tail.order[index - 1], expected = tail.order[index];
    if (!expected || !crdtIdEquals(block.itemId, expected) ||
        (index > 0 ? !previous || !crdtIdEquals(block.leftId, previous) : !isEndMarker(block.leftId))) return null;
    tail.added++;
    lines.push(block);
    clock = block.itemId.part2;
  }
  return [...tails.values()].every(({ beforeCount, added, order }) => beforeCount + added === order.length)
    ? lines : null;
}

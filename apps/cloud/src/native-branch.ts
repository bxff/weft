import { isEndMarker, RmDocument, writeBlocks, type CrdtId, type RmBlock, type SceneLineItemBlock } from "@weft/rm-format";
import { deviceLinesReproduced, idToOpRef, lineBlockToAddOp, type AddItemOp, type OpRef } from "@weft/sync-engine";

const keyOf = ({ author, clock }: OpRef) => `${author ?? "system"}:${clock}`;

export function preservesStagedInk(
  prior: RmDocument,
  next: Uint8Array,
  additions: readonly AddItemOp[],
  addedBytes: Uint8Array,
): boolean {
  if (!deviceLinesReproduced(addedBytes, next)) return false;
  const materialized = RmDocument.parse(next);
  const sceneOrder = (doc: RmDocument) => {
    const authors = doc.authorTable();
    return [...doc.tree().walk()].map(([id, item]) =>
      ({ key: keyOf(idToOpRef(doc, id, authors)), kind: item.kind }));
  };
  const before = sceneOrder(prior).map(item => item.key);
  const priorIds = new Set(before);
  const after = sceneOrder(materialized);
  const carried = after.filter(item => priorIds.has(item.key));
  const afterInk = new Set(after.filter(item => item.kind === "line").map(item => item.key));
  return before.length === carried.length && before.every((key, i) => key === carried[i]!.key)
    && additions.every(op => afterInk.has(keyOf(op.id)));
}

/** Only publish new strokes from a separately captured page. An exact base
 * digest verifies the starting bytes, but doesn't establish the provenance
 * of a missing stroke or authorize replacing concurrent page structure. */
export function stagedInkAdditions(
  base: Uint8Array,
  branch: Uint8Array,
  head: RmDocument,
): { operations: AddItemOp[]; newInk: Uint8Array } | null {
  try {
    const original = RmDocument.parse(base);
    const incoming = RmDocument.parse(branch);
    if ([original, incoming].some(doc => doc.blocks.some(block => block.type === "raw"))) return null;
    // A lossy read can make two different native values appear identical.
    if (Buffer.compare(original.serialize(), base) !== 0 ||
        Buffer.compare(incoming.serialize(), branch) !== 0) return null;
    const authors = incoming.authorTable();
    const originalAuthors = original.authorTable();
    for (const [slot, author] of originalAuthors) {
      if (authors.get(slot) !== author) return null;
    }
    const structure = (doc: RmDocument) => writeBlocks(doc.blocks.filter(block =>
      block.type !== "authorIds" && block.type !== "pageInfo" && block.type !== "sceneLineItem"));
    if (Buffer.compare(structure(original), structure(incoming)) !== 0) return null;

    const localKey = (id: CrdtId) => `${id.part1}:${id.part2}`;
    const originalLines = new Map<string, RmBlock>();
    for (const block of original.blocks) {
      if (block.type !== "sceneLineItem") continue;
      const key = localKey(block.itemId);
      if (originalLines.has(key)) return null;
      originalLines.set(key, block);
    }
    const headAuthors = head.authorTable();
    const refKey = (doc: RmDocument, id: CrdtId, slots: ReadonlyMap<number, string>) =>
      keyOf(idToOpRef(doc, id, slots));
    // An ID from the capture's base remains reserved after a concurrent deletion.
    const occupied = new Set([
      ...original.blocks.flatMap(block => "itemId" in block
        ? [refKey(original, block.itemId, originalAuthors)] : []),
      ...head.blocks.flatMap(block => "itemId" in block
        ? [refKey(head, block.itemId, headAuthors)] : []),
    ]);
    const layers = new Set(head.layers().map(({ nodeId }) => refKey(head, nodeId, headAuthors)));
    const origins = new Map(head.blocks.flatMap(block =>
      "itemId" in block && "parentId" in block
        ? [[refKey(head, block.itemId, headAuthors), refKey(head, block.parentId, headAuthors)] as const]
        : []));
    const operations: AddItemOp[] = [];
    const newBlocks: SceneLineItemBlock[] = [];
    for (const block of incoming.blocks) {
      if (block.type !== "sceneLineItem") continue;
      const key = localKey(block.itemId);
      const existing = originalLines.get(key);
      if (existing) {
        if (Buffer.compare(writeBlocks([existing]), writeBlocks([block])) !== 0) return null;
        originalLines.delete(key);
        continue;
      }
      const portable = refKey(incoming, block.itemId, authors);
      const resolved = (id: CrdtId) => id.part1 === 0 || authors.has(id.part1);
      if (!authors.has(block.itemId.part1) || !block.line || block.deletedLength !== 0
          || block.extraData.length || block.extraValueData.length
          || localKey(block.line.timestamp) !== key
          || block.line.moveId || !isEndMarker(block.rightId)
          || ![block.parentId, block.leftId].every(resolved)
          || (!isEndMarker(block.leftId) && block.leftId.part2 >= block.itemId.part2)
          || occupied.has(portable) || !layers.has(refKey(incoming, block.parentId, authors))) {
        return null;
      }
      occupied.add(portable);
      newBlocks.push(block);
      operations.push(lineBlockToAddOp(incoming, block, authors));
    }
    if (originalLines.size > 0) return null;
    for (const op of operations) origins.set(keyOf(op.id), keyOf(op.parent));
    if (operations.some(op => (op.left.author !== null || op.left.clock !== 0)
        && origins.get(keyOf(op.left)) !== keyOf(op.parent))) {
      return null;
    }
    const newInk = writeBlocks([...incoming.blocks.filter(block => block.type === "authorIds"), ...newBlocks]);
    return { operations, newInk };
  } catch {
    return null;
  }
}

import { isEndMarker, RmDocument, writeBlocks, type CrdtId, type RmBlock } from "@weft/rm-format";
import { idToOpRef, type OpRef } from "@weft/sync-engine";

const keyOf = ({ author, clock }: OpRef) => `${author ?? "system"}:${clock}`;

// The stock copy may have replaced an older page. Accept an append only
// when every original stroke and layer survives and the new IDs fit the live page.
export function onlyAddsInk(
  base: Uint8Array,
  branch: Uint8Array,
  head: RmDocument,
): boolean {
  try {
    const original = RmDocument.parse(base);
    const incoming = RmDocument.parse(branch);
    if ([original, incoming].some(doc => doc.blocks.some(block => block.type === "raw"))) return false;
    // A lossy read can make two different native values appear identical.
    if (Buffer.compare(original.serialize(), base) !== 0 ||
        Buffer.compare(incoming.serialize(), branch) !== 0) return false;
    const authors = incoming.authorTable();
    const originalAuthors = original.authorTable();
    for (const [slot, author] of originalAuthors) {
      if (authors.get(slot) !== author) return false;
    }
    const structure = (doc: RmDocument) => writeBlocks(doc.blocks.filter(block =>
      block.type !== "authorIds" && block.type !== "pageInfo" && block.type !== "sceneLineItem"));
    if (Buffer.compare(structure(original), structure(incoming)) !== 0) return false;

    const localKey = (id: CrdtId) => `${id.part1}:${id.part2}`;
    const originalLines = new Map<string, RmBlock>();
    for (const block of original.blocks) {
      if (block.type !== "sceneLineItem") continue;
      const key = localKey(block.itemId);
      if (originalLines.has(key)) return false;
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
    const neighbors: [string, string][] = [];
    for (const block of incoming.blocks) {
      if (block.type !== "sceneLineItem") continue;
      const key = localKey(block.itemId);
      const existing = originalLines.get(key);
      if (existing) {
        if (Buffer.compare(writeBlocks([existing]), writeBlocks([block])) !== 0) return false;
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
        return false;
      }
      occupied.add(portable);
      const parent = refKey(incoming, block.parentId, authors);
      origins.set(portable, parent);
      if (!isEndMarker(block.leftId)) neighbors.push([refKey(incoming, block.leftId, authors), parent]);
    }
    return originalLines.size === 0 && neighbors.every(([left, layer]) => origins.get(left) === layer);
  } catch {
    return false;
  }
}

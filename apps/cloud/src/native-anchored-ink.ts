import {
  ANCHOR_TEXT_END, ANCHOR_TEXT_START, ROOT_ID, RmDocument, crdtIdEquals, crdtIdKey, isEndMarker,
  writeBlocks, type CrdtId, type LwwValue, type RmBlock, type SceneGroupItemBlock,
  type SceneLineItemBlock, type SceneTreeBlock, type TreeNodeBlock,
} from "@weft/rm-format";
import type { OpRef } from "@weft/sync-engine";
import { exactTrailingNativeInk } from "./witnessed-native-edit";

type SceneBlock = Extract<RmBlock, { itemId: CrdtId }>;
type Remap = (id: CrdtId) => CrdtId;
type AnchoredNode = TreeNodeBlock & {
  anchorId: LwwValue<CrdtId>;
  anchorType: LwwValue<number>;
  anchorThreshold: LwwValue<number>;
  anchorOriginX: LwwValue<number>;
};

function requireProof(value: unknown): asserts value {
  if (!value) throw new Error("Unsupported anchored ink capture");
}

function exactDocument(bytes: Uint8Array): RmDocument {
  const doc = RmDocument.parse(bytes);
  requireProof(!doc.blocks.some(block => block.type === "raw") && Buffer.compare(doc.serialize(), bytes) === 0);
  return doc;
}

function indexScene(doc: RmDocument) {
  const nodes = new Map<string, TreeNodeBlock>();
  const trees = new Map<string, SceneTreeBlock>();
  const links = new Map<string, SceneGroupItemBlock>();
  const items = new Map<string, SceneBlock>();
  const add = <T>(index: Map<string, T>, id: CrdtId, block: T) => {
    const key = crdtIdKey(id);
    requireProof(!index.has(key));
    index.set(key, block);
  };
  for (const block of doc.blocks) {
    if (block.type === "treeNode") add(nodes, block.nodeId, block);
    if (block.type === "sceneTree") add(trees, block.treeId, block);
    if (block.type === "sceneGroupItem" && block.nodeId && block.deletedLength === 0) {
      add(links, block.nodeId, block);
    }
    if ("itemId" in block) add(items, block.itemId, block);
  }
  return { nodes, trees, links, items };
}

function retainedAuthorRefs(source: RmDocument, head: RmDocument): Remap {
  const targetAuthors = new Map<string, number>();
  for (const [slot, uuid] of head.authorTable()) {
    const key = uuid.toLowerCase();
    requireProof(slot !== 0 && !targetAuthors.has(key));
    targetAuthors.set(key, slot);
  }
  const sourceAuthors = source.authorTable();
  const sourceSlots = new Map<string, number>();
  for (const [slot, uuid] of sourceAuthors) {
    const key = uuid.toLowerCase();
    requireProof(slot !== 0 && !sourceSlots.has(key));
    sourceSlots.set(key, slot);
  }
  return id => {
    if (id.part1 === 0) return id;
    const uuid = sourceAuthors.get(id.part1);
    const slot = uuid && targetAuthors.get(uuid.toLowerCase());
    requireProof(slot);
    return { part1: slot, part2: id.part2 };
  };
}

function remapNode(block: TreeNodeBlock, remap: Remap): TreeNodeBlock {
  const stamp = <T>(value: LwwValue<T>) => ({ ...value, timestamp: remap(value.timestamp) });
  return {
    ...block, nodeId: remap(block.nodeId), label: stamp(block.label), visible: stamp(block.visible),
    anchorId: block.anchorId && { ...stamp(block.anchorId), value: remap(block.anchorId.value) },
    anchorType: block.anchorType && stamp(block.anchorType),
    anchorThreshold: block.anchorThreshold && stamp(block.anchorThreshold),
    anchorOriginX: block.anchorOriginX && stamp(block.anchorOriginX),
  };
}

function remapScene<T extends SceneGroupItemBlock | SceneLineItemBlock>(block: T, remap: Remap): T {
  const fields = {
    itemId: remap(block.itemId), parentId: remap(block.parentId),
    leftId: remap(block.leftId), rightId: remap(block.rightId),
  };
  if (block.type === "sceneGroupItem") {
    return { ...block, ...fields, nodeId: block.nodeId && remap(block.nodeId) };
  }
  const line = block.line;
  return { ...block, ...fields, line: line && {
    ...line, timestamp: remap(line.timestamp), moveId: line.moveId && remap(line.moveId),
  } };
}

function version(block: RmBlock, min: number, current: number): boolean {
  return block.version.min === min && block.version.current === current && block.extraData.length === 0;
}

function isObservedAnchor(node: TreeNodeBlock | undefined): node is AnchoredNode {
  return !!(node && version(node, 1, 2) && node.anchorId && node.anchorType && node.anchorThreshold &&
    node.anchorOriginX && node.anchorType.value === 2 && crdtIdEquals(node.anchorId.value, ANCHOR_TEXT_END) && node.visible.value &&
    node.label.value === "" && isEndMarker(node.label.timestamp) && isEndMarker(node.visible.timestamp) &&
    Number.isFinite(node.anchorThreshold.value) && Number.isFinite(node.anchorOriginX.value));
}

function sameBlock(left: RmBlock, right: RmBlock | undefined): boolean {
  return !!right && Buffer.compare(writeBlocks([left]), writeBlocks([right])) === 0;
}

/** Fresh native IDs can conflict with any reference in the head, including
 *  character and tombstone spans represented by one stored ID. */
function latestClock(doc: RmDocument, slot?: number): number {
  let latest = 0;
  const observe = (author: number, clock: number) => {
    if (slot === undefined || author === slot) latest = Math.max(latest, clock);
  };
  const visit = (value: unknown): void => {
    if (!value || typeof value !== "object" || ArrayBuffer.isView(value)) return;
    if ("part1" in value && "part2" in value && typeof value.part1 === "number" && typeof value.part2 === "number") {
      if (slot !== undefined || value.part2 < ANCHOR_TEXT_START.part2) observe(value.part1, value.part2);
      return;
    }
    const children = value instanceof Map ? value.values() : Object.values(value);
    for (const child of children) visit(child);
  };
  for (const block of doc.blocks) {
    if (block.type === "sceneLineItem") {
      // Point samples are geometry, not CRDT references.
      visit(block.parentId);
      visit(block.leftId);
      visit(block.rightId);
      visit(block.line?.timestamp);
      visit(block.line?.moveId);
    } else visit(block);
    if ("itemId" in block) {
      observe(block.itemId.part1, block.itemId.part2 + Math.max(1, block.deletedLength) - 1);
    }
    if (block.type !== "rootText") continue;
    for (const item of block.textItems) {
      if (slot !== undefined && item.itemId.part1 !== slot) continue;
      const span = item.deletedLength || (typeof item.value === "string" ? [...item.value].length : 1);
      observe(item.itemId.part1, item.itemId.part2 + Math.max(1, span) - 1);
    }
    for (const key of block.text.styles.keys()) {
      const [author, clock] = key.split(":").map(Number);
      if (author !== undefined && clock !== undefined && (slot !== undefined || clock < ANCHOR_TEXT_START.part2)) observe(author, clock);
    }
  }
  return latest;
}

function sceneOrder(doc: RmDocument): Map<string, string> {
  const root = doc.tree().root;
  const seenNodes = new Set([crdtIdKey(root.nodeId)]);
  const ordered = new Map<string, string>();
  const iter = [root.children.entries()[Symbol.iterator]()];
  while (iter.length) {
    const step = iter.at(-1)!.next();
    if (step.done) {
      iter.pop();
      continue;
    }
    const [id, item] = step.value;
    const key = crdtIdKey(id);
    requireProof(item && !ordered.has(key));
    ordered.set(key, item.kind);
    if (item.kind === "group") {
      const node = crdtIdKey(item.nodeId);
      requireProof(!seenNodes.has(node));
      seenNodes.add(node);
      iter.push(item.children.entries()[Symbol.iterator]());
    }
  }
  return ordered;
}

function spliceIntoHead(blocks: readonly RmBlock[], changes: ReadonlyMap<RmBlock, RmBlock>, additions: readonly RmBlock[]) {
  const byType = Map.groupBy(additions, block => block.type);
  const last = new Map<RmBlock["type"], number>();
  for (const [index, block] of blocks.entries()) last.set(block.type, index);
  const next = blocks.flatMap((block, index) => last.get(block.type) === index
    ? [changes.get(block) ?? block, ...(byType.get(block.type) ?? [])] : [changes.get(block) ?? block]);
  for (const block of additions) if (!last.has(block.type)) next.push(block);
  return next;
}

/** Apply additions from an exact-base native branch without rewriting native
 * line timestamps. A bare stock snapshot never enters this path. */
export function stagedNativeInkCheckpoint(
  base: Uint8Array, branch: Uint8Array, head: Uint8Array, unmatchedErases: readonly OpRef[],
  decoded?: { original: RmDocument; incoming: RmDocument; current: RmDocument },
): Uint8Array | null {
  try {
    const { original, incoming, current } = decoded ??
      { original: exactDocument(base), incoming: exactDocument(branch), current: exactDocument(head) };
    requireProof(!current.blocks.some(block => block.type === "raw"));
    const before = indexScene(original), after = indexScene(incoming), now = indexScene(current);
    const remap = retainedAuthorRefs(incoming, current);
    const lines = incoming.blocks.filter((block): block is SceneLineItemBlock =>
      block.type === "sceneLineItem" && !before.items.has(crdtIdKey(block.itemId)));
    const first = lines[0];
    requireProof(first);
    const parent = first.parentId;
    const parentKey = crdtIdKey(parent);
    const target = after.nodes.get(parentKey);
    if (target && !target.anchorId) {
      // A stock pen stroke has a root timestamp, which the ink operation log
      // cannot reproduce. Keep the native block in the merged checkpoint.
      requireProof(lines.length === 1 && exactTrailingNativeInk(base, branch, original, incoming) === first);
      const author = incoming.authorTable().get(first.itemId.part1)!.toLowerCase();
      const mapped = remapScene(first, remap);
      const layer = before.nodes.get(parentKey), layerLink = before.links.get(parentKey);
      const targetLayer = crdtIdKey(mapped.parentId);
      requireProof(layer && layerLink && crdtIdEquals(layerLink.parentId, ROOT_ID) &&
        sameBlock(remapNode(layer, remap), now.nodes.get(targetLayer)) &&
        sameBlock(remapScene(layerLink, remap), now.links.get(targetLayer)));
      requireProof(mapped.itemId.part2 > latestClock(current, mapped.itemId.part1) &&
        !unmatchedErases.some(ref => ref.author?.toLowerCase() === author &&
          ref.clock === first.itemId.part2));
      if (!isEndMarker(first.leftId)) {
        const origin = before.items.get(crdtIdKey(first.leftId));
        requireProof(origin?.type === "sceneLineItem" && origin.line && !origin.deletedLength &&
          sameBlock(remapScene(origin, remap), now.items.get(crdtIdKey(mapped.leftId))));
      }
      return checkpointWithAddedItems(current, new Map(), [mapped], new Map([[crdtIdKey(mapped.itemId), "line"]]));
    }
    requireProof([original, current].every(doc => doc.blocks.filter(block => block.type === "rootText").length === 1));
    const tree = after.trees.get(parentKey), link = after.links.get(parentKey);
    requireProof(parent.part1 !== 0 && isObservedAnchor(target) && tree && link &&
      version(tree, 1, 1) && tree.isUpdate && isEndMarker(tree.nodeId) &&
      version(link, 1, 1) && !link.extraValueData.length && isEndMarker(link.rightId) &&
      crdtIdEquals(tree.parentId, link.parentId) && link.itemId.part1 === parent.part1);

    const layerKey = crdtIdKey(link.parentId);
    const layer = before.nodes.get(layerKey), layerLink = before.links.get(layerKey);
    const targetLayerKey = crdtIdKey(remap(link.parentId));
    requireProof(layer?.visible.value && layerLink && crdtIdEquals(layerLink.parentId, ROOT_ID) &&
      sameBlock(remapNode(layer, remap), now.nodes.get(targetLayerKey)) &&
      sameBlock(remapScene(layerLink, remap), now.links.get(targetLayerKey)));

    const imported: RmBlock[] = [];
    const excluded = new Set<RmBlock>(lines);
    const changes = new Map<RmBlock, RmBlock>();
    const addedItems = new Map<string, string>();
    const minted = lines.map(block => block.itemId);
    const retainedNode = before.nodes.get(parentKey);
    let equivalentNode: TreeNodeBlock | undefined;
    if (!retainedNode) {
      const origin = before.items.get(crdtIdKey(link.leftId));
      requireProof(origin?.type === "sceneGroupItem" && origin.nodeId && origin.deletedLength === 0 &&
        crdtIdEquals(origin.parentId, link.parentId) && link.leftId.part2 < link.itemId.part2 &&
        sameBlock(remapScene(origin, remap), now.items.get(crdtIdKey(remap(link.leftId)))));
      for (const block of [tree, target, link]) excluded.add(block);
      minted.push(parent, link.itemId, target.anchorId.timestamp, target.anchorType.timestamp,
        target.anchorThreshold.timestamp, target.anchorOriginX.timestamp);
      imported.push({ ...tree, treeId: remap(tree.treeId), parentId: remap(tree.parentId) },
        remapNode(target, remap), remapScene(link, remap));
      addedItems.set(crdtIdKey(remap(link.itemId)), "group");
    } else {
      const headKey = crdtIdKey(remap(parent));
      const headNode = now.nodes.get(headKey);
      requireProof(isObservedAnchor(retainedNode) && headNode && sameBlock(remapNode(retainedNode, remap), headNode) &&
        sameBlock({ ...tree, treeId: remap(tree.treeId), parentId: remap(tree.parentId) }, now.trees.get(headKey)) &&
        sameBlock(remapScene(link, remap), now.links.get(headKey)));
      equivalentNode = {
        ...target,
        anchorId: { ...target.anchorId, timestamp: retainedNode.anchorId.timestamp },
        anchorOriginX: { ...target.anchorOriginX, timestamp: retainedNode.anchorOriginX.timestamp },
      };
      for (const field of ["anchorId", "anchorOriginX"] as const) {
        if (!crdtIdEquals(target[field].timestamp, retainedNode[field].timestamp)) minted.push(target[field].timestamp);
      }
      changes.set(headNode, remapNode(target, remap));
    }
    const carried = incoming.blocks.filter(block => !excluded.has(block))
      .map(block => block === target ? equivalentNode ?? block : block);
    requireProof(Buffer.compare(writeBlocks(carried), base) === 0);

    const actor = remap(parent).part1;
    const uuid = current.authorTable().get(actor)!.toLowerCase();
    const floor = Math.max(latestClock(original), latestClock(current, actor));
    const erased = new Set(unmatchedErases.filter(ref => ref.author?.toLowerCase() === uuid).map(ref => ref.clock));
    const clocks = new Set<number>();
    for (const id of minted) {
      requireProof(id.part1 === parent.part1 && Number.isSafeInteger(id.part2) && id.part2 > floor &&
        id.part2 < ANCHOR_TEXT_START.part2 && !erased.has(id.part2) && !clocks.has(id.part2));
      clocks.add(id.part2);
    }

    const origins = new Set<string>();
    for (const block of lines) {
      const origin = after.items.get(crdtIdKey(block.leftId));
      const originKey = crdtIdKey(block.leftId);
      requireProof(version(block, 2, 2) && block.line && block.deletedLength === 0 && !block.extraValueData.length &&
        crdtIdEquals(block.line.timestamp, ROOT_ID) && !block.line.moveId && crdtIdEquals(block.parentId, parent) &&
        isEndMarker(block.rightId) && !origins.has(originKey) && Number.isFinite(block.line.thicknessScale) &&
        Number.isFinite(block.line.startingLength) && block.line.points.length > 0 &&
        block.line.points.every(point => Number.isFinite(point.x) && Number.isFinite(point.y)));
      origins.add(originKey);
      if (isEndMarker(block.leftId)) requireProof(!retainedNode);
      else {
        requireProof(origin?.type === "sceneLineItem" && origin.line && origin.deletedLength === 0 &&
          crdtIdEquals(origin.parentId, parent) && block.leftId.part2 < block.itemId.part2);
        if (!excluded.has(origin)) {
          requireProof(sameBlock(remapScene(origin, remap), now.items.get(crdtIdKey(remap(block.leftId)))));
        }
      }
      const mapped = remapScene(block, remap);
      imported.push(mapped);
      addedItems.set(crdtIdKey(mapped.itemId), "line");
    }

    return checkpointWithAddedItems(current, changes, imported, addedItems);
  } catch {
    return null;
  }
}

function checkpointWithAddedItems(
  current: RmDocument, changes: ReadonlyMap<RmBlock, RmBlock>, imported: readonly RmBlock[],
  addedItems: ReadonlyMap<string, string>,
) {
  const checkpoint = writeBlocks(spliceIntoHead(current.blocks, changes, imported));
  const headOrder = sceneOrder(current), checkpointOrder = sceneOrder(exactDocument(checkpoint));
  requireProof(checkpointOrder.size === headOrder.size + addedItems.size);
  for (const [id, kind] of addedItems) requireProof(checkpointOrder.get(id) === kind);
  const preserved = [...checkpointOrder].filter(([id]) => !addedItems.has(id));
  requireProof([...headOrder].every(([id, kind], index) =>
    preserved[index]?.[0] === id && preserved[index]?.[1] === kind));
  return checkpoint;
}

import {
  ANCHOR_TEXT_END, ANCHOR_TEXT_START, ROOT_ID, RmDocument, crdtIdEquals, crdtIdKey, isEndMarker,
  writeBlocks, type CrdtId, type LwwValue, type RmBlock, type SceneGroupItemBlock,
  type SceneLineItemBlock, type SceneTreeBlock, type TreeNodeBlock,
} from "@weft/rm-format";
import { idToOpRef, isExplicitInkRef } from "@weft/sync-engine";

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

function visibleItems(doc: RmDocument): Map<string, string> {
  const root = doc.tree().root;
  const seenNodes = new Set([crdtIdKey(root.nodeId)]);
  const ordered = new Map<string, string>();
  if (root.visible?.value === false) return ordered;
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
      if (item.visible?.value !== false) iter.push(item.children.entries()[Symbol.iterator]());
    }
  }
  return ordered;
}

type InkRef = { author: string; clock: number };
export type VerifiedInkMove = { source: InkRef; target: InkRef; fingerprint: string };

export function nativeInkScope(doc: RmDocument) {
  const scene = indexScene(doc);
  const visible = visibleItems(doc);
  const authors = doc.authorTable();
  const portable = (id: CrdtId) => idToOpRef(doc, id, authors);
  const live = (id: CrdtId) => visible.get(crdtIdKey(id)) === "line";
  const fingerprint = (item: SceneLineItemBlock): string | null => {
    if (!item.line?.moveId || !live(item.itemId)) return null;
    const key = crdtIdKey(item.parentId);
    const anchor = scene.nodes.get(key), tree = scene.trees.get(key), link = scene.links.get(key);
    if (!isObservedAnchor(anchor) || !tree || !link ||
        !version(tree, 1, 1) || !tree.isUpdate || !isEndMarker(tree.nodeId) ||
        !version(link, 1, 1) || link.extraValueData.length !== 0 ||
        !crdtIdEquals(tree.parentId, link.parentId)) return null;
    const layer = scene.links.get(crdtIdKey(link.parentId));
    if (!layer || !crdtIdEquals(layer.parentId, ROOT_ID)) return null;
    // Anchor clocks may advance on an ordinary save even when the visible
    // anchor doesn't change. Bind the placement and stroke instead.
    const topology = {
      parent: portable(item.parentId), link: portable(link.itemId), layer: portable(link.parentId),
      timestamp: portable(item.line.timestamp), source: portable(item.line.moveId),
      anchor: portable(anchor.anchorId.value), anchorType: anchor.anchorType.value,
      threshold: anchor.anchorThreshold.value, originX: anchor.anchorOriginX.value,
    };
    const payload = { ...item, itemId: ROOT_ID, parentId: ROOT_ID, leftId: ROOT_ID, rightId: ROOT_ID,
      line: { ...item.line, timestamp: ROOT_ID, moveId: null },
    };
    return new Bun.CryptoHasher("sha256").update(JSON.stringify(topology)).update(writeBlocks([payload])).digest("hex");
  };
  return { scene, live, fingerprint };
}

function relocatedLine(source: SceneLineItemBlock, target: SceneLineItemBlock, originX: number): boolean {
  const before = source.line, after = target.line;
  if (!before?.points.length || !after || before.points.length !== after.points.length) return false;
  const dy = after.points[0]!.y - before.points[0]!.y;
  const translated = before.points.map(point => ({
    ...point, x: Math.fround(point.x - originX), y: Math.fround(point.y + dy),
  }));
  // Compare the wire payload as well as the inverse translation. A large
  // float32 offset must not be able to collapse distinct source samples.
  return before.points.every((point, i) =>
    Math.abs(after.points[i]!.x + originX - point.x) <= 1 / 1024 &&
    Math.abs(after.points[i]!.y - dy - point.y) <= 1 / 1024)
    && sameBlock({ ...target, version: source.version, extraData: source.extraData,
      extraValueData: source.extraValueData,
      line: { ...before, moveId: after.moveId, points: translated },
    }, target);
}

/** Certify a tablet's move against the exact page it edited. A moveId in a
 * snapshot alone cannot redirect an erase on the relay. */
export function verifiedAnchoredMoves(before: RmDocument, after: RmDocument): VerifiedInkMove[] {
  const candidates = after.blocks.filter((block): block is SceneLineItemBlock =>
    block.type === "sceneLineItem" && block.deletedLength === 0 && block.line?.moveId != null);
  if (candidates.length === 0) return [];
  try {
    const remap = retainedAuthorRefs(before, after);
    const old = indexScene(before), { scene: next, fingerprint } = nativeInkScope(after);
    const liveBefore = visibleItems(before);
    const sources = new Map<string, SceneLineItemBlock>();
    for (const [id, item] of old.items) {
      if (item.type === "sceneLineItem" && liveBefore.get(id) === "line") {
        const layer = old.links.get(crdtIdKey(item.parentId));
        if (layer && crdtIdEquals(layer.parentId, ROOT_ID) &&
            sameBlock(remapScene(layer, remap), next.links.get(crdtIdKey(remap(item.parentId))))) {
          sources.set(crdtIdKey(remap(item.itemId)), remapScene(item, remap));
        }
      }
    }
    const knownIds = new Set([...old.items.values()].map(item => crdtIdKey(remap(item.itemId))));
    const groups = Map.groupBy(candidates, item => crdtIdKey(item.line!.moveId!));
    const moves: VerifiedInkMove[] = [];
    for (const [sourceKey, replacements] of groups) {
      const item = replacements[0]!;
      const targetKey = crdtIdKey(item.itemId);
      const prior = sources.get(sourceKey);
      const parent = crdtIdKey(item.parentId);
      const anchor = next.nodes.get(parent), link = next.links.get(parent);
      if (replacements.length !== 1 || !prior?.line ||
          knownIds.has(targetKey) || item.itemId.part2 <= prior.itemId.part2 ||
          item.itemId.part2 >= ANCHOR_TEXT_START.part2 ||
          !isObservedAnchor(anchor) || !link || !crdtIdEquals(link.parentId, prior.parentId) ||
          !sameBlock({ ...prior, deletedLength: 1, line: null }, next.items.get(sourceKey)) ||
          !relocatedLine(prior, item, anchor.anchorOriginX.value)) continue;
      const source = idToOpRef(after, prior.itemId), target = idToOpRef(after, item.itemId);
      const verifiedFingerprint = fingerprint(item);
      if (verifiedFingerprint && isExplicitInkRef(source) && isExplicitInkRef(target)) {
        moves.push({ source, target, fingerprint: verifiedFingerprint });
      }
    }
    return moves;
  } catch {
    return [];
  }
}

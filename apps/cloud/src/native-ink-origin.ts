import {
  ANCHOR_TEXT_START, END_MARKER, Pen, PenColor, ROOT_ID, RmDocument,
  crdtId, crdtIdEquals, crdtIdKey, isEndMarker, parseStyleExtra, writeBlocks,
  type CrdtId, type RmBlock, type RootTextBlock, type SceneGroupItemBlock, type SceneLineItemBlock,
} from "@weft/rm-format";
import type { OpRef } from "@weft/sync-engine";
import { readExactStagedNative } from "./native-branch";
import type { NativeInkPublication, NativeInkUndo } from "./native-ink-origin-protocol";
import { nativeInkGeometry, nativeInkTombstone } from "./witnessed-native-edit";

type Marker = { author: string; clock: number };
type InkPage = ReturnType<typeof readInkPage>;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const compare = (a: RmBlock[], b: RmBlock[]) => Buffer.compare(writeBlocks(a), writeBlocks(b)) === 0;

function requireProof(value: unknown): asserts value {
  if (!value) throw new Error("Unproven native ink origin");
}

function rootTextBasis(block: RootTextBlock, authors: ReadonlyMap<number, string>) {
  requireProof(isEndMarker(block.blockId) && block.version.min === 1 && block.version.current === 1);
  const slots = new Set<number>();
  const check = (id: CrdtId) => {
    if (!id.part1) return;
    requireProof(authors.has(id.part1));
    slots.add(id.part1);
  };
  for (const item of block.textItems) {
    requireProof(!item.valueWire);
    check(item.itemId);
    check(item.leftId);
    check(item.rightId);
  }
  let styleClock = 0;
  for (const [key, style] of block.text.styles) {
    const [slot, clock] = key.split(":").map(Number);
    requireProof(Number.isSafeInteger(slot) && Number.isSafeInteger(clock));
    const extra = (style as { extra?: Uint8Array }).extra;
    if (extra?.length) {
      const properties = parseStyleExtra(extra);
      // Size and indent are scalar-only seven-byte records. The decoder
      // ignores unknown or repeated fields; require it consumed everything.
      requireProof(extra.length === 7 * properties.size &&
        [...properties.keys()].every(property => property === 2 || property === 3));
    }
    check(crdtId(slot!, clock!));
    check(style.timestamp);
    if (clock! < ANCHOR_TEXT_START.part2) styleClock = Math.max(styleClock, clock!);
  }
  const width = block.widthData;
  requireProof(!width?.extraData.length && !width?.register?.extraData.length);
  if (width?.register) check(width.register.timestamp);
  return { slots, styleClock };
}

function readInkPage(bytes: Uint8Array) {
  const doc = readExactStagedNative(bytes);
  requireProof(doc);
  const authors = new Map<number, string>();
  const slots = new Map<string, number>();
  const tables = doc.blocks.filter(block => block.type === "authorIds");
  requireProof(tables.length > 0);
  for (const table of tables) {
    requireProof(!table.extraData.length && table.version.min === table.version.current &&
      (table.version.current === 0 || table.version.current === 1));
    for (const [slot, raw] of table.authors) {
      const author = raw.toLowerCase();
      requireProof(slot > 0 && uuid.test(author) && (!authors.has(slot) || authors.get(slot) === author) &&
        (!slots.has(author) || slots.get(author) === slot));
      authors.set(slot, author);
      slots.set(author, slot);
    }
  }

  const layers = doc.layers().filter(layer => layer.visible);
  requireProof(layers.length);
  const nodes = doc.blocks.filter(block => block.type === "treeNode");
  const trees = doc.blocks.filter(block => block.type === "sceneTree");
  const links = doc.blocks.filter(block => block.type === "sceneGroupItem");
  const nodeIds = new Map(nodes.map(node => [crdtIdKey(node.nodeId), node]));
  const treeIds = new Map(trees.map(tree => [crdtIdKey(tree.treeId), tree]));
  const root = crdtIdKey(ROOT_ID);
  requireProof(nodeIds.get(root)?.visible.value && nodeIds.size === nodes.length &&
    treeIds.size === trees.length && trees.length === links.length && links.length + 1 === nodes.length);
  const children = new Map<string, string[]>();
  const linked = new Set([root]);
  for (const link of links) {
    requireProof(link.nodeId && !link.deletedLength);
    const id = crdtIdKey(link.nodeId), parent = crdtIdKey(link.parentId);
    const tree = treeIds.get(id);
    requireProof(!linked.has(id) && nodeIds.has(id) && nodeIds.has(parent) &&
      tree && crdtIdEquals(link.parentId, tree.parentId));
    linked.add(id);
    const list = children.get(parent) ?? [];
    list.push(id);
    children.set(parent, list);
  }
  const reachable = [root];
  for (const id of reachable) for (const child of children.get(id) ?? []) reachable.push(child);
  requireProof(reachable.length === nodes.length);
  const text = doc.blocks.filter(b => b.type === "rootText");
  requireProof(text.length <= 1 && doc.blocks.filter(b => b.type === "pageInfo").length <= 1 &&
    doc.blocks.every(b => ["authorIds", "migrationInfo", "pageInfo", "sceneInfo",
      "sceneTree", "treeNode", "sceneGroupItem", "sceneLineItem", "rootText"].includes(b.type)));

  const lines = new Map<string, SceneLineItemBlock>();
  const items = new Map<string, SceneGroupItemBlock | SceneLineItemBlock>();
  const frontiers = new Map<string, CrdtId>();
  const topologySlots = new Set<number>();
  const key = (id: CrdtId) => {
    if (id.part1 === 0) return `system:${id.part2}`;
    const author = authors.get(id.part1);
    requireProof(author);
    return `${author}:${id.part2}`;
  };
  const rootText = text[0];
  const textBasis = rootText && rootTextBasis(rootText, authors);
  const knownReferences = (value: unknown, slots?: Set<number>): void => {
    if (!value || typeof value !== "object" || ArrayBuffer.isView(value)) return;
    if ("part1" in value && "part2" in value && typeof value.part1 === "number") {
      requireProof(value.part1 === 0 || authors.has(value.part1));
      if (value.part1) slots?.add(value.part1);
    } else {
      for (const member of Object.values(value)) knownReferences(member, slots);
    }
  };
  for (const block of doc.blocks) {
    // Stock preserves sceneInfo extensions verbatim on the witnessed save.
    // Retain the head's opaque extension; all other unknown bytes are held.
    requireProof(block.type === "sceneInfo" || !block.extraData.length);
    if (block.type === "rootText") continue;
    if (block.type !== "sceneLineItem" && block.type !== "sceneGroupItem") {
      if ("extraValueData" in block) requireProof(!block.extraValueData.length);
      knownReferences(block, block.type === "treeNode" || block.type === "sceneTree" ? topologySlots : undefined);
      continue;
    }
    requireProof(!block.extraValueData.length);
    if (block.type === "sceneGroupItem") knownReferences(block, topologySlots);
    else for (const ref of [block.parentId, block.itemId, block.leftId, block.rightId, block.line?.timestamp, block.line?.moveId]) {
      knownReferences(ref);
    }
    const id = key(block.itemId);
    const parent = crdtIdKey(block.parentId);
    requireProof(!isEndMarker(block.itemId) && !items.has(id) && nodeIds.has(parent));
    items.set(id, block);
    frontiers.set(parent, block.itemId);
    if (block.type === "sceneLineItem") {
      requireProof(!crdtIdEquals(block.parentId, ROOT_ID));
      lines.set(id, block);
    }
  }
  const scene = doc.tree();
  const orders = new Map<string, CrdtId[]>();
  for (const node of nodes) {
    const order = scene.get(node.nodeId)?.children.orderedIds();
    requireProof(order);
    orders.set(crdtIdKey(node.nodeId), order);
    const ranks = new Map(order.map((id, i) => [key(id), i]));
    for (const [i, id] of order.entries()) {
      const item = items.get(key(id));
      requireProof(item && crdtIdEquals(item.parentId, node.nodeId) &&
        (isEndMarker(item.leftId) || (ranks.get(key(item.leftId)) ?? Infinity) < i) &&
        (isEndMarker(item.rightId) || (ranks.get(key(item.rightId)) ?? -1) > i));
    }
  }
  return { doc, layers, nodes, trees, links, lines, items, authors, slots, tables, orders, frontiers, topologySlots, key, rootText, textBasis };
}

function register(page: InkPage, author: string): number {
  const found = page.slots.get(author);
  if (found) return found;
  const slot = page.doc.resolveAuthor(author);
  page.slots.set(author, slot);
  page.authors.set(slot, author);
  return slot;
}

function consolidateAuthors(page: InkPage) {
  const primary = page.tables[0]!;
  for (const table of page.tables.slice(1)) {
    for (const [slot, name] of table.authors) primary.authors.set(slot, name);
    page.doc.blocks.splice(page.doc.blocks.indexOf(table), 1);
  }
}

function pageClock(page: InkPage): number {
  return Math.max(page.doc.maxClock(), page.textBasis?.styleClock ?? 0);
}

function sameRootText(source: InkPage, target: InkPage): boolean {
  if (!source.rootText || !target.rootText) return source.rootText === target.rootText;
  return compare([source.rootText], [target.rootText]) &&
    [...source.textBasis!.slots].every(slot => source.authors.get(slot) === target.authors.get(slot));
}

function keepsItemOrder(before: InkPage, after: InkPage, inserted: ReadonlySet<string>): boolean {
  for (const [group, order] of before.orders) {
    const actual = after.orders.get(group)?.map(after.key).filter(id => !inserted.has(id));
    if (!actual || actual.length !== order.length || !order.every((id, i) => before.key(id) === actual[i])) return false;
  }
  return true;
}

function physicalGroups(page: InkPage, omit?: ReadonlyMap<string, unknown>) {
  const groups = new Map<string, RmBlock[]>();
  for (const [id, block] of page.items) {
    if (omit?.has(id)) continue;
    const parent = crdtIdKey(block.parentId);
    const sequence = groups.get(parent) ?? [];
    sequence.push(block);
    groups.set(parent, sequence);
  }
  return groups;
}

function canonicalFrontiers(page: InkPage) {
  return new Map(page.layers.flatMap(({ nodeId }) => {
    const parent = crdtIdKey(nodeId);
    const physical = page.frontiers.get(parent) ?? END_MARKER;
    const ordered = page.orders.get(parent)?.at(-1) ?? END_MARKER;
    return crdtIdEquals(physical, ordered) ? [[parent, physical] as const] : [];
  }));
}

export function inspectNativeInkContinuation(bytes: Uint8Array): { hasRootText: boolean } | null {
  try {
    const page = readInkPage(bytes);
    return canonicalFrontiers(page).size && pageClock(page) < ANCHOR_TEXT_START.part2 - 1
      ? { hasRootText: page.rootText !== undefined } : null;
  } catch {
    return null;
  }
}

export function createNativeInkOrigin(base: Uint8Array, author: string): { bytes: Uint8Array; clock: number; hasRootText: boolean } | null {
  try {
    const page = readInkPage(base);
    author = author.toLowerCase();
    requireProof(uuid.test(author) && !page.slots.has(author));
    // Only mark a layer when its physical frontier and its single ordered
    // chain agree. Another layer may have independently forked.
    const ends = page.layers.flatMap(({ nodeId }) => {
      const parent = crdtIdKey(nodeId);
      const order = page.orders.get(parent)!;
      if (!order.every((id, i) => {
        const item = page.items.get(page.key(id))!;
        return isEndMarker(item.rightId) && crdtIdEquals(item.leftId, order[i - 1] ?? END_MARKER);
      })) return [];
      const frontier = order.at(-1) ?? END_MARKER;
      return crdtIdEquals(frontier, page.frontiers.get(parent) ?? END_MARKER) ? [{ nodeId, frontier }] : [];
    });
    let clock = pageClock(page);
    requireProof(ends.length && clock + ends.length < ANCHOR_TEXT_START.part2);

    // xochitl preserves the marker only when the fresh author is present in
    // its existing AuthorIds block. Consolidate compatible native tables.
    consolidateAuthors(page);
    const slot = register(page, author);
    const markers = ends.map(({ nodeId, frontier }): SceneLineItemBlock => ({
      type: "sceneLineItem", version: { min: 0, current: 2 }, parentId: nodeId,
      itemId: { part1: slot, part2: ++clock }, leftId: frontier, rightId: END_MARKER,
      deletedLength: 1, line: null, extraData: new Uint8Array(), extraValueData: new Uint8Array(),
    }));
    page.doc.blocks.push(...markers);
    const bytes = page.doc.serialize();
    const marked = readInkPage(bytes);
    requireProof(markers.every(({ parentId, itemId }) =>
      crdtIdEquals(marked.orders.get(crdtIdKey(parentId))!.at(-1)!, itemId)) &&
      keepsItemOrder(page, marked, new Set(markers.map(({ itemId }) => marked.key(itemId)))));
    requireProof(sameRootText(page, marked));
    return { bytes, clock, hasRootText: page.rootText !== undefined };
  } catch {
    return null;
  }
}

function nativeAddition(block: SceneLineItemBlock): boolean {
  const { line } = block;
  return !!line && !block.deletedLength && block.version.min === 2 && block.version.current === 2 &&
    !block.extraData.length && !block.extraValueData.length && isEndMarker(block.rightId) &&
    crdtIdEquals(line.timestamp, ROOT_ID) && typeof Pen[line.tool] === "string" &&
    line.tool !== Pen.ERASER && line.tool !== Pen.ERASER_AREA && typeof PenColor[line.color] === "string" &&
    line.points.length > 0 && Number.isFinite(line.startingLength) && Number.isFinite(line.thicknessScale) &&
    line.points.every(point => Number.isFinite(point.x) && Number.isFinite(point.y));
}

function remapLine(block: SceneLineItemBlock, remap: (id: CrdtId) => CrdtId): SceneLineItemBlock {
  return {
    ...block, itemId: remap(block.itemId), parentId: remap(block.parentId),
    leftId: remap(block.leftId), rightId: remap(block.rightId),
    line: block.line && { ...block.line, timestamp: remap(block.line.timestamp),
      moveId: block.line.moveId && remap(block.line.moveId) },
  };
}

function authorClocks(page: InkPage) {
  const clocks = new Map<number, number>();
  const record = (slot: number, end: number) => clocks.set(slot, Math.max(end, clocks.get(slot) ?? 0));
  const visit = (value: unknown): void => {
    if (!value || typeof value !== "object" || ArrayBuffer.isView(value)) return;
    if ("part1" in value && "part2" in value && typeof value.part1 === "number" && typeof value.part2 === "number") {
      record(value.part1, value.part2);
    } else {
      for (const member of Object.values(value)) visit(member);
    }
  };
  for (const b of page.doc.blocks) {
    if (b.type === "sceneLineItem") {
      for (const id of [b.parentId, b.leftId, b.rightId, b.line?.timestamp, b.line?.moveId]) visit(id);
      record(b.itemId.part1, b.itemId.part2 + Math.max(b.deletedLength, 1) - 1);
    } else if (b.type !== "rootText") visit(b);
  }
  return clocks;
}

/** Merge a capture against its persisted marked preimage. Keep a durable set
 * of accepted portable ink IDs for each issued marker, including after
 * checkpoint pruning. A UUID in the author table is not a positive witness. */
export function mergeNativeInkOrigin(
  markedBase: Uint8Array, branch: Uint8Array, head: Uint8Array,
  marker: Marker | null, unmatchedErases: readonly OpRef[], previouslyPublished: ReadonlyMap<string, NativeInkPublication>,
  pendingUndo?: NativeInkUndo,
): { bytes: Uint8Array; published: Map<string, NativeInkPublication>; undo?: NativeInkUndo } | null {
  try {
    const base = readInkPage(markedBase), incoming = readInkPage(branch), current = readInkPage(head);
    const markerAuthor = marker?.author.toLowerCase();
    const baseClock = pageClock(base);
    requireProof(baseClock < ANCHOR_TEXT_START.part2 && (marker ? marker.clock === baseClock : !previouslyPublished.size) &&
      [...base.authors].every(([slot, author]) => incoming.authors.get(slot) === author));
    // The original one-layer record still stores just the highest clock.
    // The exact marked bytes identify every issued marker and its parent.
    const markerSlot = markerAuthor && base.slots.get(markerAuthor);
    const origins = marker ? [...base.lines].filter(([, block]) => block.itemId.part1 === markerSlot)
      .sort(([, a], [, b]) => a.itemId.part2 - b.itemId.part2) : [];
    const frontiers = marker ? new Map<string, CrdtId>() : canonicalFrontiers(base);
    const markerParents = new Set<string>();
    for (const [i, [id, origin]] of origins.entries()) {
      const parent = crdtIdKey(origin.parentId);
      requireProof(!markerParents.has(parent) && base.layers.some(({ nodeId }) => crdtIdKey(nodeId) === parent) &&
        origin.itemId.part2 === baseClock - origins.length + i + 1 && !origin.line && origin.deletedLength === 1 &&
        origin.version.min === 0 && origin.version.current === 2 &&
        isEndMarker(origin.rightId) && base.key(base.orders.get(parent)!.at(-1)!) === id);
      markerParents.add(parent);
    }
    requireProof(marker ? origins.length : frontiers.size);
    const introduced = new Map([...incoming.lines].filter(([id]) => !base.lines.has(id)));
    const originalInfo = base.doc.blocks.find(block => block.type === "pageInfo");
    const metadata = (page: InkPage) => page.doc.blocks.filter(block => block.type !== "authorIds" && block.type !== "sceneLineItem");
    const carried = metadata(incoming).map(block => {
      if (block.type !== "pageInfo" || originalInfo?.type !== "pageInfo") return block;
      requireProof(block.loadsCount >= originalInfo.loadsCount);
      return { ...block, loadsCount: originalInfo.loadsCount };
    });
    requireProof(compare(metadata(base), carried));
    // The editor can write one layer's entire sequence before the next.
    // Within each parent, keep the exact prior blocks in physical order.
    const baseGroups = physicalGroups(base), carriedGroups = physicalGroups(incoming, introduced);
    requireProof(baseGroups.size === carriedGroups.size && [...baseGroups].every(([parent, items]) => {
      const saved = carriedGroups.get(parent);
      return saved && compare(items, saved);
    }));

    const ordered = [...introduced].sort(([, a], [, b]) => a.itemId.part2 - b.itemId.part2);
    const chain = new Map(origins.map(([id]) => [id, id]));
    const usedMarkers = new Set<string>();
    const usedFrontiers = new Set<CrdtId>();
    let actor: string | undefined;
    for (const [id, block] of ordered) {
      const author = incoming.authors.get(block.itemId.part1);
      actor ??= author;
      const known = previouslyPublished.has(id);
      const line = block.line;
      const frontier = frontiers.get(crdtIdKey(block.parentId));
      const startsAtFrontier = frontier !== undefined && crdtIdEquals(frontier, block.leftId);
      const ancestor = chain.get(incoming.key(block.leftId));
      requireProof(author && author === actor && author !== markerAuthor &&
        (nativeAddition(block) || (known && !line && block.deletedLength === 1)) &&
        block.itemId.part2 > Math.max(baseClock, block.leftId.part2) &&
        block.itemId.part2 < ANCHOR_TEXT_START.part2 && (ancestor !== undefined || startsAtFrontier));
      if (startsAtFrontier) usedFrontiers.add(frontier);
      chain.set(id, ancestor ?? "");
      if (ancestor) usedMarkers.add(ancestor);
    }
    requireProof([...incoming.authors].every(([slot, author]) => base.authors.has(slot) || author === actor));
    requireProof(ordered.length);

    const remap = (id: CrdtId) => {
      if (id.part1 === 0) return id;
      const author = incoming.authors.get(id.part1);
      requireProof(author);
      return { part1: register(current, author), part2: id.part2 };
    };
    requireProof(sameRootText(base, current));
    // Preserve the exact topology and the author slots it references.
    requireProof(compare(base.nodes, current.nodes) && compare(base.trees, current.trees) &&
      compare(base.links, current.links) && [...base.topologySlots].every(slot => base.authors.get(slot) === current.authors.get(slot)));
    for (const anchorId of [...usedFrontiers, ...origins.flatMap(([id, origin]) => usedMarkers.has(id) ? [origin.leftId] : [])]) {
      if (isEndMarker(anchorId)) continue;
      const anchor = base.items.get(base.key(anchorId));
      const now = current.items.get(base.key(anchorId));
      requireProof(anchor && now && compare([anchor.type === "sceneLineItem" ? remapLine(anchor, remap) : anchor], [now]));
    }
    requireProof([...previouslyPublished.keys()].every(id => introduced.has(id) && current.lines.has(chain.get(id)!)));
    const high = authorClocks(current);
    const erased = new Set(unmatchedErases.map(ref => `${ref.author?.toLowerCase() ?? "system"}:${ref.clock}`));
    const inserted: SceneLineItemBlock[] = [];
    let retired: { old: SceneLineItemBlock; replacement: SceneLineItemBlock; undo: NativeInkUndo } | undefined;
    const freshIds = ordered.filter(([id]) => !previouslyPublished.has(id));
    const markers = new Map(origins);
    const currentMarkerSlot = markerAuthor && current.slots.get(markerAuthor);
    // An already-used higher marker does not consume the lower reserved IDs.
    // Reject foreign allocations by that author before filling any holes.
    if (currentMarkerSlot) {
      const present = [...current.items].filter(([, block]) => block.itemId.part1 === currentMarkerSlot);
      requireProof(present.every(([id, block]) => {
        const issued = markers.get(id);
        return issued && compare([remapLine(issued, remap)], [block]);
      }) &&
        (high.get(currentMarkerSlot) ?? 0) === present.reduce((max, [, block]) => Math.max(max, block.itemId.part2), 0));
    }
    const requirePhysicalFrontier = !marker || base.nodes.length > 2 || base.nodes.some(node =>
      node.anchorId || node.anchorType || node.anchorThreshold || node.anchorOriginX);
    for (const [id, block] of [...origins.filter(([id]) => usedMarkers.has(id)), ...ordered]) {
      const mapped = remapLine(block, remap);
      const old = current.lines.get(id);
      const isMarker = markers.has(id);
      requireProof(old || !current.items.has(id));
      requireProof(!erased.has(id));
      if (block.line?.moveId && !previouslyPublished.has(id)) {
        const moved = incoming.key(block.line.moveId);
        const tombstone = current.lines.get(moved);
        requireProof(!old && freshIds.length === 1 && pendingUndo?.id === moved &&
          previouslyPublished.get(moved)?.erased && !erased.has(moved) && tombstone && !tombstone.line &&
          tombstone.deletedLength === 1 && block.line.moveId.part1 === block.itemId.part1 &&
          crdtIdEquals(block.leftId, block.line.moveId) &&
          nativeInkGeometry(block) === pendingUndo.geometry);
      }
      if (old) {
        // An exact matching ID already present on the relay does not establish
        // that this enrollment published it. Never adopt it for a later Undo.
        requireProof(isMarker || previouslyPublished.has(id));
        const geometry = nativeInkGeometry(old);
        const prior = previouslyPublished.get(id);
        requireProof(!prior?.erased || (!old.line && !mapped.line));
        requireProof(!geometry || !prior?.geometry || geometry === prior.geometry);
        if (compare([old], [mapped])) continue;
        requireProof(!isMarker && previouslyPublished.has(id) && !freshIds.length &&
          !retired && geometry && geometry === prior?.geometry && nativeAddition(old) && compare([nativeInkTombstone(old)], [mapped]));
        retired = { old, replacement: mapped, undo: { id, geometry } };
      } else {
        requireProof(!previouslyPublished.has(id) && (isMarker || mapped.itemId.part2 > (high.get(mapped.itemId.part1) ?? 0)));
        if (requirePhysicalFrontier) {
          const parent = crdtIdKey(mapped.parentId);
          requireProof(crdtIdEquals(mapped.leftId, current.frontiers.get(parent) ?? END_MARKER));
          current.frontiers.set(parent, mapped.itemId);
        }
        inserted.push(mapped);
      }
    }
    const published = new Map(ordered.map(([id, block]) => [id,
      previouslyPublished.get(id) ?? { geometry: nativeInkGeometry(block), erased: false }]));
    // Only the original receipt can acknowledge an already processed capture.
    // A new ID cannot advance its generation or carry the prior redo proof
    // merely by submitting bytes which leave the head untouched.
    requireProof(inserted.length || retired);
    if (retired) {
      current.doc.blocks[current.doc.blocks.indexOf(retired.old)] = retired.replacement;
      published.set(retired.undo.id, { geometry: retired.undo.geometry, erased: true });
    }
    consolidateAuthors(current);
    for (const block of inserted) current.doc.blocks.push(block);
    const bytes = current.doc.serialize();
    const merged = readInkPage(bytes);
    requireProof(sameRootText(current, merged));
    const newIds = new Set(inserted.map(block => merged.key(block.itemId)));
    requireProof(keepsItemOrder(current, merged, newIds));
    return { bytes, published, ...(retired && { undo: retired.undo }) };
  } catch {
    return null;
  }
}

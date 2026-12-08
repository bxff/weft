import {
  ANCHOR_TEXT_START, END_MARKER, Pen, PenColor, ROOT_ID, RmDocument,
  crdtId, crdtIdEquals, crdtIdKey, isEndMarker, parseStyleExtra, writeBlocks,
  type CrdtId, type RmBlock, type RootTextBlock, type SceneLineItemBlock,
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

  const [layer, ...others] = doc.layers();
  requireProof(layer?.visible && !others.length);
  const nodes = doc.blocks.filter(block => block.type === "treeNode");
  const trees = doc.blocks.filter(block => block.type === "sceneTree");
  const links = doc.blocks.filter(block => block.type === "sceneGroupItem");
  const node = nodes.find(block => crdtIdEquals(block.nodeId, layer.nodeId));
  const root = nodes.find(block => crdtIdEquals(block.nodeId, ROOT_ID));
  requireProof(nodes.length === 2 && root?.visible.value && node?.visible.value && !root.anchorId && !node.anchorId &&
    [root, node].every(b => !b.anchorType && !b.anchorThreshold && !b.anchorOriginX) &&
    trees.length === 1 && crdtIdEquals(trees[0]!.treeId, layer.nodeId) &&
    crdtIdEquals(trees[0]!.parentId, ROOT_ID) &&
    links.length === 1 && crdtIdEquals(links[0]!.parentId, ROOT_ID));
  const text = doc.blocks.filter(b => b.type === "rootText");
  requireProof(text.length <= 1 && doc.blocks.filter(b => b.type === "pageInfo").length <= 1 &&
    doc.blocks.every(b => ["authorIds", "migrationInfo", "pageInfo", "sceneInfo",
      "sceneTree", "treeNode", "sceneGroupItem", "sceneLineItem", "rootText"].includes(b.type)));

  const lines = new Map<string, SceneLineItemBlock>();
  const key = (id: CrdtId) => {
    if (id.part1 === 0) return `system:${id.part2}`;
    const author = authors.get(id.part1);
    requireProof(author);
    return `${author}:${id.part2}`;
  };
  const rootText = text[0];
  const textBasis = rootText && rootTextBasis(rootText, authors);
  const knownReferences = (value: unknown): void => {
    if (!value || typeof value !== "object" || ArrayBuffer.isView(value)) return;
    if ("part1" in value && "part2" in value && typeof value.part1 === "number") {
      requireProof(value.part1 === 0 || authors.has(value.part1));
    } else {
      for (const member of Object.values(value)) knownReferences(member);
    }
  };
  for (const block of doc.blocks) {
    // Stock preserves sceneInfo extensions verbatim on the witnessed save.
    // Retain the head's opaque extension; all other unknown bytes are held.
    requireProof(block.type === "sceneInfo" || !block.extraData.length);
    if (block.type === "rootText") continue;
    if (block.type !== "sceneLineItem") {
      if ("extraValueData" in block) requireProof(!block.extraValueData.length);
      knownReferences(block);
      continue;
    }
    requireProof(!block.extraValueData.length);
    for (const ref of [block.parentId, block.itemId, block.leftId, block.rightId, block.line?.timestamp, block.line?.moveId]) {
      knownReferences(ref);
    }
    const id = key(block.itemId);
    requireProof(id !== key(links[0]!.itemId) && !lines.has(id) && crdtIdEquals(block.parentId, layer.nodeId));
    lines.set(id, block);
  }
  const group = doc.tree().get(layer.nodeId);
  requireProof(group);
  const order = group.children.orderedIds();
  requireProof(order.length === lines.size);
  for (const block of lines.values()) {
    for (const anchor of [block.leftId, block.rightId]) {
      requireProof(isEndMarker(anchor) || lines.has(key(anchor)));
    }
  }
  return { doc, layer, nodes, trees, links, lines, authors, slots, tables, order, key, rootText, textBasis };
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

export function createNativeInkOrigin(base: Uint8Array, author: string): { bytes: Uint8Array; clock: number; hasRootText: boolean } | null {
  try {
    const page = readInkPage(base);
    author = author.toLowerCase();
    requireProof(uuid.test(author) && !page.slots.has(author));
    // xochitl can append at a different leaf from the relay's computed
    // frontier when the preimage already forks. Only enroll a single chain.
    requireProof(page.order.every((id, index) => {
      const line = page.lines.get(page.key(id))!;
      return isEndMarker(line.rightId) &&
        (index === 0 ? isEndMarker(line.leftId) : crdtIdEquals(line.leftId, page.order[index - 1]!));
    }));
    const previous = page.order.at(-1) ?? END_MARKER;
    const clock = pageClock(page) + 1;
    requireProof(clock < ANCHOR_TEXT_START.part2 &&
      crdtIdEquals(previous, page.doc.appendFrontier(page.layer.nodeId)));

    // xochitl preserves the marker only when the fresh author is present in
    // its existing AuthorIds block. Consolidate compatible native tables.
    consolidateAuthors(page);
    const id = { part1: register(page, author), part2: clock };
    page.doc.blocks.push({
      type: "sceneLineItem", version: { min: 0, current: 2 },
      parentId: page.layer.nodeId, itemId: id, leftId: previous, rightId: END_MARKER,
      deletedLength: 1, line: null, extraData: new Uint8Array(), extraValueData: new Uint8Array(),
    });
    const bytes = page.doc.serialize();
    const marked = readInkPage(bytes);
    requireProof(crdtIdEquals(marked.order.at(-1)!, id) &&
      marked.order.slice(0, -1).every((item, i) => crdtIdEquals(item, page.order[i]!)));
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
  marker: Marker, unmatchedErases: readonly OpRef[], previouslyPublished: ReadonlyMap<string, NativeInkPublication>,
  pendingUndo?: NativeInkUndo,
): { bytes: Uint8Array; changed: boolean; published: Map<string, NativeInkPublication>; undo?: NativeInkUndo } | null {
  try {
    const base = readInkPage(markedBase), incoming = readInkPage(branch), current = readInkPage(head);
    const markerAuthor = marker.author.toLowerCase();
    const markerKey = `${markerAuthor}:${marker.clock}`;
    const origin = base.lines.get(markerKey);
    requireProof(origin && !origin.line && origin.deletedLength === 1 && !origin.extraData.length &&
      !origin.extraValueData.length && isEndMarker(origin.rightId) && base.key(base.order.at(-1)!) === markerKey);
    const baseClock = pageClock(base);
    requireProof(marker.clock === baseClock && marker.clock < ANCHOR_TEXT_START.part2 &&
      [...base.authors].every(([slot, author]) => incoming.authors.get(slot) === author));
    const introduced = new Map([...incoming.lines].filter(([id]) => !base.lines.has(id)));
    const originalInfo = base.doc.blocks.find(block => block.type === "pageInfo");
    const carried = incoming.doc.blocks.filter(block => block.type !== "authorIds" &&
      (block.type !== "sceneLineItem" || !introduced.has(incoming.key(block.itemId)))).map(block => {
      if (block.type !== "pageInfo" || originalInfo?.type !== "pageInfo") return block;
      requireProof(block.loadsCount >= originalInfo.loadsCount);
      return { ...block, loadsCount: originalInfo.loadsCount };
    });
    requireProof(compare(base.doc.blocks.filter(block => block.type !== "authorIds"), carried));

    const ordered = [...introduced].sort(([, a], [, b]) => a.itemId.part2 - b.itemId.part2);
    const chain = new Set([markerKey]);
    let actor: string | undefined;
    for (const [id, block] of ordered) {
      const author = incoming.authors.get(block.itemId.part1);
      actor ??= author;
      const known = previouslyPublished.has(id);
      const line = block.line;
      requireProof(author && author === actor && author !== markerAuthor &&
        (nativeAddition(block) || (known && !line && block.deletedLength === 1)) &&
        block.itemId.part2 > Math.max(baseClock, block.leftId.part2) &&
        block.itemId.part2 < ANCHOR_TEXT_START.part2 && chain.has(incoming.key(block.leftId)));
      chain.add(id);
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
    // Retain the exact target layer and root link. Branch-side metadata never
    // wins a merge, even when its marker-linked geometry is eligible.
    requireProof(compare(base.nodes, current.nodes) && compare(base.trees, current.trees) &&
      compare(base.links, current.links) && crdtIdEquals(origin.parentId, current.layer.nodeId));
    const priorLine = base.lines.get(base.key(origin.leftId));
    if (!isEndMarker(origin.leftId)) {
      const now = current.lines.get(base.key(origin.leftId));
      requireProof(priorLine && now && compare([remapLine(priorLine, remap)], [now]));
    }
    requireProof(!previouslyPublished.size || current.lines.has(markerKey));
    requireProof([...previouslyPublished.keys()].every(id => introduced.has(id)));
    const high = authorClocks(current);
    const erased = new Set(unmatchedErases.map(ref => `${ref.author?.toLowerCase() ?? "system"}:${ref.clock}`));
    const inserted: SceneLineItemBlock[] = [];
    let retired: { old: SceneLineItemBlock; replacement: SceneLineItemBlock; undo: NativeInkUndo } | undefined;
    const freshIds = ordered.filter(([id]) => !previouslyPublished.has(id));
    for (const [id, block] of [[markerKey, origin] as const, ...ordered]) {
      const mapped = remapLine(block, remap);
      const old = current.lines.get(id);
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
        requireProof(id === markerKey || previouslyPublished.has(id));
        const geometry = nativeInkGeometry(old);
        const prior = previouslyPublished.get(id);
        requireProof(!prior?.erased || (!old.line && !mapped.line));
        requireProof(!geometry || !prior?.geometry || geometry === prior.geometry);
        if (compare([old], [mapped])) continue;
        requireProof(id !== markerKey && previouslyPublished.has(id) && !freshIds.length &&
          !retired && geometry && geometry === prior?.geometry && nativeAddition(old) && compare([nativeInkTombstone(old)], [mapped]));
        retired = { old, replacement: mapped, undo: { id, geometry } };
      } else {
        requireProof(!previouslyPublished.has(id) && mapped.itemId.part2 > (high.get(mapped.itemId.part1) ?? 0));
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
    const expected = current.order.map(current.key);
    const newIds = new Set(inserted.map(block => merged.key(block.itemId)));
    const actual = merged.order.map(merged.key).filter(id => !newIds.has(id));
    requireProof(expected.length === actual.length && expected.every((id, i) => id === actual[i]));
    return { bytes, changed: true, published, ...(retired && { undo: retired.undo }) };
  } catch {
    return null;
  }
}

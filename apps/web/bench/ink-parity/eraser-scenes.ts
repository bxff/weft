import { DataStream, END_MARKER, Pen, PenColor, RmDocument, TagType, type Line } from "@weft/rm-format";
import { paperProTileSize } from "@weft/rm-ink/paper-pro";
import { addInkGroup } from "../../../../fixtures/text-group";
import { choices, explorer, type Scene } from "./scenes";
import { strokesFor } from "./strokes";

const authorUuid = "88d9ec19-979a-4d44-8056-bfd889d42f93";

// Mutate the ordinary pens of a retained parent, then rebuild the hierarchy.
// A stale bounding box after moving a point could hide a real tile change.
export function eraserExplorer(seed: number) {
  const draw = explorer(seed), { int, pick } = choices(seed ^ 0x618206);
  let turn = 0;
  return (parents: readonly Scene[]): Scene => {
    const parent = parents.length && int(3) ? pick(parents) : undefined;
    const ink = parent?.strokes.filter(s => s.line.tool !== Pen.ERASER);
    const next = draw(parent && ink?.length ? [{ camera: parent.camera, strokes: ink }] : []);
    const probe = turn++ % 2 === 0;
    const camera = probe ? { ...next.camera, scale: 1, rasterScale: 1 } : next.camera;
    const { x, y, width, height, scale } = camera;
    const cx = (width >> 1) - x, cy = (height >> 1) - y;
    const point = (dx: number, dy: number, width: number) => ({
      x: Math.fround((cx + dx) / scale), y: Math.fround((cy + dy) / scale),
      pressure: int(256), speed: int(80), direction: int(256), width,
    });
    const mark: Line = {
      kind: "line", tool: Pen.FINELINER_2, color: PenColor.BLUE, thicknessScale: 2, startingLength: 0,
      timestamp: END_MARKER, moveId: null, points: [point(-16, 0, 64), point(16, 0, 64)],
    };
    const erase: Line = { ...mark, tool: Pen.ERASER, color: PenColor.BLACK,
      points: [point(0, -12, 48), point(0, 12, 48)] };
    const doc = RmDocument.empty(authorUuid);
    function append(line: Line, parentId = doc.defaultLayerId()!, argb?: number) {
      const block = doc.appendLine(line, { authorUuid, parentId });
      if (argb !== undefined) {
        const stream = new DataStream();
        stream.writeTag(8, TagType.Byte4);
        stream.writeUint32(argb);
        block.extraValueData = stream.getBytes();
      }
      return block;
    }
    if (turn % 8 === 3) {
      // A distant group with a local descendant. Its own eraser can only
      // save the blue background if the group is visible and reaches this
      // tile. A hidden mark contributes to its extent. A deleted one cannot.
      // Decide this before flattening the tree or asking for layer bounds.
      const outerVisible = turn === 3 || int(4) !== 0;
      const nearby = turn === 3 || int(3) !== 0;
      const deleted = turn !== 3 && int(4) === 0;
      const far = paperProTileSize(camera).width * pick([2, 3, 4]) * pick([-1, 1]);
      append(mark);
      const outer = addInkGroup(doc, authorUuid).nodeId;
      if (!outerVisible) doc.setLayerVisible(outer, false, { authorUuid });
      append({ ...mark, color: PenColor.RED, points: [point(far - 12, 0, 32), point(far + 12, 0, 32)] }, outer);
      let parentId = outer;
      for (let i = 0, depth = 1 + int(4), hidden = int(depth); i < depth; i++) {
        parentId = addInkGroup(doc, authorUuid, parentId).nodeId;
        if (i === hidden) doc.setLayerVisible(parentId, false, { authorUuid });
      }
      const dx = nearby ? 0 : far;
      const child = append({ ...mark, color: PenColor.RED, points: [point(dx - 12, 0, 32), point(dx + 12, 0, 32)] }, parentId);
      if (deleted) doc.tombstone(child.itemId);
      append({ ...erase, points: [point(far, -12, 48), point(far, 12, 48)] }, outer);
      append(erase);
      const bytes = doc.serialize();
      const backdrop = { page: Buffer.from(bytes).toString("base64"), start: outerVisible && nearby && !deleted ? 1 : 0 };
      return { camera, strokes: strokesFor(RmDocument.parse(bytes)), backdrop };
    }
    const split = turn === 1 || !!int(2);
    if (split) append({ ...mark, tool: Pen.MARKER_2, color: PenColor.HIGHLIGHT }, undefined,
      pick([0, 1, 127, 165, 254, 255]) * 2 ** 24 + int(2 ** 24));
    const group = split ? doc.createLayer("ink", { authorUuid }) : doc.defaultLayerId()!;
    if (!probe) for (const { line, argb } of next.strokes) append(line, group, argb);
    append(mark, group);
    if (turn > 1 && int(3)) {
      const child = addInkGroup(doc, authorUuid, group).nodeId;
      const tile = paperProTileSize(camera).width;
      const edge = tile - ((cx % tile + tile) % tile);
      // Entirely culled, straddling or one page unit across the tile seam.
      const dx = pick([0, edge + 60, -tile - 60]);
      const at = pick([0, edge + 20, edge + 21, edge + 60]);
      append({ ...mark, color: PenColor.RED, points: [point(dx - 14, 0, 40), point(dx + 14, 0, 40)] }, child);
      const saved = append({ ...erase, points: [point(at, -8, 20), point(at, 8, 20)] }, child);
      if (!int(6)) doc.tombstone(saved.itemId);
      if (!int(6)) doc.setLayerVisible(child, false, { authorUuid });
    }
    if (!probe) {
      const points = pick(next.strokes).line.points;
      erase.points = points.map(p => ({ ...p, width: pick([0, 1, p.width, 64, 255]) }));
      if (int(2)) erase.points.push(point(0, 0, int(160)));
    }
    append(erase, group);
    if (!probe && int(2)) append({ ...mark, tool: Pen.HIGHLIGHTER_2, color: PenColor.YELLOW }, group);
    return { ...next, camera, strokes: strokesFor(RmDocument.parse(doc.serialize())) };
  };
}

// At 1x an upright eraser spanning the centre must uncover the pixel
// already present at group entry. Resolve tile membership with integer
// comparisons and paint just the prefix, bypassing the erase compositor.
export function restoredPixel({ camera, strokes, backdrop }: Scene) {
  const last = strokes.at(-1)?.line;
  if (camera.scale !== 1 || last?.tool !== Pen.ERASER || last.points.length !== 2) return;
  const left = camera.width >> 1, top = camera.height >> 1;
  if (backdrop) return { start: backdrop.start, left, top };
  const x = left - camera.x, y = top - camera.y;
  const [a, b] = last.points;
  if (a!.x !== x || b!.x !== x || a!.y !== y - 12 || b!.y !== y + 12 || a!.width !== 48 || b!.width !== 48) return;
  const { width, height } = paperProTileSize(camera);
  const tx = Math.floor(x / width) * width, ty = Math.floor(y / height) * height;
  let start = 0;
  for (let i = 1; i < strokes.length; i++) {
    const s = strokes[i]!;
    if (s.layer === strokes[i - 1]!.layer) continue;
    const box = s.layerBounds;
    if (!box || (box.right > tx && box.left < tx + width && box.bottom > ty && box.top < ty + height)) start = i;
  }
  return { start, left, top };
}

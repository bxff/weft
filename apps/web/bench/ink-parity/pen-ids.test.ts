import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DataStream, END_MARKER, Pen, PenColor, RmDocument, TagType } from "@weft/rm-format";
import { rasterizePaperProInk, supportsPaperProInk, type NativeStroke } from "@weft/rm-ink/paper-pro";
import { compiledInk } from "@weft/rm-ink/paper-pro/compiled";
import pages from "./paper-pro/pen-ids/manifest.json";
import { canRetainStroke } from "../../src/lib/tldraw/retained-pens";
import { strokesFor } from "./strokes";

// Registered landscape view on Paper Pro 3.29.1.0. The digest includes
// the blank paper between marks and all twelve rows below the last tile.
const camera = { x: 1074, y: 0, width: 2154, height: 1632, landscape: true, scale: 1, rasterScale: 1 };
const crop = { left: 160, top: 140, right: 1990, bottom: 1632 };
const stride = (crop.right - crop.left) * 3;
const firstRow = 229;
const rowHeight = 128;
const folder = join(import.meta.dir, "paper-pro/pen-ids");
const paint = compiledInk(
  new WebAssembly.Module(readFileSync(join(import.meta.dir, "../../../../packages/rm-ink/native/ink.wasm"))),
);
const digest = (bytes: Uint8Array | Uint8ClampedArray) => createHash("sha256").update(bytes).digest("hex");
const supported = Array.from({ length: Pen.UNDEFINED }, (_, id) => id as Pen).filter((tool) =>
  Array.from({ length: PenColor.LAST_COLOR }, (_, color) => color).some((color) =>
    supportsPaperProInk(tool, color, 0x80808080),
  ),
);

function rgb(frame: Uint8ClampedArray) {
  expect(frame.length).toBe(camera.width * camera.height * 4);
  const area = new Uint8Array(stride * (crop.bottom - crop.top));
  let i = 0;
  for (let y = crop.top; y < crop.bottom; y++) {
    for (let x = crop.left; x < crop.right; x++) {
      const p = 4 * (y * camera.width + x);
      area[i++] = frame[p]!;
      area[i++] = frame[p + 1]!;
      area[i++] = frame[p + 2]!;
    }
  }
  return area;
}

// Registration bars sit above and below ten separate handwriting rows.
function band({ line }: NativeStroke) {
  return Math.floor((line.points[0]!.y - firstRow) / rowHeight);
}

test("every supported pen has a tablet row or a separate native tile check", () => {
  // These IDs have native tile controls below, separate from the six live sheets.
  const tiles = [Pen.HIGHLIGHTER_1, Pen.SOLID_PEN, Pen.RESERVED_PEN];
  const pens = supported.filter((id) => !tiles.includes(id));
  for (const id of tiles) expect(supported).toContain(id);
  expect(pens).toHaveLength(10);
  expect(pages.length).toBe(6);
  const distinguish = process.env.WEFT_INK_SWAP_PENS === "1";
  const changed = new Set<string>();
  for (const { page, rm, rgb: expected } of pages) {
    const input = readFileSync(join(folder, page + ".rm"));
    expect(digest(input)).toBe(rm);
    const doc = RmDocument.parse(input);
    expect(digest(doc.serialize())).toBe(rm);
    const strokes = strokesFor(doc);
    const rows = Array.from({ length: pens.length }, (_, n) => {
      const row = strokes.filter((s) => band(s) === n);
      const ids = new Set(row.map((s) => s.line.tool));
      expect(ids.size).toBe(1);
      return row[0]!.line.tool;
    });
    expect([...rows].sort((a, b) => a - b)).toEqual(pens);
    const reference = rgb(rasterizePaperProInk(strokes, camera));
    expect(digest(reference)).toBe(expected);
    const worker = paint(strokes, camera);
    if (!worker) throw Error("Worker declined pen sheet " + page);
    expect(digest(rgb(worker))).toBe(expected);

    if (!distinguish) continue;
    for (const tool of pens) {
      const swapped = strokes.map((s) =>
        rows[band(s)] === undefined ? s : { ...s, line: { ...s.line, tool } },
      );
      const other = rgb(rasterizePaperProInk(swapped, camera));
      for (const [row, original] of rows.entries()) {
        const start = (firstRow + row * rowHeight - crop.top) * stride;
        const end = start + rowHeight * stride;
        const different = other.subarray(start, end).some((v, i) => v !== reference[start + i]);
        // Changing the neighbouring rows must leave the control row intact.
        if (original === tool) expect(different).toBe(false);
        else if (different) changed.add(original + "/" + tool);
      }
    }
  }
  if (distinguish) {
    const identical = pens.flatMap((a) => pens.filter((b) => a !== b && !changed.has(a + "/" + b)).map((b) => [a, b]));
    expect(identical).toEqual([[Pen.FINELINER_1, Pen.FINELINER_2], [Pen.FINELINER_2, Pen.FINELINER_1]]);
  }
}, 60_000);

// SHA-256 of opaque 810 × 1080 RGBA tiles from the Paper Pro 3.29.1.0
// drawing routine. These are isolated native renders, not display captures.
const caps = [
  {
    name: "widen", color: PenColor.YELLOW, scale: 1,
    points: [[50, 50, 40], [70, 50, 80]],
    square: "34e100a0a497c601dc32fa2c72db7ce4631e8071be5ff2890526aab3cddd0347",
    flat: "31ae474c6dbb1f87f68db721bd1ef244f12fbea606c937871dd94de39d6ebebb",
  },
  {
    name: "still-end", color: PenColor.YELLOW, scale: 1,
    points: [[50, 50, 40], [70, 50, 80], [70, 50, 40]],
    square: "227fa1c27a787f5427d17a846e742056d07c3dad2a9075afe59fedad38a15735",
    flat: "31ae474c6dbb1f87f68db721bd1ef244f12fbea606c937871dd94de39d6ebebb",
  },
  {
    name: "closed", color: PenColor.YELLOW, scale: 1,
    points: [[30, 30, 32], [80, 60, 61], [56, 85, 128], [30, 30, 24]],
    square: "f3105552ed211a19035986467dc141aed0139f7932c4fa9dafe6f3226c10f579",
    flat: "c77c88128ad4979bc7c3a079c3af3f476c62837f7fff8823235633c7b7a4a8aa",
  },
  {
    name: "subpixel", color: PenColor.YELLOW, scale: 1,
    points: [[38.5, 37.125, 40], [38.53125, 37.25, 36]],
    square: "9f09e4e08fee293afaf7f15e75aca0ecbc98b6873eac19b35bd96a18cf4a0460",
    flat: "e93c150c37da2c2cd10a479aaa168da8b0e1b2ba49ae9025e7dadc452a93679c",
  },
  {
    name: "black-default", color: PenColor.BLACK, scale: 1,
    points: [[59, 36, 44], [49, 85, 44]],
    square: "687afea38e7122d1c487869180b0918b2079f57475709e94a67878124590ad72",
    flat: "7bb1aae1af73b61b64c00a65fc6f374789a4fb50e627fd59a3a82d4a548fd38a",
  },
  {
    name: "zoom-5-2", color: PenColor.PINK, scale: 1.125,
    points: [[51.0625, 44.171875, 9], [51.125, 44.21875, 41], [51.4375, 45.75, 11]],
    square: "60922b631494d065c59ed589d98554692dca98b65449cef1df8db83329391c6c",
    flat: "60922b631494d065c59ed589d98554692dca98b65449cef1df8db83329391c6c",
  },
] as const;

for (const { name, color, scale, points, square, flat } of caps) {
  test("saved highlighter caps match the native tile, " + name, () => {
    const view = { width: 810, height: 1080, x: 0, y: 0, scale };
    for (const [tool, expected] of [[Pen.HIGHLIGHTER_1, square], [Pen.HIGHLIGHTER_2, flat]] as const) {
      const authorUuid = "3613d8fe-efa4-4d6d-9169-3ab7426b0ee2";
      const doc = RmDocument.empty(authorUuid);
      doc.appendLines([{
        kind: "line", tool, color, startingLength: 0, thicknessScale: 1, timestamp: END_MARKER, moveId: null,
        points: points.map(([x, y, width]) => ({ x, y, width, pressure: 153, direction: 12, speed: 19 })),
      }], { authorUuid });
      const strokes = strokesFor(RmDocument.parse(doc.serialize()));
      expect(strokes).toHaveLength(1);
      expect(strokes[0]!.line.tool).toBe(tool);
      expect(strokes.every(canRetainStroke)).toBe(tool === Pen.HIGHLIGHTER_2);
      expect(digest(rasterizePaperProInk(strokes, view))).toBe(expected);
      const worker = paint(strokes, view);
      if (!worker) throw Error("Ink worker declined the highlighter");
      expect(digest(worker)).toBe(expected);
    }
  });
}

// One digest per saved ID. In palette order, hash the 17 binary SHA-256
// digests of opaque RGBA tiles from the 3.29.1.0 drawing routines. Slot 9
// uses a partial alpha. Every trial starts again on white paper.
const paletteTiles = [
  [4, "208611c9b96a67d4797ef4068684781a4e96269f113650472707badc274eac7a"],
  [5, "cd8c43eb999f2bdadd4886a92d6d53f060f17a3d36fcdea3d0ee032a4af2312d"],
  [12, "d8d061a816cb8485e6ef088dcf281df1dcc26126ac295fd39485926533ad5e2e"],
  [13, "84da0a022d245c73af9173d16169a8db0a699c10bf93ed983e9cda85ee4641af"],
  [14, "84da0a022d245c73af9173d16169a8db0a699c10bf93ed983e9cda85ee4641af"],
  [15, "b0cf455ff7ac0b0df7017670cd9b3a57dd0a00f6b5f03d8d526a5b9bc4197b02"],
  [16, "4ce79937b0f02189acacc235201644abd5c27a20dc6ff11d81ddb80e5560b7db"],
  [17, "208611c9b96a67d4797ef4068684781a4e96269f113650472707badc274eac7a"],
  [18, "ac4f7676ff83646c23283e374d1002184d92e581fdaad1f4bdb09a89de2697c4"],
  [19, "208611c9b96a67d4797ef4068684781a4e96269f113650472707badc274eac7a"],
  [20, "208611c9b96a67d4797ef4068684781a4e96269f113650472707badc274eac7a"],
  [21, "208611c9b96a67d4797ef4068684781a4e96269f113650472707badc274eac7a"],
  [23, "f94c4baa055f226bf5862fc24189ea521be5af7013dce51533be023bcfd913de"],
] as const;

test("saved palette slots survive a file round trip and select the native brush", () => {
  expect(supported).toEqual(paletteTiles.map(([tool]) => tool));
  const view = { width: 97, height: 81, x: 0, y: 0, scale: 1, shaderGrid: { x: 0, y: 0, width: 97, height: 81 } };
  const points = [
    { x: 16.625, y: 38, speed: 8, direction: 153, width: 43, pressure: 127 },
    { x: 39.125, y: 39, speed: 39, direction: 185, width: 70, pressure: 254 },
    { x: 51.5, y: 41.5, speed: 60, direction: 217, width: 99, pressure: 8 },
    { x: 64, y: 44, speed: 360, direction: 249, width: 38, pressure: 128 },
    { x: 84.5, y: 44.25, speed: 7, direction: 25, width: 39, pressure: 255 },
  ];
  const authorUuid = "3613d8fe-efa4-4d6d-9169-3ab7426b0ee2";
  for (const [tool, expected] of paletteTiles) {
    const hashes = createHash("sha256");
    for (let color = 0; color < PenColor.LAST_COLOR; color++) {
      const doc = RmDocument.empty(authorUuid);
      doc.appendLine({
        kind: "line", tool, color, startingLength: 72.5, thicknessScale: 2, timestamp: END_MARKER, moveId: null, points,
      }, { authorUuid });
      if (color === PenColor.HIGHLIGHT) {
        const block = doc.blocks.find(b => b.type === "sceneLineItem")!;
        const data = new DataStream();
        data.writeTag(8, TagType.Byte4);
        data.writeUint32(0x8a9476c3);
        block.extraValueData = data.getBytes();
      }
      const strokes = strokesFor(RmDocument.parse(doc.serialize()));
      expect(strokes).toHaveLength(1);
      const saved = strokes[0]!;
      expect([saved.line.tool, saved.line.color]).toEqual([tool, color]);
      expect(supportsPaperProInk(tool, color, saved.argb)).toBe(true);
      const reference = digest(rasterizePaperProInk(strokes, view));
      const worker = paint(strokes, view);
      if (!worker) throw Error(`Worker declined pen ${tool} and palette slot ${color}`);
      expect(digest(worker)).toBe(reference);
      hashes.update(Buffer.from(reference, "hex"));
    }
    expect(hashes.digest("hex")).toBe(expected);
  }
}, 15_000);

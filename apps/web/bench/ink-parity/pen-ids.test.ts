import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { END_MARKER, Pen, PenColor, RmDocument } from "@weft/rm-format";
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
  // ID 5 is the older square-cap highlighter. The six live sheets predate
  // its discovery, so the independent tile checks below cover it separately.
  const pens = supported.filter((id) => id !== Pen.HIGHLIGHTER_1);
  expect(supported).toContain(Pen.HIGHLIGHTER_1);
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

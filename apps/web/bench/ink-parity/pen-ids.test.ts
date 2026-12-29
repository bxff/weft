import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Pen, PenColor, RmDocument } from "@weft/rm-format";
import { rasterizePaperProInk, supportsPaperProInk, type NativeStroke } from "@weft/rm-ink/paper-pro";
import { compiledInk } from "@weft/rm-ink/paper-pro/compiled";
import pages from "./paper-pro/pen-ids/manifest.json";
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
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const pens = Array.from({ length: Pen.UNDEFINED }, (_, id) => id as Pen).filter((tool) =>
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

test("every saved pen the renderer accepts has an independent tablet row", () => {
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

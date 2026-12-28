import { expect, test } from "bun:test";
import { END_MARKER, PaperProPen, Pen, PenColor } from "@weft/rm-format";
import {
  paperProTileBounds,
  rasterizePaperProInk,
  strokeCos,
  strokeSin,
  type NativeCamera,
  type NativeStroke,
} from "../src/paper-pro";
import { compiledInk } from "../src/paper-pro/compiled-ink";

// The page's landscape seams fall at (32, 48) in this portrait-shaped crop.
const crop = { width: 64, height: 96, x: 32 - 1080, y: 48 - 810, scale: 1 };
const landscape = { ...crop, landscape: true };

function stroke(tool: Pen, points: [number, number][], width: number): NativeStroke {
  return {
    line: {
      kind: "line",
      tool,
      color: PenColor.BLUE,
      thicknessScale: 1,
      startingLength: 0,
      moveId: null,
      timestamp: END_MARKER,
      points: points.map(([x, y], i) => ({
        x, y, width, speed: 96, pressure: 80 + i * 12, direction: 20,
      })),
    },
  };
}

test("the compiled worker keeps landscape tile coordinates across both seams and row strips", async () => {
  const bytes = await Bun.file(new URL("../native/ink.wasm", import.meta.url)).arrayBuffer();
  const paint = compiledInk(new WebAssembly.Module(bytes));
  for (const pen of [PaperProPen.PENCIL_2, Pen.MARKER_2, Pen.PAINTBRUSH_2, Pen.FINELINER_2, PaperProPen.BALLPOINT_2]) {
    const strokes = [stroke(pen, [[1059.5, 795], [1073, 819], [1086, 803], [1103, 824.5]], 72)];
    const pixels = (view: NativeCamera): Uint8ClampedArray => {
      const data = paint(strokes, view);
      if (!data) throw Error("Expected a compiled worker frame");
      return data;
    };
    const expected = rasterizePaperProInk(strokes, landscape);
    expect(expected.some(v => v !== 255)).toBe(true);
    expect(pixels(landscape)).toEqual(expected);
    for (const top of [0, 48]) {
      const band = { ...landscape, height: 48, y: crop.y - top };
      const stride = crop.width * 4;
      expect(pixels(band)).toEqual(expected.subarray(top * stride, (top + band.height) * stride));
    }
    // Reusing the same module for a subsequent portrait page resets its grid.
    const portrait = rasterizePaperProInk(strokes, crop);
    expect(pixels(crop)).toEqual(portrait);
    expect(pixels({ ...crop, landscape: false })).toEqual(portrait);
    if (pen === Pen.MARKER_2) expect(expected).not.toEqual(portrait);
  }
});

test.each([
  [Pen.SHADER, 6],
  [Pen.HIGHLIGHTER_2, 5],
  [Pen.MARKER_2, 1],
  [PaperProPen.PENCIL_2, 0],
] as const)("row commands for tool %i clip wide ink at the landscape tile boundary", async (tool, brush) => {
  const bytes = await Bun.file(new URL("../../../apps/web/src/lib/tldraw/retained-ops.wasm", import.meta.url)).arrayBuffer();
  const wasm = new WebAssembly.Instance(new WebAssembly.Module(bytes), {
    env: { atan2: Math.atan2, cos: strokeCos, sin: strokeSin },
  }).exports as {
    memory: WebAssembly.Memory;
    heap(): number;
    event_frame(...args: number[]): number;
  };
  // The nominal stroke selects just the upper-left tile. The encoded
  // radius extends past both seams and must be clipped at its boundaries.
  const { line } = stroke(tool, [[1040, 789], [1058, 776], [1060, 790], [1038, 790]], 192);
  const bounds = paperProTileBounds(line);
  const header = Math.ceil(wasm.heap() / 16) * 16;
  const points = header + 64;
  const heads = points + 48 * line.points.length;
  const bins = 2 * crop.height; // two 32-pixel bins per row
  const tails = heads + 4 * bins;
  const pool = tails + 4 * bins;
  wasm.memory.grow(3);
  const { buffer } = wasm.memory;
  const capacity = Math.floor((buffer.byteLength - pool) / 16) - 1;
  new Float64Array(buffer, header, 6).set([bounds.left, bounds.top, bounds.right, bounds.bottom, 0, 192]);
  new Uint32Array(buffer, header + 48, 4).set([points, line.points.length, brush, 1]);
  for (const [i, p] of line.points.entries()) {
    new Float64Array(buffer, points + 48 * i, 6).set([p.x, p.y, p.speed, p.direction, p.width, p.pressure]);
  }
  const active = (flag: number) => {
    const used = wasm.event_frame(header, 1, crop.width, crop.height, crop.x, crop.y, 1, heads, tails, pool, capacity, flag);
    expect(used).toBeGreaterThan(0);
    expect(used).toBeLessThanOrEqual(capacity);
    const rows = new Uint32Array(buffer, heads, bins);
    const seam = 2 * 48;
    return [
      rows.some((n, i) => n && i % 2 === 0 && i < seam),
      rows.some((n, i) => n && i % 2 === 1),
      rows.some((n, i) => n && i >= seam),
    ];
  };
  expect(active(1)).toEqual([true, false, false]);
  expect(active(0)).toEqual([true, true, true]);
});

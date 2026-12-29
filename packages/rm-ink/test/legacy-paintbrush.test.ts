import { expect, test } from "bun:test";
import { paintReferenceStroke, rasterizePaperProInk } from "../src/paper-pro/rasterize";
import { compiledInk } from "../src/paper-pro/compiled-ink";
import { END_MARKER, Pen, PenColor, type Line } from "@weft/rm-format";
import {
  legacyPaintbrushSpans,
  supportsLegacyPaintbrush,
} from "../src/paper-pro/legacy-paintbrush";

const camera = { width: 16, height: 12, x: 0, y: 0, scale: 1 };
function stroke(speed = 80, direction = 0): Line {
  return {
    kind: "line",
    tool: Pen.PAINTBRUSH_1,
    color: PenColor.BLACK,
    thicknessScale: 1,
    startingLength: 0,
    timestamp: END_MARKER,
    moveId: null,
    points: (
      [
        [8, 1, 800],
        [4, 5, 12],
        [12, 5, 19],
      ] as const
    ).map(([x, y, width], i) => ({
      x,
      y,
      width,
      pressure: 150,
      speed: i === 2 ? speed : 400,
      direction,
    })),
  };
}

// Four generated stripe patterns with different phases. These expected
// marks come from drawing the same synthetic bitmaps on Qt 6.10.3.
const stripes = Uint8Array.from({ length: 4 * 4096 }, (_, i) =>
  ((i & 63) + 3 * ((i >> 6) & 63) + (i >> 12)) % 7 < 3 ? 0 : 255,
);

function rows(
  line: Line & { grainOrigin?: { dx: number; dy: number } },
  masks?: Uint8Array,
  view = camera,
  alpha = 255,
) {
  const pixels = Array.from({ length: view.height }, () =>
    Array(view.width).fill("."),
  );
  for (const [y, x, c] of legacyPaintbrushSpans(line, view, masks)) {
    expect(y).toBeGreaterThanOrEqual(0);
    expect(y).toBeLessThan(view.height);
    expect(x).toBeGreaterThanOrEqual(0);
    expect(x + c.length).toBeLessThanOrEqual(view.width);
    c.forEach((a, i) => {
      if (!a) return;
      expect(a).toBe(alpha);
      pixels[y]![x + i] = "#";
    });
  }
  return pixels.map((row) => row.join(""));
}

test("Paintbrush 1 starts at the third sample and takes its integer width", () => {
  const line = stroke();
  const short = { ...line, points: line.points.slice(0, 2) };
  expect(supportsLegacyPaintbrush(short)).toBe(true);
  expect(legacyPaintbrushSpans(short, camera)).toEqual([]);
  const ink = rows(line);
  expect(ink.filter((row) => row.includes("#"))).toEqual([
    "...##########...",
    "..############..",
    "..############..",
    "...##########...",
  ]);
  expect(ink[3]).toBe("...##########...");
  expect(rows({ ...line, color: PenColor.WHITE })).toEqual(ink);
});

test("saved gray Paintbrush 1 uses the solid nib and keeps its own tile margin", async () => {
  const bytes = await Bun.file(new URL("../native/ink.wasm", import.meta.url)).arrayBuffer();
  const paint = compiledInk(new WebAssembly.Module(bytes));
  // Independent 16 x 12 crops of a saved two-point stroke. The second
  // centerline is outside the narrower Fineliner margin but still paints.
  for (const [x, width, expected] of [
    [4, 16, "2801df8a021950bfabce0a2399829976640829e1a2578295192e386e2f70715f"],
    [-8, 96, "020c3b937edb52b39be5e259cda937dbbd095f0c74d15351cd2f9fbf60b6e96a"],
  ] as const) {
    const line: Line = {
      ...stroke(),
      color: PenColor.GRAY,
      points: [2, 10].map(y => ({ x, y, width, speed: 400, pressure: 150, direction: 0 })),
    };
    const strokes = [{ line }];
    expect(supportsLegacyPaintbrush(line)).toBe(true);
    expect(Bun.SHA256.hash(rasterizePaperProInk(strokes, camera), "hex")).toBe(expected);
    expect(Bun.SHA256.hash(paint(strokes, camera)!, "hex")).toBe(expected);
    const data = new Uint8ClampedArray(camera.width * camera.height * 4).fill(255);
    const alpha = new Uint8Array(camera.width * camera.height).fill(165);
    paintReferenceStroke({ line }, camera, data, alpha);
    const index = 4 * camera.width + Math.max(0, x);
    expect(Array.from(data.subarray(4 * index, 4 * index + 3))).toEqual([144, 144, 144]);
    expect(alpha[index]).toBe(255);
  }
});

test("a fast final sample needs a complete brush set, except for gray or white", () => {
  const line = stroke(81);
  expect(supportsLegacyPaintbrush(line)).toBe(false);
  expect(supportsLegacyPaintbrush(line, stripes.subarray(1))).toBe(false);
  expect(() => legacyPaintbrushSpans(line, camera)).toThrow();
  expect(supportsLegacyPaintbrush(line, stripes)).toBe(true);
  // The saved selector handles gray before the QPen path.
  expect(
    legacyPaintbrushSpans({ ...line, color: PenColor.GRAY }, camera),
  ).toEqual([]);
  expect(rows({ ...line, color: PenColor.WHITE })).toEqual(rows(stroke()));
  for (const bad of [
    { speed: -1 },
    { direction: 256 },
    { width: 65536 },
    { x: Infinity },
  ]) {
    expect(
      supportsLegacyPaintbrush(
        { ...line, points: [{ ...line.points[0]!, ...bad }] },
        stripes,
      ),
    ).toBe(false);
  }
});

test("bitmap rotation turns the mask, not the round caps", () => {
  expect(rows(stroke(81), stripes).slice(3, 7)).toEqual([
    "....###....##...",
    "..##....###.....",
    ".....###....##..",
    "...##....###....",
  ]);
  const line = stroke(81, 64);
  const ink = rows(line, stripes);
  expect(ink.slice(3, 7)).toEqual([
    "...#..#.#.#.....",
    "....#.#.#..#.#..",
    "..#.#.#..#.#.#..",
    "....#..#.#.#....",
  ]);
  const dx = 13.25,
    dy = -26.125;
  const placed = {
    ...line,
    grainOrigin: { dx, dy },
    points: line.points.map((p) => ({ ...p, x: p.x + dx, y: p.y + dy })),
  };
  expect(rows(placed, stripes, { ...camera, x: -dx, y: -dy })).toEqual(ink);
});

test("subpixel paint uses the narrow line path and keeps partial coverage", () => {
  const view = { ...camera, scale: 0.25 };
  function small(speed: number) {
    const line = stroke(speed, 47);
    line.points[1] = { ...line.points[1]!, x: 16, y: 20 };
    line.points[2] = { ...line.points[2]!, x: 48, y: 20, width: 8 };
    return line;
  }
  expect(rows(small(80), undefined, view, 127)[5]).toBe("....#########...");
  expect(rows(small(81), stripes, view, 126)[5]).toBe("....#..#..#.....");
});

test("an exact tile pan preserves subpixel cancellation at one fifth zoom", () => {
  const line = stroke();
  line.points[1] = { ...line.points[1]!, x: -4025, y: -5385 };
  line.points[2] = { ...line.points[2]!, x: -3995, y: -5385, width: 8 };
  const ink = rows(
    line,
    undefined,
    { ...camera, x: 810, y: 1080, scale: 0.2 },
    101,
  );
  expect(ink[2]).toBe("....#######.....");
  expect(ink.filter((row) => row.includes("#"))).toHaveLength(1);
});

test("a rotated brush on a long page keeps its phase at ten tiles", () => {
  const line = stroke(81, 201);
  line.points = line.points.map((p) => ({ ...p, y: p.y + 10800 }));
  expect(rows(line, stripes, { ...camera, y: -10800 }).slice(3, 7)).toEqual([
    ".......#.#.#....",
    "..#.#.#.#..#.#..",
    "..#.#.#....#.#..",
    ".......#.#.#....",
  ]);
});

test("narrow brush overlaps round both RGB and the retained alpha plane", () => {
  const view = { ...camera, scale: 0.25 };
  const data = new Uint8ClampedArray(view.width * view.height * 4);
  const alpha = new Uint8Array(view.width * view.height).fill(165);
  for (let i = 0; i < data.length; i += 4) data.set([35, 119, 147, 255], i);
  const line = stroke();
  line.points[1] = { ...line.points[1]!, x: 16, y: 20 };
  line.points[2] = { ...line.points[2]!, x: 48, y: 20, width: 8 };
  const index = 5 * view.width + 4;
  function overlap(color: PenColor) {
    paintReferenceStroke({ line: { ...line, color } }, view, data, alpha);
    return [...data.subarray(index * 4, index * 4 + 4), alpha[index]];
  }
  // Display alpha stays opaque. A half-pixel stroke covers 127/255.
  expect(overlap(PenColor.BLACK)).toEqual([18, 60, 74, 255, 210]);
  expect(overlap(PenColor.WHITE)).toEqual([136, 157, 164, 255, 232]);
  expect(overlap(PenColor.BLACK)).toEqual([68, 79, 82, 255, 243]);
});

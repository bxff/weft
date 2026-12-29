import { expect, spyOn, test } from "bun:test";
import { edgeX } from "../src/paper-pro/stroke-scanline";
import { DataStream, END_MARKER, PaperProPen, Pen, PenColor, TagType } from "@weft/rm-format";
import { placeNativeLine, progressivePaperProInk, rasterizePaperProInk, readViewerInkArgb, supportsPaperProInk, type NativeStroke } from "../src/paper-pro";

const camera = { width: 160, height: 128, x: 80, y: 10, scale: 1 };

function stroke(
  tool: Pen,
  color = PenColor.BLUE,
  cross = false,
  argb?: number,
): NativeStroke {
  return {
    ...(argb !== undefined ? { argb } : {}),
    line: {
      kind: "line",
      tool,
      color,
      thicknessScale: 1,
      startingLength: 0,
      moveId: null,
      timestamp: END_MARKER,
      points: Array.from({ length: 39 }, (_, i) => ({
        x: -31 + i * 1.6,
        y: cross ? 52 - i * 0.72 : 21 + i * 0.49 + Math.sin(i / 3) * 2,
        width: Math.round(28 + i * 0.8),
        pressure: 25 + Math.round((i * 220) / 38),
        speed: 9 + i * 3,
        direction: 20 + i,
      })),
    },
  };
}

test("a folded cap on a tile boundary keeps its edge coverage", async () => {
  const { compiledInk } = await import("../src/paper-pro/compiled-ink");
  const paint = compiledInk(new WebAssembly.Module(await Bun.file(new URL("../native/ink.wasm", import.meta.url)).arrayBuffer()));
  // Two-point reductions of Paper Pro framebuffer captures. An equal slope and
  // two vertices on the same scanline exercise different tie breaks.
  const rows = [
    [Pen.FINELINER_1, 426, 0.25, 426.75, 0, 32.249847412109375, 426.84814453125, 36, 139],
    [Pen.CALLIGRAPHY, 630, -31.5, 632.125, 36, 0.5, 630.625, 1, 32],
    [Pen.FINELINER_1, 846, -16.5, 846, 36, 0.5, 846.25, 0, 147],
    [Pen.FINELINER_2, 1170, 0.5, 1170.75, 4, -31.5, 1171, 12, 1],
  ] as const;
  for (const [tool, row, x1, y1, w1, x2, y2, w2, shade] of rows) {
    const { line } = stroke(tool, PenColor.RED);
    const point = (x: number, y: number, width: number) =>
      ({ x, y, width, pressure: 220, direction: 0, speed: 8 });
    line.points = [point(x1, y1, w1), point(x2, y2, w2)];
    const view = { width: 80, height: 24, x: 40, y: 12 - row, scale: 1, landscape: true };
    const image = rasterizePaperProInk([{ line }], view);
    const pixel = 4 * (12 * view.width + 40);
    expect([...image.slice(pixel, pixel + 4)]).toEqual([255, shade, shade, 255]);
    expect(paint([{ line }], view)).toEqual(image);
  }
});

test("the float immediately below half a pixel still covers the first scanline", () => {
  const view = { x: 0, y: 0, width: 64, height: 32, scale: 1 };
  for (const tool of [Pen.PENCIL_2, Pen.HIGHLIGHTER_2]) {
    const pencil = tool === Pen.PENCIL_2;
    const { line } = stroke(tool, pencil ? PenColor.BLACK : PenColor.YELLOW);
    const point = (y: number) => ({ x: 32, y, width: 64, pressure: 255, speed: 40, direction: 0 });
    for (const y of [0.5 - 2 ** -24, 0.5 - 2 ** -25, 0.5]) {
      line.points = [point(y), point(12)];
      const pixels = rasterizePaperProInk([{ line }], view);
      const row = Array.from({ length: view.width }, (_, x) => pixels[x * 4 + 2]);
      const ink = row.flatMap((blue, x) => blue === 255 ? [] : [x]);
      if (y < 0.5) {
        expect(ink).toEqual(Array.from({ length: pencil ? 13 : 16 }, (_, i) => i + (pencil ? 25 : 24)));
      } else if (!pencil) expect(ink).toEqual([]);
    }
  }
});

test("a stationary marker or brush keeps the last nib setting before the first edge", async () => {
  const { compiledInk } = await import("../src/paper-pro/compiled-ink");
  const paint = compiledInk(new WebAssembly.Module(await Bun.file(new URL("../native/ink.wasm", import.meta.url)).arrayBuffer()));
  for (const tool of [Pen.MARKER_2, Pen.PAINTBRUSH_2]) {
    const { line } = stroke(tool);
    const [start, ...tail] = line.points;
    const first = { ...start!, width: 104, pressure: 255, speed: 6 };
    const parked = { ...first, width: 4, pressure: 1, speed: 200 };
    const actual = [{ line: { ...line, startingLength: 9.375, points: [parked, parked, first, ...tail] } }];
    const moving = [{ line: { ...line, startingLength: 9.375, points: [first, ...tail] } }];
    for (const landscape of [false, true]) {
      const view = { ...camera, landscape };
      const expected = rasterizePaperProInk(moving, view);
      expect(rasterizePaperProInk(actual, view)).toEqual(expected);
      expect(paint(actual, view)).toEqual(expected);
    }
  }
});

test("grain selects the last stationary nib before tile rounding hides the first move", async () => {
  const { compiledInk } = await import("../src/paper-pro/compiled-ink");
  const paint = compiledInk(new WebAssembly.Module(await Bun.file(new URL("../native/ink.wasm", import.meta.url)).arrayBuffer()));
  const view = { width: 200, height: 64, x: 0, y: 0, scale: 1.25 };
  for (const tool of [Pen.MARKER_2, Pen.PAINTBRUSH_2]) {
    const { line } = stroke(tool, PenColor.BLACK);
    const first = { x: 103 + 2 ** -17, y: 18, width: 64, pressure: 159, speed: 0, direction: 0 };
    const thin = { ...first, width: 2, pressure: 254, speed: 16 };
    const moved = { ...thin, x: 103 + 2 ** -16 };
    const end = { ...first, x: 133, y: 25.25, width: 24, pressure: 220, speed: 200 };
    expect(Math.fround(first.x * view.scale)).toBe(Math.fround(moved.x * view.scale));
    const draw = (...points: typeof line.points) => [{ line: { ...line, points } }];
    const expected = rasterizePaperProInk(draw(first, end), view);
    expect(expected).not.toEqual(rasterizePaperProInk(draw(thin, end), view));
    for (const strokes of [draw(first, moved, end), draw(thin, first, moved, moved, end)]) {
      expect(rasterizePaperProInk(strokes, view)).toEqual(expected);
      expect(paint(strokes, view)).toEqual(expected);
    }
  }
});

test("pencil grain follows the text anchor without changing the stored points", () => {
  const { line } = stroke(PaperProPen.PENCIL_2);
  const original = structuredClone(line);
  const placed = placeNativeLine(line, -464, 684.875);
  expect(placed.grainOrigin).toEqual({ dx: -464, dy: 684.875 });
  const view = { ...camera, x: camera.x + 464, y: camera.y - 685 };
  const pageOnly = { ...line, points: placed.points };
  expect(digest([{ line: placed }], view)).not.toBe(digest([{ line: pageOnly }], view));
  expect(line).toEqual(original);
});

test("compiled pencils keep fractional grain anchors across tiles and worker bands", async () => {
  const { compiledInk } = await import("../src/paper-pro/compiled-ink");
  const paint = compiledInk(new WebAssembly.Module(await Bun.file(new URL("../native/ink.wasm", import.meta.url)).arrayBuffer()));
  const fallback = spyOn(await import("../src/paper-pro/rasterize"), "paintReferenceStroke");
  try {
    for (const scale of [0.75, 45 / 52, 1, 2, 5, 8]) {
      const view = { ...camera, x: 80 - 810, y: 64 - 1080, scale, rasterScale: scale };
      // The geometry straddles both seams. A move need not move the text anchor.
      const strokes = [PaperProPen.PENCIL_2, PaperProPen.MECHANICAL_PENCIL_2].map((tool, i) => {
        const { line } = stroke(tool, i ? PenColor.RED : PenColor.BLUE, !!i);
        const anchor = i ? { dx: 324.375, dy: -147.625 } : { dx: -464, dy: 684.875 };
        return { line: placeNativeLine(line, 810 / scale, 1080 / scale - 34, anchor) };
      });
      const expected = rasterizePaperProInk(strokes, view);
      expect(expected.some(byte => byte !== 255)).toBe(true);
      expect(paint(strokes, view)).toEqual(expected);
      for (const [start, end] of [[0, 61], [61, view.height]] as const) {
        const band = { ...view, y: view.y - start, height: end - start };
        expect(paint(strokes, band)).toEqual(expected.subarray(start * view.width * 4, end * view.width * 4));
      }
      const rgb = new Uint32Array(expected.buffer);
      for (let i = 0; i < rgb.length; i++) if (rgb[i] === 0xffffffff) rgb[i] = 0;
      expect(paint(strokes, view, {})).toEqual(expected);
    }
    expect(fallback).not.toHaveBeenCalled();
    const far = stroke(PaperProPen.PENCIL_2);
    far.line.grainOrigin = { dx: 2 ** 32, dy: 0 };
    expect(paint([far], camera)).toEqual(rasterizePaperProInk([far], camera));
    expect(fallback).toHaveBeenCalledTimes(1);
  } finally {
    fallback.mockRestore();
  }
});

const pens = [
  [
    "Mechanical Pencil",
    PaperProPen.MECHANICAL_PENCIL_2,
    "b2ab9d5a988d180f723848e5fef64cf1da9cbdc960bfe1dbbbd455c8d9f24271",
  ],
  [
    "Pencil",
    PaperProPen.PENCIL_2,
    "b2ab9d5a988d180f723848e5fef64cf1da9cbdc960bfe1dbbbd455c8d9f24271",
  ],
  [
    "Ballpoint",
    PaperProPen.BALLPOINT_2,
    "41793992b2caa7ee5ab9b933b839230e69acebb29e8d86ee072c884b3a9ad1ae",
  ],
  [
    "Shader",
    Pen.SHADER,
    "1d7dde8cea75d119df33e0ca6c9e255e3af014d0e314e7b703572285404529af",
  ],
  [
    "Marker",
    Pen.MARKER_2,
    "3cb24a801d21252acc48bb124ac4241173afddb099d95c90f97aae31e649346f",
  ],
  [
    "Highlighter",
    Pen.HIGHLIGHTER_2,
    "3315c6d6afc012b8f1a4cff767dde8671c68eb73adcce4818d75aa5b270e32eb",
  ],
  [
    "Paintbrush",
    Pen.PAINTBRUSH_2,
    "1992d19530453c465c19bc5c1467a5b8b38875bc6f90df926756fb96dd8c6fbf",
  ],
  [
    "Calligraphy",
    Pen.CALLIGRAPHY,
    "683873f9385a9d05f0e1d0ae4a29e601d752de81b1559ff31655c13b0569e537",
  ],
  [
    "Legacy Fineliner",
    Pen.FINELINER_1,
    "683873f9385a9d05f0e1d0ae4a29e601d752de81b1559ff31655c13b0569e537",
  ],
  [
    "Fineliner",
    Pen.FINELINER_2,
    "683873f9385a9d05f0e1d0ae4a29e601d752de81b1559ff31655c13b0569e537",
  ],
] as const;

test("Paper Pro eligibility rejects unknown colours and pens that need sample inspection", () => {
  for (const [, tool] of pens) expect(supportsPaperProInk(tool, PenColor.BLUE)).toBe(true);
  for (const tool of [Pen.PENCIL_1, Pen.MARKER_1]) {
    expect(supportsPaperProInk(tool, PenColor.BLUE)).toBe(false);
  }
  expect(supportsPaperProInk(Pen.MARKER_2, PenColor.LAST_COLOR)).toBe(false);
});

test("an absent custom stroke colour and explicit zero have the same effect on later ink", () => {
  const overlay = stroke(Pen.HIGHLIGHTER_2, PenColor.PINK, true);
  for (const [, tool] of pens) {
    expect(supportsPaperProInk(tool, PenColor.HIGHLIGHT)).toBe(true);
    expect(digest([stroke(tool, PenColor.HIGHLIGHT), overlay])).toBe(
      digest([stroke(tool, PenColor.HIGHLIGHT, false, 0), overlay]),
    );
  }
});

test("optional Paper Pro color accepts complete ARGB and ignores truncated trailing data", () => {
  const data = new DataStream();
  data.writeTag(8, TagType.Byte4);
  data.writeUint32(0x81422304);
  const bytes = data.getBytes();
  for (let size = 0; size < bytes.length; size++) {
    expect(readViewerInkArgb(bytes.subarray(0, size))).toBeUndefined();
  }
  expect(readViewerInkArgb(bytes)).toBe(0x81422304);
});

function digest(strokes: readonly NativeStroke[], view = camera) {
  const pixels = rasterizePaperProInk(strokes, view);
  return new Bun.CryptoHasher("sha256").update(pixels).digest("hex");
}

for (const [name, tool, expected] of pens) {
  test(`Paper Pro ${name} synthetic pressure ramp`, () => {
    expect(digest([stroke(tool)])).toBe(expected);
  });
}

const marker = stroke(Pen.MARKER_2);
test("a closed highlighter uses the last nib width at the join", () => {
  // The same triangle on Paper Pro, first narrowing and then widening.
  // The opening edge stays put. Only the feather at the join changes.
  const triangle = (first: number, last: number) => {
    const { line } = stroke(Pen.HIGHLIGHTER_2, PenColor.YELLOW);
    const sample = (x: number, y: number, width: number) =>
      ({ x, y, width, pressure: 128, direction: 64, speed: 40 });
    line.points = [
      sample(-274, 500, first), sample(-244, 500, 32),
      sample(-274, 530, 32), sample(-274, 500, last),
    ];
    const view = { width: 64, height: 64, x: 290, y: -484, scale: 1, landscape: true };
    const pixels = rasterizePaperProInk([{ line }], view);
    return (x: number, y: number) => {
      const offset = ((y + 16) * view.width + x + 16) * 4;
      return Array.from(pixels.slice(offset, offset + 4));
    };
  };
  const narrowing = triangle(64, 8);
  expect([-5, -4, -3, -2].map((y) => narrowing(-1, y))).toEqual([
    [255, 251, 230, 255], [255, 247, 199, 255], [255, 243, 170, 255], [255, 239, 139, 255],
  ]);
  const widening = triangle(8, 64);
  for (const x of [-5, -4, -3, -2]) expect(widening(x, -1)).toEqual([255, 237, 117, 255]);
});

const highlighter = stroke(Pen.HIGHLIGHTER_2, PenColor.YELLOW, true);

test("Paper Pro Marker under Highlighter", () => {
  expect(digest([marker, highlighter])).toBe(
    "fbc7780058ad5a41b966232f66c4618cdd9954dadc0635e5ca730b1bb5e1d72a",
  );
});

test("Paper Pro Highlighter under Marker", () => {
  expect(digest([highlighter, marker])).toBe(
    "81302e0d9a042306bc23c5bab45b4045f19b434802cf913dd0fcedeb8907b1f7",
  );
});

test("Fineliner and Ballpoint close at the initial position with the last nib", async () => {
  const { compiledInk } = await import("../src/paper-pro/compiled-ink");
  const paint = compiledInk(new WebAssembly.Module(await Bun.file(new URL("../native/ink.wasm", import.meta.url)).arrayBuffer()));
  const view = { width: 80, height: 80, x: 0, y: 0, scale: 1 };
  const point = (x: number, y: number, width: number, pressure = 175) =>
    ({ x, y, width, speed: 40, direction: 158, pressure });
  for (const tool of [Pen.FINELINER_2, PaperProPen.BALLPOINT_2]) {
    const { line } = stroke(tool, PenColor.RED);
    for (const duplicate of [false, true]) {
      line.points = [
        point(32.125, 32.375, 4), ...(duplicate ? [point(32.125, 32.375, 32)] : []),
        point(32.125, 54.375, 4), point(32.375, 31.5, 1), point(32.125, 32.375, 64),
      ];
      const i = 4 * (34 * view.width + 39);
      const frame = rasterizePaperProInk([{ line }], view);
      expect([...frame.slice(i, i + 4)]).toEqual([255, 0, 0, 255]);
      expect(paint([{ line }], view)).toEqual(frame);
    }
  }
  // Even with constant pressure, the Ballpoint grain depends on path length.
  const { line } = stroke(PaperProPen.BALLPOINT_2, PenColor.BLACK);
  line.points = [[32, 32], [32, 56], [57, 63], [54, 15], [28, 16], [32, 32]]
    .map(([x, y]) => point(x, y, 32, 40));
  const frame = rasterizePaperProInk([{ line }], view);
  expect([34, 35].map(x => frame[4 * (31 * view.width + x)])).toEqual([248, 108]);
  expect(paint([{ line }], view)).toEqual(frame);
});

test("Shader pans keep subpixel geometry on an integer tile grid", () => {
  const { line } = stroke(Pen.SHADER, PenColor.BLACK);
  line.points = [8, 24].map(x => ({ x, y: 16, width: 32, speed: 10, pressure: 128, direction: 0 }));
  for (const landscape of [false, true]) {
    const tile = landscape ? { width: 1080, height: 810 } : { width: 810, height: 1080 };
    for (const d of [-0.25, -0.125, 0.125, 0.25]) {
      for (const [x, y] of [[d, 0], [0, d]] as const) {
        const view = { x, y, width: 32, height: 32, scale: 1, landscape };
        const expected = rasterizePaperProInk([{ line }], { ...view, shaderGrid: { ...tile, x: 0, y: 0 } });
        expect(expected.some(v => v !== 255)).toBe(true);
        expect(rasterizePaperProInk([{ line }], view)).toEqual(expected);
      }
    }
  }
});

test("Shader clips the triangle before stepping its edges along the tile", () => {
  // Recovered independently on all four sides of an 810 × 1080 Paper Pro tile.
  // Clamping a finished span gives a different slope in the visible rows.
  const view = { x: 0, y: 0, width: 810, height: 1080, scale: 1 };
  for (const [x, y, endX, endY, atX, atY, red] of [
    [1, 32, 0, 33, 0, 32, 12],
    [12, 1, 13, 2, 12, 1, 6],
    [10, 1079, 11, 1078, 10, 1079, 255],
    [810, 10, 809, 11, 809, 10, 255],
  ] as const) {
    const { line } = stroke(Pen.SHADER, PenColor.BLACK);
    line.points = [[x, y], [endX, endY]].map(([px, py]) => ({
      x: px, y: py, width: 48, speed: 0, direction: 0, pressure: 0,
    }));
    const rgba = rasterizePaperProInk([{ line }], view);
    expect(rgba[(atY * view.width + atX) * 4]).toBe(red);
  }
});

test("a Shader join at a pixel centre covers the upper of two adjacent rows", () => {
  // Same coordinates and channel values as the physical landscape capture.
  const { line } = stroke(Pen.SHADER, PenColor.BLACK);
  line.points = [[13.5, 10], [5.5, 17], [10, 17]].map(([x, y]) => ({
    x, y: 810 + y, width: 24, speed: 0, direction: 0, pressure: 0,
  }));
  const view = { x: 0, y: -810, width: 24, height: 24, scale: 1, landscape: true };
  const pixels = rasterizePaperProInk([{ line }], view);
  expect([18, 19].map(y => pixels[4 * (y * view.width + 5)])).toEqual([5, 255]);
});

test("Shader wraps both directions of a half-turn before stepping the join", () => {
  const view = { x: 0, y: 0, width: 96, height: 64, scale: 1 };
  // Reversing one float32 step above or below the pixel centre changes the last covered column.
  for (const [x, y, from, to, width, speed, col, row, expected] of [
    [83.5, 32.5 + 2 ** -18, 10, 16, 45, 10, 89, 32, [10, 8, 255]],
    [35.5, 8.5 - 2 ** -20, -2, -3, 77, 5, 45, 8, [5, 255, 255]],
  ] as const) {
    const { line } = stroke(Pen.SHADER, PenColor.BLACK);
    line.points = [from, 0, to].map(dy => ({ x, y: y + dy, width, speed, pressure: 220, direction: 0 }));
    const pixels = rasterizePaperProInk([{ line }], view);
    expect([-1, 0, 1].map(dx => pixels[4 * (row * view.width + col + dx)])).toEqual(expected);
  }
});

test("Paper Pro Shader uses the backing bytes of a zero-alpha custom Marker", () => {
  const custom = stroke(Pen.MARKER_2, PenColor.HIGHLIGHT, false, 0x00d65923);
  expect(digest([custom, stroke(Pen.SHADER, PenColor.MAGENTA, true)])).toBe(
    "449e4f6cd2ae01646eeaa54ba2fcb6245e89bd11dd7c2e75fef3fbea789c15d2",
  );
});

test("progressive ink keeps stored alpha across opaque canvas readbacks", () => {
  const overlay = stroke(Pen.SHADER, PenColor.MAGENTA, true);
  for (const argb of [0x00d65923, 0x80d65923, 0xffd65923]) {
    const under = stroke(Pen.MARKER_2, PenColor.HIGHLIGHT, false, argb);
    const expected = rasterizePaperProInk([under, overlay], camera);
    const state: { alpha?: Uint8Array } = {};
    const frame = new Uint8ClampedArray(expected.length).fill(255);
    const first = progressivePaperProInk([under], camera, frame, state);
    expect(first.next().done).toBe(false);
    expect(first.next().done).toBe(true);
    expect(!!state.alpha).toBe((argb >>> 24) !== 255);
    const copy = frame.slice();
    const next = progressivePaperProInk([overlay], camera, copy, state);
    expect(next.next().done).toBe(false);
    expect(next.next().done).toBe(true);
    expect(copy.every((value, index) => value === expected[index])).toBe(true);
    const fresh = rasterizePaperProInk([overlay], camera, frame);
    expect(fresh.every((value, index) => value === expected[index])).toBe((argb >>> 24) === 255);
  }
  const invalid = progressivePaperProInk([], camera, new Uint8ClampedArray(camera.width * camera.height * 4), { alpha: new Uint8Array(1) });
  expect(() => invalid.next()).toThrow("alpha plane");
});

test("Paper Pro Mechanical Pencil at fractional zoom", () => {
  expect(digest([stroke(PaperProPen.MECHANICAL_PENCIL_2)], { ...camera, scale: 1.915323 })).toBe(
    "0552e417752a69a3aa97f904ea35571e790b35fffa331e4dcfbdbcf38a2c0410",
  );
});

test("Paper Pro Marker crosses a tile edge", () => {
  expect(digest([marker], { ...camera, scale: 2, x: 79, y: 20 })).toBe(
    "c55d8e7877c3b658d9261bcc46ed994a0724ec09270e7a357acdd098f3a31596",
  );
});

test("compiled ink preserves device pixels across tile edges, alpha layers and zoom", async () => {
  const { compiledInk } = await import("../src/paper-pro/compiled-ink");
  const paint = compiledInk(new WebAssembly.Module(await Bun.file(new URL("../native/ink.wasm", import.meta.url)).arrayBuffer()));
  const stack = pens.flatMap(([, tool], index) => [
    stroke(tool, PenColor.HIGHLIGHT, index % 2 === 0, 0x806993bc),
    stroke(tool, PenColor.HIGHLIGHT, index % 2 === 1, 0xff282f41),
  ]);
  for (const z of [0.83, 1.37, 3.28, 8, 18.15]) {
    const view = { ...camera, x: 71, y: 63 - Math.round(30 * z), scale: z, rasterScale: z };
    const expected = rasterizePaperProInk(stack, view);
    expect(paint(stack, view)).toEqual(expected);
    const transparent = expected.slice();
    const rgb = new Uint32Array(transparent.buffer);
    for (let i = 0; i < rgb.length; i++) if (rgb[i] === 0xffffffff) rgb[i] = 0;
    expect(paint(stack, view, {})).toEqual(transparent);
  }
  for (const pen of [Pen.MARKER_2, Pen.PAINTBRUSH_2]) {
    const tapered = stroke(pen, PenColor.HIGHLIGHT, false, 0x800532ff);
    tapered.line.points = [0, 16, 0].map((width, i) => ({
      x: 17.5 + 8 * i, y: 26.5, width, speed: 20, pressure: 190, direction: 0,
    }));
    const view = { width: 64, height: 64, x: -5, y: -14, scale: 1 };
    expect(paint([tapered], view)).toEqual(rasterizePaperProInk([tapered], view));
  }
  const extreme = stroke(PaperProPen.MECHANICAL_PENCIL_2);
  extreme.line.startingLength = 2 ** 38;
  expect(paint([extreme], camera)).toBeUndefined();
  const outside = stroke(Pen.MARKER_2);
  outside.line.points[0]!.x = 2 ** 31 + 500;
  expect(paint([outside], camera)).toBeUndefined();
  expect(paint([marker], { ...camera, rasterScale: 1 + 2 ** -25 })).toBeUndefined();
});

test("scanline intersections round once on either side of a float32 midpoint", () => {
  const a = 1 + 2 ** -12;
  const lo = 1 + 2 ** -11;
  const ulp = 2 ** -23;
  // a² = lo + 0.5 ulp. The small addend vanishes when added in float64.
  expect(edgeX(a, a, 0)).toBe(lo);
  expect(edgeX(a, a, 2 ** -54)).toBe(lo + ulp);
  expect(edgeX(a, a, -(2 ** -54))).toBe(lo);
  expect(edgeX(-a, a, -(2 ** -54))).toBe(-lo - ulp);
  // Here the addend is larger, and the product is just under half an ulp.
  expect(edgeX((1 + ulp) / 4096, (1 - ulp) / 4096, 1 + ulp)).toBe(1 + ulp);
});

test("a strip keeps the same short segments and tile edges as a full render", async () => {
  const { compiledInk } = await import("../src/paper-pro/compiled-ink");
  const paint = compiledInk(new WebAssembly.Module(await Bun.file(new URL("../native/ink.wasm", import.meta.url)).arrayBuffer()));
  // A translation can swallow a very short segment at zero, or round a
  // nominal brush boundary onto the next tile at zooms adjacent to 1×.
  for (const side of [0, -1, 1]) {
    const ink = stroke(Pen.MARKER_2, PenColor.BLACK);
    ink.line.points = [0, 1].map(i => ({
      x: side ? 3 + 24 * i : 3, y: side ? 1080 - side * 11 : i * 2 ** -50,
      width: side ? 208 : 48, pressure: 255, speed: 0, direction: 0,
    }));
    const view = { width: 64, height: side ? 2112 : 80, x: 24, y: side ? 1000 : 40, scale: 1 + side * Number.EPSILON };
    const top = view.height - 40;
    const band = { ...view, y: view.y - top, height: 40 };
    const full = rasterizePaperProInk([ink], view);
    const expected = full.subarray(top * view.width * 4);
    expect(expected.some(c => c !== 255)).toBe(true);
    expect(rasterizePaperProInk([ink], band)).toEqual(expected);
    expect(paint([ink], view)).toEqual(full);
    expect(paint([ink], band)).toEqual(expected);
  }
});

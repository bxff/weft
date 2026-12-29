import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { END_MARKER, Pen, PenColor, type Line } from "@weft/rm-format";
import { compiledInk } from "../src/paper-pro/compiled-ink";
import {
  progressivePaperProInk, rasterizePaperProInk, retainPaperProInk, supportsPaperProInk,
  supportsPaperProStroke, type InkState, type NativeStroke,
} from "../src/paper-pro/rasterize";

const camera = { width: 112, height: 96, x: 0, y: 0, scale: 1 };
const worker = compiledInk(new WebAssembly.Module(
  await Bun.file(new URL("../native/ink.wasm", import.meta.url)).arrayBuffer(),
));
function stroke(tool: Pen, color: PenColor, points: [number, number, number][]): Line {
  return {
    kind: "line", tool, color, thicknessScale: 2, startingLength: 0,
    timestamp: END_MARKER, moveId: null,
    points: points.map(([x, y, width]) => ({ x, y, width, pressure: 128, direction: 0, speed: 0 })),
  };
}
const ink = { line: stroke(Pen.FINELINER_2, PenColor.BLUE, [[10, 50, 40], [70, 50, 40]]) };

// Native saved-page controls, cropped from the top left of a portrait tile.
// Include stored alpha in the receipt even when presentation is opaque.
function check(strokes: NativeStroke[], expected: string, scale = 1) {
  const view = { ...camera, scale };
  const frame = new Uint8ClampedArray(view.width * view.height * 4).fill(255);
  const state: InkState = {};
  expect(Array.from(progressivePaperProInk(strokes, view, frame, state))).toHaveLength(strokes.length);
  expect(worker(strokes, view)).toEqual(frame);
  expect(retainPaperProInk(strokes, view)()).toEqual(frame);
  if (state.alpha) for (let i = 0; i < state.alpha.length; i++) frame[4 * i + 3] = state.alpha[i]!;
  expect(createHash("sha256").update(frame).digest("hex")).toBe(expected);
}

test("saved area outlines and checkerboard marks have distinct paint and no write support", () => {
  for (const [tool, expected] of [
    [Pen.ERASER_AREA, "c64d2bcb505c0b7cc769401ca3d2136ef735880383f73f4cae5b66760a2f3014"],
    [Pen.MASKED_ERASER, "ca78603f3520627c82d5673c0a5853ab3ff12b36c77b82aa2006d34a10cda0ff"],
  ] as const) {
    const line = stroke(tool, PenColor.BLACK, [[30, 50, 20], [30, 60, 20]]);
    expect(supportsPaperProInk(tool, line.color)).toBe(false);
    expect(supportsPaperProStroke(line)).toBe(true);
    check([ink, { line }], expected);
    check([ink, { line: { ...line, color: PenColor.HIGHLIGHT }, argb: 0x01020304 }], expected);
    const single = { line: { ...line, points: line.points.slice(0, 1) } };
    expect(rasterizePaperProInk([ink, single], camera)).toEqual(rasterizePaperProInk([ink], camera));
    expect(supportsPaperProStroke(line, -1)).toBe(false);
    expect(supportsPaperProStroke({ ...line, color: PenColor.LAST_COLOR })).toBe(false);
    expect(worker([{ line: { ...line, points: [] } }], camera)).toBeUndefined();
  }
});

test("area-outline phase follows length and zoom with a fixed display nib", () => {
  const line = stroke(Pen.ERASER_AREA, PenColor.BLACK, [[30, 33, 20], [30, 63, 20]]);
  check([ink, { line: { ...line, startingLength: 15.625 } }],
    "f0e2772b6b48019ef7ddb2102a0506958dff1aa6747aca8dc1d77b0afa960d83", 1.2);
  const noPeriod = stroke(Pen.ERASER_AREA, PenColor.BLACK, [[30, 33, 0], [30, 63, 20]]);
  expect(supportsPaperProStroke(noPeriod)).toBe(false);
  expect(() => rasterizePaperProInk([{ line: noPeriod }], camera)).toThrow();
});

test("saved editing marks replace alpha before later ink", () => {
  const marker = stroke(Pen.MARKER_2, PenColor.HIGHLIGHT, [[8, 50, 116], [75, 50, 116]]);
  const red = stroke(Pen.FINELINER_2, PenColor.RED, [[10, 52, 14], [70, 52, 14]]);
  for (const [tool, expected] of [
    [Pen.ERASER_AREA, "9a7163fa105edc4a49ec1735e622e5e94e8b25fec6ff2d4859c1e0175e2e8037"],
    [Pen.MASKED_ERASER, "8b908bc811460e216b1b40202d3cfa65fd3967b719ebaf490c479fb5baffc972"],
  ] as const) {
    const line = stroke(tool, PenColor.BLACK, [[30, 33, 32], [30, 60, 32], [42, 44, 32], [56, 67, 32]]);
    check([{ line: marker, argb: 0xa5237793 }, { line }, { line: red }], expected);
  }
});

test("saved selection and zoom share the area outline's first-width phase", () => {
  for (const tool of [Pen.ERASER_AREA, Pen.ZOOM, Pen.SELECTION]) {
    const line = stroke(tool, PenColor.BLACK, [[25, 20, 9], [50, 70, 22], [75, 20, 41]]);
    expect(supportsPaperProInk(tool, line.color)).toBe(false);
    expect(supportsPaperProStroke(line)).toBe(true);
    check([ink, { line }], "31b1e93f22c2a40c28c0df73768d558617192c39dcc6355e003a7263e203e3f1");
    expect(supportsPaperProStroke(stroke(tool, PenColor.BLACK, [[25, 20, 0], [50, 70, 22]]))).toBe(false);
  }
  expect(supportsPaperProStroke(stroke(Pen.CLEAR_PAGE, PenColor.BLACK, [[25, 20, 9]]))).toBe(false);
});

test("zoom enters a neighbouring tile that selection skips", () => {
  const base = stroke(Pen.MARKER_2, PenColor.HIGHLIGHT, [[1, 5, 80], [1, 70, 80]]);
  for (const [tool, expected] of [
    [Pen.ZOOM, "ae94cb6012c00c0af80222add56726f5f46ef6e26427787785d106e1bd22181a"],
    [Pen.SELECTION, "741263cdd1759e6742061f115c0888b443922985e4e263431087f8d2fc42c046"],
  ] as const) {
    const line = stroke(tool, PenColor.BLACK, [[-3, 20, 112], [-3, 74, 112]]);
    check([{ line: base, argb: 0x83237793 }, ink, {
      line: { ...line, thicknessScale: 1, startingLength: 17.0625 },
    }], expected);
  }
});

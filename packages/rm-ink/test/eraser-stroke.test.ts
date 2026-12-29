import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { END_MARKER, Pen, PenColor, type Line } from "@weft/rm-format";
import {
  beginPaperProLayer, paintReferenceStroke, progressivePaperProInk, rasterizePaperProInk,
  retainPaperProInk, supportsPaperProInk, supportsPaperProStroke, type InkState, type NativeStroke,
} from "../src/paper-pro/rasterize";
import { compiledInk } from "../src/paper-pro/compiled-ink";
import {
  captureLayer, eraserStrokeSpans, restoreLayer, supportsSavedEraser,
} from "../src/paper-pro/eraser-stroke";

const camera = { width: 112, height: 96, x: 0, y: 0, scale: 1 };
const count = camera.width * camera.height;
const center = 50 * camera.width + 30;
function stroke(tool: Pen, color: PenColor, samples: [number, number, number][]): Line {
  return {
    kind: "line", tool, color, thicknessScale: 2, startingLength: 0,
    timestamp: END_MARKER, moveId: null,
    points: samples.map(([x, y, width]) => ({ x, y, width, pressure: 128, direction: 0, speed: 0 })),
  };
}
const ink = stroke(Pen.FINELINER_2, PenColor.BLUE, [[10, 50, 40], [70, 50, 40]]);
const eraser = stroke(Pen.ERASER, PenColor.BLACK, [[30, 50, 20], [30, 60, 20]]);

const worker = compiledInk(new WebAssembly.Module(
  await Bun.file(new URL("../native/ink.wasm", import.meta.url)).arrayBuffer(),
));

test("a saved eraser can be displayed without allowing new eraser strokes", () => {
  expect(supportsPaperProInk(Pen.ERASER, PenColor.BLACK)).toBe(false);
  expect(supportsPaperProStroke(eraser)).toBe(true);
  const original = rasterizePaperProInk([{ line: ink }, { line: eraser }], camera);
  for (const color of [PenColor.BLACK, PenColor.RED, PenColor.HIGHLIGHT, PenColor.HIGHLIGHTER_GRAY]) {
    for (const argb of [0, 0x8040a1e3, 0xff224466, 0xffffffff]) {
      const line = { ...eraser, color };
      expect(supportsPaperProStroke(line, argb)).toBe(true);
      const all = [{ line: ink }, { line, argb }];
      expect(rasterizePaperProInk(all, camera)).toEqual(original);
      expect(worker(all, camera)).toEqual(original);
    }
  }
  const unsupported = { line: { ...eraser, color: PenColor.LAST_COLOR } };
  expect(supportsPaperProStroke(unsupported.line)).toBe(false);
  expect(() => rasterizePaperProInk([unsupported], camera)).toThrow();
  expect(worker([unsupported], camera)).toBeUndefined();
});

test("progressive erasure across an intervening canvas paint restores stored alpha", () => {
  const marker = stroke(Pen.MARKER_2, PenColor.HIGHLIGHT, [[8, 50, 116], [75, 50, 116]]);
  const base = { line: marker, argb: 0xa5237793, layer: 0 };
  const top = [{ line: ink, layer: 1 }, { line: eraser, layer: 1 }];
  const pixels = new Uint8ClampedArray(count * 4).fill(255);
  const state: InkState = {};
  const draw = (strokes: NativeStroke[]) => {
    expect(Array.from(progressivePaperProInk(strokes, camera, pixels, state))).toHaveLength(strokes.length);
  };
  draw([base]);
  beginPaperProLayer(1, pixels, state);
  pixels.fill(0, 4 * center, 4 * center + 3);
  state.alpha![center] = 255;
  for (const stroke of top) draw([stroke]);
  expect(state.alpha![center]).toBe(165);
  const all = [base, ...top];
  expect(pixels).toEqual(rasterizePaperProInk(all, camera));
  expect(worker(all, camera)).toEqual(pixels);
  state.alpha!.forEach((a, i) => { pixels[4 * i + 3] = a; });
  expect(createHash("sha256").update(pixels).digest("hex"))
    .toBe("5ea77c74a9a5c3692ee45d4218b36304cd39e6f5d5c7ee5be8bde0b975092527");
});

test("retained strips use the current backing and preserve offscreen group entries", () => {
  const far = stroke(Pen.ERASER, PenColor.BLACK, [[850, 50, 20], [850, 60, 20]]);
  const clip = { left: 26, right: 35, top: 47, bottom: 58 };
  const index = ((50 - clip.top) * 9 + 30 - clip.left) * 4;
  const under = rasterizePaperProInk([{ line: ink }], camera, undefined, clip);
  for (const left of [809, 810]) {
    const all = [
      { line: ink, layer: 0, layerBounds: { left: 0, right: 930, top: 0, bottom: 100 } },
      { line: far, layer: 1, layerBounds: { left, right: 930, top: 0, bottom: 100 } },
      // The paint traversal keeps the most recent snapshot when leaving a child.
      { line: { ...ink, color: PenColor.RED }, layer: 1 },
      { line: eraser, layer: 1 },
    ];
    const retained = retainPaperProInk(all, camera);
    const full = retained();
    expect(full).toEqual(worker(all, camera));
    expect(full[4 * center]).toBe(left === 810 ? 255 : under[index]!);
    for (const value of [196, 244]) {
      const backing = new Uint8ClampedArray(9 * 11 * 4).fill(value);
      const actual = retained(backing.slice(), clip);
      expect(actual).toEqual(rasterizePaperProInk(all, camera, backing, clip));
      expect(actual[index]).toBe(left === 810 ? value : under[index]!);
    }
  }
});

function tile() {
  const pixels = new Uint8ClampedArray(4 * count).fill(255);
  const alpha = new Uint8Array(count).fill(255);
  let snapshot = captureLayer(pixels, alpha);
  return {
    begin: () => { snapshot = captureLayer(pixels, alpha); },
    draw(line: Line, argb?: number) {
      if (line.tool === Pen.ERASER) {
        restoreLayer(eraserStrokeSpans(line, camera), camera.width, pixels, snapshot, alpha);
      } else {
        paintReferenceStroke(argb === undefined ? { line } : { line, argb }, camera, pixels, alpha);
      }
    },
    at: () => [...pixels.subarray(4 * center, 4 * center + 3), alpha[center]],
    hash() {
      const rgba = pixels.slice();
      alpha.forEach((a, i) => { rgba[4 * i + 3] = a; });
      return createHash("sha256").update(rgba).digest("hex");
    },
  };
}

test("freehand erasure requires a supported saved line and at least one distinct edge to paint", () => {
  expect(supportsSavedEraser(eraser)).toBe(true);
  for (const tool of [Pen.ERASER_AREA, Pen.MASKED_ERASER, Pen.SELECTION]) {
    expect(supportsSavedEraser({ ...eraser, tool })).toBe(false);
    expect(() => eraserStrokeSpans({ ...eraser, tool }, camera)).toThrow();
  }
  expect(supportsSavedEraser(eraser, 0)).toBe(true);
  expect(supportsSavedEraser(eraser, 0x100000000)).toBe(false);
  expect(supportsSavedEraser({ ...eraser, color: PenColor.RED })).toBe(true);
  const p = eraser.points[0]!;
  for (const points of [[p], [p, p]]) {
    expect(eraserStrokeSpans({ ...eraser, points }, camera)).toEqual([]);
  }
  const spans = eraserStrokeSpans(eraser, camera);
  expect(spans.flatMap(([, , row]) => row)).toEqual(Array(66).fill(255));
});

// Independent 112 × 96 crops of the saved 32-bit tile, including backing alpha.
test("one layer clears to white while a separate upper layer restores the lower marker", () => {
  const marker = stroke(Pen.MARKER_2, PenColor.HIGHLIGHT, [[8, 50, 116], [75, 50, 116]]);
  const one = tile(), split = tile();
  for (const t of [one, split]) {
    t.draw(marker, 0xa5237793);
    if (t === split) t.begin();
    t.draw(ink);
    t.draw(eraser);
  }
  expect(one.at()).toEqual([255, 255, 255, 255]);
  expect(split.at()).toEqual([35, 119, 147, 165]);
  expect(one.hash()).toBe("5a7d997b8619dc3b488ff25e477d892f20a4ed1343a0344f40203ed032c183ca");
  expect(split.hash()).toBe("5ea77c74a9a5c3692ee45d4218b36304cd39e6f5d5c7ee5be8bde0b975092527");
});

test("the active erase snapshot survives returning from a nested group and is local to the frame", () => {
  const parent = tile(), nested = tile();
  const red = { ...ink, color: PenColor.RED };
  const distant = stroke(Pen.ERASER, PenColor.BLACK, [[70, 50, 20], [70, 60, 20]]);
  parent.draw(ink);
  nested.draw(ink);
  nested.begin();
  nested.draw(red);
  nested.draw(distant);
  parent.draw(red);
  parent.draw(eraser);
  nested.draw(eraser);
  expect(parent.at()).toEqual([255, 255, 255, 255]);
  expect(nested.at()).toEqual([0, 0, 255, 255]);
});

test("eraser tile selection uses the setting twice even for a nib wider than its nominal bounds", () => {
  for (const [x, width, thicknessScale, included] of [
    [-20, 192, 2, true], [-21, 192, 2, false], [-10.125, 112, 1, false], [-5, 44, 0.5, false],
  ] as const) {
    const line = stroke(Pen.ERASER, PenColor.BLACK, [[x, 25, width], [x, 75, width]]);
    expect(eraserStrokeSpans({ ...line, thicknessScale }, camera).length > 0).toBe(included);
  }
});

test("tapered endpoints and a closed path use hard scanlines without a closing cap", () => {
  const t = tile();
  t.draw(stroke(Pen.FINELINER_2, PenColor.RED, [[0, 48, 136], [96, 48, 136]]));
  t.draw(stroke(Pen.ERASER, PenColor.BLACK, [[10.25, 48.5, 20], [41, 46, 0], [66, 65, 56]]));
  expect(t.hash()).toBe("f25381d14441e8928814b67605657aa294d31c5f6e82f25fb67826f533c6261f");
  const loop = tile();
  loop.draw(stroke(Pen.FINELINER_2, PenColor.RED, [[-10, 50, 400], [120, 50, 400]]));
  loop.draw(stroke(Pen.ERASER, PenColor.BLACK, [
    [20, 20, 24], [60, 20, 20], [60, 60, 20], [20, 60, 36], [20, 20, 24],
  ]));
  expect(loop.hash()).toBe("858953a3cf3ebdb6c2cb97c034f849115cff44f2ecbb9525bf2ad0f52c7672bb");
});

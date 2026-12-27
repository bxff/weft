import { expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { Pen } from "@weft/rm-format";
import { rasterizePaperProInk } from "@weft/rm-ink/paper-pro";
import { StudioController } from "../../src/lib/tldraw/controller";
import { inspectHistory } from "./text-history";
import { textExplorer, reduceText, validateTextScene, type Edit, type TextScene } from "./text-scenes";
import { tools, type Scene } from "./scenes";

test("seeded edits cover native ranges, column changes, all tools and mutations without changing parents", () => {
  const next = textExplorer(12), repeat = textExplorer(12);
  const corpus: TextScene[] = [];
  const kinds = new Set<string>(), pens = new Set<number>();
  const ranges = new Set<string>();
  const links = new Set<string>();
  for (let i = 0; i < 1024; i++) {
    const scene = next(corpus);
    expect(scene).toEqual(repeat(corpus));
    validateTextScene(scene);
    if (scene.range) ranges.add((scene.range.missing ?? "terminal") + scene.range.code);
    if (scene.peer) links.add(scene.peer.right);
    pens.add(scene.tool);
    for (const e of scene.history) {
      kinds.add(e.op);
      Object.freeze(e);
    }
    Object.freeze(scene.history);
    corpus.push(Object.freeze(scene));
  }
  expect([...ranges].sort()).toEqual(["close-right", "open-left", "open-right", "terminal"].flatMap(r => [r + 1, r + 3]));
  expect(pens.size).toBe(tools.length);
  expect([...links].sort()).toEqual(["absent", "end", "next"]);
  expect([...kinds].sort()).toEqual(["anchor", "column", "erase", "fit", "format", "move", "style", "transform", "type"]);
});

test("shrinking keeps both clocks of a supplementary character and the edit that exposes the fault", () => {
  const scene: TextScene = {
    tool: Pen.MARKER_2, scale: 1, range: { code: 1, gap: 2 },
    history: [
      { op: "move", x: 15, y: 4 },
      { op: "type", at: 0, text: "first🐈last" },
      { op: "erase", at: 0, count: 1 },
    ],
  };
  const result = reduceText(scene, ({ history }) =>
    history.some(e => e.op === "type" && e.text.includes("🐈")) && history.some(e => e.op === "erase"));
  expect(result.history).toEqual([{ op: "type", at: 0, text: "🐈" }, scene.history[2]!]);
  expect(result.range).toBeUndefined();
  validateTextScene(result);
  expect(scene.history).toHaveLength(3);
  expect(() => validateTextScene({ ...scene, history: [] })).toThrow();
  expect(() => validateTextScene({ ...scene, history: [{ op: "type", at: 1, text: "\ud800" }] })).toThrow();
  expect(() => validateTextScene({ ...scene, range: { code: 1, gap: -1 } })).toThrow();
});

test("a stored snapshot and one-character edits keep the same terminal style after erasing across a run", () => {
  for (const code of [1, 3] as const) {
    const scene: TextScene = {
      tool: Pen.MARKER_2, scale: 2, range: { code, gap: 1 },
      history: [{ op: "type", at: 1, text: "wi" }, { op: "erase", at: 0, count: 2 }],
    };
    let frames = 0;
    expect(inspectHistory(scene, () => { frames++; return undefined })).toBeUndefined();
    expect(frames).toBe(2);
  }
});

test("either edge of a saved range can outlive one of its neighbours", () => {
  for (const missing of ["open-left", "open-right", "close-right"] as const) for (const code of [1, 3] as const) {
    for (const gap of [1, 27, 299]) {
      const scene: TextScene = {
        tool: Pen.FINELINER_2, scale: 1, range: { code, gap, missing },
        history: [{ op: "type", at: 1, text: "wi" }, { op: "erase", at: 1, count: 2 }],
      };
      validateTextScene(scene);
      expect(inspectHistory(scene, () => undefined)).toBeUndefined();
      scene.history = [{ op: "erase", at: 0, count: 1 }];
      expect(inspectHistory(scene, () => undefined)).toBeUndefined();
    }
  }
});

test("splitting an imported word cannot move a peer's insertion during deletion", () => {
  for (const right of ["end", "absent", "next"] as const) {
    const scene: TextScene = {
      tool: Pen.MARKER_2, scale: 1, peer: { word: "ABC", at: 1, right },
      history: [
        { op: "erase", at: 0, count: 1 }, { op: "anchor", target: 1, x: 25, type: 2 },
        { op: "type", at: 0, text: "i" }, { op: "erase", at: 0, count: 1 },
      ],
    };
    let declined = 0;
    validateTextScene(scene);
    expect(inspectHistory(scene, () => undefined, () => declined++)).toBeUndefined();
    expect(declined).toBe(right === "next" ? 0 : 1);
    expect(() => validateTextScene({ ...scene, peer: { ...scene.peer!, at: 3 } })).toThrow();
  }
});

test("a resized, rotated stroke follows the same baseline before and after reopening", () => {
  const scene: TextScene = {
    tool: Pen.HIGHLIGHTER_2, scale: 1.375,
    history: [
      { op: "transform", angle: Math.PI / 6, sx: 0.8, sy: 1.25 },
      { op: "type", at: 0, text: "Top\nBottom" },
      { op: "move", x: 1 / 3, y: 0 },
    ],
  };
  const base: number[] = [];
  expect(inspectHistory(scene, ({ strokes }) => {
    const [a, b] = strokes[0]!.line.points;
    expect(b!.y - a!.y).toBe(Math.fround(7.41));
    base.push(a!.y);
    return undefined;
  })).toBeUndefined();
  expect(base).toEqual([297.1875, 337.140625, 337.140625]);
});

test("paste, duplicate and undo retain native precision before a refresh and after reflow", () => {
  for (const via of ["paste-ink", "copy-ink", "restore-ink"] as const) {
    const scene: TextScene = {
      tool: Pen.PENCIL_2, scale: 1.375,
      history: [
        { op: "type", at: 0, text: "First" },
        { op: "move", x: 1 / 3, y: 1.1875, via },
        { op: "type", at: -1, text: "\nSecond" },
      ],
    };
    const points: number[][] = [];
    expect(inspectHistory(scene, ({ strokes }) => {
      const { x, y } = strokes[0]!.line.points[0]!;
      points.push([x, y]);
      return undefined;
    })).toBeUndefined();
    const x = Math.fround(464 + 1 / 3) - 464;
    expect(points).toEqual([[0, 267.59375], [x, 268.78125], [x, 338.328125]]);
  }
});

test("baseline follows wrapping, a trailing newline and tombstones at every step", () => {
  const scene: TextScene = {
    tool: Pen.PENCIL_2, scale: 1,
    history: [
      { op: "type", at: 0, text: "Testing\nZ" },
      { op: "column", x: -468, y: 234, width: 118.4375 },
      { op: "style", at: 0, style: 1, indent: 0, size: 0 },
      { op: "column", x: -468, y: 234, width: 936 },
      { op: "erase", at: -1, count: 1 },
      { op: "type", at: -1, text: "\n" },
      { op: "move", x: 1 / 3, y: 0.5 },
    ],
  };
  const y: number[] = [];
  expect(inspectHistory(scene, ({ strokes }) => {
    y.push(strokes[0]!.line.grainOrigin!.dy);
    return undefined;
  })).toBeUndefined();
  expect(y).toEqual([337.140625, 337.140625, 382.6875, 337.140625, 267.59375, 337.140625, 337.140625]);
  let count = 0;
  const problem = inspectHistory(scene, () => ++count === 3 ? { mode: "injected" } : undefined);
  expect(problem).toEqual({ mode: "injected", step: 2 });
});

test("four identical lines keep the end anchor on the fourth baseline", () => {
  const run = "日".repeat(5);
  const scene: TextScene = {
    tool: Pen.PENCIL_2, scale: 1,
    history: [
      { op: "type", at: 0, text: run },
      { op: "fit", at: 0, delta: 0 },
      { op: "type", at: -1, text: run.repeat(3) },
      { op: "erase", at: 0, count: 5 },
    ],
  };
  const y: number[] = [];
  expect(inspectHistory(scene, ({ strokes }) => {
    y.push(strokes[0]!.line.points[0]!.y);
    return undefined;
  })).toBeUndefined();
  // The headless fallback advances each glyph by 17.6. Five fill the 88-unit line.
  expect(y).toEqual([267.59375, 267.59375, 267.59375 + 3 * 45.546875, 267.59375 + 2 * 45.546875]);
});

test("a UTF-16 tail follows its character through style edits, wrapping and deletion", () => {
  const scene: TextScene = {
    tool: Pen.CALLIGRAPHY, scale: 1.5,
    history: [
      { op: "type", at: 0, text: "One two 🐈\nnext" },
      { op: "anchor", target: 8, type: 2, x: -468 },
      { op: "anchor", target: 9, type: 2, x: -468 },
      { op: "format", at: 0, count: 5, marks: 3 },
      { op: "fit", at: 0, delta: -1 / 64 },
      { op: "erase", at: 8, count: 1 },
      { op: "style", at: 0, style: 2, indent: null, size: 3 },
      { op: "column", x: -468, y: 234, width: 936 },
    ],
  };
  const y: number[] = [];
  expect(inspectHistory(scene, ({ strokes }) => {
    y.push(strokes[0]!.line.points[0]!.y);
    return undefined;
  })).toBeUndefined();
  expect(y[1]).toBe(y[2]);
  expect(y[4]).toBeGreaterThan(y[3]!);
  expect(y[5]).toBe(y[2]);
  // The larger heading wraps the surviving word and its trailing tombstone.
  expect(y[6]).toBe(234 + 46.546875 + 55);
  expect(y[7]).toBe(234 + 46.546875);
});

function* orders(edits: Edit[]): Generator<Edit[]> {
  if (!edits.length) yield [];
  for (const [i, edit] of edits.entries()) {
    for (const rest of orders(edits.filter((_, j) => i !== j))) yield [edit, ...rest];
  }
}

const allOrders = process.env.WEFT_INK_ALL_ORDERS === "1";
const columns = [
  { width: 155, scale: 1.375, style: 1, size: 0, indent: 0, via: undefined },
  { width: 226.875, scale: 1, style: 1, size: 1, indent: null, via: "copy-ink" },
  { width: 710, scale: 45 / 52, style: 3, size: 2, indent: null, via: "paste-ink" },
  { width: 118.4375, scale: 2, style: 2, size: 3, indent: 1, via: "restore-ink" },
] as const;
for (const [i, tool] of tools.entries()) {
  test(`independent edits leave the same anchored ink in every order (pen ${tool})`, () => {
    const debug = spyOn(console, "debug").mockImplementation(() => {});
    try {
      const setup: Edit[] = [{ op: "type", at: 0, text: "AB\nZ" }, { op: "anchor", target: 1, x: -464, type: i % 2 ? 2 : 1 }];
      const { width, scale, via, ...style } = columns[i % columns.length]!;
      const edits: Edit[] = [
        { op: "type", at: 0, text: "Testing " },
        { op: "erase", at: -3, count: 1 }, // B stays third from the end until erased.
        { op: "format", at: -1, count: 1, marks: 3 }, // Z stays last.
        { op: "style", at: 0, ...style },
        { op: "column", width, x: -125, y: 115 },
        { op: "move", x: 1 / 3, y: 1.1875, via },
      ];
      if (!allOrders) setup.push(...edits.splice(0, 2));
      let expected: ReturnType<typeof result> | undefined, seen = 0;
      function result({ strokes, camera }: Scene) {
        const { points, grainOrigin } = strokes[0]!.line;
        return { points, grainOrigin, camera, pixels: rasterizePaperProInk(strokes, camera) };
      }
      for (const order of orders(edits)) {
        const scene = { tool, scale, history: [...setup, ...order] };
        let last: Scene | undefined, frames = 0;
        const issue = inspectHistory(scene, frame => { frames++; last = frame; return undefined });
        expect(issue, JSON.stringify(scene)).toBeUndefined();
        expect(frames).toBe(8);
        const actual = result(last!);
        expected ??= actual;
        expect(actual, JSON.stringify(scene)).toEqual(expected);
        seen++;
      }
      expect(seen).toBe(allOrders ? 720 : 24);
    } finally {
      debug.mockRestore();
    }
  }, allOrders ? 480000 : 30000);
}

test("a broken save or missing editor scene fails before a refresh can repair it", () => {
  const scene: TextScene = {
    tool: Pen.FINELINER_2, scale: 1, history: [{ op: "move", x: 1 / 3, y: 0.5 }],
  };
  const inspect = () => inspectHistory(scene, () => undefined);
  const controller = StudioController.prototype;
  const save = spyOn(controller as unknown as { rebindTransformedInk(): void }, "rebindTransformedInk")
    .mockImplementation(() => {});
  try {
    expect(inspect()).toMatchObject({ mode: "saved drag", step: 0, reason: "wrong native line" });
  } finally {
    save.mockRestore();
  }
  const paint = spyOn(controller, "paperProInkScene");
  try {
    paint.mockReturnValueOnce(undefined);
    expect(inspect()).toEqual({ mode: "exception Error: missing editor scene", step: -1 });
    paint.mockReturnValueOnce({ strokes: [] });
    expect(inspect()).toEqual({ mode: "exception Error: expected one editor stroke", step: -1 });
  } finally {
    paint.mockRestore();
  }
  expect(inspect()).toBeUndefined();
});

test("text CLI gets feedback from both editing and layout and replays without probes", async () => {
  const cli = (...args: string[]) => Bun.spawnSync([process.execPath, join(import.meta.dir, "explore.ts"), ...args], {
    env: { ...process.env, WEFT_INK_FONT_PROFILE: undefined },
  });
  const run = (...args: string[]) => {
    const result = cli(...args);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return result.stdout.toString().trim();
  };
  const result = JSON.parse(run("--text", "--seed", "2", "--runs", "48"));
  expect(result.frames).toBeGreaterThan(48);
  expect(result.editCovered).toBeGreaterThan(0);
  expect(result.textCovered).toBeGreaterThan(0);
  expect(result.covered).toBeGreaterThan(result.textCovered + result.editCovered);
  expect(result.parents).toBeGreaterThan(0);
  const dir = mkdtempSync(join(tmpdir(), "ink-reflow-"));
  try {
    const file = join(dir, "case.json");
    const scene = textExplorer(7)([]);
    await Bun.write(file, JSON.stringify(scene));
    expect(run("--replay", file)).toBe("Replay matched");
    await Bun.write(file, JSON.stringify({
      tool: Pen.MARKER_2, scale: 1, peer: { word: "ABC", at: 1, right: "end" },
      history: [{ op: "erase", at: 0, count: 1 }],
    }));
    expect(run("--replay", file)).toContain("1 declined deletion");
    for (const bad of [{ fresh: "false" }, { gpu: 0 }, { seed: "broken" }, { iteration: -2 }]) {
      await Bun.write(file, JSON.stringify({ ...scene, ...bad }));
      const result = cli("--replay", file);
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr.toString()).toContain("Invalid replay metadata");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 120000);

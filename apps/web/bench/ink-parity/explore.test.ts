import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pen, PenColor, RmDocument } from "@weft/rm-format";
import { supportsPaperProStroke } from "@weft/rm-ink/paper-pro";
import { explorer, shrink, tools, type Scene } from "./scenes";
import { mixed } from "./fuzz";
import { strokesFor } from "./strokes";

test("seeded mutations reuse parents without changing them", () => {
  const draw = explorer(42),
    other = explorer(42);
  const parents: Scene[] = [];
  const pens = new Set<number>();
  for (let i = 0; i < 150; i++) {
    const scene = draw(parents);
    expect(scene).toEqual(other(parents));
    for (const { line } of scene.strokes) {
      pens.add(line.tool);
      expect(line.points.length).toBeGreaterThanOrEqual(1);
      for (const point of line.points) Object.freeze(point);
      Object.freeze(line.points);
      Object.freeze(line);
    }
    Object.freeze(scene.strokes);
    Object.freeze(scene.camera);
    parents.push(scene);
  }
  expect(pens).toEqual(new Set(tools));
});

test("fresh scenes reach every supported pen and colour, including taps and coincident samples", () => {
  const draw = explorer(82);
  const pairs = new Set<string>(), taps = new Set<Pen>(), repeats = new Set<Pen>();
  let transparent = false;
  for (let i = 0; i < 2000; i++) {
    for (const { line, argb } of draw([]).strokes) {
      const { tool, color, points } = line;
      expect(supportsPaperProStroke(line, argb)).toBe(true);
      expect(argb !== undefined).toBe(color === PenColor.HIGHLIGHT);
      if (argb === 0) transparent = true;
      pairs.add([tool, color].join("/"));
      const [a, b] = points;
      if (!b) taps.add(tool);
      else if (a!.x === b.x && a!.y === b.y) repeats.add(tool);
    }
  }
  const expected = new Set<string>(), pens = new Set<Pen>();
  for (const pen of [0, 2, 3, 4, 5, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 23]) {
    for (let color = 0; color < PenColor.LAST_COLOR; color++) {
      expected.add([pen, color].join("/"));
      pens.add(pen);
    }
  }
  expect(expected.size).toBe(16 * 17);
  expect(pairs).toEqual(expected);
  expect(taps).toEqual(pens);
  expect(repeats).toEqual(pens);
  expect(transparent).toBe(true);
});

test("every tool paints over a translucent stroke of every tool", () => {
  const draw = explorer(189);
  const seen = new Set<string>();
  for (let i = 0; i < 4 * tools.length ** 2; ++i) {
    const [under, over] = draw([]).strokes;
    if (under?.argb === undefined || !over || [0, 255].includes(under.argb >>> 24)) continue;
    const a = under.line.points[2], b = over.line.points[2];
    if (a && b && a.x === b.x && a.y === b.y) seen.add(under.line.tool + "/" + over.line.tool);
  }
  expect(seen.size).toBe(tools.length ** 2);
});

test("both tile grids receive closures with independently sampled nib widths", () => {
  const draw = explorer(32789);
  const seams = new Set<string>(), loops = new Set<string>(), held = new Set<string>();
  for (let i = 0; i < 2048; ++i) {
    const { camera, strokes } = draw([]);
    const { landscape, width, height, x, y } = camera;
    const grid = landscape ? [1080, 810] : [810, 1080];
    if (Math.abs((width >> 1) - x) === grid[0] && (height >> 1) - y === grid[1])
      seams.add(grid.join("x"));
    for (const { line: { points } } of strokes) {
      const p = points[0]!;
      const other = points.findIndex(q => q.x !== p.x || q.y !== p.y);
      if (other < 1) continue;
      if (other > 1 && p.width !== points[other - 1]!.width) held.add(grid.join("x"));
      const end = points.at(-1)!;
      if (p.x === end.x && p.y === end.y && p.width !== end.width) loops.add(grid.join("x"));
    }
  }
  for (const seen of [seams, held, loops]) expect(seen).toEqual(new Set(["1080x810", "810x1080"]));
});

test("the hardware export gives a repeatable v6 page of short paths", () => {
  const page = mixed(43);
  expect(page).toEqual(mixed(43));
  const strokes = strokesFor(RmDocument.parse(page));
  expect(new Set(strokes.map((s) => s.line.tool)).size).toBe(11);
  expect(strokes.some((s) => s.line.points.some((p) => p.width === 0))).toBe(true);
  expect(strokes.every((s) => s.line.points.length >= 2)).toBe(true);
});

test("reduction keeps only necessary samples and never creates an empty stroke", async () => {
  const {
    camera,
    strokes: [s],
  } = explorer(1)([]);
  const [a, b] = s!.line.points;
  const long = { line: { ...s!.line, points: [a!, b!, a!, a!] } };
  const scene = { camera, strokes: [s!, long, s!] };
  const reduced = await shrink(scene, async ({ strokes }) =>
    strokes.some(({ line }) => line.points[0] === a && line.points[1] === b && line.points[2] === a),
  );
  expect(reduced.strokes.map((s) => s.line.points)).toEqual([[a!, b!, a!]]);
  const two = await shrink(scene, async ({ strokes }) => strokes.some(({ line }) => line.points.length >= 2));
  expect(two.strokes).toHaveLength(1);
  expect(two.strokes[0]!.line.points).toHaveLength(2);
  const tap = await shrink(scene, async () => true);
  expect(tap.strokes).toHaveLength(1);
  expect(tap.strokes[0]!.line.points).toHaveLength(1);
  expect(long.line.points).toHaveLength(4);
});

const command = join(import.meta.dir, "explore.ts");
function run(...args: string[]) {
  const result = Bun.spawnSync([process.execPath, command, ...args]);
  return { code: result.exitCode, out: result.stdout.toString().trim(), err: result.stderr.toString() };
}

test("coverage reports unvisited outcomes at reproducible source locations", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ink-decisions-"));
  const file = join(dir, "coverage.json");
  try {
    const args = ["--seed", "19", "--runs", "40", "--coverage", file];
    const first = run(...args);
    expect(first.code, first.err).toBe(0);
    const saved = await Bun.file(file).text();
    const { covered, total, locations, functions, novelty } = JSON.parse(saved);
    const report = JSON.parse(first.out);
    expect(covered).toBe(report.covered);
    expect(novelty.newOutcome + novelty.newFunction + novelty.newCount).toBe(report.parents);
    expect(report.parents + novelty.repeated).toBe(report.runs);
    const bodies = new Set<string>();
    let called = 0;
    for (const { file, line, column, name, entered } of functions) {
      expect(file).toStartWith("packages/rm-ink/src/paper-pro/");
      expect(Math.min(line, column)).toBeGreaterThan(0);
      expect(name.length).toBeGreaterThan(0);
      expect(typeof entered).toBe("boolean");
      if (entered) called++;
      bodies.add([file, line, column].join(":"));
    }
    expect(bodies.size).toBe(functions.length);
    expect(report).toMatchObject({ functionsCovered: called, functionsTotal: bodies.size });
    expect(called).toBeLessThan(bodies.size);
    expect(functions).toContainEqual(expect.objectContaining({ name: "(anonymous)", entered: true }));
    expect(functions).toContainEqual(expect.objectContaining({ name: "rasterizePaperProInk", entered: true }));
    // The compiler factory only runs during startup, before resetHits().
    expect(functions).toContainEqual(expect.objectContaining({ name: "compiledInk", entered: false }));
    expect(covered).toBeLessThan(total);
    let visited = 0, missed = 0;
    const kinds = new Set<string>();
    const sites = new Set<string>();
    for (const { file, line, column, kind, hit, missed: missing } of locations) {
      expect(file).toStartWith("packages/rm-ink/src/paper-pro/");
      expect(Math.min(line, column)).toBeGreaterThan(0);
      visited += hit.length;
      missed += missing.length;
      kinds.add(kind);
      sites.add([file, line, column, kind].join(":"));
      if (kind === "??") expect([...hit, ...missing].sort()).toEqual(["defined", "nullish"]);
    }
    expect([visited, visited + missed, sites.size]).toEqual([covered, total, locations.length]);
    for (const kind of ["??", "&&", "||", "if", "?:", "for"]) expect(kinds.has(kind)).toBe(true);
    expect(run(...args).out).toBe(first.out);
    expect(await Bun.file(file).text()).toBe(saved);
    expect(run(...args, "--out", join(dir, ".", "coverage.json")).code).not.toBe(0);
    expect(run(...args, "--replay", file).code).not.toBe(0);
    expect(await Bun.file(file).text()).toBe(saved);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);

test("body feedback retains a new function even when its caller takes the same branch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ink-body-"));
  const source = join(dir, "rm-ink/src/paper-pro/fixture.ts");
  try {
    await Bun.write(source, `
      export class Pen {
        constructor(public value = 0) {}
        get next() { return ++this.value }
        *values() { yield this.next }
      }
      export const sorted = (values: number[]) => values.sort((a, b) => a - b);
      export const first = (p: Pen) => p.next;
      export const second = (p: Pen) => p.next;
      export function run(fn: typeof first) {
        "use strict";
        const p = new Pen();
        if (!fn) throw Error("unexpected");
        return [fn(p), ...p.values(), p.value];
      }`);
    const driver = join(dir, "probe.ts");
    await Bun.write(driver, `
      import { coverage, instrument, record, resetHits } from ${JSON.stringify(join(import.meta.dir, "feedback.ts"))};
      instrument();
      const { run, first, second, sorted } = await import(${JSON.stringify(source)});
      resetHits();
      const results = [first, first, second, second].map(fn => [run(fn), record()]);
      run(first); run(first);
      record();
      const novelty = coverage().novelty;
      // First enter sorted, then enter its comparator, then call it more often.
      const sortFeedback = [[], [2, 1], [4, 3, 2, 1]].map(values => [sorted(values), record().novel]);
      console.log(JSON.stringify({ results, novelty, sortFeedback }));
    `);
    const proc = Bun.spawnSync([process.execPath, driver]);
    expect(proc.exitCode, proc.stderr.toString()).toBe(0);
    const { results, novelty, sortFeedback } = JSON.parse(proc.stdout.toString());
    expect(sortFeedback).toEqual([[[], true], [[1, 2], true], [[1, 2, 3, 4], false]]);
    expect(novelty).toEqual({ newOutcome: 1, newFunction: 1, newCount: 1, repeated: 2 });
    for (const [i, novel] of [true, false, true, false].entries()) {
      expect(results[i]).toMatchObject([[1, 2, 2], { novel, covered: 1 }]);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the CLI observes renderer branches and retains only interesting parents", () => {
  const first = run("--seed", "4", "--runs", "64");
  expect(first.code, first.err).toBe(0);
  const report = JSON.parse(first.out);
  expect(report.covered).toBeGreaterThan(0);
  expect(report.parents).toBeGreaterThan(1);
  expect(report.parents).toBeLessThan(report.runs);
  expect(run("--seed", "4", "--runs", "64").out).toEqual(first.out);
  const fresh = run("--fresh", "--seed", "4", "--runs", "64");
  expect(fresh.code, fresh.err).toBe(0);
  expect(JSON.parse(fresh.out)).toMatchObject({ fresh: true, parents: 0, runs: 64 });
}, 30000);

test("replay checks the saved scene and rejects empty input or budgets", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ink-replay-")),
    file = join(dir, "case.json");
  try {
    const scene = explorer(9)([]);
    const points = scene.strokes[0]!.line.points;
    points.splice(1);
    await Bun.write(file, JSON.stringify(scene));
    expect(run("--replay", file)).toMatchObject({ code: 0, out: "Replay matched" });
    await Bun.write(file, JSON.stringify({ ...scene, pan: { x: -0.125, y: 0.75 } }));
    expect(run("--replay", file).err).toContain("Expected a camera");
    const sample = (x: number, y: number) => ({ x, y, width: 40, speed: 0, direction: 0, pressure: 128 });
    const line = { ...scene.strokes[0]!.line, tool: Pen.FINELINER_2, color: PenColor.BLACK, thicknessScale: 2,
      startingLength: 0, points: [sample(10, 50), sample(70, 50)] };
    const erase = { ...line, tool: Pen.ERASER, points: [sample(30, 50), sample(30, 60)] };
    const camera = { width: 128, height: 128, x: 0, y: 0, scale: 1 };
    await Bun.write(file, JSON.stringify({ camera, strokes: [{ line }, { line: erase }] }));
    expect(run("--replay", file)).toMatchObject({ code: 0, out: "Replay matched" });
    const unsupported = structuredClone(scene);
    unsupported.strokes[0]!.line.tool = Pen.UNDEFINED;
    await Bun.write(file, JSON.stringify(unsupported));
    expect(run("--replay", file).err).toContain("Unsupported replay stroke");
    scene.strokes[0]!.line.points[0]!.width = -1;
    await Bun.write(file, JSON.stringify(scene));
    expect(run("--replay", file).code).not.toBe(0);
    points.length = 0;
    await Bun.write(file, JSON.stringify(scene));
    expect(run("--replay", file).code).not.toBe(0);
    await Bun.write(file, JSON.stringify({ ...scene, strokes: [] }));
    expect(run("--replay", file).code).not.toBe(0);
    expect(run("--runs", "0").code).not.toBe(0);
    expect(run("--seed", "4294967296").code).not.toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);

test("a broken worker produces a reduced replay with the original seed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ink-negative-"));
  const file = join(dir, "failure.json"),
    preload = join(dir, "worker.ts");
  try {
    await Bun.write(
      preload,
      `
      import { mock } from "bun:test";
      mock.module("@weft/rm-ink/paper-pro/compiled", () => ({
        compiledInk: () => (_, view) => new Uint8ClampedArray(view.width * view.height * 4)
      }));`,
    );
    const broken = (...args: string[]) =>
      Bun.spawnSync([process.execPath, "--preload", preload, command, ...args]);
    expect(broken("--fresh", "--seed", "9", "--runs", "3", "--out", file).exitCode).toBe(1);
    const saved = await Bun.file(file).json();
    expect(saved).toMatchObject({ seed: 9, iteration: 1, gpu: false, fresh: true });
    expect(saved.strokes).toHaveLength(1);
    expect(saved.strokes[0].line.points).toHaveLength(1);
    const replay = broken("--replay", file);
    expect(replay.exitCode).toBe(1);
    expect(JSON.parse(replay.stderr.toString().split("\n")[0]!)).toMatchObject({
      mode: "worker",
      seed: 9,
      iteration: 1,
      fresh: true,
      actual: 0,
    });
    expect(run("--replay", file).code).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);

test("ink and text replays catch a cache painting a copy of the new backing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ink-repaint-"));
  const preload = join(dir, "discard.ts");
  try {
    await Bun.write(preload, `
      Bun.plugin({
        name: "discard-repaint",
        setup(build) {
          build.onLoad({ filter: /\\/rm-ink\\/src\\/paper-pro\\/index\\.ts$/ }, async ({ path }) => ({
            loader: "ts",
            contents: (await Bun.file(path).text()).replace("retainPaperProInk,", "") +
              'import { retainPaperProInk as retain } from "./rasterize";' +
              'export function retainPaperProInk(...args) {' +
              ' const paint = retain(...args); let used = false;' +
              ' return (buf, rect) => { if (used && rect?.left && rect.top) return paint(buf.slice(), rect);' +
              ' used = true; return paint(buf, rect); }; }',
          }));
        },
      });`);
    const broken = (...args: string[]) => Bun.spawnSync([process.execPath, "--preload", preload, command, ...args]);
    for (const mode of ["ink", "text"]) {
      const file = join(dir, mode + ".json");
      const trial = broken(...(mode === "text" ? ["--text"] : []), "--seed", "9", "--runs", "32", "--out", file);
      expect(trial.exitCode, trial.stderr.toString()).toBe(1);
      const replay = broken("--replay", file);
      expect(replay.exitCode, replay.stderr.toString()).toBe(1);
      expect(JSON.parse(replay.stderr.toString().split("\n")[0]!)).toMatchObject({ mode: "repaint-backing", seed: 9 });
      expect(run("--replay", file).code).toBe(0);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);

test("the guided explorer finds and reduces a discarded alpha plane", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ink-progressive-"));
  const file = join(dir, "failure.json"), preload = join(dir, "discard.ts");
  try {
    // Emulate the old cover flush. Leave the renderer and its branch probes intact.
    await Bun.write(preload, `
      Bun.plugin({
        name: "discard-alpha",
        setup(build) {
          build.onLoad({ filter: /\\/rm-ink\\/src\\/paper-pro\\/index\\.ts$/ }, async ({ path }) => ({
            loader: "ts",
            contents: (await Bun.file(path).text()).replace('progressivePaperProInk,', '') +
              'import { progressivePaperProInk as paint } from "./rasterize";' +
              'export const progressivePaperProInk = (strokes, view, frame) => paint(strokes, view, frame);',
          }));
        },
      });`);
    const broken = (...args: string[]) =>
      Bun.spawnSync([process.execPath, "--preload", preload, command, ...args]);
    const trial = broken("--seed", "42", "--runs", "512", "--out", file);
    expect(trial.exitCode, trial.stderr.toString()).toBe(1);
    expect(JSON.parse(trial.stderr.toString().split("\n")[0]!)).toMatchObject({ mode: "progressive" });
    const saved = await Bun.file(file).json();
    expect(saved.strokes).toHaveLength(2);
    const replay = broken("--replay", file);
    expect(replay.exitCode).toBe(1);
    expect(JSON.parse(replay.stderr.toString().split("\n")[0]!)).toMatchObject({
      mode: "progressive", seed: 42, iteration: saved.iteration,
    });
    expect(run("--replay", file)).toMatchObject({ code: 0, out: "Replay matched" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);

test("a saved eraser catches a missing restore shared by the reference and worker", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ink-eraser-"));
  const file = join(dir, "failure.json"), preload = join(dir, "skip.ts");
  try {
    const args = ["--erasers", "--seed", "19", "--runs", "32"];
    const intact = run(...args);
    expect(intact.code, intact.err).toBe(0);
    expect(JSON.parse(intact.out)).toMatchObject({ restored: 16, gpuScenes: 0 });
    expect(run(...args, "--gpu").err).toContain("Saved erasers use the ink worker");
    await Bun.write(preload, `
      Bun.plugin({
        name: "skip-restore",
        setup(build) {
          build.onLoad({ filter: /\\/paper-pro\\/eraser-stroke\\.ts$/ }, async ({ path }) => ({
            loader: "ts",
            contents: (await Bun.file(path).text()).replace(
              "export function restoreLayer(", "export function restoreLayer() {} function skipped("),
          }));
        },
      });`);
    const trial = Bun.spawnSync([process.execPath, "--preload", preload, command, ...args, "--out", file]);
    expect(trial.exitCode, trial.stderr.toString()).toBe(1);
    expect(JSON.parse(trial.stderr.toString().split("\n")[0]!)).toMatchObject({ mode: "erased backdrop" });
    expect((await Bun.file(file).json()).strokes.at(-1).line.tool).toBe(Pen.ERASER);
    expect(run("--replay", file)).toMatchObject({ code: 0, out: "Replay matched" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);

test("reopen a failing visibility tree with newly computed bounds", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ink-bounds-"));
  const file = join(dir, "failure.json"), preload = join(dir, "hide.ts");
  try {
    await Bun.write(preload, `
      Bun.plugin({
        name: "discard-hidden-bounds",
        setup(build) {
          build.onLoad({ filter: /\\/paper-pro\\/page-paint\\.ts$/ }, async ({ path }) => ({
            loader: "ts",
            contents: (await Bun.file(path).text()).replace(
              "boundsOnly ||= group.visible?.value === false",
              "if (group.visible?.value === false) return"),
          }));
        },
      });`);
    const trial = Bun.spawnSync([process.execPath, "--preload", preload, command,
      "--erasers", "--seed", "19", "--runs", "8", "--out", file]);
    expect(trial.exitCode, trial.stderr.toString()).toBe(1);
    expect(JSON.parse(trial.stderr.toString().split("\n")[0]!)).toMatchObject({ mode: "erased backdrop" });
    const failure = await Bun.file(file).json();
    const bytes = Buffer.from(failure.backdrop.page, "base64");
    expect(Buffer.from(RmDocument.parse(bytes).serialize())).toEqual(bytes);
    expect(run("--replay", file)).toMatchObject({ code: 0, out: "Replay matched" });
    delete failure.backdrop.page;
    await Bun.write(file, JSON.stringify(failure));
    expect(run("--replay", file).err).toContain("Invalid backdrop probe");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);

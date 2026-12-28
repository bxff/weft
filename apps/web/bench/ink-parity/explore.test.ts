import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RmDocument } from "@weft/rm-format";
import { explorer, shrink, type Scene } from "./scenes";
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
      expect(line.points.length).toBeGreaterThanOrEqual(2);
      for (const point of line.points) Object.freeze(point);
      Object.freeze(line.points);
      Object.freeze(line);
    }
    Object.freeze(scene.strokes);
    Object.freeze(scene.camera);
    parents.push(scene);
  }
  expect(pens.size).toBe(9);
});

test("the hardware export gives a repeatable v6 page of short paths", () => {
  const page = mixed(43);
  expect(page).toEqual(mixed(43));
  const strokes = strokesFor(RmDocument.parse(page));
  expect(new Set(strokes.map((s) => s.line.tool)).size).toBe(9);
  expect(strokes.some((s) => s.line.points.some((p) => p.width === 0))).toBe(true);
  expect(strokes.every((s) => s.line.points.length >= 2)).toBe(true);
});

test("reduction keeps only necessary strokes and points, including a valid two-point line", async () => {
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
  const two = await shrink(scene, async () => true);
  expect(two.strokes).toHaveLength(1);
  expect(two.strokes[0]!.line.points).toHaveLength(2);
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
    const { covered, total, locations } = JSON.parse(saved);
    expect(covered).toBe(JSON.parse(first.out).covered);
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
    await Bun.write(file, JSON.stringify(scene));
    expect(run("--replay", file)).toMatchObject({ code: 0, out: "Replay matched" });
    scene.strokes[0]!.line.points[0]!.width = -1;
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
    expect(saved.strokes[0].line.points).toHaveLength(2);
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

test("the guided explorer finds and reduces a discarded alpha plane", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ink-progressive-"));
  const file = join(dir, "failure.json"), preload = join(dir, "discard.ts");
  try {
    // Emulate the old cover flush. Leave the renderer and its branch probes intact.
    await Bun.write(preload, `
      Bun.plugin({
        name: "discard-alpha",
        setup(build) {
          build.onLoad({ filter: /\\/rm-ink\\/src\\/paper-pro\\/index\\.ts$/ }, () => ({
            loader: "ts",
            contents: 'export * from "./rasterize"; import { progressivePaperProInk as paint } from "./rasterize";' +
              'export const progressivePaperProInk = (strokes, view, frame) => paint(strokes, view, frame);',
          }));
        },
      });`);
    const broken = (...args: string[]) =>
      Bun.spawnSync([process.execPath, "--preload", preload, command, ...args]);
    const trial = broken("--seed", "42", "--runs", "512", "--out", file);
    expect(trial.exitCode, trial.stderr.toString()).toBe(1);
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

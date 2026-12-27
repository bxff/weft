// Optional replay for a local copy of the private evidence archive.
// The public CI suite neither downloads nor requires these files.
import { strictEqual, ok } from "node:assert";
import { readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { decode } from "fast-png";
import { RmDocument } from "@weft/rm-format";
import { rasterizePaperProInk, type NativeCamera } from "@weft/rm-ink/paper-pro";
import { compiledInk } from "@weft/rm-ink/paper-pro/compiled";
import { strokesFor } from "./strokes";

type Crop = { name: string; output: string; transition?: boolean; stock: string[]; crop: [number, number, number, number] };
if (!Bun.argv[2]) throw Error("Supply the archive root containing evidence/");
const evidence = resolve(Bun.argv[2], "evidence");
const run = join(evidence, "retained-tile-audit/native-rect-regression");
const byName = new Map<string, Crop>();
for (const file of await readdir(run)) {
  if (!file.endsWith("-exact.json")) continue;
  for (const row of (await Bun.file(join(run, file)).json()).cases as Crop[]) byName.set(row.name, row);
}
const paint = compiledInk(
  new WebAssembly.Module(
    await Bun.file(join(import.meta.dir, "../../../../packages/rm-ink/native/ink.wasm")).arrayBuffer(),
  ),
);
const files = new Set<string>(),
  checked = new Set<string>();
let views = 0,
  fallback = 0;
for (const line of (await Bun.file(join(run, "render-list.txt")).text()).trim().split("\n")) {
  const [view, fixture, , , camera, mode] = line.split(/\s+/);
  if (mode !== "candidate") continue;
  const rows = Array.from(byName.values()).filter((r) => r.output === view + "-candidate.png");
  if (!rows.length) continue;
  await checkView(run, fixture, join(evidence, "final-cameras", camera + ".json"), rows);
}
strictEqual(checked.size, 1018);
strictEqual(files.size, 27);
strictEqual(views, 112);
strictEqual(fallback, 21);

// These smaller audits store their settled cameras alongside the manifests.
// A transition also needs a history of retained tiles. A fresh render cannot stand in for it.
for (const [audit, fixture] of [
  ["minimum-zoom-audit/native-rect-replay", "minimum-zoom-audit/scratch"],
  ["layered-zoom-audit/native-rect-replay", "layered-ink"],
  ["retained-tile-audit/native-rect-replay", "retained-tile-audit/scratch"],
  ["shader-zoom-audit/native-rect-in-replay", "shader-held-out"],
  ["shader-zoom-audit/native-rect-out-replay", "shader-held-out"],
] as const) {
  const dir = join(evidence, audit);
  const { cases }: { cases: Crop[] } = await Bun.file(join(dir, "manifest.json")).json();
  const settled = cases.filter((c) => !c.transition);
  for (const image of new Set(settled.map((c) => c.output))) {
    const camera = join(dir, image.replace(/\.png$/, ".json"));
    await checkView(dir, fixture, camera, settled.filter((c) => c.output === image));
  }
}

async function checkView(dir: string, fixture: string, camera: string, rows: Crop[]) {
  const cam: NativeCamera = await Bun.file(camera).json();
  const input = await Bun.file(join(evidence, fixture + ".rm")).bytes();
  const strokes = strokesFor(RmDocument.parse(input));
  const ref = rasterizePaperProInk(strokes, cam);
  const worker = paint(strokes, cam);
  if (!worker) {
    ok(
      !Number.isInteger(cam.x) ||
        !Number.isInteger(cam.y) ||
        (cam.rasterScale !== undefined && cam.rasterScale !== cam.scale),
      camera + ": unexpected worker fallback",
    );
    fallback += rows.length;
  }
  files.add(fixture);
  views++;
  // Reuse decoded frames only within this camera. Check every stock repeat.
  const cache = new Map<string, ReturnType<typeof decode>>();
  for (const row of rows) {
    const key = join(dir, row.name);
    ok(!checked.has(key), row.name);
    checked.add(key);
    const [l, t, r, b] = row.crop;
    ok(l >= 0 && t >= 0 && r > l && b > t && r <= cam.width && b <= cam.height, row.name);
    const paths = new Set(row.stock.map((file) => resolve(dir, file)));
    ok(paths.size >= 2 && paths.size === row.stock.length, row.name);
    for (const path of paths) {
      const frame = cache.get(path) ?? decode(await Bun.file(path).bytes());
      cache.set(path, frame);
      ok(
        frame.width === cam.width &&
          frame.height === cam.height &&
          frame.depth === 8 &&
          [3, 4].includes(frame.channels),
        path,
      );
      for (let y = t; y < b; y++)
        for (let x = l; x < r; x++) {
          const i = y * cam.width + x;
          for (let channel = 0; channel < 3; channel++) {
            const expected = frame.data[i * frame.channels + channel],
              offset = i * 4 + channel;
            if (ref[offset] !== expected || (worker && worker[offset] !== expected))
              throw Error(
                `${row.name} ${path} (${x},${y}) channel ${channel}: tablet ${expected}, reference ${ref[offset]}, worker ${worker?.[offset] ?? "fallback"}`,
              );
          }
        }
    }
  }
}
strictEqual(checked.size, 1068);
strictEqual(files.size, 29);
strictEqual(views, 123);
strictEqual(fallback, 21);
console.log(
  `${files.size} inputs, ${views} settled render passes, ${checked.size} crops matched every tablet repeat. Worker checked ${checked.size - fallback}, reference fallback ${fallback}.`,
);

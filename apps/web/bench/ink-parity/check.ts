// Run with bun run bench:ink. The tablet images are independent, read-only inputs.
import { deepStrictEqual, strictEqual } from "node:assert";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { decode } from "fast-png";
import { RmDocument, type Group, type Line } from "@weft/rm-format";
import { rasterizePaperProInk } from "@weft/rm-ink/paper-pro";
import { compiledInk } from "@weft/rm-ink/paper-pro/compiled";
import { swatches } from "./palette";
import published from "./swatches.json";
import { generatedCases, generatedBounds, generatedCamera, digest } from "./generated";
import { fixtures } from "./upstream";
import { strokesFor } from "./strokes";
import capturesByFile from "./paper-pro/captures.json";
import examples from "./examples.json";
import cases from "./cases.json";
import expectedDetails from "./details.json";
import { cropFor, groups, labels, pageFor, renderers } from "./samples";

const root = import.meta.dir;
const camera = { width: 1632, height: 2154, x: 822, y: -6, scale: 1 };
const { values: { rebuild, captures, repeat } } = parseArgs({
  args: Bun.argv.slice(2),
  options: { rebuild: { type: "string" }, captures: { type: "string" }, repeat: { type: "string" } },
});

if (repeat && !captures) throw Error("--repeat requires --captures");

// Keep the public claim tied to 14 distinct inputs and tablet references.
strictEqual(cases.length, 14);
strictEqual(new Set(cases.map(c => c.input)).size, cases.length);
strictEqual(new Set(cases.map(c => c.sample)).size, cases.length);
if (rebuild) {
  const script = join(root, "compare-tools.py");
  for (const args of [[script], [script, "--library", rebuild]]) {
    execFileSync(process.env.PYTHON || "python3", args, { stdio: "inherit" });
  }
}

function* visibleLines(group: Group): Generator<Line> {
  if (group.visible?.value === false) return;
  for (const [, item] of group.children.entries()) {
    if (item.kind === "group") yield* visibleLines(item);
    else if (item.kind === "line") yield item;
  }
}

async function loadRGB(path: string) {
  const image = decode(await Bun.file(path).bytes());
  if (image.depth !== 8 || image.channels !== 3 || image.palette) {
    throw Error(`Expected 8-bit RGB in ${path}`);
  }
  return image;
}

function compare(
  reference: Awaited<ReturnType<typeof loadRGB>>,
  output: ArrayLike<number>,
  stride: number,
  channels: number,
  [x, y, right, bottom]: readonly number[],
  detail = [0, 0, reference.width, reference.height],
) {
  if (
    x < 0 || y < 0 || right > stride || bottom * stride * channels > output.length ||
    right - x !== reference.width || bottom - y !== reference.height
  ) throw Error("Crop and image dimensions disagree");
  let changed = 0;
  let ink = 0;
  const [left, top, end, base] = detail;
  if (left < 0 || top < 0 || end > reference.width || base > reference.height ||
      end <= left || base <= top || !detail.every(Number.isInteger)) {
    throw Error("Invalid sample coordinates");
  }
  for (let row = y + top; row < y + base; row++) {
    let i = ((row - y) * reference.width + left) * 3;
    for (let col = x + left; col < x + end; col++) {
      const j = (row * stride + col) * channels;
      const [r, g, b] = [reference.data[i++], reference.data[i++], reference.data[i++]];
      if (r !== 255 || g !== 255 || b !== 255) ink++;
      if (r !== output[j] || g !== output[j + 1] || b !== output[j + 2]) changed++;
    }
  }

  if (!ink) throw Error("Empty ink reference");
  return { changed, ink };
}

// The imported notebook uses a different viewport from the 14 controls.
// Use its measured origin and the fitted page width for each capture.
const wasm = new WebAssembly.Module(await Bun.file(join(root, "../../../../packages/rm-ink/native/ink.wasm")).arrayBuffer());
const paint = compiledInk(wasm);
for (const { name, input, hash, path } of generatedCases()) {
  const stock = await loadRGB(path);
  strictEqual(digest(stock.data), hash, name + ": tablet capture changed");
  const strokes = strokesFor(RmDocument.parse(input));
  const ref = rasterizePaperProInk(strokes, generatedCamera);
  const worker = paint(strokes, generatedCamera);
  if (!worker) throw Error(name + ": compiled renderer unavailable");
  for (const [backend, pixels] of [["reference", ref], ["worker", worker]] as const) {
    const { changed } = compare(stock, pixels, generatedCamera.width, 4, generatedBounds);
    strictEqual(changed, 0, name + ": " + backend + " differs from Paper Pro by " + changed + " pixels");
  }
}
console.log("Paper Pro: 18 seeded pages, 9 endpoint grids and 4 regression pages matched (reference + worker)");
const suite = new Map(capturesByFile.map(row => [row.file, row]));
strictEqual(suite.size, 57);
let mismatched = 0;
const inkFiles = new Set<string>();
for await (const { file, id, doc, inkOnly } of fixtures()) {
  strictEqual(suite.has(file), inkOnly, file + ": ink classification changed");
  if (!inkOnly) continue;
  inkFiles.add(file);
  const row = suite.get(file)!;
  const stock = await loadRGB(join(root, "paper-pro", id + ".png"));
  strictEqual(createHash("sha256").update(stock.data).digest("hex"), row.sha256, file);
  const windowBounds = [125, row.top, 1530, 1990];
  const view = { ...camera, x: 810, y: 0, scale: 1620 / row.width };
  const strokes = strokesFor(doc);
  const rgba = rasterizePaperProInk(strokes, view);
  const { changed } = compare(stock, rgba, view.width, 4, windowBounds);
  const worker = paint(strokes, view);
  if (!worker) throw Error(file + ": compiled renderer unavailable");
  const compiled = compare(stock, worker, view.width, 4, windowBounds);
  if (changed || compiled.changed) {
    mismatched++;
    console.error(`${file}: ${changed} reference and ${compiled.changed} worker pixels differ from Paper Pro`);
  }
}
strictEqual(inkFiles.size, suite.size);
console.log(`Upstream tablet checks: ${inkFiles.size} ink regions, ${mismatched} mismatches (reference + worker)`);
if (mismatched) process.exitCode = 1;
if (rebuild) {
  execFileSync(process.execPath, [join(root, "examples.ts"), rebuild], { stdio: "inherit" });
}
strictEqual(new Set(examples.map(e => e.sample)).size, examples.length);
for (const { file, sample, bounds, crop, tablet } of examples) {
  if (!inkFiles.has(file)) throw Error("Expected standalone ink in " + file);
  const local = [0, 0, bounds[2] - bounds[0], bounds[3] - bounds[1]];
  const detail = crop.map((n, i) => n - bounds[i % 2]);
  const stock = tablet ? await loadRGB(join(root, "../../static/ink/pages", sample + "-paper-pro.png")) : null;
  for (const renderer of ["weft", "librm_lines"]) {
    const image = await loadRGB(join(root, "../../static/ink/pages", sample + "-" + renderer + ".png"));
    // Check the published frame dimensions, crop and presence of ink, without scoring the gallery.
    compare(image, image.data, image.width, 3, local, detail);
    if (stock) {
      const { changed } = compare(stock, image.data, image.width, 3, local);
      if (renderer === "weft") strictEqual(changed, 0, sample + ": changed gallery capture");
      console.log(`Gallery ${sample} (${renderer}): ${changed} pixels differ in the captured area`);
    }
  }
}
console.log(`librm_lines: 105 lossless .rm round trips, ${inkFiles.size} ink-only files, ${examples.length} gallery examples outside the 14-page score`);

const rows = groups.flatMap(group => group.rows);
const exact = { weft: 0, librm_lines: 0, rmc: 0 };
const scores: Record<string, Record<string, number>> = {};
let pixels = 0;
let foreground = 0;
let mismatch = 0;
let failed = false;
for (const { input, bounds, sample, homeCrop, differences } of cases) {
  const page = RmDocument.parse(await Bun.file(join(root, "inputs", input + ".rm")).bytes());
  const strokes = Array.from(visibleLines(page.tree("display").root), line => ({ line }));
  // These fixtures are flat pages with palette colours, no text or custom colours.
  const rgba = rasterizePaperProInk(strokes, camera);
  const tablet = await loadRGB(join(root, "../../static/ink/pages", sample + "-paper-pro.png"));
  if (captures && repeat && realpathSync(join(captures, sample + ".png")) === realpathSync(join(repeat, sample + ".png"))) {
    throw Error(sample + ": supply two independent captures");
  }
  for (const directory of [captures, repeat]) {
    if (!directory) continue;
    const frame = decode(await Bun.file(join(directory, sample + ".png")).bytes());
    if (frame.depth !== 8 || frame.palette || (frame.channels !== 3 && frame.channels !== 4)) {
      throw Error(sample + ": expected an 8-bit RGB or RGBA tablet frame");
    }
    strictEqual(frame.width, camera.width, sample + ": wrong frame width");
    strictEqual(frame.height, camera.height, sample + ": wrong frame height");
    if (frame.channels === 4) {
      for (let i = 3; i < frame.data.length; i += 4) {
        if (frame.data[i] !== 255) throw Error(sample + ": non-opaque tablet frame");
      }
    }
    const delta = compare(tablet, frame.data, frame.width, frame.channels, bounds);
    strictEqual(delta.changed, 0, `${sample}: ${delta.changed} pixels differ from the published capture`);
  }
  const { changed, ink } = compare(tablet, rgba, camera.width, 4, bounds);
  const worker = paint(strokes, camera);
  if (!worker) throw Error(sample + ": compiled renderer unavailable");
  strictEqual(compare(tablet, worker, camera.width, 4, bounds).changed, 0, sample + ": worker differs from Paper Pro");
  if (!changed) exact.weft++;
  const area = tablet.width * tablet.height;
  console.log(`${input}: ${changed} / ${area} pixels differ (${ink} ink pixels)`);
  pixels += area;
  foreground += ink;
  mismatch += changed;

  // Score the exact detail each reader sees. These overlap the full pages
  // and do not contribute a second time to the page totals.
  const details = rows.filter(id => pageFor(id).sample === sample)
    .map(id => ({ id, crop: cropFor(id) }));
  if (!details.length) throw Error(`Missing docs sample for ${sample}`);
  if (homeCrop) {
    details.push({ id: `home/${sample}`, crop: homeCrop.map((n, i) => n - bounds[i % 2]) });
  }
  for (const { id, crop } of details) {
    scores[id] = { weft: compare(tablet, rgba, camera.width, 4, bounds, crop).changed };
  }
  // Score the full saved renders used by the interactive comparison.
  const expected = { weft: 0, ...differences };
  const counts = [];
  for (const [name] of renderers) {
    if (name === "paper-pro") continue;
    const count = expected[name];
    const image = await loadRGB(join(root, "../../static/ink/pages", `${sample}-${name}.png`));
    const actual = compare(image, tablet.data, tablet.width, 3, [0, 0, tablet.width, tablet.height]).changed;
    if (name !== "weft") {
      if (!actual) exact[name]++;
      for (const { id, crop } of details) {
        scores[id][name] = compare(tablet, image.data, image.width, 3, [0, 0, image.width, image.height], crop).changed;
      }
    }
    counts.push(`${name} ${actual}`);
    if (actual !== count) {
      console.error(`${sample}-${name}: expected ${count} different pixels, found ${actual}`);
      failed = true;
    }
  }
  console.log(`  ${sample}: ${counts.join(", ")}`);
  if (homeCrop) {
    const local = homeCrop.map((n, i) => n - bounds[i % 2]);
    for (const [name] of renderers) {
      const source = await loadRGB(join(root, "../../static/ink/pages", `${sample}-${name}.png`));
      const excerpt = await loadRGB(join(root, "../../static/ink", `${sample}-${name}.png`));
      if (compare(excerpt, source.data, source.width, 3, local).changed) {
        throw Error(`Homepage crop differs: ${sample}-${name}`);
      }
      if (sample === "palette") {
        deepStrictEqual(swatches(excerpt), published[name], `Palette samples differ: ${name}`);
      }
    }
  }
}
const baseline: Record<string, Record<string, number>> = expectedDetails;
for (const id of new Set([...Object.keys(baseline), ...Object.keys(scores)])) {
  if (!baseline[id] || !scores[id]) throw Error(`Missing comparison or baseline for ${id}`);
  const results = Object.entries(scores[id]);
  console.log(`  ${labels[id] ?? id}: ${results.map(([key, n]) => key + " " + n).join(", ")}`);
  for (const [name, value] of results) {
    if (baseline[id][name] !== value) {
      console.error(`${id}/${name}: expected ${baseline[id][name]}, found ${value}`);
      failed = true;
    }
  }
}
console.log(`${rows.length} documentation rows, ${cases.filter(c => c.homeCrop).length} homepage samples`);
if (captures) console.log(`Verified all ${cases.length} reference crops against ${repeat ? "both sets of captures" : "supplied captures"}`);
console.log(`weft: ${cases.length} pages, ${foreground} ink pixels, ${mismatch} / ${pixels} RGB pixels differ`);
console.log("Exact matches to the Paper Pro at 1× (entire captured area)");
for (const [name, count] of Object.entries(exact)) {
  const source = name === "weft" || rebuild ? "rendered now" : "saved output";
  console.log(`  ${name}: ${count}/${cases.length} (${source})`);
}
if (failed || mismatch || !pixels) process.exitCode = 1;

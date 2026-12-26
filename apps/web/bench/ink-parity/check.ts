// Run with bun run bench:ink. The tablet images are independent, read-only inputs.
import { deepStrictEqual, strictEqual } from "node:assert";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { decode } from "fast-png";
import { RmDocument, type Group, type Line } from "@weft/rm-format";
import { rasterizePaperProInk } from "@weft/rm-ink/paper-pro";
import { swatches } from "./palette";
import published from "./swatches.json";
import cases from "./cases.json";
import expectedDetails from "./details.json";
import { cropFor, groups, labels, pageFor, renderers } from "./samples";

const root = import.meta.dir;
const camera = { width: 1632, height: 2154, x: 822, y: -6, scale: 1 };
const { values: { rebuild, captures } } = parseArgs({
  args: Bun.argv.slice(2),
  options: { rebuild: { type: "string" }, captures: { type: "string" } },
});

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
  [x, y, right, bottom]: number[],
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
  if (!ink) throw Error("Empty tablet reference");
  return { changed, ink };
}

const rows = groups.flatMap(group => group.rows);
const exact = { weft: 0, librm_lines: 0, rmc: 0 };
const scores: Record<string, Record<string, number>> = {};
let pixels = 0;
let foreground = 0;
let mismatch = 0;
let failed = false;
for (const { input, bounds, sample, homeCrop, differences } of cases) {
  const page = RmDocument.parse(await Bun.file(join(root, "inputs", input + ".rm")).bytes());
  const strokes = Array.from(visibleLines(page.tree().root), line => ({ line }));
  // These fixtures are flat pages with palette colours, no text or custom colours.
  const rgba = rasterizePaperProInk(strokes, camera);
  const tablet = await loadRGB(join(root, "../../static/ink/pages", sample + "-paper-pro.png"));
  if (captures) {
    const frame = decode(await Bun.file(join(captures, sample + ".png")).bytes());
    if (frame.depth !== 8 || frame.palette || (frame.channels !== 3 && frame.channels !== 4)) {
      throw Error(sample + ": expected an 8-bit RGB or RGBA tablet frame");
    }
    strictEqual(frame.width, camera.width, sample + ": wrong frame width");
    strictEqual(frame.height, camera.height, sample + ": wrong frame height");
    const delta = compare(tablet, frame.data, frame.width, frame.channels, bounds);
    strictEqual(delta.changed, 0, `${sample}: ${delta.changed} pixels differ from the published capture`);
  }
  const { changed, ink } = compare(tablet, rgba, camera.width, 4, bounds);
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
if (captures) console.log(`Verified all ${cases.length} reference crops against supplied tablet captures`);
console.log(`weft: ${cases.length} pages, ${foreground} ink pixels, ${mismatch} / ${pixels} RGB pixels differ`);
console.log("Exact matches to the Paper Pro at 1× (entire captured area)");
for (const [name, count] of Object.entries(exact)) {
  const source = name === "weft" || rebuild ? "rendered now" : "saved output";
  console.log(`  ${name}: ${count}/${cases.length} (${source})`);
}
if (failed || mismatch || !pixels) process.exitCode = 1;

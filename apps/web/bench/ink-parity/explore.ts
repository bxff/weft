import { parseArgs } from "node:util";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { coverage, functionSummary, instrument, record, resetHits } from "./feedback";
import type { Scene } from "./scenes";
import type { NativeRasterRegion } from "@weft/rm-ink/paper-pro";
import type { TextScene } from "./text-scenes";
import type { TextFrame } from "./text-history";

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    gpu: { type: "boolean" },
    erasers: { type: "boolean" },
    text: { type: "boolean" },
    fresh: { type: "boolean" },
    seed: { type: "string", default: "1" },
    runs: { type: "string", default: "1000" },
    replay: { type: "string" },
    out: { type: "string" },
    coverage: { type: "string" },
    pages: { type: "string" },
  },
});
const seed = Number(values.seed),
  runs = Number(values.runs);
if (
  !values.seed ||
  !Number.isSafeInteger(seed) ||
  seed < 0 ||
  seed >= 2 ** 32 ||
  !Number.isSafeInteger(runs) ||
  runs < 1
)
  throw Error("Expected an unsigned 32-bit seed and positive run count");

const uint = (n: number, max: number) => Number.isInteger(n) && n >= 0 && n <= max;
type Origin = { fresh?: boolean; seed?: number; iteration?: number };
function readCase(scene: Scene & Origin & { gpu?: boolean }) {
  const { camera: v, strokes } = scene;
  if (
    !v ||
    (scene.pan !== undefined && (!scene.pan || ![scene.pan.x, scene.pan.y].every(
      n => Number.isFinite(n) && Math.abs(n) <= 0.5))) ||
    (v.landscape !== undefined && typeof v.landscape !== "boolean") ||
    ![v.x, v.y, v.width, v.height].every(Number.isSafeInteger) ||
    v.width < 1 ||
    v.height < 2 ||
    v.width * v.height > 16777216 ||
    !(v.scale > 0 && Number.isFinite(v.scale)) ||
    !Array.isArray(strokes) ||
    !strokes.length ||
    strokes.some(
      ({ line, argb, layer, layerBounds }) =>
        (layer !== undefined && typeof layer !== "string" && !Number.isSafeInteger(layer)) ||
        (layerBounds !== undefined && (!layerBounds ||
          ![layerBounds.left, layerBounds.top, layerBounds.right, layerBounds.bottom].every(Number.isFinite) ||
          layerBounds.left > layerBounds.right || layerBounds.top > layerBounds.bottom)) ||
        !line ||
        line.kind !== "line" ||
        !Number.isFinite(line.thicknessScale) ||
        (argb !== undefined && !uint(argb, 0xffffffff)) ||
        (line.grainOrigin !== undefined &&
          ![line.grainOrigin.dx, line.grainOrigin.dy].every(Number.isFinite)) ||
        !Number.isInteger(line.tool) ||
        !Number.isInteger(line.color) ||
        !Number.isFinite(line.startingLength) ||
        !Array.isArray(line.points) ||
        !line.points.length ||
        line.points.some(
          (p) =>
            !Number.isFinite(p.x) ||
            !Number.isFinite(p.y) ||
            !uint(p.width, 65535) ||
            !uint(p.speed, 65535) ||
            !uint(p.pressure, 255) ||
            !uint(p.direction, 255),
        ),
    )
  )
    throw Error("Expected a camera and non-empty ink strokes");
  return scene;
}
if (values.coverage !== undefined && (!values.coverage || values.replay !== undefined ||
    (values.out && resolve(values.out) === resolve(values.coverage))))
  throw Error("Use --coverage with a generated run and a separate output file");
const input = values.replay === undefined ? undefined : await Bun.file(values.replay).json();
if (values.replay !== undefined && (!input || typeof input !== "object" ||
    (input.gpu !== undefined && typeof input.gpu !== "boolean") ||
    (input.fresh !== undefined && typeof input.fresh !== "boolean") ||
    (input.seed !== undefined && !uint(input.seed, 0xffffffff)) ||
    (input.iteration !== undefined && (!Number.isSafeInteger(input.iteration) || input.iteration < 1))))
  throw Error("Invalid replay metadata");
const textMode = !!(values.text || input?.history);
const pages = values.pages;
if (pages !== undefined && (!pages || !textMode || values.replay !== undefined || values.fresh))
  throw Error("Use --pages with a guided --text run and a new directory");
if (input?.profile !== undefined && (!textMode || typeof input.profile !== "string" || !/^[0-9a-f]{64}$/.test(input.profile)))
  throw Error("Invalid replay profile");
if (textMode && (values.gpu || input?.gpu))
  throw Error("The text explorer checks the reference and worker. Use --gpu separately.");
const replay = values.replay === undefined || textMode ? undefined : readCase(input);
// Install before loading either implementation. Replay skips the transform.
if (values.replay === undefined) instrument(textMode);
const { Pen, RmDocument } = await import("@weft/rm-format");
const { canRetainStroke } = await import("../../src/lib/tldraw/retained-pens");
const { explorer, shrink } = await import("./scenes");
const { snapshotEntries } = await import("../../../../packages/rm-ink/src/paper-pro/eraser-stroke");
const { beginPaperProLayer, isSavedEditTool, paperProTileSize, rasterizePaperProInk, progressivePaperProInk, retainPaperProInk, supportsPaperProStroke } = await import("@weft/rm-ink/paper-pro");
const { paintReturnedInk, returnSurface } = await import("../../src/lib/tldraw/return-ink");
if (replay?.backdrop !== undefined) {
  // Regenerate bounds from the saved tree. Replaying already-flattened
  // strokes would keep the old bug even after the traversal was fixed.
  const b = replay.backdrop;
  if (!b || !uint(b.start, 1) || typeof b.page !== "string" || b.page.length > 65536)
    throw Error("Invalid backdrop probe");
  const { strokesFor } = await import("./strokes");
  replay.strokes = strokesFor(RmDocument.parse(Buffer.from(b.page, "base64")));
  readCase(replay);
}
if (replay?.strokes.some(({ line, argb }) => !supportsPaperProStroke(line, argb)))
  throw Error("Unsupported replay stroke");
const erasing = values.erasers || replay?.strokes.some(s => isSavedEditTool(s.line.tool));
if (erasing && (textMode || values.gpu || replay?.gpu)) throw Error("Saved erasers use the ink worker. Omit --text and --gpu.");
const erasers = erasing ? await import("./eraser-scenes") : undefined;
let restored = 0;
const { compiledInk } = await import("@weft/rm-ink/paper-pro/compiled");
const paint = compiledInk(
  new WebAssembly.Module(
    await Bun.file(join(import.meta.dir, "../../../../packages/rm-ink/native/ink.wasm")).arrayBuffer(),
  ),
);

function check({ strokes, camera, pan, backdrop }: Scene, frame?: TextFrame) {
  const { width, height } = camera;
  const expected = rasterizePaperProInk(strokes, camera);
  const middle = height >> 1;
  if (expected.length !== width * height * 4) throw Error("Missing reference pixels");
  function compare(mode: string, ref: Uint8ClampedArray, out: Uint8ClampedArray, region?: NativeRasterRegion) {
    const { left, top, right, bottom } = region ?? { left: 0, top: 0, right: width, bottom: height };
    const stride = (right - left) * 4;
    if (out.length !== stride * (bottom - top)) throw Error("Missing pixels for " + mode);
    for (let y = top; y < bottom; y++) {
      const dst = (y - top) * stride, src = (y * width + left) * 4;
      for (let i = 0; i < stride; i++) {
        if (out[dst + i] !== ref[src + i]) return {
          mode, x: left + (i >> 2), y, channel: i % 4,
          actual: out[dst + i], expected: ref[src + i],
        };
      }
    }
  }
  const probe = erasers?.restoredPixel({ strokes, camera, backdrop });
  if (probe) {
    restored++;
    const { start, left, top } = probe;
    const index = (top * width + left) * 4;
    const issue = compare("erased backdrop", rasterizePaperProInk(strokes.slice(0, start), camera),
      expected.subarray(index, index + 4), { left, top, right: left + 1, bottom: top + 1 });
    if (issue) return issue;
  }
  // A subpixel pan moves the ink. It must never move the tile's byte
  // addresses off the pixel grid. The compiled worker declines this view.
  if (pan && strokes.some(({ line }) => line.tool === Pen.SHADER)) {
    const view = { ...camera, x: camera.x + pan.x, y: camera.y + pan.y };
    const shaderGrid = { x: Math.round(view.x), y: Math.round(view.y), ...paperProTileSize(view) };
    const control = rasterizePaperProInk(strokes, { ...view, shaderGrid });
    const retained = retainPaperProInk(strokes, view);
    const issue = compare("subpixel pan", control, rasterizePaperProInk(strokes, view))
      ?? compare("retained pan", control, retained())
      ?? compare("repeated pan", control, retained());
    if (issue) return issue;
  }
  // Text edits can invalidate a rectangle without changing the ink. Capture
  // from a partial paint, expand to the whole page and reuse on new backing.
  const left = Math.abs(camera.x) % Math.ceil(width / 3);
  const top = Math.abs(camera.y) % Math.ceil(height / 3);
  const first = { left, top, right: width, bottom: height };
  const second = {
    left: Math.abs(camera.y) % Math.ceil(width / 3),
    top: Math.abs(camera.x) % Math.ceil(height / 3),
    right: width - left, bottom: height - top,
  };
  const retained = retainPaperProInk(strokes, camera);
  function crop(mode: string, ref: Uint8ClampedArray, backing: Uint8ClampedArray, region: NativeRasterRegion) {
    const painted = retained(backing, region);
    // The notes worker presents frame.data, ignoring the return value.
    return compare(mode, ref, painted, region) ??
      (painted === backing ? undefined : compare(mode + "-backing", ref, backing, region));
  }
  const patchSize = (width - left) * (height - top) * 4;
  const captured = crop("capture", expected, new Uint8ClampedArray(patchSize).fill(255), first)
    ?? compare("retained", expected, retained());
  if (captured) return captured;
  // Vary both coordinates to detect a wrong stride through translucent ink.
  function background({ left, top, right, bottom }: NativeRasterRegion) {
    const stride = right - left;
    const pixels = new Uint8ClampedArray(stride * (bottom - top) * 4);
    for (let i = 0; i < pixels.length; i += 4) {
      pixels[i] = (left + (i >> 2) % stride) & 255;
      pixels[i + 1] = (top + Math.floor((i >> 2) / stride)) & 255;
      pixels[i + 2] = 128;
      pixels[i + 3] = 255;
    }
    return pixels;
  }
  const changed = rasterizePaperProInk(strokes, camera, background({ left: 0, top: 0, right: width, bottom: height }));
  const repaint = crop("repaint", changed, background(second), second);
  if (repaint) return repaint;
  if (frame?.bounds && camera.scale === 1) {
    // Exercise both sides of a movable seam on a bounded surface. Build
    // the control directly from the page placement and the text anchor.
    const view = { ...camera, landscape: true };
    const bounds = {
      left: second.left - view.x, top: second.top - view.y,
      right: second.right - view.x, bottom: second.bottom - view.y,
    };
    const area = returnSurface(bounds, view);
    if (!area) return { mode: "missing return surface" };
    const local = strokes.map(({ line, argb, layer, layerBounds }) => ({
      argb, layer, layerBounds: layerBounds && {
        left: layerBounds.left - bounds.left, top: layerBounds.top - bounds.top,
        right: layerBounds.right - bounds.left, bottom: layerBounds.bottom - bounds.top,
      }, line: {
        ...line,
        grainOrigin: { dx: frame.dx - bounds.left, dy: frame.dy - bounds.top },
        points: line.points.map(p => ({ ...p, x: p.x - bounds.left, y: p.y - bounds.top })),
      },
    }));
    const blank = background({ left: 0, top: 0, right: width, bottom: height });
    const control = rasterizePaperProInk(strokes, view, blank.slice());
    const w = second.right - second.left, h = second.bottom - second.top;
    const column = rasterizePaperProInk(local, { ...view, x: 0, y: 0, width: w, height: h }, background(second));
    for (let y = 0; y < h; y++) control.set(column.subarray(y * w * 4, (y + 1) * w * 4),
      ((y + second.top) * width + second.left) * 4);
    paintReturnedInk(strokes, view, blank, area);
    const difference = compare("returned ink", control, blank);
    if (difference) return difference;
  }
  if (strokes.length > 1) {
    // Cover previews read a new opaque RGBA buffer between native batches.
    // With no intervening paint, every split must preserve the ordered result.
    const state = {};
    // A later one-stroke batch cannot infer the background before a bare
    // eraser's group. Announce each entry while the full order is available.
    const entries = snapshotEntries(strokes);
    let frame = new Uint8ClampedArray(expected.length).fill(255);
    for (const [index, stroke] of strokes.entries()) {
      if (index) frame = frame.slice();
      if (entries?.has(index)) beginPaperProLayer(stroke.layer, frame, state, camera, stroke.layerBounds);
      const passes = progressivePaperProInk([stroke], camera, frame, state);
      while (!passes.next().done) {}
    }
    const issue = compare("progressive", expected, frame);
    if (issue) return issue;
  }
  for (const [mode, top, end] of [
    ["worker", 0, height],
    ["band", 0, middle],
    ["band", middle, height],
    ["sheet", 0, height],
  ] as const) {
    const out = paint(
      strokes,
      { ...camera, height: end - top, y: camera.y - top },
      mode === "sheet" ? {} : undefined,
    );
    if (!out || out.length !== width * (end - top) * 4) throw Error("Missing worker pixels");
    if (mode === "sheet") {
      const pixels = new Uint32Array(expected.buffer, expected.byteOffset, width * height);
      for (let i = 0; i < pixels.length; i++) if (pixels[i] === 0xffffffff) pixels[i] = 0;
    }
    const issue = compare(mode, expected, out, { left: 0, top, right: width, bottom: end });
    if (issue) return issue;
  }

  // A stationary nib can change width or pressure before it moves. Removing
  // those earlier samples must leave the opening edge in the same place.
  // This catches bugs that agree across the worker and the JS implementation.
  for (const stroke of strokes) {
    const { points, tool } = stroke.line;
    if (tool !== Pen.PAINTBRUSH_2 && tool !== Pen.MARKER_2) continue;
    const a = points[0]!;
    const moving = points.findIndex(p => p.x !== a.x || p.y !== a.y);
    if (moving < 2) continue;
    const reduced = { ...stroke, line: { ...stroke.line, points: points.slice(moving - 1) } };
    const issue = compare("stationary nib", rasterizePaperProInk([reduced], camera),
      rasterizePaperProInk([stroke], camera));
    if (issue) return issue;
  }

  // Inside ONE highlighter stroke the mask takes the maximum coverage.
  // Tracing the same closed path twice must leave the mask unchanged.
  for (const stroke of strokes) {
    const { points, tool } = stroke.line;
    if ((tool !== Pen.HIGHLIGHTER_2 && tool !== Pen.HIGHLIGHTER_1) || points.length < 3) continue;
    const a = points[0]!,
      b = points.at(-1)!;
    if (Math.hypot(a.x - b.x, a.y - b.y) * camera.scale < 1 / 64) continue;
    const lap = (path: typeof points) =>
      rasterizePaperProInk([{ ...stroke, line: { ...stroke.line, points: path } }], camera);
    const issue = compare("lap", lap([...points, a]), lap([...points, ...points, a]));
    if (issue) return issue;
  }
}

const gpu = values.gpu || replay?.gpu ? await (await import("./browser")).openInkBrowser() : undefined;
let gpuScenes = 0;
async function inspect(scene: Scene) {
  const issue = check(scene);
  if (issue || !gpu || !scene.strokes.every(canRetainStroke)) return issue;
  gpuScenes++;
  const result = await gpu.page.evaluate((s) => window.exploreInkProbe(s), scene);
  if (result) return { mode: "WebGL", ...result };
}

async function run() {
  const draw = erasers ? erasers.eraserExplorer(seed) : explorer(seed),
    corpus: Scene[] = [];
  resetHits();
  let covered = 0;
  for (let i = 0; i < (replay ? 1 : runs); i++) {
    const scene = replay ?? draw(corpus);
    const failure = await inspect(scene);
    const feedback = replay ? undefined : record();
    if (failure) {
      const same = (issue: typeof failure | undefined) =>
        issue?.mode === failure.mode &&
        (!("step" in failure) || ("step" in issue && issue.step === failure.step));
      // Keep the entire visibility probe. Its hidden lines have no
      // flattened counterpart and a point deletion would change the oracle.
      const small = replay ?? (scene.backdrop ? scene : await shrink(scene, async (candidate) => same(await inspect(candidate))));
      const result = await inspect(small);
      if (!same(result)) throw Error("Mismatch did not reproduce: " + JSON.stringify(failure));
      const origin = replay
        ? { seed: replay.seed, iteration: replay.iteration, fresh: replay.fresh }
        : { seed, iteration: i + 1, fresh: values.fresh };
      const data = JSON.stringify({ ...small, ...origin, gpu: failure.mode === "WebGL" });
      console.error(
        JSON.stringify({
          ...origin,
          replay: values.replay,
          camera: small.camera,
          ...result,
          original: replay ? undefined : { camera: scene.camera, ...failure },
        }),
      );
      if (values.out) {
        await Bun.write(values.out, data + "\n");
        console.error("Saved " + values.out);
      } else console.error(data);
      process.exitCode = 1;
      return;
    }
    if (feedback) {
      if (feedback.novel && !values.fresh) corpus.push(scene);
      covered = feedback.covered;
    }
  }
  if (gpu && !gpuScenes) throw Error("No WebGL-eligible scenes");
  console.log(
    replay ? "Replay matched" : JSON.stringify({ seed, runs, fresh: values.fresh, covered, ...functionSummary(), parents: corpus.length, gpuScenes, restored: erasers ? restored : undefined }),
  );
}
async function runText(replay?: TextScene & Origin & { profile?: string }) {
  const { reduceText, textExplorer, validateTextScene } = await import("./text-scenes");
  if (values.replay !== undefined) validateTextScene(replay!);
  // A private font profile stays outside the checkout and applies to this process only.
  const path = process.env.WEFT_INK_FONT_PROFILE;
  let profile: string | undefined;
  if (path) {
    const contents = await Bun.file(path).text();
    const data = JSON.parse(contents);
    if (!data?.advances || !data.staticAdvances || !data.kerning) throw Error("Invalid font profile");
    profile = new Bun.CryptoHasher("sha256").update(contents).digest("hex");
    Bun.plugin({
      name: "local-font-profile",
      setup(build) {
        build.onLoad({ filter: /\/native-font-profile\.generated\.json$/ }, () => ({ exports: { default: data }, loader: "object" }));
      },
    });
  }
  if (replay && profile !== replay.profile) throw Error("Replay needs the same WEFT_INK_FONT_PROFILE setting");
  console.debug = () => {}; // Skip the editor's per-frame timers in CLI output.
  const { inspectHistory } = await import("./text-history");
  const draw = textExplorer(seed), corpus: TextScene[] = [];
  if (pages) mkdirSync(pages);
  resetHits();
  let covered = 0, textCovered = 0, editCovered = 0, frames = 0, declinedDeletes = 0;
  let distinctDeletedTargets = 0;
  const textPaths = { layout: 0, glyphs: 0, browserFallback: 0, unsupported: 0 };
  for (let i = 0; i < (replay ? 1 : runs); i++) {
    const scene = replay ?? draw(corpus);
    let last: TextFrame | undefined;
    const issue = inspectHistory(scene, (s, frame) => {
      if (pages) last = frame;
      frames++;
      if (frame.separateTarget === "letters") distinctDeletedTargets++;
      textPaths[frame.textPath]++;
      return check(s, frame);
    }, () => { declinedDeletes++ });
    const feedback = replay ? undefined : record();
    if (issue) {
      const small = replay ?? reduceText(scene, c => inspectHistory(c, check)?.mode === issue.mode);
      const result = inspectHistory(small, check);
      if (result?.mode !== issue.mode) throw Error("Text mismatch did not reproduce");
      const origin = replay ? { seed: replay.seed, iteration: replay.iteration, fresh: replay.fresh }
        : { seed, iteration: i + 1, fresh: values.fresh };
      console.error(JSON.stringify({ ...origin, ...result, original: replay ? undefined : issue }));
      const data = JSON.stringify({ ...small, ...origin, profile });
      if (values.out) {
        await Bun.write(values.out, data + "\n");
        console.error("Saved " + values.out);
      } else console.error(data);
      process.exitCode = 1;
      return;
    }
    if (feedback) {
      covered = feedback.covered;
      textCovered = feedback.textCovered;
      editCovered = feedback.editCovered;
      if (feedback.novel && !values.fresh) {
        corpus.push(scene);
        if (pages) {
          if (!last) throw Error("Missing page for retained history");
          const file = join(pages, String(i + 1).padStart(6, "0"));
          const meta = { ...scene, seed, iteration: i + 1, profile };
          writeFileSync(file + ".rm", last.doc.serialize(), { flag: "wx" });
          writeFileSync(file + "-reopened.rm", last.saved.serialize(), { flag: "wx" });
          writeFileSync(file + ".json", JSON.stringify(meta) + "\n", { flag: "wx" });
          // Exporting a file also calls instrumented code. Keep those visits
          // out of the next history's coverage and parent selection.
          resetHits();
        }
      }
    }
  }
  if (!replay && (!textCovered || !editCovered)) throw Error("Missing text or edit coverage");
  const result = declinedDeletes
    ? `Replay matched with ${declinedDeletes} declined deletion${declinedDeletes === 1 ? "" : "s"}`
    : "Replay matched";
  const separate = distinctDeletedTargets ? `. The number of edits with different surviving targets was ${distinctDeletedTargets}.` : "";
  console.log(replay ? result + separate : JSON.stringify({
    seed, runs, frames, textPaths, declinedDeletes, distinctDeletedTargets, fresh: values.fresh, covered, ...functionSummary(), textCovered, editCovered, parents: corpus.length, profile,
  }));
}

try {
  if (textMode) {
    await runText(input);
  }
  else await run();
  if (values.coverage) await Bun.write(values.coverage, JSON.stringify(coverage(), null, 2) + "\n");
  // The editor SDK installs a long-lived timer even without a browser.
  if (textMode) process.exit(process.exitCode ?? 0);
} finally {
  await gpu?.browser.close();
}

// Render in an isolated browser without a server, credentials or tablet.
import { strictEqual } from "node:assert";
import { join } from "node:path";
import { checkInkSurfaces, openInkBrowser } from "./browser";
import type { NativeCamera } from "@weft/rm-ink/paper-pro";
import { END_MARKER, PaperProPen, Pen, PenColor, RmDocument } from "@weft/rm-format";
import type { Render } from "./gpu-render";
import { generatedCases, generatedBounds, generatedCamera } from "./generated";
import { fixtures, upstream } from "./upstream";
import rows from "./paper-pro/captures.json";
import cases from "./cases.json";

const root = import.meta.dir;
const { browser, page } = await openInkBrowser();
try {
  async function zoom(name: string, input: Uint8Array, views: NativeCamera[]) {
    const data = Buffer.from(input).toString("base64");
    try {
      await page.evaluate(({ data, views }) => window.zoomInkProbe(data, views), { data, views });
    } catch (cause) {
      throw Error(name, { cause });
    }
  }

  const authorUuid = "88d9ec19-979a-4d44-8056-bfd889d42f93";
  const sample = { width: 64, speed: 60, pressure: 190, direction: 0 };
  async function turn(name: string, paths: [number, number][][], view: NativeCamera, tool = Pen.MARKER_2) {
    const doc = RmDocument.empty(authorUuid);
    doc.appendLines(paths.map(points => ({
      kind: "line" as const, tool, color: PenColor.BLACK, thicknessScale: 2,
      startingLength: 0, moveId: null, timestamp: END_MARKER,
      points: points.map(([x, y]) => ({ ...sample, x, y })),
    })), { authorUuid });
    const turned = { ...view, landscape: !view.landscape };
    await zoom(name, doc.serialize(), [view, { ...view, y: view.y - 1 }, turned, { ...turned, y: turned.y + 1 }, view]);
  }
  // At 2× the portrait seam crosses x = 810. An unclipped mesh paints
  // black at (66,77) where the clipped triangles leave white.
  await turn("Marker at the second tile", [
    [[408.3570861816406, 82.31582641601562], [401.6429138183594, 117.68417358398438]],
  ], { width: 140, height: 140, scale: 2, rasterScale: 2, x: -740, y: -130, landscape: true });
  // Both strokes stay on the mesh. Only the landscape tile at (0,0) contains both.
  await turn("Retained tile with a shared origin", [
    [[770, 140], [778, 180]], [[845, 140], [853, 180]],
  ], { width: 196, height: 152, scale: 1, x: -730, y: -110 });
  // Reversing direction keeps the stroke on the row path in both orientations.
  await turn("Retained rows across a horizontal seam", [
    [[118, 747], [156, 832], [183, 785], [230, 868]],
  ], { width: 196, height: 152, scale: 1, x: -90, y: -738 });
  await turn("Pencil at the lower edge of each tile", [
    [[80, 799], [140, 799]], [[160, 809], [220, 809]],
    [[80, 1069], [140, 1069]], [[160, 1079], [220, 1079]],
  ], { width: 180, height: 320, scale: 1, x: -60, y: -777 }, PaperProPen.PENCIL_2);

  // The first two x coordinates round to the same float32 only in the landscape tile.
  const projected = RmDocument.empty(authorUuid);
  for (const [i, tool] of [Pen.MARKER_2, Pen.PAINTBRUSH_2].entries()) {
    const start = { ...sample, x: -7000, y: 5000 + i * 4096, width: 1024, speed: 640, pressure: 40 };
    const next = { ...start, x: start.x + 1 / 64, width: 8192, speed: 16, pressure: 230 };
    projected.appendLine({
      kind: "line", tool, color: PenColor.BLACK, thicknessScale: 2, startingLength: 13.25,
      moveId: null, timestamp: END_MARKER, points: [start, next, { ...next, x: -2000 }],
    }, { authorUuid });
  }
  const crop = { width: 64, height: 50, x: 50, y: 0, scale: 1 / 256 };
  await zoom("Coincident projected samples", projected.serialize(), [crop, { ...crop, landscape: true }, crop]);

  // These saved steps survive as two distinct points. On the first
  // tile column the retained row shader sees very large grain coordinates.
  for (const [exponent, scale, w0, w1, s0, s1] of [
    [-75, 1.25, 58, 235, 360, 1023],
    [-45, 1.25, 58, 235, 72, 72],
    [-38, 0.75, 85, 181, 121, 121],
  ] as const) {
    const doc = RmDocument.empty(authorUuid);
    const y = -252.7998046875;
    doc.appendLine({
      kind: "line", tool: Pen.PAINTBRUSH_2, color: PenColor.BLACK, thicknessScale: 1,
      startingLength: 0, moveId: null, timestamp: END_MARKER,
      points: [
        { x: 0, y, width: w0, pressure: 191, speed: s0, direction: 11 },
        { x: 2 ** exponent, y, width: w1, pressure: 204, speed: s1, direction: 252 },
        { x: 0.4, y: y + 1.2, width: 12, pressure: 1, speed: 7, direction: 207 },
      ],
    }, { authorUuid });
    const view = { width: 64, height: 128, x: 0, y: Math.round(-y * scale) + 64, scale };
    await zoom(`Paintbrush first column 2^${exponent}`, doc.serialize(), [view, { ...view, y: view.y - 1 }, view]);
  }

  // The saved pen is wider than the bounds used to pick a tile. At the
  // seam an adjacent zoom can admit the nib or leave this tile blank.
  for (const [x, offset, scale] of [[-677, 810, 1.2], [673, -810, 1.2], [898, -810, 0.9]] as const) {
    const seam = RmDocument.empty(authorUuid);
    seam.appendLine({
      kind: "line", tool: PaperProPen.BALLPOINT_2, color: PenColor.BLACK, thicknessScale: 1,
      startingLength: 0, moveId: null, timestamp: END_MARKER,
      points: [90, 114].map(y => ({ x, y, width: 100, pressure: 151, speed: 32, direction: 31 })),
    }, { authorUuid });
    const view = { width: 120, height: 180, scale, x: offset, y: 0 };
    await zoom("Fractional tile entry", seam.serialize(), [
      view, { ...view, scale: Math.fround(scale) }, { ...view, x: offset + 1 }, view,
    ]);
  }

  const focus: Record<string, [number, number]> = {
    "boundaries-1": [610, 200],
    "boundaries-2": [76, 845],
    "boundaries-3": [-656, 1080],
    "boundaries-4": [-650, 1080],
  };
  for (const { name, input } of generatedCases()) {
    const [x, y] = focus[name] ?? [-580, 1080];
    const views = [1, 1.375, 1.4, 1.5, 2, 3.5].map((scale) => ({
      width: 303, height: 217, scale, rasterScale: scale,
      x: 151 + Math.round(-x * scale), y: 108 - Math.round(y * scale),
    }));
    await zoom(name, input, views);
  }
  console.log("WebGL matched the reference through page turns and on 31 generated pages at six zooms.");

  let mesh = 0,
    worker = 0;
  async function check(name: string, input: Uint8Array, path: string, view: NativeCamera, bounds: number[]) {
    const args: Parameters<Render> = [
      Buffer.from(input).toString("base64"),
      Buffer.from(await Bun.file(path).bytes()).toString("base64"),
      view,
      bounds,
    ];
    try {
      const result = await page.evaluate((args) => window.renderInkProbe(...args), args);
      if (result === "worker") worker++;
      else if (result === "mesh") mesh++;
      else throw Error("No renderer result");
    } catch (cause) {
      throw Error(name, { cause });
    }
  }
  for (const { input, sample, bounds } of cases) {
    await check(
      sample,
      await Bun.file(join(root, "inputs", input + ".rm")).bytes(),
      join(root, "../../static/ink/pages", sample + "-paper-pro.png"),
      { ...generatedCamera, x: 822, y: -6 },
      bounds,
    );
  }
  for (const { name, input, path } of generatedCases())
    await check(name, input, path, generatedCamera, [...generatedBounds]);
  for await (const { file, id, inkOnly } of fixtures()) {
    if (!inkOnly) continue;
    const row = rows.find((r) => r.file === file)!;
    await check(
      file,
      await Bun.file(join(upstream, file)).bytes(),
      join(root, "paper-pro", id + ".png"),
      { ...generatedCamera, scale: 1620 / row.width },
      [125, row.top, 1530, 1990],
    );
  }
  strictEqual(mesh, 101);
  strictEqual(worker, 1);
  console.log(
    `${mesh} WebGL crops matched Paper Pro. ${worker} anchored page uses the worker and is checked by bench:ink.`,
  );
  await checkInkSurfaces(page);
  console.log("Worker bands, a retained page turn and the landscape cover matched fresh renders.");
} finally {
  await browser.close();
}

// Render in an isolated browser without a server, credentials or tablet.
import { strictEqual } from "node:assert";
import { join } from "node:path";
import { openInkBrowser } from "./browser";
import type { NativeCamera } from "@weft/rm-ink/paper-pro";
import { END_MARKER, Pen, PenColor, RmDocument } from "@weft/rm-format";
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

  // At 2× this segment crosses x = 810 in raster space. The old mesh
  // painted black at (66,77) where the clipped triangles left white.
  const authorUuid = "88d9ec19-979a-4d44-8056-bfd889d42f93";
  const marker = RmDocument.empty(authorUuid);
  const sample = { width: 64, speed: 60, pressure: 190, direction: 0 };
  marker.appendLines([{
    kind: "line", tool: Pen.MARKER_2, color: PenColor.BLACK, thicknessScale: 2,
    startingLength: 0, moveId: null, timestamp: END_MARKER,
    points: [
      { ...sample, x: 408.3570861816406, y: 82.31582641601562 },
      { ...sample, x: 401.6429138183594, y: 117.68417358398438 },
    ],
  }], { authorUuid });
  await zoom("Marker at the second tile", marker.serialize(), [
    { width: 140, height: 140, scale: 2, rasterScale: 2, x: -740, y: -130 },
  ]);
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
  console.log("WebGL matched the reference on the marker and 31 generated pages at six zooms.");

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
} finally {
  await browser.close();
}

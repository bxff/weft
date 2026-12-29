import { checkPaperSurface } from "./pdf-surface";
import { createRoot } from "react-dom/client";
import { atom, EditorProvider, type Editor } from "tldraw";
import { END_MARKER, PaperProPen, Pen, PenColor, RmDocument, type Line } from "@weft/rm-format";
import { paperProRasterScale } from "@weft/rm-ink";
import { rasterizePaperProInk, type NativeStroke } from "@weft/rm-ink/paper-pro";
import { renderCover } from "../../src/lib/cover-render";
import type { StudioController } from "../../src/lib/tldraw/controller";
import { PaperProInk } from "../../src/lib/tldraw/PaperProInk";

declare const INK_WORKER_URL: string;
declare global {
  interface Window {
    checkInkWorker(): Promise<void>;
    checkInkCover(): Promise<void>;
  }
}

// Negative X selects a different tile origin when the page turns.
const marker: Line = {
  kind: "line", tool: Pen.MARKER_2, color: PenColor.BLACK, startingLength: 0,
  thicknessScale: 1, timestamp: END_MARKER, moveId: null,
  points: [
    { x: -625, y: 300, speed: 192, direction: 0, width: 64, pressure: 190 },
    { x: -185, y: 331, speed: 248, direction: 10, width: 72, pressure: 220 },
  ],
};

function compare(step: string, actual: ImageData, expected: Uint8ClampedArray) {
  const at = expected.findIndex((byte, i) => byte !== actual.data[i]);
  if (at >= 0 || actual.data.length !== expected.length)
    throw Error(JSON.stringify({ step, at, expected: expected[at], actual: actual.data[at] }));
}

window.checkInkWorker = async () => {
  const host = document.body.appendChild(document.createElement("div"));
  host.style.cssText = "position:fixed;inset:0";
  const root = createRoot(host);
  const turned = atom("landscape", false);
  let z = 226 / 144;
  const x = () => turned.get() ? 1074 : 810;
  const listen = () => () => {};
  const editor = {
    getCamera: () => ({ x: x() / z, y: 0, z, meta: {} }),
    getViewportScreenBounds: () => ({ x: 0, y: 0, w: turned.get() ? 2154 : 1632, h: turned.get() ? 1632 : 2154 }),
    getContainer: () => host,
    store: { listen, sideEffects: { registerAfterChangeHandler: listen } },
  } as unknown as Editor;

  // An anchored pencil selects the worker. The 160th stroke enables parallel bands.
  const all: NativeStroke[] = Array.from({ length: 160 }, (_, i) => ({
    line: {
      ...marker, color: PenColor.HIGHLIGHT,
      ...(i === 0 && { tool: PaperProPen.PENCIL_2, grainOrigin: { dx: 5, dy: 5 } }),
      points: marker.points.map((p, j) => ({ ...p, x: -625 + j * 40, y: 200 + i * 4 + j, width: 16 })),
    },
    argb: 0xff0077ff,
  }));
  let strokes = all.slice(0, 159);
  const controller = {
    initialCameraReady: atom("ready", true),
    paperProInkScene: () => ({ strokes }),
  } as unknown as StudioController;

  async function frame(step: string) {
    const until = performance.now() + 10_000;
    while (performance.now() < until) {
      await new Promise(requestAnimationFrame);
      const canvas = host.querySelector<HTMLCanvasElement>("canvas[data-camera]");
      if (!canvas) continue;
      const camera = JSON.parse(canvas.dataset.camera!);
      if (camera.landscape !== turned.get() || camera.scale !== paperProRasterScale(z)) continue;
      if (camera.height !== (turned.get() ? 1620 : 2154)) throw Error("Wrong paper height at " + step);
      const m = new DOMMatrix(canvas.style.transform);
      // Compare the whole viewport. Using the worker crop as our reference
      // would hide any ink its culling or prepaint bounds discarded.
      const { width, height } = camera;
      const view = new OffscreenCanvas(width, height).getContext("2d")!;
      view.drawImage(canvas, m.e, m.f);
      const expected = rasterizePaperProInk(strokes, camera);
      // The worker makes white paper transparent before transferring its bitmap.
      const words = new Uint32Array(expected.buffer);
      for (let i = 0; i < words.length; i++) if (words[i] === 0xffffffff) words[i] = 0;
      if (!words.some(Boolean)) throw Error("No ink in " + step);
      compare(step, view.getImageData(0, 0, width, height), expected);
      return;
    }
    throw Error("No published ink for " + step);
  }

  const original = window.Worker;
  window.Worker = class extends Worker {
    constructor(_url: string | URL, options?: WorkerOptions) {
      super(INK_WORKER_URL, options);
    }
  };
  try {
    root.render(<EditorProvider editor={editor}><PaperProInk controller={controller} confirmedBlank /></EditorProvider>);
    await frame("159 strokes");
    strokes = all;
    controller.onPaperProInkImported!();
    await frame("160 strokes");
    strokes = all.map(s => ({ ...s, argb: 0xff990011 }));
    controller.onPaperProInkImported!();
    await frame("same lines, new ARGB");
    turned.set(true);
    await frame("turn covered view");
    strokes = strokes.slice(0, 159);
    controller.onPaperProInkImported!();
    await frame("back to 159 strokes");

    // Only the eraser's group changes. The packed lines and colours are
    // identical, but the second snapshot now includes the blue line.
    const erase = { ...marker, tool: Pen.ERASER, points: marker.points.map(p => ({ ...p, width: 160 })) };
    const layerBounds = { left: -650, right: -160, top: 270, bottom: 360 };
    strokes = [all[0]!, { line: { ...marker, color: PenColor.BLUE }, layer: "a", layerBounds },
      { line: erase, layer: "a", layerBounds }];
    controller.onPaperProInkImported!();
    await frame("erase in same group");
    strokes = [...strokes.slice(0, 2), { line: erase, layer: "b", layerBounds }];
    controller.onPaperProInkImported!();
    await frame("erase in next group");
    // The dashed nib can extend beyond the packed line bounds at low zoom.
    z = 0.1;
    for (const tool of [Pen.ERASER_AREA, Pen.ZOOM, Pen.SELECTION]) {
      strokes = [{ line: {
        ...marker, tool,
        points: marker.points.map((p, i) => ({ ...p, x: 400 + i * 800, y: 620, width: 12 })),
      } }];
      controller.onPaperProInkImported!();
      await frame("zoomed-out outline " + tool);
    }
    await checkPaperSurface();
  } finally {
    root.unmount();
    host.remove();
    window.Worker = original;
  }
};

window.checkInkCover = async () => {
  const authorUuid = "88d9ec19-979a-4d44-8056-bfd889d42f93";
  const doc = RmDocument.empty(authorUuid);
  doc.appendLine(marker, { authorUuid });
  // The upper line and its eraser should leave the original marker intact.
  const parentId = doc.createLayer("overlay", { authorUuid });
  doc.appendLine({ ...marker, color: PenColor.RED }, { authorUuid, parentId });
  doc.appendLine({ ...marker, tool: Pen.ERASER, points: marker.points.map(p => ({ ...p, width: 320 })) },
    { authorUuid, parentId });
  doc.blocks.push({
    type: "sceneInfo", version: { min: 0, current: 1 }, extraData: new Uint8Array(),
    currentLayer: { timestamp: END_MARKER, value: END_MARKER }, backgroundVisible: null,
    rootDocumentVisible: null, paperSize: [1620, 2160],
  });
  const page = { doc: RmDocument.parse(doc.serialize()), landscape: true, template: "Blank", source: undefined, overlay: { shapes: [] } };
  const png = await renderCover(page, async () => undefined, new AbortController().signal);
  if (!png) throw Error("Missing cover");
  const image = await createImageBitmap(new Blob([new Uint8Array(png)], { type: "image/png" }));
  if (image.width !== 384 || image.height !== 288) throw Error("Unexpected cover dimensions");

  // Match the cover's two-to-one resampling after painting one fresh frame.
  const full = Object.assign(document.createElement("canvas"), {width: 768, height: 576});
  const pixels = new ImageData(768,576);
  const camera = { x: 384, y: 0, width: 768, height: 576, scale: 768 / 2160, landscape: true };
  rasterizePaperProInk([{ line: marker }], camera, pixels.data.fill(255));
  full.getContext("2d", { willReadFrequently: true })!.putImageData(pixels, 0, 0);
  const small = Object.assign(document.createElement("canvas"), {width: 384, height: 288});
  const ctx = small.getContext("2d")!;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(full, 0, 0, 384, 288);
  const expected = ctx.getImageData(0, 0, 384, 288).data;
  ctx.drawImage(image, 0, 0);
  image.close();
  compare("landscape cover", ctx.getImageData(0, 0, 384, 288), expected);
};

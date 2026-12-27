import { meshSurface } from "../../src/lib/tldraw/scene-mesh";
import { RmDocument } from "@weft/rm-format";
import { rasterizePaperProInk, type NativeCamera } from "@weft/rm-ink/paper-pro";
import { strokesFor } from "./strokes";

const surface = document.createElement("canvas");
const mesh = meshSurface(surface);
const gl = surface.getContext("webgl2")!;

export type Render = (input: string, png: string, view: NativeCamera, bounds: number[]) => Promise<string>;
const bytes = (s: string) => Uint8Array.from(atob(s), (x) => x.charCodeAt(0));
const render: Render = async (input, png, view, [left, top, right, bottom]) => {
  const strokes = strokesFor(RmDocument.parse(bytes(input)));
  if (strokes.some((s) => s.line.grainOrigin)) return "worker";
  const image = await createImageBitmap(new Blob([bytes(png)], { type: "image/png" }), {
    colorSpaceConversion: "none",
  });
  const canvas = new OffscreenCanvas(image.width, image.height);
  if (image.width !== right - left || image.height !== bottom - top) throw Error("Unexpected tablet crop");
  const context = canvas.getContext("2d")!;
  context.drawImage(image, 0, 0);
  image.close();
  const stock = context.getImageData(0, 0, canvas.width, canvas.height).data;
  mesh.load(strokes);
  compare(view, stock, [left, top, right, bottom], "tablet");
  return "mesh";
};

function compare(view: NativeCamera, expected: Uint8ClampedArray, [left, top, right, bottom]: number[], source: string) {
  const { width, height } = view;
  if (surface.width !== width) surface.width = width;
  if (surface.height !== height) surface.height = height;
  mesh.paint(view);
  const pixels = new Uint8Array(width * height * 4);
  gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
  if (gl.isContextLost() || gl.getError() !== gl.NO_ERROR) throw Error("WebGL readback failed");
  let j = 0;
  for (let y = top; y < bottom; y++) {
    for (let x = left; x < right; x++, j += 4) {
      // WebGL starts at the bottom left and returns premultiplied ink on transparency.
      const i = ((height - 1 - y) * width + x) * 4;
      const paper = 255 - pixels[i + 3];
      for (let k = 0; k < 3; k++) {
        const actual = Math.min(255, pixels[i + k] + paper);
        if (actual !== expected[j + k])
          throw Error(`${view.scale}× (${x}, ${y}) channel ${k}: WebGL ${actual}, ${source} ${expected[j + k]}`);
      }
    }
  }
}

// Retain a single loaded scene while the zoom changes, as the editor does.
function zoom(input: string, views: NativeCamera[]) {
  const strokes = strokesFor(RmDocument.parse(bytes(input)));
  if (!strokes.length || strokes.some((s) => s.line.grainOrigin)) throw Error("Expected retained ink");
  mesh.load(strokes);
  for (const view of views) {
    const expected = rasterizePaperProInk(strokes, view);
    compare(view, expected, [0, 0, view.width, view.height], "reference");
  }
}
declare global {
  interface Window {
    renderInkProbe: Render;
    zoomInkProbe: typeof zoom;
  }
}
window.renderInkProbe = render;
window.zoomInkProbe = zoom;

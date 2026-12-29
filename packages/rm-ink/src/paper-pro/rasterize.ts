import { isSavedOverlay, overlaySpans, supportsSavedOverlay } from "./edit-overlay";
import { PAPER_PRO_PERMUTATION } from "./permutation";
import { paperProTileSize } from "./stroke-bounds";
import { PaperProPen, Pen, PenColor, type Line } from "@weft/rm-format";
import { finelinerStrokeSpans } from "./fineliner-stroke";
import {
  beginPaperProLayer, eraserStrokeSpans, restoreLayer, snapshotEntries, supportsSavedEraser, type InkState,
} from "./eraser-stroke";
export { beginPaperProLayer, type InkState } from "./eraser-stroke";
import { highlighterStrokeSpans } from "./highlighter-stroke";
import { isLegacyPen, legacyStrokeSpans, supportsLegacyStroke } from "./legacy-stroke";
import { legacyProfile, paintbrushMasks } from "./legacy-profile";
import { legacyPaintbrushSpans, supportsLegacyPaintbrush } from "./legacy-paintbrush";
import { grainStrokeSpans } from "./marker-stroke";
import { mechanicalPencilStrokeSpans } from "./mechanical-pencil-stroke";
import { pencilStrokeSpans } from "./pencil-stroke";
import { shaderStrokeSpans, type ShaderGrid } from "./shader-stroke";
import type { RasterSpan } from "./stroke-scanline";
import { lookupViewerColor, viewerInkColor, type Rgba } from "./viewer-colors";

export type NativeCamera = {
  width: number;
  height: number;
  scale: number;
  rasterScale?: number;
  landscape?: boolean;
  x: number;
  y: number;
  shaderGrid?: ShaderGrid;
};

export type NativeRasterRegion = { left: number; top: number; right: number; bottom: number };

// Placement is a paint property. The .rm point stream stays anchor-local.
export type NativeStroke = {
  line: Line & { grainOrigin?: { dx: number; dy: number } };
  argb?: number;
  /** Identifies a snapshot entry in paint order. Only a saved eraser needs one. */
  layer?: string | number;
  /** Page-space bounds of the group before tile culling. */
  layerBounds?: NativeRasterRegion;
};

export function placeNativeLine(
  line: Line, dx: number, dy: number, anchor = { dx, dy },
): NativeStroke["line"] {
  const anchored = (anchor.dx || anchor.dy) &&
    (brushForTool[line.tool] === "pencil" || isLegacyPen(line.tool) || line.tool === Pen.PAINTBRUSH_1);
  if (!dx && !dy && !anchored) return line;
  return {
    ...line,
    ...(anchored ? { grainOrigin: anchor } : {}),
    points: line.points.map(p => ({ ...p, x: p.x + dx, y: p.y + dy })),
  };
}

type NativeBrush = "pencil" | "fineliner" | "mechanical-pencil" | "shader" | "grain" | "highlighter";

const brushForTool: Partial<Record<Pen, NativeBrush>> = {
  [PaperProPen.MECHANICAL_PENCIL_2]: "pencil",
  [PaperProPen.PENCIL_2]: "pencil",
  [Pen.FINELINER_1]: "fineliner",
  [Pen.FINELINER_2]: "fineliner",
  // Saved IDs 19 and 20 use the round solid nib with a narrower tile margin.
  [Pen.SOLID_PEN]: "fineliner",
  [Pen.RESERVED_PEN]: "fineliner",
  [Pen.CALLIGRAPHY]: "fineliner",
  [PaperProPen.BALLPOINT_2]: "mechanical-pencil",
  [Pen.SHADER]: "shader",
  [Pen.MARKER_2]: "grain",
  [Pen.PAINTBRUSH_2]: "grain",
  [Pen.HIGHLIGHTER_1]: "highlighter",
  [Pen.HIGHLIGHTER_2]: "highlighter",
};

export function hasPaperProGrain(tool: Pen): boolean {
  const brush = brushForTool[tool];
  return brush === "pencil" || brush === "mechanical-pencil" || brush === "grain" ||
    brush === "shader" || isLegacyPen(tool) || tool === Pen.PAINTBRUSH_1;
}

/** Only pen/colour combinations supported independently of the samples. */
export function supportsPaperProInk(tool: Pen, color: PenColor, argb?: number): boolean {
  return brushForTool[tool] !== undefined && lookupViewerColor(tool, color, argb) !== undefined;
}

/** A single low-pressure sample can change a historical pen from solid to textured. */
export function supportsPaperProStroke(line: Line, argb?: number): boolean {
  if (isSavedOverlay(line.tool)) return supportsSavedOverlay(line, argb);
  if (line.tool === Pen.ERASER) return supportsSavedEraser(line, argb);
  if (line.tool === Pen.PAINTBRUSH_1) return supportsLegacyPaintbrush(line, paintbrushMasks);
  if (isLegacyPen(line.tool)) return supportsLegacyStroke(line, argb, legacyProfile);
  return supportsPaperProInk(line.tool, line.color, argb);
}

type RasterLayer = {
  kind: "copy" | "paintbrush" | "darken" | "source-over" | "multiply" | "add";
  spans: RasterSpan[];
  color: Rgba;
} | { kind: "snapshot"; stroke: NativeStroke; spans: [] }
  | { kind: "restore"; spans: RasterSpan[] }
  | { kind: "overlay"; spans: RasterSpan[] };

function* layers(
  strokes: readonly NativeStroke[],
  camera: NativeCamera,
  table: Uint8Array,
): Generator<RasterLayer> {
  const grid = camera.shaderGrid ?? {
    // Tile spans address whole pixels. Keep the subpixel offset in the point transform.
    x: Math.round(camera.x),
    y: Math.round(camera.y),
    ...paperProTileSize(camera),
  };
  const entries = snapshotEntries(strokes);
  for (let i = 0; i < strokes.length; i++) {
    const stroke = strokes[i]!;
    if (entries?.has(i)) yield { kind: "snapshot", stroke, spans: [] };
    const { line, argb } = stroke;
    if (isSavedOverlay(line.tool)) {
      if (!supportsSavedOverlay(line, argb)) throw new Error("Unsupported saved edit overlay");
      yield { kind: "overlay", spans: overlaySpans(line, camera) };
      continue;
    }
    if (line.tool === Pen.ERASER) {
      if (!supportsSavedEraser(line, argb)) throw new Error("Unsupported saved Eraser");
      yield { kind: "restore", spans: eraserStrokeSpans(line, camera) };
      continue;
    }
    const brush = brushForTool[line.tool];
    // The saved selector routes gray Paintbrush 1 through the solid nib
    // before QPen dispatch. Keep its original tool for tile selection.
    const grayBrush = line.tool === Pen.PAINTBRUSH_1 && line.color === PenColor.GRAY;
    if (line.tool === Pen.PAINTBRUSH_1 && !grayBrush) {
      // The QPen path uses white for the white slot and black otherwise.
      yield {
        kind: "paintbrush",
        spans: legacyPaintbrushSpans(line, camera, paintbrushMasks),
        color: line.color === PenColor.WHITE ? [255, 255, 255, 255] : [0, 0, 0, 255],
      };
      continue;
    }
    const [r, g, b, alpha] = viewerInkColor(line.tool, line.color, argb);
    const premultiplied: Rgba = [
      Math.trunc((r * alpha) / 255),
      Math.trunc((g * alpha) / 255),
      Math.trunc((b * alpha) / 255),
      alpha,
    ];
    if (brush === "pencil") {
      yield {
        kind: "copy",
        spans: pencilStrokeSpans(line, camera, table),
        color: premultiplied,
      };
    } else if (brush === "fineliner" || grayBrush) {
      yield {
        kind: "source-over",
        spans: finelinerStrokeSpans(line, camera),
        color: premultiplied,
      };
    } else if (brush === "mechanical-pencil") {
      yield {
        kind: "source-over",
        spans: mechanicalPencilStrokeSpans(line, camera, table),
        color: premultiplied,
      };
    } else if (brush === "shader") {
      const kind =
        premultiplied[0] === alpha &&
        premultiplied[1] === alpha &&
        premultiplied[2] === alpha
          ? "add"
          : "multiply";
      yield {
        kind,
        spans: shaderStrokeSpans(line, camera, grid!, table),
        color: premultiplied,
      };
    } else if (brush === "grain" || isLegacyPen(line.tool)) {
      // The shared grain fill copies straight ARGB, including RGB
      // bytes that exceed the stored alpha.
      yield {
        kind: "copy",
        spans: brush === "grain"
          ? grainStrokeSpans(line, camera, table)
          : legacyStrokeSpans(line, camera, legacyProfile),
        color: [r, g, b, alpha],
      };
    } else if (brush === "highlighter") {
      const kind =
        line.color === PenColor.GRAY_OVERLAP ? "source-over" : "darken";
      yield {
        kind,
        spans: highlighterStrokeSpans(line, camera),
        color: premultiplied,
      };
    } else {
      throw new Error(`Unsupported Paper Pro ink tool: ${line.tool}`);
    }
  }
}

// Paint one layer on the same stored-alpha plane as the compiled brushes.
export function paintReferenceStroke(stroke: NativeStroke, camera: NativeCamera, backing: Uint8ClampedArray, alpha?: Uint8Array) {
  return compositePaperProInk(layers([stroke], camera, PAPER_PRO_PERMUTATION), camera, backing, undefined, alpha);
}

// The opaque presentation buffer is separate from xochitl's stored backing alpha.
export function rasterizePaperProInk(
  strokes: readonly NativeStroke[],
  camera: NativeCamera,
  backing?: Uint8ClampedArray,
  region?: NativeRasterRegion,
) {
  return compositePaperProInk(layers(strokes, camera, PAPER_PRO_PERMUTATION), camera, backing, region);
}

/** Yield after each stroke. Pass the same state to continue the page after a canvas paint. */
export function progressivePaperProInk(
  strokes: readonly NativeStroke[], camera: NativeCamera, backing: Uint8ClampedArray, state?: InkState,
) {
  return compositePasses(layers(strokes, camera, PAPER_PRO_PERMUTATION), camera, backing, undefined, state);
}

type RetainedLayer = { layer: RasterLayer; bounds: NativeRasterRegion };

// Retain at most one camera's spans in the editor. Span generation can cost
// more than compositing even a small text change through a dense ink page.
export function retainPaperProInk(strokes: readonly NativeStroke[], camera: NativeCamera) {
  const byteBudget = 8 * 1024 * 1024;
  let retained: RetainedLayer[] | null | undefined;

  function* capture() {
    let bytes = 0;
    let next: RetainedLayer[] | null = [];
    for (const layer of layers(strokes, camera, PAPER_PRO_PERMUTATION)) {
      if (next) {
        const bounds = {left:Infinity,top:Infinity,right:-Infinity,bottom:-Infinity};
        for (const [y, x, alpha] of layer.spans) {
          bytes += alpha.length * 8 + 64;
          bounds.left = Math.min(bounds.left, x);
          bounds.right = Math.max(bounds.right, x + alpha.length);
          bounds.top = Math.min(bounds.top, y);
          bounds.bottom = Math.max(bounds.bottom, y + 1);
        }
        bytes += 128;
        if (bytes > byteBudget) next = null;
        else if (layer.kind === "snapshot" || layer.spans.length) next.push({layer,bounds});
      }
      yield layer;
    }
    retained = next;
  }

  function* reuse(entries: RetainedLayer[], region?: NativeRasterRegion) {
    for (const {layer,bounds} of entries) {
      if (layer.kind === "snapshot" || !region || (bounds.left < region.right && bounds.right > region.left &&
          bounds.top < region.bottom && bounds.bottom > region.top)) yield layer;
    }
  }

  return (backing?: Uint8ClampedArray, region?: NativeRasterRegion) => {
    const source = retained ? reuse(retained, region) :
      retained === null ? layers(strokes, camera, PAPER_PRO_PERMUTATION) : capture();
    return compositePaperProInk(source, camera, backing, region);
  };
}

function compositePaperProInk(
  source: Iterable<RasterLayer>,
  camera: NativeCamera,
  backing?: Uint8ClampedArray,
  region?: NativeRasterRegion,
  storedAlpha?: Uint8Array,
) {
  const passes = compositePasses(source, camera, backing, region, storedAlpha && { alpha: storedAlpha });
  let pass = passes.next();
  while (!pass.done) pass = passes.next();
  return pass.value;
}

function* compositePasses(
  source: Iterable<RasterLayer>,
  camera: NativeCamera,
  backing?: Uint8ClampedArray,
  region?: NativeRasterRegion,
  state: InkState = {},
) {
  const { width, height } = camera;
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    width * height * 4 > 0x7fffffff ||
    ![camera.x, camera.y, camera.scale].every(Number.isFinite) ||
    camera.scale <= 0 ||
    (camera.rasterScale !== undefined &&
      (!Number.isFinite(camera.rasterScale) ||
        Math.fround(camera.rasterScale) !== Math.fround(camera.scale)))
  ) {
    throw new RangeError("Invalid Paper Pro raster camera");
  }
  const grid = camera.shaderGrid;
  if (
    grid &&
    (![grid.x, grid.y, grid.width, grid.height].every(Number.isInteger) ||
      grid.width <= 0 ||
      grid.height <= 0)
  ) {
    throw new RangeError("Invalid Paper Pro Shader tile grid");
  }
  const {left,top,right,bottom} = region ?? {left:0,top:0,right:width,bottom:height};
  if (![left,top,right,bottom].every(Number.isInteger) ||
      left < 0 || top < 0 || right <= left || bottom <= top || bottom > height || right > width) {
    throw new RangeError("Invalid Paper Pro raster region");
  }
  const stride = right - left;
  const pixels = stride * (bottom - top);
  if (backing && backing.length !== pixels * 4) throw new RangeError("Invalid Paper Pro raster backing");
  let storedAlpha = state.alpha;
  if (storedAlpha && storedAlpha.length !== pixels) throw new RangeError("Invalid Paper Pro alpha plane");
  const data = backing ?? new Uint8ClampedArray(pixels * 4).fill(255);

  const divide255Word = (value: number) =>
    (value + ((value + 257) >>> 8)) >>> 8;
  // Qt rounds each destination product when a cosmetic pen is thinner
  // than one screen pixel. The newer span compositor truncates instead.
  const brushProduct = (v: number) => (v + (v >>> 8) + 128) >>> 8;
  const multiplyChannel = (
    destination: number,
    a: number,
    source: number,
    keep: number,
  ) => divide255Word(source * (255 - a + destination) + destination * keep);
  for (const layer of source) {
    if (layer.kind === "snapshot") {
      const { layer: id, layerBounds } = layer.stroke;
      if (!state.saved || state.saved.layer !== id)
        beginPaperProLayer(id, data, state, camera, layerBounds, region);
      continue;
    }
    if (layer.kind === "restore") {
      restoreLayer(layer.spans, stride, data, state.saved!, storedAlpha, region);
      yield;
      continue;
    }
    if (layer.kind === "copy" && layer.color[3] !== 255 && !storedAlpha) {
      storedAlpha = new Uint8Array(pixels).fill(255);
      state.alpha = storedAlpha;
    }
    for (const [y, start, alpha] of layer.spans) {
      if (y < top || y >= bottom) continue;
      const drawLeft = Math.max(left, start);
      const drawRight = Math.min(right, start + alpha.length);
      let i = ((y - top) * stride + drawLeft - left) * 4;
      for (let x = drawLeft; x < drawRight; x++) {
        const coverage = alpha[x - start]!;
        if (coverage === 0) {
          i += 4;
          continue;
        }
        const pixel = i >> 2;
        if (layer.kind === "overlay") {
          data[i] = data[i + 1] = data[i + 2] = coverage === 1 ? 255 : 0;
          if (storedAlpha) storedAlpha[pixel] = 255;
        } else if (layer.kind === "copy") {
          data[i] = layer.color[0];
          data[i + 1] = layer.color[1];
          data[i + 2] = layer.color[2];
          if (storedAlpha) storedAlpha[pixel] = layer.color[3];
        } else if (layer.kind === "paintbrush") {
          const keep = 255 - coverage;
          const ink = layer.color[0] ? coverage : 0;
          data[i] = ink + brushProduct(data[i]! * keep);
          data[i + 1] = ink + brushProduct(data[i + 1]! * keep);
          data[i + 2] = ink + brushProduct(data[i + 2]! * keep);
          if (storedAlpha) storedAlpha[pixel] = coverage + brushProduct(storedAlpha[pixel]! * keep);
        } else {
          const destinationAlpha = storedAlpha?.[pixel] ?? 255;
          if (layer.kind === "multiply") {
            const red = data[i]!;
            const green = data[i + 1]!;
            const blue = data[i + 2]!;
            const luminance = 76 * red + 150 * green + 29 * blue;
            const mask =
              destinationAlpha > 0
                ? divide255Word(
                    Math.trunc(luminance / destinationAlpha) * coverage,
                  )
                : coverage;
            const opacity = Math.trunc((layer.color[3] * mask) / 255);
            const keep = 255 - opacity;
            const outAlpha =
              destinationAlpha +
              opacity -
              divide255Word(destinationAlpha * opacity);
            const outRed = multiplyChannel(
              red,
              destinationAlpha,
              Math.trunc((layer.color[0] * mask) / 255),
              keep,
            );
            const outGreen = multiplyChannel(
              green,
              destinationAlpha,
              Math.trunc((layer.color[1] * mask) / 255),
              keep,
            );
            const outBlue = multiplyChannel(
              blue,
              destinationAlpha,
              Math.trunc((layer.color[2] * mask) / 255),
              keep,
            );
            const argb =
              (outAlpha << 24) | (outRed << 16) | (outGreen << 8) | outBlue;
            data[i] = (argb >>> 16) & 255;
            data[i + 1] = (argb >>> 8) & 255;
            data[i + 2] = argb & 255;
            if (storedAlpha) storedAlpha[pixel] = argb >>> 24;
            i += 4;
            continue;
          }
          const opacity = Math.trunc((layer.color[3] * coverage) / 255);
          for (let channel = 0; channel < 3; channel++) {
            const destination = data[i + channel]!;
            const source = Math.trunc((layer.color[channel]! * coverage) / 255);
            if (layer.kind === "add") {
              data[i + channel] = Math.min(255, destination + source);
              continue;
            }
            let shaded = source * 255;
            if (layer.kind === "darken") {
              shaded =
                source * (255 - destinationAlpha) +
                Math.min(source * destinationAlpha, destination * opacity);
            }
            const sum = shaded + destination * (255 - opacity);
            data[i + channel] = (sum + ((sum + 257) >> 8)) >> 8;
          }
          if (storedAlpha) {
            if (layer.kind === "add")
              storedAlpha[pixel] = Math.min(255, destinationAlpha + opacity);
            else if (layer.kind === "source-over") {
              storedAlpha[pixel] =
                opacity +
                Math.trunc((destinationAlpha * (255 - opacity)) / 255);
            } else {
              storedAlpha[pixel] =
                opacity +
                destinationAlpha -
                Math.trunc((destinationAlpha * opacity) / 255);
            }
          }
        }
        i += 4;
      }
    }
    yield;
  }
  return data;
}

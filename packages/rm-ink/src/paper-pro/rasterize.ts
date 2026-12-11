import { PAPER_PRO_PERMUTATION } from "./permutation";
import { Pen, PenColor, type Line } from "@weft/rm-format";
import { finelinerStrokeSpans } from "./fineliner-stroke";
import { highlighterStrokeSpans } from "./highlighter-stroke";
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
  x: number;
  y: number;
  shaderGrid?: ShaderGrid;
};

export type NativeStroke = { line: Line; argb?: number };

type NativeBrush = "pencil" | "fineliner" | "mechanical-pencil" | "shader" | "grain" | "highlighter";

const brushForTool: Partial<Record<Pen, NativeBrush>> = {
  [Pen.PENCIL_2]: "pencil",
  [Pen.BALLPOINT_2]: "pencil",
  [Pen.FINELINER_1]: "fineliner",
  [Pen.FINELINER_2]: "fineliner",
  [Pen.CALLIGRAPHY]: "fineliner",
  [Pen.MECHANICAL_PENCIL_2]: "mechanical-pencil",
  [Pen.SHADER]: "shader",
  [Pen.MARKER_2]: "grain",
  [Pen.PAINTBRUSH_2]: "grain",
  [Pen.HIGHLIGHTER_2]: "highlighter",
};

export function supportsPaperProInk(tool: Pen, color: PenColor, argb?: number): boolean {
  return brushForTool[tool] !== undefined && lookupViewerColor(tool, color, argb) !== undefined;
}

type RasterLayer = {
  kind: "copy" | "darken" | "source-over" | "multiply" | "add";
  spans: RasterSpan[];
  color: Rgba;
};

function* layers(
  strokes: readonly NativeStroke[],
  camera: NativeCamera,
  table: Uint8Array,
): Generator<RasterLayer> {
  const grid = camera.shaderGrid ?? {
    x: camera.x,
    y: camera.y,
    width: 810,
    height: 1080,
  };
  for (const { line, argb } of strokes) {
    const brush = brushForTool[line.tool];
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
    } else if (brush === "fineliner") {
      const nominalWidth = line.tool === Pen.CALLIGRAPHY ? 6 : 3;
      yield {
        kind: "source-over",
        spans: finelinerStrokeSpans(line, camera, nominalWidth),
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
    } else if (brush === "grain") {
      // The shared grain fill copies straight ARGB, including RGB
      // bytes that exceed the stored alpha.
      yield {
        kind: "copy",
        spans: grainStrokeSpans(line, camera, table),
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

// The opaque presentation buffer is separate from xochitl's stored backing alpha.
export function rasterizePaperProInk(
  strokes: readonly NativeStroke[],
  camera: NativeCamera,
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
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  let storedAlpha: Uint8Array | undefined;
  const divide255Word = (value: number) =>
    (value + ((value + 257) >>> 8)) >>> 8;
  const multiplyChannel = (
    destination: number,
    a: number,
    source: number,
    keep: number,
  ) => divide255Word(source * (255 - a + destination) + destination * keep);
  for (const layer of layers(strokes, camera, PAPER_PRO_PERMUTATION)) {
    if (layer.kind === "copy" && layer.color[3] !== 255 && !storedAlpha) {
      storedAlpha = new Uint8Array(width * height).fill(255);
    }
    for (const [y, left, alpha] of layer.spans) {
      let i = (y * width + left) * 4;
      for (const coverage of alpha) {
        if (coverage === 0) {
          i += 4;
          continue;
        }
        const pixel = i >> 2;
        if (layer.kind === "copy") {
          data[i] = layer.color[0];
          data[i + 1] = layer.color[1];
          data[i + 2] = layer.color[2];
          if (storedAlpha) storedAlpha[pixel] = layer.color[3];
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
  }
  return data;
}

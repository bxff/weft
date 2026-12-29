import { Pen, PenColor, type Line } from "@weft/rm-format";
import { isOutlineTool, visitSolidTriangles } from "./fineliner-stroke";
import { scanLegacyTriangle } from "./legacy-stroke";
import type { PencilCamera } from "./pencil-stroke";
import { nominalStrokeBounds, paperProTileSize } from "./stroke-bounds";
import { clipTileTriangle, rasterizeTriangle, type RasterSpan } from "./stroke-scanline";

const f32 = Math.fround;

export function isSavedOverlay(tool: Pen) {
  return isOutlineTool(tool) || tool === Pen.MASKED_ERASER;
}

export function isSavedEditTool(tool: Pen) {
  return tool === Pen.ERASER || isSavedOverlay(tool);
}

export function supportsSavedOverlay(line: Line, argb?: number) {
  return isSavedOverlay(line.tool) && validSavedEdit(line, argb);
}

export function validSavedEdit(line: Line, argb?: number) {
  if (!Number.isInteger(line.color) ||
      line.color < PenColor.BLACK || line.color >= PenColor.LAST_COLOR) return false;
  if (argb !== undefined && (!Number.isInteger(argb) || argb < 0 || argb > 0xffffffff)) return false;
  if (!Number.isFinite(line.thicknessScale) || line.thicknessScale <= 0 ||
      !Number.isFinite(line.startingLength) || line.startingLength < 0) return false;
  if (!line.points.length || (isOutlineTool(line.tool) && !line.points[0]!.width)) return false;
  return line.points.every(p =>
    Number.isFinite(p.x) && Number.isFinite(p.y) &&
    Number.isInteger(p.width) && p.width >= 0 && p.width <= 65535 &&
    Number.isInteger(p.speed) && p.speed >= 0 && p.speed <= 65535 &&
    Number.isInteger(p.pressure) && p.pressure >= 0 && p.pressure <= 255 &&
    Number.isInteger(p.direction) && p.direction >= 0 && p.direction <= 255);
}

/** Saved editing marks on a 32-bit tile. Zero keeps the destination, one paints white, two paints black. */
export function overlaySpans(line: Line, camera: PencilCamera): RasterSpan[] {
  if (line.points.length < 2) return [];
  const area = isOutlineTool(line.tool);
  // The first recorded width sets the dash length for the whole line.
  const frequency = area ? f32(4 / line.points[0]!.width) : undefined;
  const { width, height } = paperProTileSize(camera);
  const ox = Math.round(camera.x), oy = Math.round(camera.y);
  const { left, top, right, bottom } = nominalStrokeBounds(line, camera);
  const firstX = ox + Math.floor((Math.max(0, left) - ox) / width) * width;
  const firstY = oy + Math.floor((Math.max(0, top) - oy) / height) * height;
  const spans: RasterSpan[] = [];
  for (let y = firstY; y < Math.min(camera.height, bottom); y += height) {
    for (let x = firstX; x < Math.min(camera.width, right); x += width) {
      const tile = { ...camera, x: camera.x - x, y: camera.y - y, width, height };
      const rows = new Map<number, Uint8Array>();
      function get(y: number) {
        let row = rows.get(y);
        if (!row) rows.set(y, (row = new Uint8Array(width)));
        return row;
      }
      // A masked eraser writes opaque white to even checkerboard pixels.
      const checker = (
        _: number, sy: number, stop: number, l: number, r: number, dl: number, dr: number,
      ) => {
        for (; sy < stop; sy++, l = f32(l + dl), r = f32(r + dr)) {
          const iy = Math.trunc(sy);
          const a = Math.max(0, Math.trunc(l)), b = Math.min(width, Math.trunc(r));
          if (a >= b) continue;
          const row = get(iy);
          for (let xx = a + ((a + iy) & 1); xx < b; xx += 2) row[xx] = 1;
        }
      };
      visitSolidTriangles(line, tile, tri => {
        for (const clipped of clipTileTriangle(tri, width, height)) {
          if (area) {
            // The first triangle to touch a pixel owns its colour for this stroke.
            rasterizeTriangle(clipped, width, height, (ix, iy, values) => {
              get(iy)[ix] = 1 + (Math.trunc(values[0]!) & 1);
            }, Math.trunc, (ix, iy) => !rows.get(iy)?.[ix]);
          } else scanLegacyTriangle(clipped, 0, checker);
        }
      }, frequency);
      for (const [iy, row] of rows) {
        if (iy + y < 0 || iy + y >= camera.height) continue;
        let a = Math.max(0, -x), b = Math.min(width, camera.width - x);
        while (a < b && !row[a]) a++;
        while (b > a && !row[b - 1]) b--;
        if (a < b) spans.push([iy + y, a + x, Array.from(row.subarray(a, b))]);
      }
    }
  }
  return spans;
}

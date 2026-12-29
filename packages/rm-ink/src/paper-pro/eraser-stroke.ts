import { Pen, PenColor, type Line } from "@weft/rm-format";
import { visitSolidTriangles } from "./fineliner-stroke";
import { scanLegacyTriangle } from "./legacy-stroke";
import type { PencilCamera } from "./pencil-stroke";
import type { NativeCamera, NativeRasterRegion, NativeStroke } from "./rasterize";
import { nominalStrokeBounds, paperProTileSize, projectTileBounds } from "./stroke-bounds";
import { clipTileTriangle, type RasterSpan } from "./stroke-scanline";

const f32 = Math.fround;

/** Qualify only the saved freehand eraser. Area selection and masked erasing use different tools. */
export function supportsSavedEraser(line: Line, argb?: number): boolean {
  // Saved erasure restores the pre-group pixel regardless of the colour slot or optional ARGB.
  if (line.tool !== Pen.ERASER || !Number.isInteger(line.color) ||
      line.color < PenColor.BLACK || line.color >= PenColor.LAST_COLOR) return false;
  if (argb !== undefined && (!Number.isInteger(argb) || argb < 0 || argb > 0xffffffff)) return false;
  if (!Number.isFinite(line.thicknessScale) || line.thicknessScale <= 0 ||
      !Number.isFinite(line.startingLength) || line.startingLength < 0) return false;
  return line.points.length > 0 && line.points.every(p =>
    Number.isFinite(p.x) && Number.isFinite(p.y) &&
    Number.isInteger(p.width) && p.width >= 0 && p.width <= 65535 &&
    Number.isInteger(p.speed) && p.speed >= 0 && p.speed <= 65535 &&
    Number.isInteger(p.pressure) && p.pressure >= 0 && p.pressure <= 255 &&
    Number.isInteger(p.direction) && p.direction >= 0 && p.direction <= 255);
}

/** Saved Eraser (6) uses solid round joins, unfeathered radii and hard copy pixels. */
export function eraserStrokeSpans(line: Line, camera: PencilCamera): RasterSpan[] {
  if (!supportsSavedEraser(line)) throw new Error("Expected a saved Eraser stroke");
  const { points } = line;
  if (points.length < 2) return [];
  // The first distinct segment starts with the last coincident sample.
  let i = 1;
  while (i < points.length && points[i]!.x === points[0]!.x && points[i]!.y === points[0]!.y) i++;
  if (i === points.length) return [];
  const path = i === 1 ? line : { ...line, points: points.slice(i - 1) };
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
      const scan = (_: number, sy: number, stop: number, l: number, r: number, dl: number, dr: number) => {
        for (; sy < stop; sy++, l = f32(l + dl), r = f32(r + dr)) {
          const rowY = Math.trunc(sy) + y;
          if (rowY < 0 || rowY >= camera.height) continue;
          const a = Math.max(0, -x, Math.trunc(l));
          const b = Math.min(width, camera.width - x, Math.trunc(r));
          if (a >= b) continue;
          let row = rows.get(rowY);
          if (!row) rows.set(rowY, (row = new Uint8Array(width)));
          row.fill(255, a, b);
        }
      };
      visitSolidTriangles(path, tile, (tri) => {
        for (const clipped of clipTileTriangle(tri, width, height))
          scanLegacyTriangle(clipped, 0, scan);
      }, undefined, true);
      for (const [rowY, row] of rows) {
        const a = row.indexOf(255);
        if (a >= 0) spans.push([rowY, a + x, Array.from(row.subarray(a, row.lastIndexOf(255) + 1))]);
      }
    }
  }
  return spans;
}

/** Capture on entering a visible group that directly contains a saved eraser.
 * A nested capture replaces the current snapshot even after returning to the parent. */
export function captureLayer(pixels: Uint8ClampedArray, alpha?: Uint8Array) {
  return {
    pixels: new Uint8ClampedArray(pixels),
    alpha: alpha && new Uint8Array(alpha),
  };
}

export type InkState = {
  alpha?: Uint8Array | undefined;
  saved?: ReturnType<typeof captureLayer> & { layer: NativeStroke["layer"] };
};

// A saved eraser needs the pixels from *before* the first mark in its group.
// A group that began in another paint batch announces its bounds on entry.
export function snapshotEntries(strokes: readonly NativeStroke[]) {
  let entries: Set<number> | undefined;
  let start = 0;
  for (let i = 0; i < strokes.length; i++) {
    const s = strokes[i]!;
    if (i && s.layer !== strokes[i - 1]!.layer) start = i;
    if (s.line.tool === Pen.ERASER || s.layerBounds) (entries ??= new Set()).add(start);
  }
  return entries;
}

/** One current snapshot per tile. A nested group skipped in a tile cannot
 * replace that tile's snapshot, even if a later parent eraser reaches it. */
export function beginPaperProLayer(
  layer: NativeStroke["layer"], backing: Uint8ClampedArray, state: InkState,
  camera?: NativeCamera, bounds?: NativeRasterRegion, region?: NativeRasterRegion,
) {
  const { saved, alpha } = state;
  if (alpha && alpha.length * 4 !== backing.length) throw new Error("Mismatched eraser alpha plane");
  if (!saved) {
    state.saved = { layer, ...captureLayer(backing, alpha) };
    return;
  }
  if (saved.pixels.length !== backing.length || (saved.alpha && !alpha))
    throw new Error("Mismatched eraser snapshot");
  saved.layer = layer;
  if (alpha && !saved.alpha) saved.alpha = new Uint8Array(alpha.length).fill(255);
  if (!camera || !bounds) {
    saved.pixels.set(backing);
    if (alpha) saved.alpha!.set(alpha);
    return;
  }
  const rect = projectTileBounds(bounds, camera);
  const { width, height } = paperProTileSize(camera);
  const ox = Math.round(camera.x), oy = Math.round(camera.y);
  const clip = region ?? { left: 0, top: 0, right: camera.width, bottom: camera.height };
  const x0 = Math.max(clip.left, ox + Math.floor((rect.left - ox) / width) * width);
  const x1 = Math.min(clip.right, ox + Math.ceil((rect.right - ox) / width) * width);
  const y0 = Math.max(clip.top, oy + Math.floor((rect.top - oy) / height) * height);
  const y1 = Math.min(clip.bottom, oy + Math.ceil((rect.bottom - oy) / height) * height);
  if (x0 >= x1) return;
  for (let y = y0; y < y1; y++) {
    const a = (y - clip.top) * (clip.right - clip.left) + x0 - clip.left;
    const b = a + (x1 - x0);
    saved.pixels.set(backing.subarray(a * 4, b * 4), a * 4);
    if (alpha) saved.alpha!.set(alpha.subarray(a, b), a);
  }
}

/** Copy covered pixels from the most recent snapshot. Stored alpha can be separate. */
export function restoreLayer(
  spans: readonly RasterSpan[], width: number, pixels: Uint8ClampedArray,
  saved: ReturnType<typeof captureLayer>, alpha?: Uint8Array, region?: NativeRasterRegion,
) {
  if (pixels.length !== saved.pixels.length || (alpha && alpha.length * 4 !== pixels.length) ||
      (saved.alpha && (!alpha || saved.alpha.length !== alpha.length)))
    throw new Error("Mismatched eraser snapshot");
  for (const [y, left, coverage] of spans) {
    if (region && (y < region.top || y >= region.bottom)) continue;
    const base = (y - (region?.top ?? 0)) * width + left - (region?.left ?? 0);
    const start = region ? Math.max(0, region.left - left) : 0;
    const end = region ? Math.min(coverage.length, region.right - left) : coverage.length;
    for (let i = start; i < end; i++) {
      if (!coverage[i]) continue;
      const index = base + i, dst = index * 4;
      for (let ch = 0; ch < 4; ch++) pixels[dst + ch] = saved.pixels[dst + ch]!;
      if (alpha) alpha[index] = saved.alpha?.[index] ?? 255;
    }
  }
}

import { Pen, type Line, type Point } from "@weft/rm-format";
import { lookupViewerColor } from "./viewer-colors";
import { strokeCos, strokeSin } from "./stroke-angle";
import { multiplyAdd } from "./pencil-fill";
import {
  clipTileTriangle,
  quadTriangles,
  type Vertex,
  type Section,
  type Triangle,
  type RasterSpan,
} from "./stroke-scanline";
import type { NativeStroke } from "./rasterize";
import type { PencilCamera } from "./pencil-stroke";
import { nominalStrokeBounds, paperProTileSize } from "./stroke-bounds";

const f32 = Math.fround;
const maskSize = 64;
const maskCount = 16;
declare const prepared: unique symbol;

/** Opaque, per-realm copy of the caller's authenticated 16 grayscale textures. */
export type LegacyProfile = { readonly [prepared]: true };
const profiles = new WeakMap<LegacyProfile, readonly Uint8Array[]>();

/** Prepare in the rendering realm. Slots are four variants each of marker,
 * hard pencil, pencil and light pencil. The provider owns provenance checks. */
export function prepareLegacyProfile(
  masks: readonly Uint8Array[],
): LegacyProfile {
  if (!Array.isArray(masks) || masks.length !== maskCount)
    throw new Error("Expected 16 legacy ink masks");
  const copy = Array.from(masks, (mask) => {
    if (!(mask instanceof Uint8Array) || mask.length !== maskSize * maskSize)
      throw new Error("Expected a 64 by 64 grayscale legacy ink mask");
    return new Uint8Array(mask);
  });
  const profile = Object.freeze({}) as LegacyProfile;
  profiles.set(profile, copy);
  return profile;
}

export function isLegacyPen(tool: Pen): boolean {
  return (
    tool === Pen.PENCIL_1 ||
    tool === Pen.BALLPOINT_1 ||
    tool === Pen.MARKER_1 ||
    tool === Pen.MECHANICAL_PENCIL_1
  );
}

function roundNib(tool: Pen) {
  return tool === Pen.BALLPOINT_1 || tool === Pen.MECHANICAL_PENCIL_1;
}

function textured(tool: Pen, p: Point): boolean {
  if (tool === Pen.BALLPOINT_1) return p.pressure < 204;
  if (tool === Pen.MARKER_1) return p.pressure < 230 || p.speed > 40;
  return true;
}

/** A palette match alone cannot tell whether a stroke needs legacy resources. */
export function supportsLegacyStroke(
  line: Line,
  argb?: number,
  profile?: LegacyProfile,
): boolean {
  return (
    lookupViewerColor(line.tool, line.color, argb) !== undefined &&
    supportsGeometry(line, profile)
  );
}

function supportsGeometry(line: Line, profile?: LegacyProfile) {
  const { tool, points } = line;
  if (!isLegacyPen(tool)) return false;
  if (!Number.isFinite(line.thicknessScale) || line.thicknessScale <= 0)
    return false;
  const hasMasks = profile !== undefined && profiles.has(profile);
  if (!hasMasks && (tool === Pen.PENCIL_1 || tool === Pen.MECHANICAL_PENCIL_1))
    return false;
  const first = roundNib(tool) ? 1 : 2;
  for (let i = 0; i < points.length; i++) {
    const p = points[i]!;
    if (
      !Number.isFinite(p.x) ||
      !Number.isFinite(p.y) ||
      !Number.isInteger(p.width) ||
      p.width < 0 ||
      p.width > 65535 ||
      !Number.isInteger(p.pressure) ||
      p.pressure < 0 ||
      p.pressure > 255 ||
      !Number.isInteger(p.speed) ||
      p.speed < 0 ||
      p.speed > 65535
    )
      return false;
    if (!hasMasks && i >= first && textured(tool, p)) return false;
  }
  return true;
}

// The brush variant follows the trailing saved sample, independent of zoom and placement.
const sum = new Float32Array(1);
const bits = new Uint32Array(sum.buffer);
export function maskSlot(tool: Pen, p: Point): number {
  const base =
    tool === Pen.PENCIL_1
      ? p.pressure < 192
        ? 12
        : p.pressure < 230
          ? 8
          : 4
      : tool === Pen.MECHANICAL_PENCIL_1
        ? 4
        : 0;
  // A sample at (-0, -0) selects the same texture as the positive origin.
  sum[0] = f32(p.x) + f32(p.y) + 0;
  let variant = BigInt(bits[0]!);
  for (let pass = 0; pass < 2; pass++) {
    variant = BigInt.asUintN(64, variant * 0xd6e8feb86659fd93n);
    variant ^= variant >> 32n;
  }
  return base + Number(variant & 3n);
}

type Scan = (
  group: number,
  y: number,
  stop: number,
  left: number,
  right: number,
  leftStep: number,
  rightStep: number,
) => void;

export function scanLegacyTriangle(t: Triangle, group: number, emit: Scan) {
  let [a, b, c] = t;
  if (a[1] > b[1]) [a, b] = [b, a];
  if (a[1] > c[1]) [a, c] = [c, a];
  if (b[1] > c[1]) [b, c] = [c, b];
  if (a[1] === c[1]) return;
  const slope = (p: Vertex, q: Vertex) =>
    f32(f32(q[0] - p[0]) / f32(q[1] - p[1]));
  const long = slope(a, c);
  function half(p: Vertex, q: Vertex, upper: boolean) {
    if (q[1] <= p[1]) return;
    const short = slope(p, q);
    // X coordinates are shifted by half a pixel before stepping the edges.
    // At equal X the upper half starts on the smaller slope, the lower
    // half on the short edge. Swapping on a tie can open a one-pixel seam.
    const first = Math.ceil(p[1] - 0.5) + 0.5;
    const anchor = upper ? a : c;
    const delta = f32(first - anchor[1]);
    const edge = (step: number) =>
      f32(multiplyAdd(step, delta, anchor[0]) + 0.5);
    const shortX = edge(short),
      longX = edge(long);
    if (longX < shortX || (longX === shortX && upper && long < short))
      emit(group, first, q[1], longX, shortX, long, short);
    else emit(group, first, q[1], shortX, longX, short, long);
  }
  half(a, b, true);
  half(b, c, false);
}

function legacyMesh(line: Line, camera: PencilCamera, emit: Scan) {
  const { width, height, x, y } = camera;
  const scale = f32(camera.scale);
  let group = 0;
  const triangle = (t: Triangle) => scanLegacyTriangle(t, group, emit);
  function quad(from: Section, to: Section, join = false) {
    for (const tri of quadTriangles(from, to, join))
      for (const clipped of clipTileTriangle(tri, width, height))
        triangle(clipped);
  }
  // A nonzero step can still have zero squared length in float32.
  // The flat nib clips the adjacent section before joining it to this
  // degenerate normal. Its non-finite left endpoint converts to column
  // zero. Construct just the finite edge and keep the scan in the tile.
  function collapsedJoin(edge: Section, dx: number, dy: number, end: boolean) {
    const [a, b] = edge[0][0] < edge[1][0] ? edge : [edge[1], edge[0]];
    if (b[0] <= 0 || a[0] >= width || (!dx && !dy)) return;
    const sectionAt = (x: number): Vertex => [
      x,
      multiplyAdd(f32(f32(x - a[0]) / f32(b[0] - a[0])), f32(b[1] - a[1]), a[1]),
    ];
    const left = a[0] < 0 ? sectionAt(0) : a;
    const right = b[0] > width ? sectionAt(width) : b;
    const [top, bottom] = left[1] < right[1] ? [left, right] : [right, left];
    // The two triangles of the join have opposite winding. A clip at
    // the far edge can exchange which one contains the finite side.
    if (!dy) {
      if (end !== (bottom[1] < height)) return;
    } else if (dx ? end : (end ? dy < 0 : dy > 0) && b[0] < width) return;
    const start = Math.max(0, Math.ceil(top[1] - 0.5)) + 0.5;
    const stop = Math.min(height, bottom[1]);
    if (start >= stop) return;
    const slope = f32(f32(bottom[0] - top[0]) / f32(bottom[1] - top[1]));
    const initial = f32(multiplyAdd(slope, f32(start - bottom[1]), bottom[0]) + 0.5);
    emit(group, start, stop, 0, initial, 0, slope);
  }
  type Position = readonly [number, number];
  const points: Position[] = line.points.map(
    (p) => [f32(p.x * scale + x), f32(p.y * scale + y)] as const,
  );
  function cap(p: Position, start: Section, r: number) {
    const angle = f32(
      Math.atan2(f32(start[0][1] - p[1]), f32(start[0][0] - p[0])),
    );
    const segments = Math.min(
      30,
      Math.ceil(Math.abs(f32(Math.PI * r) / Math.PI)),
    );
    const step = f32(Math.PI / segments);
    let near = f32(angle + step),
      far = f32(f32(angle + f32(Math.PI)) - step);
    const pt = (a: number): Vertex => [
      multiplyAdd(r, strokeCos(a), p[0]),
      multiplyAdd(r, strokeSin(a), p[1]),
    ];
    let prev = start;
    for (let i = 0; i < Math.max(1, segments >> 1); i++) {
      const now: Section = [pt(near), pt(far)];
      quad(prev, now);
      prev = now;
      near = f32(near + step);
      far = f32(far - step);
    }
  }
  // The two flat nibs repaint both edges of each overlapping three-point window.
  // Round nibs work on individual edges. Both take their width from the last sample.
  const round = roundNib(line.tool);
  const edges = round ? 1 : 2;
  for (let i = edges; i < points.length; i++, group++) {
    const r = f32((line.points[i]!.width * scale) / 8);
    let first: Section | undefined, last: Section | undefined;
    for (let j = i - edges; j < i; j++) {
      const a = points[j]!,
        b = points[j + 1]!;
      const dx = f32(b[0] - a[0]),
        dy = f32(b[1] - a[1]);
      const d = f32(Math.sqrt(multiplyAdd(dx, dx, f32(dy * dy))));
      if (!d) {
        if (!round && last) collapsedJoin(last, dx, dy, true);
        continue;
      }
      const nx = f32(dy / d),
        ny = f32(-dx / d);
      const section = (p: Position): Section => [
        [multiplyAdd(nx, r, p[0]), multiplyAdd(ny, r, p[1])],
        [multiplyAdd(nx, -r, p[0]), multiplyAdd(ny, -r, p[1])],
      ];
      const from = section(a),
        to = section(b);
      if (!round && j > i - edges && !last)
        collapsedJoin(from, f32(a[0] - points[j - 1]![0]), f32(a[1] - points[j - 1]![1]), false);
      if (last) quad(last, from, true);
      else first = from;
      quad(from, to);
      if (round && r > 0) {
        cap(a, [from[1], from[0]], r);
        cap(b, to, r);
      }
      last = to;
    }
    // Only the terminal window can close. Interior reversals still join at their middle sample.
    if (
      first &&
      last &&
      !round &&
      i === points.length - 1 &&
      points[i - edges]![0] === points[i]![0] &&
      points[i - edges]![1] === points[i]![1]
    )
      quad(last, first, true);
  }
}

export function legacyStrokeSpans(
  line: NativeStroke["line"],
  camera: PencilCamera,
  profile?: LegacyProfile,
): RasterSpan[] {
  if (!supportsGeometry(line, profile))
    throw new Error("Unsupported legacy ink or missing legacy ink masks");
  const first = roundNib(line.tool) ? 1 : 2;
  if (line.points.length <= first) return [];
  // The group transform moves the geometry, while the texture selector reads
  // the float32 samples as stored. Tile selection still uses the placed extent.
  const origin = line.grainOrigin;
  const saved = origin
    ? {
        ...line,
        points: line.points.map((p) => ({
          ...p,
          x: f32(p.x - origin.dx),
          y: f32(p.y - origin.dy),
        })),
      }
    : line;
  const offsetX = (origin?.dx ?? 0) * camera.scale;
  const offsetY = (origin?.dy ?? 0) * camera.scale;
  const masks = profile && profiles.get(profile);
  const textures =
    masks &&
    saved.points
      .slice(first)
      .map((p) =>
        textured(line.tool, p) ? masks[maskSlot(line.tool, p)] : undefined,
      );
  const { width, height } = paperProTileSize(camera);
  const originX = Math.round(camera.x),
    originY = Math.round(camera.y);
  const bounds = nominalStrokeBounds(line, camera);
  const firstX =
    originX + Math.floor((Math.max(0, bounds.left) - originX) / width) * width;
  const firstY =
    originY + Math.floor((Math.max(0, bounds.top) - originY) / height) * height;
  const spans: RasterSpan[] = [];
  for (
    let tileY = firstY;
    tileY < Math.min(camera.height, bounds.bottom);
    tileY += height
  ) {
    for (
      let tileX = firstX;
      tileX < Math.min(camera.width, bounds.right);
      tileX += width
    ) {
      const rows = new Map<number, Uint8Array>();
      const scan: Scan = (
        group,
        top,
        stop,
        left,
        right,
        leftStep,
        rightStep,
      ) => {
        const mask = textures?.[group];
        // Advance each clipped row in single precision. Jumping ahead in one
        // multiplication can change the pixel at the edge of a worker strip.
        for (
          let y = top;
          y < stop;
          y++, left = f32(left + leftStep), right = f32(right + rightStep)
        ) {
          const rowY = Math.trunc(y);
          if (rowY + tileY < 0 || rowY + tileY >= camera.height) continue;
          const start = Math.max(0, -tileX, Math.trunc(left));
          const end = Math.min(width, camera.width - tileX, Math.trunc(right));
          if (end <= start) continue;
          let row = rows.get(rowY);
          if (!row) rows.set(rowY, (row = new Uint8Array(width)));
          if (!mask) row.fill(255, start, end);
          else {
            // The mask repeats in tile coordinates. A zero byte deposits ink.
            const base = (rowY & 63) * maskSize;
            for (let x = start; x < end; x++)
              if (mask[base + (x & 63)] === 0) row[x] = 255;
          }
        }
      };
      legacyMesh(
        saved,
        {
          x: camera.x - tileX + offsetX,
          y: camera.y - tileY + offsetY,
          width,
          height,
          scale: camera.scale,
        },
        scan,
      );
      for (const [y, row] of rows) {
        const start = row.indexOf(255);
        if (start === -1) continue;
        spans.push([
          y + tileY,
          start + tileX,
          Array.from(row.subarray(start, row.lastIndexOf(255) + 1)),
        ]);
      }
    }
  }
  return spans;
}

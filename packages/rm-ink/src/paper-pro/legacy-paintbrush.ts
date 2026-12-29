import { Pen, PenColor, type Line } from "@weft/rm-format";
import { maskSlot } from "./legacy-stroke";
import type { PencilCamera } from "./pencil-stroke";
import type { RasterSpan } from "./stroke-scanline";
import { nominalStrokeBounds, paperProTileSize } from "./stroke-bounds";

const f = Math.fround;
type Fill = (y: number, left: number, right: number) => void;
type Segment = { xy: [number, number, number, number]; width: number };

export function supportsLegacyPaintbrush(
  line: Line,
  masks?: Uint8Array,
): boolean {
  if (
    line.tool !== Pen.PAINTBRUSH_1 ||
    !Number.isFinite(line.thicknessScale) ||
    line.thicknessScale <= 0 ||
    !Number.isInteger(line.color) ||
    line.color < 0 ||
    line.color >= PenColor.LAST_COLOR
  )
    return false;
  const supplied = masks instanceof Uint8Array && masks.length === 4 * 64 * 64;
  const usesMask =
    line.color !== PenColor.GRAY && line.color !== PenColor.WHITE;
  for (let i = 0; i < line.points.length; i++) {
    const p = line.points[i]!;
    if (
      !Number.isFinite(p.x) ||
      !Number.isFinite(p.y) ||
      !Number.isInteger(p.width) ||
      p.width < 0 ||
      p.width > 65535 ||
      !Number.isInteger(p.speed) ||
      p.speed < 0 ||
      p.speed > 65535 ||
      !Number.isInteger(p.direction) ||
      p.direction < 0 ||
      p.direction > 255 ||
      !Number.isInteger(p.pressure) ||
      p.pressure < 0 ||
      p.pressure > 255
    )
      return false;
    if (i >= 2 && p.speed > 80 && usesMask && !supplied) return false;
  }
  return true;
}

// A saved coordinate is already float32. Splitting the scale retains the
// residual of its product when a large tile translation nearly cancels it.
function mapped(value: number, scale: number, offset: number) {
  const high = f(scale);
  const product = value * high;
  const sum = product + offset;
  const delta = sum - product;
  return (
    sum + (product - (sum - delta) + (offset - delta) + value * (scale - high))
  );
}

// At one device pixel or less, the saved painter steps along the major axis.
// Clip to a single pixel beyond the tile before quantising endpoint coordinates.
function thin(op: Segment, view: PencilCamera, fill: Fill) {
  let [x, y, u, v] = op.xy;
  x = mapped(x, view.scale, view.x);
  u = mapped(u, view.scale, view.x);
  y = mapped(y, view.scale, view.y);
  v = mapped(v, view.scale, view.y);
  for (const bound of [view.width, view.height]) {
    if (Math.max(x, u) < -1 || Math.min(x, u) > bound + 1) return;
    const a = Math.max(-1, Math.min(x, bound + 1)),
      b = Math.max(-1, Math.min(u, bound + 1));
    const slope = u === x ? 0 : (v - y) / (u - x);
    [x, y, u, v] = [y + (a - x) * slope, a, v + (b - u) * slope, b];
  }
  x = Math.trunc(x * 64);
  y = Math.trunc(y * 64);
  u = Math.trunc(u * 64);
  v = Math.trunc(v * 64);
  const steep = Math.abs(v - y) > Math.abs(u - x);
  if (steep) [x, y, u, v] = [y, x, v, u];
  if (x > u) [x, y, u, v] = [u, v, x, y];
  const step = u === x ? 0 : Math.trunc(((v - y) * 65536) / (u - x));
  // Include both round ends. A descending edge samples the leading boundary.
  const start = Math.floor(x / 64),
    last = Math.floor(u / 64);
  let minor =
    y * 1024 -
    Math.floor(step / 2) +
    Math.floor((((step < 0 ? 32 : 64) + start * 64 - x) * step) / 64);
  let first = start;
  for (let i = start; i <= last; i++, minor += step) {
    const j = Math.floor(minor / 65536);
    if (steep) fill(i, j, j + 1);
    else if (i === last || Math.floor((minor + step) / 65536) !== j) {
      fill(j, first, i + 1);
      first = i + 1;
    }
  }
}

type Point = [number, number];
const midpoint = (a: Point, b: Point): Point => [
  (a[0] + b[0]) / 2,
  (a[1] + b[1]) / 2,
];
const round = (x: number) => Math.sign(x) * Math.floor(Math.abs(x) + 0.5);
const K = 0.5522847498;

// A round-ended segment is a convex capsule with two straight edges and
// a pair of cubic quarter arcs per cap. Walk the outline at subpixel precision,
// taking the outermost intersections of each horizontal row of pixel centres.
function capsule(op: Segment, view: PencilCamera, fill: Fill) {
  const [x, y, u, v] = op.xy;
  const dx = u - x,
    dy = v - y;
  const d = Math.hypot(dx, dy);
  if (d === 0) return;
  const r = op.width / 2;
  const tx = (dx * r) / d,
    ty = (dy * r) / d;
  const radiusScale = view.scale;
  const spans = new Map<number, [number, number]>();
  const fixedX = (p: Point) => round(64 * (p[0] * view.scale + view.x));
  const fixedY = (p: Point) => round(64 * (p[1] * view.scale + view.y));
  function edge(a: Point, b: Point) {
    const start = fixedY(a) <= fixedY(b) ? a : b;
    const end = start === a ? b : a;
    const x0 = fixedX(start),
      y0 = fixedY(start),
      x1 = fixedX(end),
      y1 = fixedY(end);
    if (y1 === y0) return;
    const slope = Math.trunc((65536 * (x1 - x0)) / (y1 - y0));
    const top = Math.max(0, Math.floor((y0 + 32) / 64));
    const bottom = Math.min(view.height - 1, Math.floor((y1 - 32) / 64));
    let fp =
      32768 + 1024 * x0 + Math.floor(((top * 64 + 32 - y0) * slope) / 64);
    for (let row = top; row <= bottom; row++, fp += slope) {
      const pos = Math.min(view.width, Math.max(0, Math.floor(fp / 65536)));
      const span = spans.get(row);
      if (!span) spans.set(row, [pos, pos]);
      else if (pos < span[0]) span[0] = pos;
      else if (pos > span[1]) span[1] = pos;
    }
  }
  function arc(a: Point, b: Point, c: Point, end: Point, depth = 0) {
    const vx = end[0] - a[0],
      vy = end[1] - a[1];
    const norm = Math.abs(vx) + Math.abs(vy);
    const error = (p: Point) =>
      norm > 1
        ? Math.abs((p[0] - a[0]) * vy - (p[1] - a[1]) * vx) / norm
        : Math.abs(p[0] - a[0]) + Math.abs(p[1] - a[1]);
    if (depth === 12 || (error(b) + error(c)) * radiusScale <= 0.25) {
      edge(a, end);
      return;
    }
    const ab = midpoint(a, b),
      bc = midpoint(b, c),
      cd = midpoint(c, end);
    const l = midpoint(ab, bc),
      h = midpoint(bc, cd),
      m = midpoint(l, h);
    arc(a, ab, l, m, depth + 1);
    arc(m, h, cd, end, depth + 1);
  }
  for (const side of [1, -1]) {
    const ax = side > 0 ? u : x,
      ay = side > 0 ? v : y;
    const bx = side > 0 ? x : u,
      by = side > 0 ? y : v;
    const sx = side * tx,
      sy = side * ty;
    const a: Point = [ax + sy, ay - sx];
    const b: Point = [ax + sx, ay + sy];
    const c: Point = [ax - sy, ay + sx];
    edge([bx + sy, by - sx], a);
    arc(a, [a[0] + K * sx, a[1] + K * sy], [b[0] + K * sy, b[1] - K * sx], b);
    arc(b, [b[0] - K * sy, b[1] + K * sx], [c[0] + K * sx, c[1] + K * sy], c);
  }
  for (const [y, [left, right]] of spans)
    if (right > left) fill(y, left, right);
}

// Four caller-supplied binary grayscale tiles, 64 by 64, in saved brush order.
// The white of the bitmap is transparent. The pen itself supplies the ink.
function maskFill(
  mask: Uint8Array,
  slot: number,
  direction: number,
  view: PencilCamera,
  fill: Fill,
): Fill {
  const theta = f(f(2 * direction * f(Math.PI)) / 255);
  const a = Math.cos(theta) / view.scale,
    b = Math.sin(theta) / view.scale;
  // Pure translations round the brush origin. Other transforms bias by
  // one 16.16 unit before the texel boundary. Far from the origin the
  // sampler switches to floating point rather than overflowing a row.
  const translate = theta === 0 && view.scale === 1;
  const x0 = translate
    ? round(-view.x)
    : theta === 0
      ? -a * (view.x + view.scale / 65536)
      : -a * view.x - b * view.y - 1 / 65536;
  const y0 = translate
    ? round(-view.y)
    : theta === 0
      ? -a * (view.y + view.scale / 65536)
      : b * view.x - a * view.y - 1 / 65536;
  const fixed =
    Math.max(Math.abs(x0), Math.abs(y0)) < 10000 &&
    view.scale > 0.01 &&
    view.scale < 256;
  const stepX = fixed ? Math.trunc(a * 65536) : a;
  const stepY = fixed ? Math.trunc(-b * 65536) : -b;
  return (y, left, right) => {
    let u = a * (left + 0.5) + b * (y + 0.5) + x0;
    let v = a * (y + 0.5) - b * (left + 0.5) + y0;
    if (fixed) {
      u = Math.trunc(u * 65536);
      v = Math.trunc(v * 65536);
    }
    let from = left;
    for (let x = left; x < right; x++, u += stepX, v += stepY) {
      const mx = fixed ? u >> 16 : Math.floor(u);
      const my = fixed ? v >> 16 : Math.floor(v);
      if (mask[slot * 4096 + (my & 63) * 64 + (mx & 63)] === 0) continue;
      if (from < x) fill(y, from, x);
      from = x + 1;
    }
    if (from < right) fill(y, from, right);
  };
}

/** The first sample seeds the gesture. The third draws back to the second. */
export function legacyPaintbrushSpans(
  line: Line & { grainOrigin?: { dx: number; dy: number } },
  camera: PencilCamera,
  masks?: Uint8Array,
): RasterSpan[] {
  if (!supportsLegacyPaintbrush(line, masks))
    throw Error("Unsupported saved paintbrush or missing brush masks");
  if (line.color === PenColor.GRAY || line.points.length < 3) return [];
  const dx = line.grainOrigin?.dx ?? 0,
    dy = line.grainOrigin?.dy ?? 0;
  const points = line.points.map((p) => ({
    ...p,
    x: f(p.x - dx),
    y: f(p.y - dy),
  }));
  const limit = f(f(f(line.thicknessScale) * 50) + 2);
  const { width, height } = paperProTileSize(camera);
  const { left, top, right, bottom } = nominalStrokeBounds(line, camera);
  const ox = Math.round(camera.x),
    oy = Math.round(camera.y);
  const startX = ox + Math.floor((Math.max(0, left) - ox) / width) * width;
  const startY = oy + Math.floor((Math.max(0, top) - oy) / height) * height;
  const spans: RasterSpan[] = [];
  for (let ty = startY; ty < Math.min(camera.height, bottom); ty += height) {
    for (let tx = startX; tx < Math.min(camera.width, right); tx += width) {
      const view = {
        width,
        height,
        x: camera.x - tx + dx * camera.scale,
        y: camera.y - ty + dy * camera.scale,
        scale: camera.scale,
      };
      for (let i = 2; i < points.length; i++) {
        const p = points[i]!,
          q = points[i - 1]!;
        const penWidth = Math.max(2, Math.min(Math.trunc(p.width / 4), limit));
        const op: Segment = { xy: [p.x, p.y, q.x, q.y], width: penWidth };
        const size = penWidth * camera.scale;
        // A narrow stroke has a second 8-bit coverage step when sampled
        // through a bitmap. Full-width marks remain opaque.
        const opacity =
          size > 1 ? 255 : Math.floor((255 * Math.trunc(256 * size)) / 256);
        const textured = p.speed > 80 && line.color !== PenColor.WHITE;
        const alpha =
          textured && opacity < 255 ? (opacity * 255) >> 8 : opacity;
        const emit: Fill = (y, l, r) => {
          if (
            y < 0 ||
            y >= view.height ||
            y + ty < 0 ||
            y + ty >= camera.height
          )
            return;
          l = Math.max(l, 0, -tx);
          r = Math.min(r, view.width, camera.width - tx);
          if (r > l)
            spans.push([y + ty, l + tx, new Array<number>(r - l).fill(alpha)]);
        };
        const paint = textured
          ? maskFill(masks!, maskSlot(line.tool, p), p.direction, view, emit)
          : emit;
        if (size <= 1) thin(op, view, paint);
        else capsule(op, view, paint);
      }
    }
  }
  return spans;
}

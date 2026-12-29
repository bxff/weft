import { strokeCos, strokeSin } from "./stroke-angle";
import { clipTileTriangle, edgeX, type RasterSpan, type Vertex as Position } from "./stroke-scanline";
import { nominalStrokeBounds } from "./stroke-bounds";
import type { Line } from "@weft/rm-format";
import { multiplyAdd } from "./pencil-fill";

type Section = readonly [Position, Position];
type Sample = { position: Position; radius: number };
type Camera = {
  width: number;
  height: number;
  x: number;
  y: number;
  scale: number;
};
export type ShaderGrid = {
  x: number;
  y: number;
  width: number;
  height: number;
};

const f32 = Math.fround;

function shade(speed: number, pressure: number): number {
  const scaledSpeed = f32(speed * 0.25);
  let factor = 1;
  if (scaledSpeed > 10) factor = f32(0.8);
  else if (scaledSpeed >= 2) {
    const t = f32((scaledSpeed - 2) * 0.125);
    const falloff = multiplyAdd(-f32(t * t), multiplyAdd(-t, 2, 3), 1);
    factor = multiplyAdd(falloff, f32(0.2), f32(0.8));
  }
  return Math.trunc(
    f32(255 * Math.min(1, multiplyAdd(f32(pressure / 255), f32(0.3), factor))),
  );
}

function scanTriangle(
  a: Position,
  b: Position,
  c: Position,
  paint: (y: number, left: number, right: number) => void,
) {
  const [top, middle, bottom] = [a, b, c].sort((u, v) => u[1] - v[1]) as [
    Position,
    Position,
    Position,
  ];
  if (top[1] === bottom[1]) return;
  const slope = (u: Position, v: Position) =>
    f32(f32(v[0] - u[0]) / f32(v[1] - u[1]));
  const long = slope(top, bottom);
  let y = f32(Math.ceil(top[1] - 0.5) + 0.5);
  function half(upper: boolean) {
    const end = upper ? middle : bottom;
    if (y >= end[1]) return;
    const short = upper ? slope(top, middle) : slope(middle, bottom);
    const anchor = upper ? top : bottom;
    const sample = (dx: number) =>
      f32(edgeX(f32(y - anchor[1]), dx, anchor[0]) + 0.5);
    const longOnLeft = upper ? long <= short : long >= short;
    const leftStep = longOnLeft ? long : short;
    const rightStep = longOnLeft ? short : long;
    let left = sample(leftStep);
    let right = sample(rightStep);
    while (y < end[1]) {
      const first = Math.trunc(left);
      const last = Math.trunc(right);
      // A centre at -0.5 belongs to the previous tile. Truncating it
      // first would paint this tile's row zero twice.
      if (y >= 0 && first < last) paint(Math.trunc(y), first, last);
      y = f32(y + 1);
      left = f32(left + leftStep);
      right = f32(right + rightStep);
    }
  }
  half(true);
  half(false);
}

function across(sample: Sample, normal: Position, side: number): Position {
  const radius = sample.radius * side;
  return [
    multiplyAdd(radius, normal[0], sample.position[0]),
    multiplyAdd(radius, normal[1], sample.position[1]),
  ];
}

function section(sample: Sample, normal: Position): Section {
  return [across(sample, normal, -1), across(sample, normal, 1)];
}

function angle(point: Position, center: Position): number {
  return f32(Math.atan2(f32(point[1] - center[1]), f32(point[0] - center[0])));
}

function radial(sample: Sample, heading: number, side = 1): Position {
  return across(sample, [strokeCos(heading), strokeSin(heading)], side);
}

function tileStart(pixel: number, origin: number, size: number): number {
  return origin + Math.floor((pixel - origin) / size) * size;
}

function shaderTileSpans(
  line: Line,
  camera: Camera,
  grid: ShaderGrid,
  table: Uint8Array,
): RasterSpan[] {
  const rows = new Map<number, Map<number, number>>();
  const minX = Math.max(0, -grid.x);
  const minY = Math.max(0, -grid.y);
  const maxX = Math.min(grid.width, camera.width - grid.x);
  const maxY = Math.min(grid.height, camera.height - grid.y);
  let coverage = 0;
  function paint(y: number, first: number, last: number) {
    if (y < minY || y >= maxY || last <= minX || first >= maxX) return;
    let row = rows.get(y);
    if (!row) {
      row = new Map();
      rows.set(y, row);
    }
    for (let x = Math.max(minX, first); x < Math.min(maxX, last); x++) {
      if (coverage > (row.get(x) ?? 0)) row.set(x, coverage);
    }
  }
  function triangle(a: Position, b: Position, c: Position) {
    for (const [u, v, w] of clipTileTriangle([a, b, c], grid.width, grid.height)) {
      scanTriangle(u, v, w, paint);
    }
  }
  function quad(start: Section, end: Section) {
    triangle(start[0], end[0], start[1]);
    triangle(start[1], end[0], end[1]);
  }
  function cap(sample: Sample, edge: Section, start: boolean) {
    if (sample.radius <= 0) return;
    let previous: Section = start ? [edge[1], edge[0]] : edge;
    const direction = angle(previous[0], sample.position);
    // Round the arc length to the device's float precision before
    // determining how many segments make up the semicircle.
    const count = Math.min(30, Math.ceil(f32(sample.radius * Math.PI) / Math.PI));
    const step = f32(Math.PI / count);
    let near = f32(direction + step);
    let far = f32(f32(direction + f32(Math.PI)) - step);
    for (let i = 0; i < Math.max(1, count >> 1); i++) {
      const next: Section = [radial(sample, near), radial(sample, far)];
      quad(previous, next);
      previous = next;
      near = f32(near + step);
      far = f32(far - step);
    }
  }
  // At a turn both sections pass through the same centre. The viewer
  // connects opposite edges, so the two triangles cross at the pen tip.
  function joinSections(a: Section, b: Section) {
    triangle(a[0], b[0], b[1]);
    triangle(b[1], b[0], a[1]);
  }
  function join(sample: Sample, before: Section, after: Section) {
    let direction = angle(before[0], sample.position);
    let turn = f32(angle(after[0], sample.position) - direction);
    // A float32 half-turn is just past π. Compare before rounding the full-turn correction.
    if (turn < -Math.PI) turn = f32(turn + f32(2 * Math.PI));
    else if (turn > Math.PI) turn = f32(turn - f32(2 * Math.PI));
    if (Math.abs(turn) < f32(Math.PI / 10)) {
      const dot = (u: Position, v: Position) =>
        multiplyAdd(u[0], v[0], f32(u[1] * v[1]));
      const edge = (s: Section): Position => [
        f32(s[1][0] - s[0][0]),
        f32(s[1][1] - s[0][1]),
      ];
      joinSections(
        after,
        dot(edge(after), edge(before)) < 0 ? [before[1], before[0]] : before,
      );
      return;
    }
    const count = Math.min(
      30,
      Math.ceil(Math.abs(f32(turn * sample.radius)) / Math.PI),
    );
    const step = f32(turn / count);
    let previous = before;
    for (let i = 0; i < count; i++) {
      direction = f32(direction + step);
      const next: Section = [
        radial(sample, direction),
        radial(sample, direction, -1),
      ];
      joinSections(previous, next);
      previous = next;
    }
  }

  let previous: Sample | undefined;
  let firstSection: Section | undefined;
  let first: Sample | undefined;
  let lastSection: Section | undefined;
  for (const point of line.points) {
    coverage = shade(point.speed, point.pressure);
    const current: Sample = {
      position: [
        f32(point.x * camera.scale + (camera.x - grid.x)),
        f32(point.y * camera.scale + (camera.y - grid.y)),
      ],
      radius: f32(
        multiplyAdd(point.width * 0.25, f32(camera.scale), 0.75) * 0.5,
      ),
    };
    if (previous) {
      const dx = f32(current.position[0] - previous.position[0]);
      const dy = f32(current.position[1] - previous.position[1]);
      if (dx === 0 && dy === 0) continue;
      const length = f32(Math.sqrt(multiplyAdd(dx, dx, f32(dy * dy))));
      const normal: Position = [f32(-dy / length), f32(dx / length)];
      const from = section(previous, normal);
      const to = section(current, normal);
      quad(from, to);
      if (lastSection) join(previous, lastSection, from);
      else {
        first = previous;
        // The first segment deposits a round tip even if the stroke later closes.
        cap(previous, from, true);
        firstSection = from;
      }
      lastSection = to;
    }
    previous = current;
  }
  if (previous && lastSection && first && firstSection) {
    if (first.position[0] === previous.position[0] && first.position[1] === previous.position[1]) {
      join(previous, lastSection, firstSection);
    } else {
      cap(previous, lastSection, false);
    }
  }

  const spans: RasterSpan[] = [];
  for (const [y, row] of rows) {
    const xs = Array.from(row.keys()).sort((a, b) => a - b);
    const permutationRow = table[y & 255]!;
    let span: RasterSpan | undefined;
    for (const x of xs) {
      if (!span || span[1] + span[2].length !== x + grid.x) {
        span = [y + grid.y, x + grid.x, []];
        spans.push(span);
      }
      const grain = table[permutationRow + (x & 255)]!;
      span[2].push(row.get(x)! & (grain | 240));
    }
  }
  return spans;
}

/** Rasterize one Shader stroke into its per-pixel source coverage. */
export function shaderStrokeSpans(
  line: Line,
  camera: Camera,
  grid: ShaderGrid,
  table: Uint8Array,
): RasterSpan[] {
  // The viewer culls against the nominal tool bounds before rasterization.
  // The encoded mesh can extend farther than those bounds for a wide probe.
  const { left, top, right, bottom } = nominalStrokeBounds(line, camera, grid);

  const spans: RasterSpan[] = [];
  const firstX = tileStart(Math.max(0, left), grid.x, grid.width);
  const firstY = tileStart(Math.max(0, top), grid.y, grid.height);
  for (let y = firstY; y < Math.min(camera.height, bottom); y += grid.height) {
    for (let x = firstX; x < Math.min(camera.width, right); x += grid.width) {
      for (const span of shaderTileSpans(
        line,
        camera,
        { ...grid, x, y },
        table,
      ))
        spans.push(span);
    }
  }
  return spans;
}

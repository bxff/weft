import { strokeCos, strokeSin } from "./stroke-angle";
import { Pen, type Line, type Point } from "@weft/rm-format";
import { multiplyAdd, pencilValueNoise } from "./pencil-fill";
import type { PencilCamera } from "./pencil-stroke";
import { nominalStrokeBounds, paperProTileSize } from "./stroke-bounds";
import {
  rasterizeQuad,
  type RasterSpan,
  type Section,
  type Vertex,
} from "./stroke-scanline";

const f32 = Math.fround;
function smoothstep(t: number): number {
  return f32(f32(t * t) * f32(3 - f32(2 * t)));
}

function speedThreshold(rawSpeed: number): number {
  const speed = f32(rawSpeed * 0.25);
  if (speed < 3) return 255;
  if (speed > 100) return 153;
  return f32(
    f32(1 - f32(smoothstep(f32(f32(speed - 3) / 97)) * f32(0.4))) * 255,
  );
}

/** Paintbrush v2 uses the same grain and mesh as Marker v2, with different point inputs. */
function paintbrushPoint(
  point: Point,
  scale: number,
): { radius: number; threshold: number } {
  const width = f32(f32(point.width * 0.25) * scale);
  const speed = f32(point.speed * 0.25);
  const pressure = f32(point.pressure / 255);
  const taper = (value: number) =>
    f32(f32(value * value) * multiplyAdd(-2, value, 3));
  const force = pressure <= f32(0.7) ? taper(f32(pressure / f32(0.7))) : 1;
  if (speed < 5)
    return { radius: f32(width * 0.5), threshold: f32(force * 255) };
  const widthFactor =
    speed > 50
      ? f32(0.7)
      : multiplyAdd(-f32(0.3), taper(f32(f32(speed - 5) / 45)), 1);
  const brightness =
    speed > 30 ? 120 : multiplyAdd(-135, taper(f32(f32(speed - 5) / 25)), 255);
  return {
    radius: f32(f32(width * widthFactor) * 0.5),
    threshold: f32(force * brightness),
  };
}

export function grainStrokeSpans(
  line: Line,
  camera: PencilCamera,
  table: Uint8Array,
): RasterSpan[] {
  // Only exact repeats of the first saved position update the opening nib.
  // A real move can still round to zero length in the tile.
  let start = 0;
  while (start + 1 < line.points.length &&
    line.points[start + 1]!.x === line.points[0]!.x &&
    line.points[start + 1]!.y === line.points[0]!.y) start++;
  if (start + 1 >= line.points.length) return [];
  const samples = start ? line.points.slice(start) : line.points;
  const spans: RasterSpan[] = [];
  const { width, height } = paperProTileSize(camera);
  const originX = Math.round(camera.x);
  const originY = Math.round(camera.y);
  const scale = f32(camera.scale);
  const lengthFrequency = f32(f32(0.02) / scale);
  const distanceFrequency = f32(1.5 / scale);
  const paintbrush = line.tool === Pen.PAINTBRUSH_2;
  const bounds = nominalStrokeBounds(line, camera);
  const firstX =
    originX + Math.floor((Math.max(0, bounds.left) - originX) / width) * width;
  const firstY =
    originY + Math.floor((Math.max(0, bounds.top) - originY) / height) * height;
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
      const points = samples.map((point) => ({
        x: f32(point.x * camera.scale + (camera.x - tileX)),
        y: f32(point.y * camera.scale + (camera.y - tileY)),
        ...(paintbrush
          ? paintbrushPoint(point, scale)
          : {
              radius: f32(f32(f32(point.width * 0.25) * scale) * 0.5),
              threshold: speedThreshold(point.speed),
            }),
        length: 0,
      }));
      const rows = new Map<number, Uint8Array>();
      const visit = (x: number, y: number, varyings: readonly number[]) => {
        if (
          x + tileX < 0 ||
          x + tileX >= camera.width ||
          y + tileY < 0 ||
          y + tileY >= camera.height
        )
          return;
        const [u, v, threshold, halfWidth] = varyings as readonly [
          number,
          number,
          number,
          number,
        ];
        // A collapsed span on the first tile column can still reach the scanner.
        if (halfWidth === 0) return;
        const ratio = Math.abs(f32(v / halfWidth));
        const coverage =
          ratio < 0.5
            ? threshold
            : ratio > 1
              ? 0
              : f32(threshold * f32(1 - smoothstep(f32(f32(ratio - 0.5) * 2))));
        // Interpolation can wrap on a narrow span. Mix its signed high
        // word with the paper value before the unsigned division.
        const grain = (pencilValueNoise(table, u, v) << 16) >> 16;
        const noise = (table[table[y & 255]! + (x & 255)]! + 3 * grain) >>> 2;
        if (noise > coverage) return;
        let row = rows.get(y);
        if (!row) rows.set(y, (row = new Uint8Array(width)));
        row[x] = 255;
      };
      const quad = (from: Section, to: Section, join = false) =>
        rasterizeQuad(from, to, join, width, height, visit);
      type Point = (typeof points)[number];
      const vertex = (
        point: Point,
        nx: number,
        ny: number,
        side: number,
      ): Vertex => {
        const halfWidth = f32(point.radius * distanceFrequency);
        return [
          multiplyAdd(nx, point.radius, point.x),
          multiplyAdd(ny, point.radius, point.y),
          f32(point.length * lengthFrequency),
          halfWidth * side,
          point.threshold,
          halfWidth,
        ];
      };
      const section = (point: Point, nx: number, ny: number): Section => [
        vertex(point, -nx, -ny, 1),
        vertex(point, nx, ny, -1),
      ];
      function roundCap(point: Point, edge: Section, start: boolean) {
        if (point.radius <= 0) return;
        let current: Section = start
          ? [
              [edge[1][0], edge[1][1], ...edge[0].slice(2)],
              [edge[0][0], edge[0][1], ...edge[1].slice(2)],
            ]
          : edge;
        const direction = heading(point, current[0]);
        const segments = Math.min(
          30,
          Math.ceil(Math.abs(f32(point.radius * Math.PI)) / Math.PI),
        );
        const pairs = segments <= 3 ? 1 : segments >> 1;
        const step = f32(Math.PI / segments);
        let near = f32(direction + step);
        let far = f32(f32(direction + f32(Math.PI)) - step);
        for (let i = 0; i < pairs; i++) {
          const next: Section = [
            vertex(point, strokeCos(near), strokeSin(near), 1),
            vertex(point, strokeCos(far), strokeSin(far), -1),
          ];
          quad(current, next);
          current = next;
          near = f32(near + step);
          far = f32(far - step);
        }
      }
      function heading(point: Point, vertex: Vertex) {
        return f32(
          Math.atan2(f32(vertex[1] - point.y), f32(vertex[0] - point.x)),
        );
      }
      function join(previous: Point, before: Section, from: Section) {
        const start = heading(previous, before[0]);
        let turn = f32(heading(previous, from[0]) - start);
        if (turn < -Math.PI) turn = f32(turn + f32(2 * Math.PI));
        else if (turn > Math.PI) turn = f32(turn - f32(2 * Math.PI));
        if (Math.abs(turn) < Math.PI / 10) {
          quad(from, before, true);
        } else {
          const count = Math.min(
            30,
            Math.ceil(Math.abs(f32(turn * previous.radius)) / Math.PI),
          );
          const step = f32(turn / count);
          let angle = f32(start + step);
          for (let i = 0; i < count; i++) {
            const next = section(
              previous,
              -strokeCos(angle),
              -strokeSin(angle),
            );
            quad(before, next, true);
            before = next;
            angle = f32(angle + step);
          }
        }
      }
      let previous = points[0];
      if (!previous) continue;
      previous.length = f32(f32(line.startingLength) * scale);
      let previousSection: Section | undefined;
      let firstSection: Section | undefined;
      const last = points[points.length - 1]!;
      const closed = previous.x === last.x && previous.y === last.y;
      for (const point of points.slice(1)) {
        const dx = f32(point.x - previous.x);
        const dy = f32(point.y - previous.y);
        const length = f32(Math.sqrt(multiplyAdd(dx, dx, f32(dy * dy))));
        if (!length) {
          if (dx || dy) {
            point.length = previous.length;
            previous = point;
            previousSection = undefined;
          }
          continue;
        }
        point.length = f32(previous.length + length);
        const nx = f32(-dy / length);
        const ny = f32(dx / length);
        const from = section(previous, nx, ny);
        const to = section(point, nx, ny);
        if (previous === points[0]) {
          firstSection = from;
          if (!closed) roundCap(previous, from, true);
        } else if (previousSection) {
          join(previous, previousSection, from);
        }
        quad(from, to);
        previous = point;
        previousSection = to;
      }
      if (previousSection) {
        // The closing join keeps the final length and pressure on both edges.
        if (closed && firstSection) join(previous, previousSection, [
          [firstSection[0][0], firstSection[0][1], ...previousSection[0].slice(2)],
          [firstSection[1][0], firstSection[1][1], ...previousSection[1].slice(2)],
        ]);
        else if (!closed) roundCap(previous, previousSection, false);
      }
      for (const [y, row] of rows) {
        const left = row.indexOf(255);
        const right = row.lastIndexOf(255);
        spans.push([
          y + tileY,
          left + tileX,
          Array.from(row.subarray(left, right + 1)),
        ]);
      }
    }
  }
  return spans;
}

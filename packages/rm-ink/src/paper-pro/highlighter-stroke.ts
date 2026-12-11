import type { Line } from "@weft/rm-format";
import { multiplyAdd } from "./pencil-fill";
import type { PencilCamera } from "./pencil-stroke";
import {
  rasterizeQuad,
  type RasterSpan,
  type Section,
} from "./stroke-scanline";

const f32 = Math.fround;
const feather = 0.75;

export function highlighterStrokeSpans(
  line: Line,
  camera: PencilCamera,
): RasterSpan[] {
  const spans: RasterSpan[] = [];
  const width = 810;
  const height = 1080;
  const originX = Math.round(camera.x);
  const originY = Math.round(camera.y);
  for (
    let tileY = originY - Math.ceil(originY / height) * height;
    tileY < camera.height;
    tileY += height
  ) {
    for (
      let tileX = originX - Math.ceil(originX / width) * width;
      tileX < camera.width;
      tileX += width
    ) {
      const points = line.points.map((point) => ({
        x: f32(point.x * camera.scale + camera.x - tileX),
        y: f32(point.y * camera.scale + camera.y - tileY),
        radius: f32(
          multiplyAdd(f32(point.width * 0.25), f32(camera.scale), feather) *
            0.5,
        ),
      }));
      const rows = new Map<number, Uint8Array>();
      const visit = (x: number, y: number, varyings: readonly number[]) => {
        const radius = varyings[0]!;
        const dist = Math.abs(varyings[1]!);
        if (dist > radius) return;
        const clear = f32(radius - feather);
        const coverage =
          dist < clear
            ? 255
            : Math.trunc(
                f32(
                  f32(1 - f32(f32(dist - clear) / f32(radius - clear))) * 255,
                ),
              );
        if (coverage === 0) return;
        if (
          x + tileX < 0 ||
          x + tileX >= camera.width ||
          y + tileY < 0 ||
          y + tileY >= camera.height
        )
          return;
        let row = rows.get(y);
        if (!row) rows.set(y, (row = new Uint8Array(width)));
        row[x] = Math.max(row[x]!, coverage);
      };
      const quad = (from: Section, to: Section, join = false) =>
        rasterizeQuad(from, to, join, width, height, visit);
      type Point = (typeof points)[number];
      const section = (point: Point, nx: number, ny: number): Section => [
        [
          multiplyAdd(-nx, point.radius, point.x),
          multiplyAdd(-ny, point.radius, point.y),
          point.radius,
          point.radius,
        ],
        [
          multiplyAdd(nx, point.radius, point.x),
          multiplyAdd(ny, point.radius, point.y),
          point.radius,
          -point.radius,
        ],
      ];
      let previous = points[0];
      let previousSection: Section | undefined;
      for (const point of points.slice(1)) {
        if (!previous) break;
        const dx = f32(point.x - previous.x);
        const dy = f32(point.y - previous.y);
        const length = f32(Math.sqrt(multiplyAdd(dx, dx, f32(dy * dy))));
        if (!length) continue;
        const nx = f32(-dy / length);
        const ny = f32(dx / length);
        const from = section(previous, nx, ny);
        const to = section(point, nx, ny);
        if (previousSection) quad(previousSection, from, true);
        quad(from, to);
        previous = point;
        previousSection = to;
      }
      for (const [y, row] of rows) {
        const left = row.findIndex((alpha) => alpha > 0);
        let right = row.length - 1;
        while (right >= left && row[right] === 0) right--;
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

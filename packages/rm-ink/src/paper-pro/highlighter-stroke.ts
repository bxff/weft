import { Pen, type Line } from "@weft/rm-format";
import { nominalStrokeBounds, paperProTileSize } from "./stroke-bounds";
import { multiplyAdd } from "./pencil-fill";
import type { PencilCamera } from "./pencil-stroke";
import {
  rasterizeQuad,
  type RasterSpan,
  type Section,
  type Vertex,
} from "./stroke-scanline";

const f32 = Math.fround;
const feather = 0.75;

// A legacy highlighter extends each side of a tapered segment along its
// own edge. The new sample controls the extension, the end it touches
// controls the transverse coverage. Keep those radii separate.
function squareCap(end: Section, other: Section, amount: number, opening: boolean): [Section, Section] {
  const radius = end[0][2]!;
  const vertex = (index: 0 | 1, outer: boolean): Vertex => {
    const side = opening ? 1 - index : index;
    const [x, y] = end[side]!;
    const distance = index ? -radius : radius;
    if (!outer) return [x, y, radius, distance];
    const dx = f32(x - other[side]![0]);
    const dy = f32(y - other[side]![1]);
    const length = f32(Math.sqrt(multiplyAdd(dx, dx, f32(dy * dy))));
    if (!length) return [x, y, radius, distance];
    return [
      multiplyAdd(f32(dx / length), amount, x),
      multiplyAdd(f32(dy / length), amount, y),
      radius,
      distance,
    ];
  };
  return [[vertex(0, false), vertex(1, false)], [vertex(0, true), vertex(1, true)]];
}

export function highlighterStrokeSpans(
  line: Line,
  camera: PencilCamera,
): RasterSpan[] {
  const spans: RasterSpan[] = [];
  const { width, height } = paperProTileSize(camera);
  const originX = Math.round(camera.x);
  const originY = Math.round(camera.y);
  const bounds = nominalStrokeBounds(line, camera);
  const firstX =
    originX + Math.floor((Math.max(0, bounds.left) - originX) / width) * width;
  const firstY =
    originY + Math.floor((Math.max(0, bounds.top) - originY) / height) * height;
  for (let tileY = firstY; tileY < Math.min(camera.height, bounds.bottom); tileY += height) {
    for (let tileX = firstX; tileX < Math.min(camera.width, bounds.right); tileX += width) {
      const points = line.points.map((point) => ({
        x: f32(point.x * camera.scale + (camera.x - tileX)),
        y: f32(point.y * camera.scale + (camera.y - tileY)),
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
      const square = line.tool === Pen.HIGHLIGHTER_1;
      let lastStart: Section | undefined;
      let firstSection: Section | undefined;
      let previousSection: Section | undefined;
      for (const point of points.slice(1)) {
        if (!previous) break;
        const dx = f32(point.x - previous.x);
        const dy = f32(point.y - previous.y);
        const length = f32(Math.sqrt(multiplyAdd(dx, dx, f32(dy * dy))));
        if (!length) {
          if (dx || dy) {
            previous = point;
            previousSection = undefined;
          }
          continue;
        }
        const nx = f32(-dy / length);
        const ny = f32(dx / length);
        const from = section(previous, nx, ny);
        const to = section(point, nx, ny);
        if (previousSection) quad(previousSection, from, true);
        else if (previous === points[0]) {
          firstSection = from;
          if (square) quad(...squareCap(from, to, point.radius, true));
        }
        lastStart = from;
        quad(from, to);
        previous = point;
        previousSection = to;
      }
      // Include the corner where the end meets the start in the same coverage mask.
      if (firstSection && previousSection && previous &&
          previous.x === points[0]!.x && previous.y === points[0]!.y) {
        // Keep the opening edge's positions. Both edges of the closing
        // join use the final sample's radius and signed distances.
        const radius = previous.radius;
        quad(previousSection, [
          [firstSection[0][0], firstSection[0][1], radius, radius],
          [firstSection[1][0], firstSection[1][1], radius, -radius],
        ], true);
      } else if (square && previousSection && lastStart &&
          (previous?.x !== points[0]!.x || previous.y !== points[0]!.y)) {
        quad(...squareCap(previousSection, lastStart, points.at(-1)!.radius, false));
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

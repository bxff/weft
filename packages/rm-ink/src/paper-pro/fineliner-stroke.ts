import { strokeCos, strokeSin } from "./stroke-angle";
import { Pen, type Line, type Point } from "@weft/rm-format";
import { multiplyAdd } from "./pencil-fill";
import type { PencilCamera } from "./pencil-stroke";
import { nominalStrokeBounds, paperProTileSize } from "./stroke-bounds";
import {
  clipTileTriangle,
  quadTriangles,
  rasterizeTriangle,
  type RasterSpan,
  type Section,
  type Triangle,
  type Vertex,
} from "./stroke-scanline";

const f32 = Math.fround;
const pi = f32(Math.PI);
const feather = 0.75;
type Sample = { x: number; y: number; radius: number; length: number };

/** Qt's scale transform applies a double-precision FMADD before casting the point to float. */
function mapPoint(value: number, scale: number, offset: number) {
  const highScale = f32(scale);
  // Both factors in the leading product are float32, so it is exact in float64.
  const leading = value * highScale;
  const sum = leading + offset;
  const offsetPart = sum - leading;
  const sumError = leading - (sum - offsetPart) + (offset - offsetPart);
  return f32(sum + (sumError + value * (scale - highScale)));
}

/** Geometry sent to SolidAa::fill32 by the v2 Fineliner pipeline. */
export function finelinerTriangles(
  line: Line,
  camera: PencilCamera,
): Triangle[] {
  const triangles: Triangle[] = [];
  visitSolidTriangles(line, camera, (triangle) => {
    triangles.push(triangle);
  });
  return triangles;
}

/** These saved tools use the same dashed outline on a display tile. */
export function isOutlineTool(tool: Pen) {
  return tool === Pen.ERASER_AREA || tool === Pen.ZOOM || tool === Pen.SELECTION;
}

export function visitSolidTriangles(
  line: Line,
  camera: PencilCamera,
  emit: (triangle: Triangle, point: Point) => void,
  lengthFrequency?: number,
  hard = false,
) {
  let activePoint: Point;
  const scale = f32(camera.scale);
  // Area outlines unscale the feathered diameter, keeping their nib in display pixels.
  const unscale = isOutlineTool(line.tool) ? f32(1 / scale) : 1;
  const map =
    camera.rasterScale === undefined
      ? (value: number, offset: number) => f32(value * camera.scale + offset)
      : (value: number, offset: number) =>
          mapPoint(value, camera.rasterScale!, offset);
  const primary = (sample: Sample) =>
    lengthFrequency === undefined
      ? sample.radius
      : f32(sample.length * lengthFrequency);
  const quad = (from: Section, to: Section, join = false) => {
    for (const triangle of quadTriangles(from, to, join))
      emit(triangle, activePoint);
  };
  const section = (sample: Sample, nx: number, ny: number): Section => [
    [
      multiplyAdd(-nx, sample.radius, sample.x),
      multiplyAdd(-ny, sample.radius, sample.y),
      primary(sample),
      sample.radius,
    ],
    [
      multiplyAdd(nx, sample.radius, sample.x),
      multiplyAdd(ny, sample.radius, sample.y),
      primary(sample),
      -sample.radius,
    ],
  ];
  const heading = (sample: Sample, vertex: Vertex) =>
    f32(Math.atan2(f32(vertex[1] - sample.y), f32(vertex[0] - sample.x)));
  const radial = (
    sample: Sample,
    angle: number,
    sign: number,
    side: number,
  ): Vertex => [
    multiplyAdd(strokeCos(angle), sample.radius * side, sample.x),
    multiplyAdd(strokeSin(angle), sample.radius * side, sample.y),
    primary(sample),
    sample.radius * sign,
  ];

  function cap(sample: Sample, edge: Section, start: boolean) {
    if (sample.radius <= 0) return;
    let current: Section = start
      ? [
          [edge[1][0], edge[1][1], ...edge[0].slice(2)],
          [edge[0][0], edge[0][1], ...edge[1].slice(2)],
        ]
      : edge;
    const angle = heading(sample, current[0]);
    const segments = Math.min(
      30,
      Math.ceil(Math.abs(f32(sample.radius * Math.PI) / Math.PI)),
    );
    const pairs = segments <= 3 ? 1 : segments >> 1;
    const step = f32(Math.PI / segments);
    let near = f32(angle + step);
    let far = f32(f32(angle + pi) - step);
    for (let index = 0; index < pairs; index++) {
      const next = [
        radial(sample, near, 1, 1),
        radial(sample, far, -1, 1),
      ] as const;
      quad(current, next);
      current = next;
      near = f32(near + step);
      far = f32(far - step);
    }
  }

  function joinSections(sample: Sample, before: Section, after: Section) {
    const angle = heading(sample, before[0]);
    let turn = f32(heading(sample, after[0]) - angle);
    if (turn < -Math.PI) turn = f32(turn + 2 * pi);
    else if (turn > Math.PI) turn = f32(turn - 2 * pi);
    if (Math.abs(turn) < Math.PI / 10) {
      quad(after, before, true);
      return;
    }
    const segments = Math.min(
      30,
      Math.ceil(Math.abs(f32(turn * sample.radius) / Math.PI)),
    );
    const step = f32(turn / segments);
    let angleStep = angle;
    let current = before;
    for (let index = 0; index < segments; index++) {
      angleStep = f32(angleStep + step);
      const next = [
        radial(sample, angleStep, 1, 1),
        radial(sample, angleStep, -1, -1),
      ] as const;
      quad(current, next, true);
      current = next;
    }
  }

  let first: Sample | undefined;
  let firstSection: Section | undefined;
  let previous: Sample | undefined;
  let previousSection: Section | undefined;
  let cumulativeLength = f32(f32(line.startingLength) * scale);
  for (const point of line.points) {
    activePoint = point;
    const diameter = multiplyAdd(f32(point.width * 0.25), scale, hard ? 0 : feather);
    const sample = {
      x: map(point.x, camera.x),
      y: map(point.y, camera.y),
      radius: f32(f32(diameter * unscale) * 0.5),
      length: cumulativeLength,
    };
    if (!previous) {
      first = sample;
      previous = sample;
      continue;
    }
    const dx = f32(sample.x - previous.x);
    const dy = f32(sample.y - previous.y);
    const length = f32(Math.sqrt(multiplyAdd(dx, dx, f32(dy * dy))));
    if (!length) {
      // Distinct points can have a squared distance below float32 range.
      // Advance the nib without joining or capping across the missing normal.
      if (dx || dy) {
        previous = sample;
        previousSection = undefined;
      }
      continue;
    }
    cumulativeLength = f32(cumulativeLength + length);
    sample.length = cumulativeLength;
    const nx = f32(-dy / length);
    const ny = f32(dx / length);
    const from = section(previous, nx, ny);
    const to = section(sample, nx, ny);
    if (previousSection) joinSections(previous, previousSection, from);
    quad(from, to);
    if (previous === first) {
      firstSection = from;
      if (!hard) cap(previous, from, true);
    }
    previous = sample;
    previousSection = to;
  }
  if (previous && previousSection) {
    if (first?.x === previous.x && first.y === previous.y) {
      if (!firstSection) return;
      // Use the opening positions with the last sample's radius or
      // length and signed distances for the closing join.
      joinSections(previous, previousSection, [
        [firstSection[0][0], firstSection[0][1], ...previousSection[0].slice(2)],
        [firstSection[1][0], firstSection[1][1], ...previousSection[1].slice(2)],
      ]);
    } else {
      if (hard && first && firstSection) cap(first, firstSection, true);
      cap(previous, previousSection, false);
    }
  }
}

type Coverage = (primary: number, distance: number) => number;

/** Solid viewer fills use the same ordered mesh and tile clipping for both pens. */
export function solidStrokeSpans(
  line: Line,
  camera: PencilCamera,
  coverageForPoint: (point: Point) => Coverage,
  lengthFrequency?: number,
): RasterSpan[] {
  if (line.points.length < 2) return [];
  const spans: RasterSpan[] = [];
  const { width, height } = paperProTileSize(camera);
  const originX = Math.round(camera.x);
  const originY = Math.round(camera.y);
  const { left, top, right, bottom } = nominalStrokeBounds(line, camera);
  const firstX =
    originX + Math.floor((Math.max(0, left) - originX) / width) * width;
  const firstY =
    originY + Math.floor((Math.max(0, top) - originY) / height) * height;
  for (let y = firstY; y < Math.min(camera.height, bottom); y += height) {
    for (let x = firstX; x < Math.min(camera.width, right); x += width) {
      const tile = {
        width,
        height,
        scale: camera.scale,
        rasterScale: camera.rasterScale,
        x: camera.x - x,
        y: camera.y - y,
      };
      let active: Point | undefined;
      let cover: Coverage;
      visitSolidTriangles(
        line,
        tile,
        (triangle, point) => {
          if (point !== active) {
            cover = coverageForPoint(point);
            active = point;
          }
          for (const clipped of clipTileTriangle(triangle, width, height)) {
            let span: RasterSpan | undefined;
            // Native truncation can keep an end at x < 0.5 in the
            // first column. Each triangle blends in painter order.
            rasterizeTriangle(
              clipped,
              width,
              height,
              (column, row, [primary, distance]) => {
                const screenX = column + x;
                const screenY = row + y;
                if (
                  screenX < 0 ||
                  screenX >= camera.width ||
                  screenY < 0 ||
                  screenY >= camera.height
                )
                  return;
                const alpha = cover(primary!, distance!);
                if (alpha === 0) return;
                if (
                  span &&
                  span[0] === screenY &&
                  screenX === span[1] + span[2].length
                ) {
                  span[2].push(alpha);
                } else {
                  span = [screenY, screenX, [alpha]];
                  spans.push(span);
                }
              },
              Math.trunc,
            );
          }
        },
        lengthFrequency,
      );
    }
  }
  return spans;
}

export function finelinerStrokeSpans(
  line: Line,
  camera: PencilCamera,
): RasterSpan[] {
  return solidStrokeSpans(
    line,
    camera,
    () => (radius, distance) => {
      const dist = Math.abs(distance);
      if (dist > radius) return 0;
      const clear = f32(radius - feather);
      return dist < clear
        ? 255
        : Math.trunc(
            f32(f32(1 - f32(f32(dist - clear) / f32(radius - clear))) * 255),
          );
    },
  );
}

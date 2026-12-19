import { PaperProPen, type Line } from "@weft/rm-format";
import { nominalStrokeBounds } from "./stroke-bounds";
import {
  multiplyAdd,
  pencilPressureThreshold,
  pencilWritesPixel,
  type PencilVaryings,
} from "./pencil-fill";
import type { RasterSpan } from "./stroke-scanline";

export interface PencilCamera {
  width: number;
  height: number;
  scale: number;
  rasterScale?: number | undefined;
  x: number;
  y: number;
}

export function pencilStrokeSpans(
  line: Line,
  camera: PencilCamera,
  table: Uint8Array,
): RasterSpan[] {
  if (line.points.length === 0) return [];
  const width = 810;
  const height = 1080;
  const originX = Math.round(camera.x);
  const originY = Math.round(camera.y);
  // Pencil and Ballpoint share this fill. The scene culls their tiles using
  // different nominal widths before it reads the recorded mesh widths.
  const nominalWidth = line.tool === PaperProPen.PENCIL_2 ? 18 : 4;
  const { left, top, right, bottom } = nominalStrokeBounds(
    line,
    camera,
    nominalWidth,
  );
  const firstX =
    originX + Math.floor((Math.max(0, left) - originX) / width) * width;
  const firstY =
    originY + Math.floor((Math.max(0, top) - originY) / height) * height;
  const spans: RasterSpan[] = [];
  for (let y = firstY; y < Math.min(camera.height, bottom); y += height) {
    for (let x = firstX; x < Math.min(camera.width, right); x += width) {
      const tileSpans = pencilTileSpans(
        line,
        {
          width,
          height,
          scale: camera.scale,
          x: camera.x - x,
          y: camera.y - y,
        },
        table,
        0.75,
        true,
        { left: -x, top: -y, right: camera.width - x, bottom: camera.height - y },
      );
      for (const [row, left, coverage] of tileSpans) {
        const screenRow = y + row;
        if (screenRow < 0 || screenRow >= camera.height) continue;
        const screenLeft = x + left;
        const start = Math.max(screenLeft, 0);
        const end = Math.min(screenLeft + coverage.length, camera.width);
        if (start < end)
          spans.push([
            screenRow,
            start,
            coverage.slice(start - screenLeft, end - screenLeft),
          ]);
      }
    }
  }
  return spans;
}

/** The handheld viewer paints incremental ink directly into the rotated image. */
export function pencilLiveStrokeSpans(
  line: Line,
  physicalCamera: PencilCamera,
  table: Uint8Array,
  state: { antialias: boolean; finished: boolean },
): RasterSpan[] {
  const physicalLine = {
    ...line,
    points: line.points.map((point) => ({
      ...point,
      x: -point.x,
      y: -point.y,
    })),
  };
  return pencilTileSpans(
    physicalLine,
    physicalCamera,
    table,
    state.antialias ? 0.75 : 0,
    state.finished,
  );
}

type Position = readonly [number, number];
interface Vertex {
  position: Position;
  varying: PencilVaryings;
}
type Section = readonly [Vertex, Vertex];
interface Sample {
  position: Position;
  radius: number;
  length: number;
  threshold: number;
}
const f32 = Math.fround;

function subtract(a: Position, b: Position): Position {
  return [f32(a[0] - b[0]), f32(a[1] - b[1])];
}

function length([x, y]: Position): number {
  return f32(Math.sqrt(multiplyAdd(x, x, f32(y * y))));
}

function vertex(sample: Sample, normal: Position, side: number): Vertex {
  const radius = f32(sample.radius * side);
  const halfWidth = f32(sample.radius * 1.5);
  return {
    position: [
      multiplyAdd(normal[0], radius, sample.position[0]),
      multiplyAdd(normal[1], radius, sample.position[1]),
    ],
    varying: [
      f32(sample.length * f32(0.02)),
      -halfWidth * side,
      sample.threshold,
      halfWidth,
    ],
  };
}

function crossSection(sample: Sample, normal: Position): Section {
  return [vertex(sample, normal, -1), vertex(sample, normal, 1)];
}

function radial(
  sample: Sample,
  angle: number,
  varying: PencilVaryings,
  side = 1,
): Vertex {
  const radius = sample.radius * side;
  return {
    position: [
      multiplyAdd(radius, f32(Math.cos(angle)), sample.position[0]),
      multiplyAdd(radius, f32(Math.sin(angle)), sample.position[1]),
    ],
    varying,
  };
}

function paintTriangle(
  a: Vertex,
  b: Vertex,
  c: Vertex,
  visit: (x: number, y: number, varying: PencilVaryings) => void,
  camera: PencilCamera,
) {
  const sorted = [a, b, c].sort((p, q) => p.position[1] - q.position[1]);
  const [top, mid, end] = sorted as [Vertex, Vertex, Vertex];
  if (top.position[1] === end.position[1]) return;

  const slope = (p: number, q: number, distance: number) =>
    f32(f32(q - p) / distance);
  const size = f32(end.position[1] - top.position[1]);
  const longX = slope(top.position[0], end.position[0], size);
  const long = top.varying.map((v, k) => slope(v, end.varying[k]!, size));

  function half(start: Vertex, finish: Vertex, upper: boolean) {
    const dy = f32(finish.position[1] - start.position[1]);
    if (dy <= 0) return;
    const firstY = Math.max(0, Math.floor(f32(start.position[1] + 0.5)));
    const lastY = Math.min(
      camera.height - 1,
      Math.floor(f32(finish.position[1] - 0.5)),
    );
    if (firstY > lastY) return;
    const shortX = slope(start.position[0], finish.position[0], dy);
    const short = start.varying.map((v, k) => slope(v, finish.varying[k]!, dy));
    const anchor = upper ? top : end;
    function onEdge(y: number, dx: number, changes: number[]) {
      const offset = f32(y + 0.5 - anchor.position[1]);
      return {
        x: multiplyAdd(offset, dx, anchor.position[0]),
        values: anchor.varying.map((v, k) =>
          multiplyAdd(offset, changes[k]!, v),
        ),
      };
    }

    // Quill computes the horizontal gradients at the scanline next to
    // the middle vertex and reuses them throughout this half.
    const slopeRow = upper ? lastY : firstY;
    const longAtSlope = onEdge(slopeRow, longX, long);
    const shortAtSlope = onEdge(slopeRow, shortX, short);
    const longIsLeft = upper ? longX <= shortX : longX >= shortX;
    const leftAtSlope = longIsLeft ? longAtSlope : shortAtSlope;
    const rightAtSlope = longIsLeft ? shortAtSlope : longAtSlope;
    const span = f32(rightAtSlope.x - leftAtSlope.x);
    const across = leftAtSlope.values.map((v, k) =>
      span === 0 ? 0 : slope(v, rightAtSlope.values[k]!, span),
    );
    const leftDelta = longIsLeft ? longX : shortX;
    const rightDelta = longIsLeft ? shortX : longX;
    const varyingDeltas = longIsLeft ? long : short;
    const initialLeft = onEdge(firstY, leftDelta, varyingDeltas);
    let left = initialLeft.x;
    let right = onEdge(firstY, rightDelta, longIsLeft ? short : long).x;
    const leftValues = initialLeft.values;
    for (let y = firstY; y <= lastY; y++) {
      const firstX = Math.max(0, Math.trunc(f32(left + 0.5)));
      const lastX = Math.min(camera.width - 1, Math.floor(f32(right - 0.5)));
      if (firstX <= lastX) {
        const offset = f32(firstX + 0.5 - left);
        const values = leftValues.map((v, k) =>
          multiplyAdd(offset, across[k]!, v),
        );
        for (let x = firstX; x <= lastX; x++) {
          visit(x, y, values as unknown as PencilVaryings);
          for (let k = 0; k < 4; k++) values[k] = f32(values[k]! + across[k]!);
        }
      }
      left = f32(left + leftDelta);
      right = f32(right + rightDelta);
      for (let k = 0; k < 4; k++)
        leftValues[k] = f32(leftValues[k]! + varyingDeltas[k]!);
    }
  }

  half(top, mid, true);
  half(mid, end, false);
}

function pencilTileSpans(
  line: Line,
  camera: PencilCamera,
  table: Uint8Array,
  feather = 0.75,
  finished = true,
  clip?: { left: number; top: number; right: number; bottom: number },
): RasterSpan[] {
  const filled = new Set<number>();
  const originX = f32(camera.x);
  const originY = f32(camera.y);
  const visit = (x: number, y: number, varying: PencilVaryings) => {
    // A tile can straddle the viewport or a worker band. Keep its mesh and
    // interpolation origin intact while shading only visible destinations.
    if (clip && (x < clip.left || y < clip.top || x >= clip.right || y >= clip.bottom)) return;
    const pixel = y * camera.width + x;
    if (!filled.has(pixel) && pencilWritesPixel(table, x, y, originX, originY, 1, varying)) {
      filled.add(pixel);
    }
  };
  function quad(from: Section, to: Section, join = false) {
    if (join) {
      const left = subtract(to[0].position, from[0].position);
      const right = subtract(to[1].position, from[1].position);
      if (multiplyAdd(left[0], right[0], f32(left[1] * right[1])) < 0) {
        paintTriangle(from[0], to[0], to[1], visit, camera);
        paintTriangle(to[1], to[0], from[1], visit, camera);
        return;
      }
    }
    paintTriangle(from[0], to[0], from[1], visit, camera);
    paintTriangle(from[1], to[0], to[1], visit, camera);
  }
  function roundCap(sample: Sample, section: Section, start: boolean) {
    if (sample.radius <= 0) return;
    const [left, right] = start
      ? [
          { position: section[1].position, varying: section[0].varying },
          { position: section[0].position, varying: section[1].varying },
        ]
      : section;
    const direction = subtract(left.position, sample.position);
    const angle = f32(Math.atan2(direction[1], direction[0]));
    const segments = Math.min(
      30,
      Math.ceil(f32(sample.radius * Math.PI) / Math.PI),
    );
    const pairs = segments <= 3 ? 1 : segments >> 1;
    const step = f32(Math.PI / segments);
    let near = f32(angle + step);
    let far = f32(f32(angle + f32(Math.PI)) - step);
    let previous = [left, right] as const;
    for (let i = 0; i < pairs; i++) {
      const next = [
        radial(sample, near, left.varying),
        radial(sample, far, right.varying),
      ] as const;
      quad(previous, next);
      previous = next;
      near = f32(near + step);
      far = f32(far - step);
    }
  }

  function joinSections(sample: Sample, before: Section, after: Section) {
    const heading = (v: Vertex) => {
      const [x, y] = subtract(v.position, sample.position);
      return f32(Math.atan2(y, x));
    };
    let angle = heading(before[0]);
    let turn = f32(heading(after[0]) - angle);
    if (turn < -Math.PI) turn = f32(turn + f32(2 * Math.PI));
    if (turn > Math.PI) turn = f32(turn - f32(2 * Math.PI));
    if (Math.abs(turn) < f32(Math.PI / 10)) {
      quad(after, before, true);
      return;
    }
    const segments = Math.min(
      30,
      Math.ceil(Math.abs(f32(turn * sample.radius) / Math.PI)),
    );
    const step = f32(turn / segments);
    let section = before;
    for (let i = 0; i < segments; i++) {
      angle = f32(angle + step);
      const next = [
        radial(sample, angle, after[0].varying),
        radial(sample, angle, after[1].varying, -1),
      ] as const;
      quad(section, next, true);
      section = next;
    }
  }

  let first: Sample | undefined;
  let firstSection: Section | undefined;
  let previous: Sample | undefined;
  let previousSection: Section | undefined;
  for (const point of line.points) {
    const sample: Sample = {
      position: [
        f32(point.x * camera.scale + camera.x),
        f32(point.y * camera.scale + camera.y),
      ],
      radius: f32(
        multiplyAdd(f32(point.width * 0.25), f32(camera.scale), feather) * 0.5,
      ),
      length:
        previous?.length ?? f32(f32(line.startingLength) * f32(camera.scale)),
      threshold: pencilPressureThreshold(point.pressure),
    };
    if (!previous) {
      first = sample;
      previous = sample;
      continue;
    }
    const delta = subtract(sample.position, previous.position);
    const distance = length(delta);
    if (distance === 0) continue;
    sample.length = f32(previous.length + distance);
    const normal: Position = [
      f32(-delta[1] / distance),
      f32(delta[0] / distance),
    ];
    const from = crossSection(previous, normal);
    const to = crossSection(sample, normal);
    if (previousSection) {
      joinSections(previous, previousSection, from);
    } else {
      firstSection = from;
      roundCap(previous, from, true);
    }
    quad(from, to);
    previous = sample;
    previousSection = to;
  }

  if (previous && previousSection && finished) {
    if (
      firstSection &&
      first?.position[0] === previous.position[0] &&
      first.position[1] === previous.position[1]
    ) {
      // The closing join uses the first section's angles and the final point's grain varyings.
      joinSections(previous, previousSection, [
        {
          position: firstSection[0].position,
          varying: previousSection[0].varying,
        },
        {
          position: firstSection[1].position,
          varying: previousSection[1].varying,
        },
      ]);
    } else {
      roundCap(previous, previousSection, false);
    }
  }

  const pixels = [...filled].sort((a, b) => a - b);
  const spans: RasterSpan[] = [];
  for (let i = 0; i < pixels.length; i++) {
    const start = pixels[i]!;
    const y = Math.floor(start / camera.width);
    const x = start % camera.width;
    let count = 1;
    while (x + count < camera.width && pixels[i + 1] === start + count) {
      i++;
      count++;
    }
    spans.push([y, x, Array<number>(count).fill(255)]);
  }
  return spans;
}

import { strokeCos, strokeSin } from "./stroke-angle";
import type { NativeStroke } from "./rasterize";
import { PaperProPen, type Line } from "@weft/rm-format";
import { nominalStrokeBounds } from "./stroke-bounds";
import {
  multiplyAdd,
  pencilPressureThreshold,
  pencilWritesPixel,
  type PencilVaryings,
} from "./pencil-fill";
import {
  clipTileTriangle,
  rasterizeTriangle,
  type RasterSpan,
  type Vertex as ScanVertex,
} from "./stroke-scanline";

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
      multiplyAdd(radius, strokeCos(angle), sample.position[0]),
      multiplyAdd(radius, strokeSin(angle), sample.position[1]),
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
  const vertex = ({ position: [x, y], varying }: Vertex): ScanVertex =>
    [x, y, ...varying];
  const { width, height } = camera;
  // Clip position and all four grain inputs together at the tile boundary.
  const triangles = clipTileTriangle([vertex(a), vertex(b), vertex(c)], width, height);
  for (const triangle of triangles) {
    rasterizeTriangle(triangle, width, height, (x, y, values) => {
      visit(x, y, values as PencilVaryings);
    }, Math.trunc);
  }
}

function pencilTileSpans(
  line: NativeStroke["line"],
  camera: PencilCamera,
  table: Uint8Array,
  feather = 0.75,
  finished = true,
  clip?: { left: number; top: number; right: number; bottom: number },
): RasterSpan[] {
  const filled = new Set<number>();
  // Geometry and clipping use page coordinates, while the paper texture
  // moves with the text anchor. Preserve the fractional baseline here.
  const originX = f32(camera.x + (line.grainOrigin?.dx ?? 0) * camera.scale);
  const originY = f32(camera.y + (line.grainOrigin?.dy ?? 0) * camera.scale);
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
    else if (turn > Math.PI) turn = f32(turn - f32(2 * Math.PI));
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

import { multiplyAdd } from "./pencil-fill";

export type RasterSpan = [y: number, left: number, alpha: number[]];
export type Vertex = readonly [x: number, y: number, ...varying: number[]];
export type Section = readonly [Vertex, Vertex];
export type Triangle = readonly [Vertex, Vertex, Vertex];
const f32 = Math.fround;

function sortClipVertices([a, b, c]: Triangle, axis: 0 | 1): Triangle {
  if (b[axis] < a[axis]) [a, b] = [b, a];
  if (a[axis] <= c[axis]) [b, c] = [c, b];
  else [a, b, c] = [c, a, b];
  if (c[axis] <= b[axis]) [b, c] = [c, b];
  return [a, b, c];
}

function clipIntersection(
  from: Vertex,
  to: Vertex,
  axis: 0 | 1,
  boundary: number,
): Vertex {
  const fraction = f32(f32(boundary - from[axis]) / f32(to[axis] - from[axis]));
  return from.map((value, i) =>
    i === axis ? boundary : multiplyAdd(fraction, f32(to[i]! - value), value),
  ) as unknown as Vertex;
}

function clipMinimum(
  [a, b, c]: Triangle,
  axis: 0 | 1,
  minimum: number,
): Triangle[] {
  if (minimum < a[axis]) return [[a, b, c]];
  if (minimum < b[axis]) {
    const ab = clipIntersection(a, b, axis, minimum);
    const ac = clipIntersection(a, c, axis, minimum);
    return [
      [ab, ac, b],
      [ac, b, c],
    ];
  }
  if (minimum < c[axis]) {
    return [
      [
        clipIntersection(c, a, axis, minimum),
        clipIntersection(c, b, axis, minimum),
        c,
      ],
    ];
  }
  return [];
}

function clipMaximum(
  [a, b, c]: Triangle,
  axis: 0 | 1,
  maximum: number,
): Triangle[] {
  if (maximum > c[axis]) return [[a, b, c]];
  if (maximum > b[axis]) {
    const ca = clipIntersection(c, a, axis, maximum);
    const cb = clipIntersection(c, b, axis, maximum);
    return axis === 0
      ? [
          [b, ca, cb],
          [a, b, ca],
        ]
      : [
          [a, b, ca],
          [b, ca, cb],
        ];
  }
  if (maximum > a[axis]) {
    return [
      [
        a,
        clipIntersection(a, c, axis, maximum),
        clipIntersection(a, b, axis, maximum),
      ],
    ];
  }
  return [];
}

/** The native clipper splits at each bound before scanning, retaining draw order. */
export function clipTileTriangle(
  triangle: Triangle,
  width: number,
  height: number,
): Triangle[] {
  if (triangle.every(([x, y]) => x >= 0 && x <= width && y >= 0 && y <= height))
    return [triangle];
  const out: Triangle[] = [];
  for (const left of clipMinimum(sortClipVertices(triangle, 0), 0, 0)) {
    for (const right of clipMaximum(left, 0, width)) {
      for (const top of clipMinimum(sortClipVertices(right, 1), 1, 0)) {
        out.push(...clipMaximum(top, 1, height));
      }
    }
  }
  return out;
}

export function rasterizeTriangle(
  triangle: Triangle,
  width: number,
  height: number,
  visit: (x: number, y: number, varyings: readonly number[]) => void,
  roundRight = Math.floor,
) {
  const components = [0, ...triangle[0].slice(2).map((_, i) => i + 2)];
  const [top, middle, bottom] = [...triangle].sort((a, b) => a[1] - b[1]) as [
    Vertex,
    Vertex,
    Vertex,
  ];
  if (top[1] === bottom[1]) return;
  const slope = (from: number, to: number, distance: number) =>
    f32(f32(to - from) / distance);
  const gradient = (from: Vertex, to: Vertex) =>
    components.map((i) => slope(from[i]!, to[i]!, f32(to[1] - from[1])));
  const long = gradient(top, bottom);
  function half(start: Vertex, end: Vertex, upper: boolean) {
    if (end[1] <= start[1]) return;
    const firstY = Math.floor(f32(start[1] + 0.5));
    const lastY = Math.floor(f32(end[1] - 0.5));
    if (firstY > lastY) return;
    const anchor = upper ? top : bottom;
    const short = gradient(start, end);
    const longLeft = upper ? long[0]! <= short[0]! : long[0]! >= short[0]!;
    const left = longLeft ? long : short;
    const right = longLeft ? short : long;
    const onEdge = (y: number, steps: number[]) => {
      const dy = f32(y + 0.5 - anchor[1]);
      return components.map((i, j) => multiplyAdd(dy, steps[j]!, anchor[i]!));
    };
    const slopeY = upper ? lastY : firstY;
    const leftAtSlope = onEdge(slopeY, left);
    const rightAtSlope = onEdge(slopeY, right);
    const span = f32(rightAtSlope[0]! - leftAtSlope[0]!);
    const across = leftAtSlope.map((value, i) =>
      span ? slope(value, rightAtSlope[i]!, span) : 0,
    );
    const leftValues = onEdge(firstY, left);
    let rightX = onEdge(firstY, right)[0]!;
    for (let y = firstY; y <= lastY; y++) {
      if (y >= 0 && y < height) {
        const firstX = Math.max(0, Math.trunc(f32(leftValues[0]! + 0.5)));
        const lastX = Math.min(width - 1, roundRight(f32(rightX - 0.5)));
        const offset = f32(firstX + 0.5 - leftValues[0]!);
        const varyings = leftValues
          .slice(1)
          .map((value, i) => multiplyAdd(offset, across[i + 1]!, value));
        for (let x = firstX; x <= lastX; x++) {
          visit(x, y, varyings);
          for (let i = 0; i < varyings.length; i++) {
            varyings[i] = f32(varyings[i]! + across[i + 1]!);
          }
        }
      }
      leftValues.forEach((value, i) => {
        leftValues[i] = f32(value + left[i]!);
      });
      rightX = f32(rightX + right[0]!);
    }
  }
  half(top, middle, true);
  half(middle, bottom, false);
}

export function quadTriangles(
  from: Section,
  to: Section,
  join: boolean,
): readonly [Triangle, Triangle] {
  let fromRight = from[1];
  let toRight = to[1];
  if (join) {
    const dx0 = f32(to[0][0] - from[0][0]);
    const dy0 = f32(to[0][1] - from[0][1]);
    const dx1 = f32(to[1][0] - from[1][0]);
    const dy1 = f32(to[1][1] - from[1][1]);
    if (multiplyAdd(dx0, dx1, f32(dy0 * dy1)) < 0) {
      fromRight = to[1];
      toRight = from[1];
    }
  }
  return [
    [from[0], to[0], fromRight],
    [fromRight, to[0], toRight],
  ];
}

export function rasterizeQuad(
  from: Section,
  to: Section,
  join: boolean,
  width: number,
  height: number,
  visit: (x: number, y: number, varyings: readonly number[]) => void,
) {
  for (const triangle of quadTriangles(from, to, join))
    rasterizeTriangle(triangle, width, height, visit);
}

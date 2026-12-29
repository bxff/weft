import { multiplyAdd } from "./pencil-fill";

export type RasterSpan = [y: number, left: number, alpha: number[]];
export type Vertex = readonly [x: number, y: number, ...varying: number[]];
export type Section = readonly [Vertex, Vertex];
export type Triangle = readonly [Vertex, Vertex, Vertex];
const f32 = Math.fround;

// A one-ULP error in a scanline edge can include or exclude a whole pixel.
export function edgeX(a: number, b: number, c: number): number {
  const product = a * b;
  const sum = product + c;
  const rounded = f32(sum);
  // The product of two floats is exact in a double. If the addition
  // rounded onto a float32 midpoint, recover the lost bit with FastTwoSum.
  const opposite = sum + (sum - rounded);
  if (sum === rounded || f32(opposite) !== opposite) return rounded;
  const error = Math.abs(product) >= Math.abs(c)
    ? (product - sum) + c
    : (c - sum) + product;
  return (sum - rounded) * error > 0 ? opposite : rounded;
}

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
  // On a revisited area-outline pixel, the dash phase stays in place.
  accept?: (x: number, y: number) => boolean,
) {
  let [top, middle, bottom] = triangle;
  if (middle[1] < top[1]) [top, middle] = [middle, top];
  // Swapping the two outer vertices preserves which distance reaches
  // a folded cap when the first pair share a row.
  if (bottom[1] < top[1]) [top, bottom] = [bottom, top];
  if (bottom[1] < middle[1]) [middle, bottom] = [bottom, middle];
  if (top[1] === bottom[1]) return;
  // The scanline interpolates X and the varyings. Y is the independent axis.
  const componentCount = top.length - 1;
  const varyingCount = componentCount - 1;
  const slope = (from: number, to: number, distance: number) =>
    f32(f32(to - from) / distance);
  function gradient(from: Vertex, to: Vertex) {
    const dy = f32(to[1] - from[1]);
    const result = [slope(from[0], to[0], dy)];
    for (let i = 2; i < from.length; i++) {
      result.push(slope(from[i]!, to[i]!, dy));
    }
    return result;
  }
  const long = gradient(top, bottom);
  function half(start: Vertex, end: Vertex, upper: boolean) {
    if (end[1] <= start[1]) return;
    // Use the same half-pixel shift at both ends. Adding 0.5 to the
    // float just below 0.5 would round up and skip the tile's first row.
    const firstY = Math.floor(f32(start[1] - 0.5)) + 1;
    const lastY = Math.floor(f32(end[1] - 0.5));
    if (firstY > lastY) return;
    const anchor = upper ? top : bottom;
    const short = gradient(start, end);
    // A folded cap can cover the first tile column at zero span.
    // On either half, use the short edge when the slopes tie.
    const longLeft = upper ? long[0]! < short[0]! : long[0]! > short[0]!;
    const left = longLeft ? long : short;
    const right = longLeft ? short : long;
    const onEdge = (y: number, steps: number[]) => {
      const dy = f32(y + 0.5 - anchor[1]);
      const result = [edgeX(dy, steps[0]!, anchor[0])];
      for (let i = 1; i < componentCount; i++) {
        result.push(multiplyAdd(dy, steps[i]!, anchor[i + 1]!));
      }
      return result;
    };
    const slopeY = upper ? lastY : firstY;
    const leftAtSlope = onEdge(slopeY, left);
    const rightAtSlope = onEdge(slopeY, right);
    const span = f32(rightAtSlope[0]! - leftAtSlope[0]!);
    const across = Array<number>(varyingCount);
    for (let i = 0; i < varyingCount; i++) {
      across[i] = span
        ? slope(leftAtSlope[i + 1]!, rightAtSlope[i + 1]!, span)
        : 0;
    }
    const leftValues = slopeY === firstY ? leftAtSlope : onEdge(firstY, left);
    let rightX = slopeY === firstY
      ? rightAtSlope[0]!
      : edgeX(f32(firstY + 0.5 - anchor[1]), right[0]!, anchor[0]);
    // Visitors consume these values synchronously. Reset them at each row.
    const varyings = Array<number>(varyingCount);
    for (let y = firstY; y <= lastY; y++) {
      if (y >= 0 && y < height) {
        const firstX = Math.max(0, Math.trunc(f32(leftValues[0]! + 0.5)));
        const lastX = Math.min(width - 1, roundRight(f32(rightX - 0.5)));
        const offset = f32(firstX + 0.5 - leftValues[0]!);
        for (let i = 0; i < varyingCount; i++) {
          varyings[i] = multiplyAdd(offset, across[i]!, leftValues[i + 1]!);
        }
        for (let x = firstX; x <= lastX; x++) {
          if (accept && !accept(x, y)) continue;
          visit(x, y, varyings);
          for (let i = 0; i < varyingCount; i++) {
            varyings[i] = f32(varyings[i]! + across[i]!);
          }
        }
      }
      for (let i = 0; i < componentCount; i++) {
        leftValues[i] = f32(leftValues[i]! + left[i]!);
      }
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
  for (const triangle of quadTriangles(from, to, join)) {
    // The first pixel column belongs to this tile. Interpolate only after
    // clipping, then truncate the right endpoint just as for Fineliner.
    for (const clipped of clipTileTriangle(triangle, width, height)) {
      rasterizeTriangle(clipped, width, height, visit, Math.trunc);
    }
  }
}

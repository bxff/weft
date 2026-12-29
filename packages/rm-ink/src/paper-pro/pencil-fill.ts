const f32 = Math.fround;

// ARM64 FMADD/FMSUB round the product and sum together for these float inputs.
export function multiplyAdd(a: number, b: number, c: number): number {
  return f32(a * b + c);
}

// Narrow spans reaching the first column can extrapolate a noise
// coordinate beyond int32. ARM truncates with signed saturation before
// wrapping the lattice index, and again before mixing the weights.
function signedTruncation(value: number): number {
  if (value >= 0x80000000) return 0x7fffffff;
  if (value <= -0x80000000) return -0x80000000;
  return value | 0;
}

/**
 * xochitl's coordinate split subtracts one for negative inputs even at
 * negative integers. Both neighbours wrap to an unsigned byte.
 */
function latticeCoordinate(value: number): [number, number, number] {
  const lower = (signedTruncation(value) - Number(value < 0)) | 0;
  return [
    lower & 255,
    (lower + 1) & 255,
    signedTruncation(f32(f32(value - f32(lower)) * 255)),
  ];
}

export function pencilValueNoise(
  table: Uint8Array,
  x: number,
  y: number,
): number {
  // For exactly representable neighbours one corner has weight 255 on each axis.
  // The negative-coordinate split picks the same corner through its upper
  // neighbour. Preserve the original 65025/65536 attenuation.
  if (
    Math.abs(x) < 2 ** 24 && Math.abs(y) < 2 ** 24 &&
    Number.isInteger(x) && Number.isInteger(y)
  ) {
    return (table[table[y & 255]! + (x & 255)]! * 65025) >>> 16;
  }
  const [x0, x1, wx] = latticeCoordinate(x);
  const [y0, y1, wy] = latticeCoordinate(y);
  const row0 = table[y0]!;
  const row1 = table[y1]!;
  const upper = table[row0 + x0]! * (255 - wx) + table[row0 + x1]! * wx;
  const lower = table[row1 + x0]! * (255 - wx) + table[row1 + x1]! * wx;
  return (Math.imul(upper, 255 - wy) + Math.imul(lower, wy)) >>> 16;
}

export function pencilPressureThreshold(pressure: number): number {
  return multiplyAdd(f32(pressure / 255), 165, 35);
}

export type PencilVaryings = readonly [
  lengthNoiseX: number,
  signedNoiseY: number,
  threshold: number,
  noiseHalfWidth: number,
];

/** Raster fill for a covered 32-bit pixel. The viewport and mesh supply the varyings. */
export function pencilWritesPixel(
  table: Uint8Array,
  x: number,
  y: number,
  originX: number,
  originY: number,
  noiseScale: number,
  [lengthNoiseX, signedNoiseY, threshold, noiseHalfWidth]: PencilVaryings,
): boolean {
  const pageX = f32(x - originX);
  const pageY = f32(y - originY);
  const reciprocal = f32(1 / noiseScale);
  const mediumFrequency = f32(reciprocal * 3);
  const fine = f32(reciprocal * 7);
  const coarseNoise = pencilValueNoise(
    table,
    f32(pageX * reciprocal),
    f32(pageY * reciprocal),
  );
  const mediumNoise = pencilValueNoise(
    table,
    f32(pageX * mediumFrequency),
    f32(pageY * mediumFrequency),
  );
  const fineNoise = pencilValueNoise(
    table,
    f32(pageX * fine),
    f32(pageY * fine),
  );
  const coarse = Math.trunc((2 * coarseNoise) / 6);
  const middle = Math.trunc((3 * mediumNoise) / 6);
  const paperNoise = (7 * (coarse + middle + Math.trunc(fineNoise / 6))) >>> 3;
  const strokeNoise = pencilValueNoise(table, lengthNoiseX, signedNoiseY) >>> 3;
  if (noiseHalfWidth > 2) {
    const distance = f32(Math.abs(signedNoiseY) / noiseHalfWidth);
    // xochitl multiplies by zero here, retaining NaN if interpolation produced it.
    // oxlint-disable-next-line erasing-op
    if (distance > 1) threshold = f32(threshold * 0);
    else if (distance >= 0.5) {
      const t = f32(f32(distance - 0.5) + f32(distance - 0.5));
      const smoothComplement = multiplyAdd(
        -f32(t * t),
        multiplyAdd(-t, 2, 3),
        1,
      );
      threshold = f32(threshold * smoothComplement);
    }
  }
  return paperNoise + strokeNoise <= threshold;
}

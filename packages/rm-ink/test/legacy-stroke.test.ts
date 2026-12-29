import { expect, test } from "bun:test";
import { END_MARKER, Pen, PenColor, type Line } from "@weft/rm-format";
import {
  isLegacyPen,
  legacyStrokeSpans,
  prepareLegacyProfile,
  supportsLegacyStroke,
  type LegacyProfile,
} from "../src/paper-pro/legacy-stroke";
import { placeNativeLine } from "../src/paper-pro/rasterize";
import type { RasterSpan } from "../src/paper-pro/stroke-scanline";
import { paperProTileBounds } from "../src/paper-pro/stroke-bounds";

const camera = { width: 16, height: 16, x: 0, y: 0, scale: 1 };

function stroke(tool: Pen): Line {
  return {
    kind: "line",
    tool,
    color: PenColor.BLACK,
    thicknessScale: 1,
    startingLength: 0,
    moveId: null,
    timestamp: END_MARKER,
    points: (
      [
        [4, 4, 24, 5, 1234],
        [10, 4, 16, tool === Pen.BALLPOINT_1 ? 204 : 1, 1234],
        [10, 9, 16, 230, 40],
        [3, 9, 28, 230, 40],
      ] as const
    ).map(([x, y, width, pressure, speed]) => ({
      x,
      y,
      width,
      pressure,
      speed,
      direction: 0,
    })),
  };
}

// Row, first painted column, end (exclusive). These tiny saved strokes
// have no gaps, so each row must be solid all the way to its end.
function solidRows(line: Line) {
  return legacyStrokeSpans(line, camera)
    .map(([y, start, coverage]) => {
      expect(coverage.every((v) => v === 255)).toBe(true);
      return [y, start, start + coverage.length] as const;
    })
    .sort(([a], [b]) => a - b);
}

test("saved Ballpoint 1 paints a round cap on each two-point segment", () => {
  const line = stroke(Pen.BALLPOINT_1);
  line.points.pop();
  expect(solidRows(line)).toEqual([
    [2, 3, 11],
    [3, 2, 12],
    [4, 2, 12],
    [5, 3, 12],
    [6, 8, 12],
    [7, 8, 12],
    [8, 8, 12],
    [9, 8, 12],
    [10, 9, 11],
  ]);
  line.points = line.points.map((p, i) => ({
    ...p,
    x: [-3, 6.5, 6.5][i]!,
    y: [4.5, 4.5, 9.5][i]!,
  }));
  expect(solidRows(line)).toEqual([
    [2, 0, 7],
    [3, 0, 8],
    [4, 0, 9],
    [5, 0, 9],
    [6, 5, 9],
    [7, 5, 9],
    [8, 5, 9],
    [9, 5, 9],
    [10, 5, 8],
  ]);
});

test("saved Marker 1 repaints overlapping triples with the trailing width", () => {
  const line = stroke(Pen.MARKER_1);
  expect(solidRows(line)).toEqual([
    [2, 4, 11],
    [3, 4, 12],
    [4, 4, 14],
    [5, 3, 14],
    [6, 3, 14],
    [7, 3, 14],
    [8, 3, 14],
    [9, 3, 13],
    [10, 3, 12],
    [11, 3, 11],
  ]);
  line.points.length = 2;
  expect(solidRows(line)).toEqual([]);
});

test("eligibility checks every sample that selects a texture, including threshold ties", () => {
  const ball = stroke(Pen.BALLPOINT_1);
  expect(supportsLegacyStroke(ball)).toBe(true);
  ball.points[1]!.pressure = 203;
  expect(supportsLegacyStroke(ball)).toBe(false);
  const marker = stroke(Pen.MARKER_1);
  expect(supportsLegacyStroke(marker)).toBe(true);
  marker.points[2]!.pressure = 229;
  expect(supportsLegacyStroke(marker)).toBe(false);
  marker.points[2]!.pressure = 230;
  marker.points[3]!.speed = 41;
  expect(supportsLegacyStroke(marker)).toBe(false);
  for (const line of [
    ball,
    marker,
    stroke(Pen.PENCIL_1),
    stroke(Pen.MECHANICAL_PENCIL_1),
  ]) {
    expect(isLegacyPen(line.tool)).toBe(true);
    expect(supportsLegacyStroke(line, undefined, {} as LegacyProfile)).toBe(
      false,
    );
    expect(() => legacyStrokeSpans(line, camera)).toThrow(/legacy ink masks/);
  }
  expect(supportsLegacyStroke(stroke(Pen.PENCIL_2))).toBe(false);
  const custom = { ...stroke(Pen.BALLPOINT_1), color: PenColor.HIGHLIGHT };
  expect(supportsLegacyStroke(custom)).toBe(true);
  expect(supportsLegacyStroke(custom, 0x8154ab12)).toBe(true);
  expect(
    supportsLegacyStroke({
      ...stroke(Pen.BALLPOINT_1),
      color: PenColor.LAST_COLOR,
    }),
  ).toBe(false);
});

test("mask preparation rejects incomplete profiles, holes and incorrect dimensions", () => {
  expect(() => prepareLegacyProfile([])).toThrow(/16/);
  expect(() => prepareLegacyProfile(Array<Uint8Array>(16))).toThrow(/64/);
  expect(() =>
    prepareLegacyProfile(Array<Uint8Array>(16).fill(new Uint8Array(4095))),
  ).toThrow(/64/);
});

test("legacy nominal tile selection uses the pen setting even on very wide strokes", () => {
  for (const [pen, width] of [
    [Pen.PENCIL_1, 50],
    [Pen.BALLPOINT_1, 2],
    [Pen.MARKER_1, 20],
    [Pen.MECHANICAL_PENCIL_1, 3],
  ] as const) {
    const line = stroke(pen);
    line.thicknessScale = 2;
    line.points[2]!.width = 256;
    const margin = width + 1;
    expect(paperProTileBounds(line)).toEqual({
      left: 3 - margin,
      top: 4 - margin,
      right: 10 + margin,
      bottom: 9 + margin,
    });
  }
});

test("partial worker strips preserve the full tile phase on either orientation", () => {
  for (const landscape of [false, true])
    for (const pen of [Pen.BALLPOINT_1, Pen.MARKER_1]) {
      const line = stroke(pen);
      const x = landscape ? 1080 : 810,
        y = landscape ? 810 : 1080;
      for (const point of line.points) {
        point.x += x - 7;
        point.y += y - 6;
      }
      const view = {
        width: 32,
        height: 32,
        scale: 1,
        landscape,
        x: 16.25 - x,
        y: 15.875 - y,
      };
      const full = legacyStrokeSpans(line, view);
      expect(full.length).toBeGreaterThan(0);
      for (const [left, top] of [
        [12, 9],
        [18, 15],
        [10, 17],
      ] as const) {
        const width = 8,
          height = 7;
        const crop = new Uint8Array(width * height),
          drawn = new Uint8Array(crop.length);
        for (const [y0, x0, row] of full) {
          if (y0 < top || y0 >= top + height) continue;
          for (let i = 0; i < row.length; i++)
            if (x0 + i >= left && x0 + i < left + width)
              crop[(y0 - top) * width + x0 + i - left] = row[i]!;
        }
        for (const [y0, x0, row] of legacyStrokeSpans(line, {
          ...view,
          x: view.x - left,
          y: view.y - top,
          width,
          height,
        })) {
          expect(
            x0 >= 0 && x0 + row.length <= width && y0 >= 0 && y0 < height,
          ).toBe(true);
          drawn.set(row, y0 * width + x0);
        }
        expect(drawn).toEqual(crop);
      }
    }
});

test("saved group placement moves the mesh and preserves the unplaced texture slot", () => {
  // Diagnostic switches only. One profile accepts every slot, the other
  // accepts the single slot selected at zero for each nib and pressure.
  const masks = Array.from({ length: 16 }, () => new Uint8Array(64 * 64));
  const all = prepareLegacyProfile(masks);
  for (const mask of masks) mask.fill(1);
  const view = { x: 24.125, y: 24.25, width: 48, height: 48, scale: 1.375 };
  for (const [tool, slot] of [
    [Pen.PENCIL_1, 12],
    [Pen.BALLPOINT_1, 0],
    [Pen.MARKER_1, 0],
    [Pen.MECHANICAL_PENCIL_1, 4],
  ] as const) {
    const line = stroke(tool);
    line.points = (
      [
        [-6, 6],
        [5, -5],
        [-0, -0],
      ] as const
    ).map(([x, y]) => ({
      x,
      y,
      width: 24,
      pressure: 120,
      direction: 0,
      speed: 40,
    }));
    masks[slot]!.fill(0);
    const probe = prepareLegacyProfile(masks);
    masks[slot]!.fill(1);
    const placed = placeNativeLine(line, 6.375, -4.375);
    for (const current of [line, placed]) {
      const expected = legacyStrokeSpans(current, view, all);
      expect(expected.length).toBeGreaterThan(0);
      expect(legacyStrokeSpans(current, view, probe)).toEqual(expected);
    }
    // A persisted translation of the points themselves changes the selector.
    const moved = { ...line, points: placed.points };
    expect(legacyStrokeSpans(moved, view, probe)).toEqual([]);
    const strip = { ...view, y: view.y - 15, height: 8 };
    const crop = legacyStrokeSpans(placed, view, all)
      .filter(([y]) => y >= 15 && y < 23)
      .map<RasterSpan>(([y, x, row]) => [y - 15, x, row]);
    expect(crop.length).toBeGreaterThan(0);
    expect(legacyStrokeSpans(placed, strip, probe)).toEqual(crop);
  }
});

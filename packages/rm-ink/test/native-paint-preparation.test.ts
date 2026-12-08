import { describe, expect, test } from "bun:test";
import {
  decodeRmPointData,
  encodeRmPointData,
  readRmPointData,
} from "../src/render-tldraw";
import { getStyleFn, getWidthFn, type RmBrush } from "../src/pen";

describe("packed imported ink", () => {
  test("writes the legacy point lanes byte for byte", () => {
    const points = [
      { speed: 4, direction: 63, width: 12, pressure: 55 },
      { speed: 8, direction: 130, width: 67, pressure: 223 },
    ];
    const reference = new Float32Array([4, 63, 12, 55, 8, 130, 67, 223]);
    const encoded = encodeRmPointData(points);
    expect(encoded).toBe(Buffer.from(reference.buffer).toString("base64"));
    expect(readRmPointData(encoded)).toEqual(reference);
    expect(decodeRmPointData(encoded)).toEqual(points);
  });

  test("rejects incomplete and nonfinite metadata", () => {
    expect(readRmPointData("bad!")).toBeUndefined();
    expect(readRmPointData("AAAAAA==")).toBeUndefined();
    const encoded = encodeRmPointData([
      { speed: 0, direction: 0, width: Infinity, pressure: 0 },
    ]);
    expect(readRmPointData(encoded)).toBeUndefined();
  });

  test("bounds widths agree with paint widths for every brush", () => {
    const brushes: RmBrush[] = [
      "fineliner",
      "ballpoint",
      "marker",
      "pencil",
      "mechanicalPencil",
      "brush",
      "calligraphy",
      "highlighter",
      "shader",
    ];
    for (const brush of brushes) {
      for (const width of [0, 0.25, 1, 7.25, 30]) {
        for (const pressure of [0, 0.32, 1]) {
          expect(getWidthFn(brush)(width, pressure)).toBe(
            getStyleFn(brush)([100, 55, 25], width, pressure, 42).width,
          );
        }
      }
    }
  });
});

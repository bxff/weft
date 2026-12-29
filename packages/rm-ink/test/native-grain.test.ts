import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { END_MARKER, PaperProPen, Pen, PenColor } from "@weft/rm-format";
import { rasterizePaperProInk, type NativeStroke } from "../src/paper-pro";
import { compiledInk } from "../src/paper-pro/compiled-ink";

test("a distinct sample with zero squared distance still advances the nib", async () => {
  const worker = compiledInk(new WebAssembly.Module(await Bun.file(new URL("../native/ink.wasm", import.meta.url)).arrayBuffer()));
  const camera = { width: 810, height: 1080, scale: 1.25, x: 810, y: 0 };
  // Ordered pairs of visible pixels for an exact repeat and a distinct
  // float32 step. The second sample has a much wider nib in both files.
  const controls = [
    [Pen.FINELINER_1, 69, 33], [Pen.MARKER_2, 385, 15],
    [PaperProPen.PENCIL_2, 27, 8], [Pen.HIGHLIGHTER_1, 15, 29],
  ] as const;
  for (const [tool, repeat, step] of controls) {
    for (const [y, pixels] of [[0, repeat], [2 ** -80, step]] as const) {
      const x = -252.7998046875;
      const stroke: NativeStroke = { line: {
        kind: "line", tool, color: PenColor.BLACK, timestamp: END_MARKER,
        moveId: null, thicknessScale: 1, startingLength: 0,
        points: [
          { x, y: 0, width: 58, pressure: 191, speed: 360, direction: 11 },
          { x, y, width: 235, pressure: 204, speed: 1023, direction: 252 },
          { x: -251.5998077392578, y: Math.fround(0.4), width: 12, pressure: 1, speed: 7, direction: 207 },
        ],
      }};
      const frame = rasterizePaperProInk([stroke], camera);
      let count = 0;
      for (let i = 0; i < frame.length; i += 4) {
        if (frame[i] !== 255 || frame[i + 1] !== 255 || frame[i + 2] !== 255) count++;
      }
      expect(count).toBe(pixels);
      expect(Buffer.from(worker([stroke], camera)!).equals(frame)).toBe(true);
    }
  }
});

const fast = [{ width: 58, pressure: 191, speed: 360 }, { width: 235, pressure: 204, speed: 1023 }] as const;
const firm = [{ width: 58, pressure: 255, speed: 72 }, { width: 235, pressure: 255, speed: 72 }] as const;
const narrow = [{ width: 85, pressure: 209, speed: 121 }, { width: 181, pressure: 216, speed: 121 }] as const;
const light = [{ ...narrow[0], pressure: 45 }, { ...narrow[1], pressure: 45 }] as const;
const pencil = "c4f77d340fb23c1c2caa8339ec66eb5ba0cd94bf45752dc5943019035b011e2e";

// Full 810 × 1080 RGBA digests from independent saved-line replay. The
// first step can collapse, survive with a subnormal square or extrapolate
// grain coordinates past the exact integer range of float32 on column zero.
const cases = [
  [Pen.PAINTBRUSH_2, -76, 1.25, fast, "264a4638c76a94a7caba812317a15988c02fdcdcff7d2a392579c8b20c400cf2"],
  [Pen.PAINTBRUSH_2, -75, 1.25, fast, "702c8f31c8c9751f5f29f476f41484f11d14024287f21c3e0cf6196ceae75198"],
  [Pen.PAINTBRUSH_2, -74, 1.25, fast, "52b41124deb982d5f640b035c47825ef61ebaea5557188a229759c04b6de68b0"],
  [Pen.PAINTBRUSH_2, -73, 1.25, fast, "52b41124deb982d5f640b035c47825ef61ebaea5557188a229759c04b6de68b0"],
  [Pen.PAINTBRUSH_2, -45, 1.25, firm, "fa63c6ed5edc953addcd2e2ea8c9300ba3e7c45733b95352d68d8520286dfc56"],
  [Pen.PAINTBRUSH_2, -38, 0.75, narrow, "6ceae736ed49b53a6c872ee90126a1d466f75d35eaf62158d338b9a0456091d8"],
  [Pen.PAINTBRUSH_2, -38, 0.75, light, "ffd28f22edf0ec19275c6c0215af7e5e661a31de63df7b45ff8d9933182d3cd4"],
  [Pen.MARKER_2, -75, 1.25, firm, "02099bed2d5a7f09ff20268b00f1ba9c84ecae8a7e63244861d10f22ca5a71a0"],
  [PaperProPen.PENCIL_2, -75, 1.25, firm, pencil],
  [PaperProPen.MECHANICAL_PENCIL_2, -75, 1.25, firm, pencil],
] as const;

const worker = compiledInk(new WebAssembly.Module(await Bun.file(new URL("../native/ink.wasm", import.meta.url)).arrayBuffer()));
for (const [tool, exponent, scale, [first, second], expected] of cases) {
  test(`grain at the first tile column, tool ${tool}, step 2^${exponent}, pressure ${first.pressure}`, () => {
    const camera = { width: 810, height: 1080, x: 0, y: 1080, scale };
    const y = -252.7998046875;
    const stroke: NativeStroke = {
      line: {
        kind: "line", tool, color: PenColor.BLACK, thicknessScale: 1,
        startingLength: 0, moveId: null, timestamp: END_MARKER,
        points: [
          { ...first, x: 0, y, direction: 11 },
          { ...second, x: 2 ** exponent, y, direction: 252 },
          { x: Math.fround(0.4), y: Math.fround(y + 1.2), width: 12, pressure: 1, speed: 7, direction: 207 },
        ],
      },
    };
    const digest = (image: Uint8ClampedArray) => createHash("sha256").update(image).digest("hex");
    expect(digest(rasterizePaperProInk([stroke], camera))).toBe(expected);
    expect(digest(worker([stroke], camera)!)).toBe(expected);
  });
}

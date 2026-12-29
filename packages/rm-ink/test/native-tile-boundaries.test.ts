import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { END_MARKER, PaperProPen, Pen, PenColor } from "@weft/rm-format";
import {
  paperProTileBounds,
  rasterizePaperProInk,
  strokeCos,
  strokeSin,
  type NativeStroke,
} from "../src/paper-pro";
import { compiledInk } from "../src/paper-pro/compiled-ink";

const blank = "44b36a7c0fdc13f723faadad447a800fadf978032c39e8cc44465b979e1fb02d";

// Full 810 x 1080 RGBA digests from an independent saved-line replay. All
// these bounds touch a seam in decimal arithmetic. A smaller or larger
// displacement by a single tile can change which side wins after rounding.
const controls = [
  [15, "x", 810, 1.2, -677, "ce8ae0336e04e3f600ee7234e1e13ab9947b9c35a500e8761b38c4af340fc5e2"],
  [15, "x", -810, 1.2, 673, blank],
  [15, "x", -810, 0.9, 898, "69ba60b9ebedb8865e5f0a5122185f02c78a96628c3b3bb6665ea86b46f03781"],
  [19, "x", -810, 4 / 3, 1217, "af3bf785d871325bd6aae75f6da64ff5d778cdd502922facba1938c07bc27871"],
  [19, "y", 1080, 4 / 3, -812, "c46a54211607bb6a4664af869ddb5cd649bc9525593613abe91f912e2e863067"],
  [19, "y", -1080, 1.2, 1802, blank],
  [19, "y", -2160, 1.2, 2702, "1fd91dbcac5159396cc3e3c8611c2fb02a3bc71ae88dd8fe103d62d09cc67df3"],
] as const;

test("fractional zoom selects the same tile on all four sides in each ink path", async () => {
  const worker = compiledInk(new WebAssembly.Module(await Bun.file(new URL("../native/ink.wasm", import.meta.url)).arrayBuffer()));
  const bytes = await Bun.file(new URL("../../../apps/web/src/lib/tldraw/retained-ops.wasm", import.meta.url)).arrayBuffer();
  const rows = new WebAssembly.Instance(new WebAssembly.Module(bytes), {
    env: { atan2: Math.atan2, cos: strokeCos, sin: strokeSin },
  }).exports as {
    memory: WebAssembly.Memory;
    heap(): number;
    event_frame(...args: number[]): number;
  };
  rows.memory.grow(16);
  const width = 810, height = 1080;
  const header = Math.ceil(rows.heap() / 16) * 16, points = header + 64, heads = points + 96;
  const bins = Math.ceil(width / 32) * height, tails = heads + 4 * bins, pool = tails + 4 * bins;
  const { buffer } = rows.memory;
  const capacity = Math.floor((buffer.byteLength - pool) / 16) - 1;
  const sha = (data: Uint8ClampedArray) => createHash("sha256").update(data).digest("hex");
  for (const [id, axis, origin, scale, position, expected] of controls) {
    const camera = { width, height, x: 0, y: 0, scale, [axis]: origin };
    const stroke: NativeStroke = {
      line: {
        kind: "line", tool: id === 15 ? PaperProPen.BALLPOINT_2 : Pen.SOLID_PEN,
        color: PenColor.BLACK, timestamp: END_MARKER, moveId: null, thicknessScale: 1, startingLength: 0,
        points: [90, 114].map(v => ({
          x: v, y: v, [axis]: position, width: 100, pressure: 151, speed: 32, direction: 31,
        })),
      },
    };
    expect(sha(rasterizePaperProInk([stroke], camera))).toBe(expected);
    expect(sha(worker([stroke], camera)!)).toBe(expected);
    const b = paperProTileBounds(stroke.line);
    new Float64Array(buffer, header, 6).set([b.left, b.top, b.right, b.bottom, 0, 100]);
    new Uint32Array(buffer, header + 48, 4).set([points, 2, id === 15 ? 4 : 2, 1]);
    for (const [i, p] of stroke.line.points.entries()) {
      new Float64Array(buffer, points + 48 * i, 6).set([p.x, p.y, p.speed, p.direction, p.width, p.pressure]);
    }
    const used = rows.event_frame(header, 1, width, height, camera.x, camera.y, scale, heads, tails, pool, capacity, 0);
    expect(used).toBeLessThanOrEqual(capacity);
    expect(new Uint32Array(buffer, heads, bins).some(Boolean)).toBe(expected !== blank);
  }
});

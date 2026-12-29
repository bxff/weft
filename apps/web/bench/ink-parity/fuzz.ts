// Seeded, valid v6 ink. A seed names one page, independent of the run length.
import { decode } from "fast-png";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { END_MARKER, PaperProPen, Pen, PenColor, RmDocument, type Line } from "@weft/rm-format";
import { rasterizePaperProInk } from "@weft/rm-ink/paper-pro";
import { compiledInk } from "@weft/rm-ink/paper-pro/compiled";
import { explorer } from "./scenes";
import { strokesFor } from "./strokes";

const authorUuid = "88d9ec19-979a-4d44-8056-bfd889d42f93";
const tools = [
  PaperProPen.PENCIL_2,
  PaperProPen.MECHANICAL_PENCIL_2,
  PaperProPen.BALLPOINT_2,
  Pen.MARKER_2,
  Pen.SHADER,
  Pen.HIGHLIGHTER_2,
  Pen.PAINTBRUSH_2,
  Pen.CALLIGRAPHY,
  Pen.FINELINER_2,
];
const colours = [PenColor.BLACK, PenColor.GRAY, PenColor.BLUE, PenColor.RED, PenColor.GREEN_2, PenColor.CYAN];

export function generate(seed: number) {
  let state = seed;
  function rand() {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  }
  const pick = <T>(items: T[]) => items[Math.floor(rand() * items.length)]!;
  const lines: Line[] = [];
  for (let row = 0; row < tools.length; row++) {
    for (let col = 0; col < 9; col++) {
      // Column 4 and row 4 cross tile boundaries. Rotate the tool at the seam.
      const tool = tools[(row + seed) % tools.length]!;
      const passes = col % 3 === 2 ? 2 : 1;
      for (let pass = 0; pass < passes; pass++) {
        const brush = pass && col === 8 ? pick(tools) : tool;
        const color =
          brush === Pen.HIGHLIGHTER_2
            ? pick([PenColor.YELLOW, PenColor.PINK, PenColor.GREEN, PenColor.GRAY_OVERLAP])
            : pick(colours);
        const count = col === 0 ? 2 : 5 + Math.floor(rand() * 42);
        const angle = rand() * 2 * Math.PI;
        const phase = rand() * 2 * Math.PI;
        const amplitude = 3 + rand() * 30;
        const points = Array.from({ length: count }, (_, i) => {
          const t = i / (count - 1);
          const u = (col === 3 ? 1 - Math.abs(2 * t - 1) : t) * 100 - 50;
          const v = amplitude * Math.sin(phase + t * (col === 6 ? 16 : 5));
          return {
            x: 145 * (col - 4) + u * Math.cos(angle) - v * Math.sin(angle),
            y: 1080 + 195 * (row - 4) + u * Math.sin(angle) + v * Math.cos(angle),
            width: 4 + Math.floor(rand() * 92),
            pressure: Math.round(255 * (col === 1 ? t : rand())),
            speed: Math.floor(rand() * 480),
            direction: Math.floor(rand() * 256),
          };
        });
        lines.push({
          kind: "line",
          tool: brush,
          color,
          points,
          startingLength: 0,
          thicknessScale: pick([0.5, 1, 2]),
          moveId: null,
          timestamp: END_MARKER,
        });
      }
    }
  }
  const page = RmDocument.empty(authorUuid);
  page.appendLines(lines, { authorUuid });
  return page.serialize();
}

// Sweep endpoint radii, half-pixel ties and both sides of native tile edges
// separately. Random coordinates almost never land on those boundaries.
export function endpoints(index: number) {
  const tool = tools[index - 1]!;
  const lines: Line[] = [];
  for (let row = 0; row < 19; row++) {
    for (let col = 0; col < 17; col++) {
      const x = (col - 8) * 76,
        y = 1080 + (row - 9) * 90;
      const shift = [0, 0.4998779296875, 0.5, 0.5001220703125][row % 4]!;
      const width = 8 * (1 + (row % 9)) + [-1, 0, 1][col % 3]!;
      const a = { x: x + shift, y: y + shift, speed: 60, pressure: 190, width, direction: 0 };
      const angle = ((col - 8) * Math.PI) / 8;
      const length = [0.25, 1, 20, 25][row % 4]!;
      const b = { ...a, x: a.x + Math.cos(angle) * length, y: a.y + Math.sin(angle) * length };
      const points = row < 10 ? [a, b] : row < 14 ? [a, b, a] : [a, a, b, { ...a, y: a.y + 1 }];
      lines.push({
        kind: "line",
        tool,
        color: tool === Pen.HIGHLIGHTER_2 ? PenColor.YELLOW : PenColor.BLACK,
        thicknessScale: 2,
        startingLength: 0,
        moveId: null,
        timestamp: END_MARKER,
        points,
      });
    }
  }
  const page = RmDocument.empty(authorUuid);
  page.appendLines(lines, { authorUuid });
  return page.serialize();
}

// Pack fresh short paths into the test area. Translate by whole pixels so
// fractional positions survive, and skip editor-only placement and colours.
export function mixed(seed: number) {
  const draw = explorer(seed, "fixture");
  const lines: Line[] = [];
  // Sweep offsets on both sides of the central tile boundaries. A stroke
  // can reach the next tile while all its sample centres stay in this one.
  for (let row = -10; row <= 10; row++) {
    for (let col = -9; col <= 9; col++) {
      const x = col ? col * 69 : ((seed + 5 * (row + 10)) % 37) - 18;
      const y = 1080 + (row ? row * 82 : ((seed + 7 * (col + 9)) % 37) - 18);
      for (const { line, argb } of draw([]).strokes) {
        if (line.points.length < 2 || argb !== undefined || line.grainOrigin || line.color === PenColor.WHITE) continue;
        const dx = x - Math.round(line.points[0]!.x);
        const dy = y - Math.round(line.points[0]!.y);
        const points = line.points.map((p) => ({ ...p, x: Math.fround(p.x + dx), y: Math.fround(p.y + dy) }));
        if (points.some((p) => Math.abs(p.x - x) > 25 || Math.abs(p.y - y) > 27)) continue;
        lines.push({ ...line, points });
      }
    }
  }
  const page = RmDocument.empty(authorUuid);
  page.appendLines(lines, { authorUuid });
  return page.serialize();
}

// A hardware run compares the full test area, including white pixels.
// The camera corresponds to an imported blank portrait notebook at 1×.
export const generatedBounds = [125, 150, 1530, 1990] as const;
export const generatedCamera = { width: 1632, height: 2154, x: 810, y: 0, scale: 1 };
async function checkFrame(path: string, ref: Uint8ClampedArray, worker: Uint8ClampedArray) {
  const frame = decode(await Bun.file(path).bytes());
  const { width, height } = generatedCamera;
  if (
    frame.width !== width ||
    frame.height !== height ||
    frame.depth !== 8 ||
    ![3, 4].includes(frame.channels)
  )
    throw Error(path + ": expected a 1632 × 2154 RGB or RGBA frame");
  const [left, top, right, bottom] = generatedBounds;
  for (let y = top; y < bottom; y++)
    for (let x = left; x < right; x++) {
      const offset = y * width + x;
      for (let k = 0; k < frame.channels; k++) {
        const actual = frame.data[frame.channels * offset + k],
          i = offset * 4 + k;
        if (actual !== ref[i] || actual !== worker[i])
          throw Error(
            `${path} (${x}, ${y}) channel ${k}: tablet ${actual}, reference ${ref[i]}, worker ${worker[i]}`,
          );
      }
    }
}

if (import.meta.main) {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      endpoints: { type: "boolean" },
      mixed: { type: "boolean" },
      captures: { type: "string" },
      repeat: { type: "string" },
      seed: { type: "string", default: "1" },
      pages: { type: "string", default: "9" },
      export: { type: "string" },
    },
  });
  const start = Number(values.seed),
    pages = Number(values.pages);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(pages) ||
    start < 0 ||
    pages <= 0 ||
    start + pages > 2 ** 32
  )
    throw Error("Expected a range of unsigned 32-bit seeds");
  if (!!values.captures !== !!values.repeat) throw Error("Supply both --captures and --repeat");
  if (values.mixed && values.endpoints) throw Error("Choose either --mixed or --endpoints");
  if (values.endpoints && (start !== 1 || pages !== 9))
    throw Error("Endpoint mode uses one page for each of the nine tools");
  const paint = compiledInk(
    new WebAssembly.Module(
      await Bun.file(join(import.meta.dir, "../../../../packages/rm-ink/native/ink.wasm")).arrayBuffer(),
    ),
  );
  let count = 0;
  for (let seed = start; seed < start + pages; seed++) {
    const bytes = values.mixed ? mixed(seed) : values.endpoints ? endpoints(seed) : generate(seed);
    if (values.export) await Bun.write(join(values.export, seed.toString().padStart(10, "0") + ".rm"), bytes);
    const strokes = strokesFor(RmDocument.parse(bytes));
    if (!strokes.length || (!values.mixed && strokes.length !== (values.endpoints ? 323 : 108)))
      throw Error("Missing strokes at seed " + seed);
    if (values.captures && values.repeat) {
      const name = String(seed - start + 1).padStart(3, "0") + ".png";
      const first = join(values.captures, name),
        second = join(values.repeat, name);
      if (realpathSync(first) === realpathSync(second)) throw Error("Expected independent captures");
      const ref = rasterizePaperProInk(strokes, generatedCamera),
        worker = paint(strokes, generatedCamera);
      if (!worker) throw Error("Worker unavailable at seed " + seed);
      await checkFrame(first, ref, worker);
      await checkFrame(second, ref, worker);
    }
    let visible = false;
    for (const scale of [0.5, 0.75, 45 / 52, 1, 1.4375, 2, 5]) {
      const width = 769,
        height = 691;
      const view = { width, height, scale, x: 384, y: 345 - Math.round(1080 * scale) };
      const ref = rasterizePaperProInk(strokes, view);
      const expected = new Uint32Array(ref.buffer, ref.byteOffset, width * height);
      if (expected.length !== width * height) throw Error("Wrong reference size at seed " + seed);
      const blank = expected.every((p) => p === 0xffffffff);
      if (blank && !values.mixed) throw Error("Blank seed " + seed);
      visible ||= !blank;
      for (const [top, bottom] of [
        [0, height],
        [0, 231],
        [231, height],
      ] as const) {
        const result = paint(strokes, { ...view, height: bottom - top, y: view.y - top });
        if (!result) throw Error("Worker unavailable at seed " + seed);
        const pixels = new Uint32Array(result.buffer, result.byteOffset, result.byteLength / 4);
        if (pixels.length !== width * (bottom - top)) throw Error("Wrong worker size at seed " + seed);
        for (let i = 0; i < pixels.length; i++) {
          if (pixels[i] !== expected[top * width + i]) {
            throw Error(
              `seed ${seed}, scale ${scale}, band ${top}..${bottom}, pixel (${i % width}, ${top + Math.floor(i / width)})`,
            );
          }
        }
      }
      count++;
    }
    if (!visible) throw Error("Blank seed " + seed);
  }
  if (values.captures) console.log(`${pages} pages matched both Paper Pro captures`);
  console.log(
    `${values.endpoints ? "Tools" : "Seeds"} ${start}–${start + pages - 1}: ${count} views matched (reference, worker and split worker)`,
  );
}

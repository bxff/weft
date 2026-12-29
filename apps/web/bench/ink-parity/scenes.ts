import { END_MARKER, PaperProPen, Pen, PenColor, type Point } from "@weft/rm-format";
import type { NativeCamera, NativeStroke } from "@weft/rm-ink/paper-pro";

export type Scene = {
  strokes: NativeStroke[];
  camera: NativeCamera;
  pan?: { x: number; y: number };
  backdrop?: { page: string; start: number };
};
// All edits are immutable. Previously interesting scenes remain usable as parents.
export function choices(seed: number) {
  function random() {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  }
  const int = (n: number) => Math.floor(random() * n);
  const pick = <T>(values: readonly T[]) => values[int(values.length)]!;
  return { random, int, pick };
}

// Pin the original disposable sheets. Changing a choice count shifts the
// entire sequence, including all coordinates after the first custom colour.
const fixturePens = [
  Pen.FINELINER_1, Pen.HIGHLIGHTER_1, Pen.PAINTBRUSH_2, PaperProPen.MECHANICAL_PENCIL_2,
  PaperProPen.PENCIL_2, PaperProPen.BALLPOINT_2, Pen.MARKER_2, Pen.FINELINER_2,
  Pen.HIGHLIGHTER_2, Pen.CALLIGRAPHY, Pen.SHADER,
];

// Use the saved pen and palette domains independently of the renderer.
// Filtering by its capability check would hide exactly the missing cases.
export const tools: Pen[] = [
  ...fixturePens, Pen.SOLID_PEN, Pen.RESERVED_PEN, Pen.PAINTBRUSH_1, Pen.BALLPOINT_1, Pen.MARKER_1,
];

// The public profile has no device textures. Exercise the solid side of
// each legacy nib, including the exact speed and pressure thresholds.
export function solidNib<T extends Pick<Point, "speed" | "pressure">>(tool: Pen, p: T): T {
  switch (tool) {
    case Pen.PAINTBRUSH_1: return { ...p, speed: Math.min(80, p.speed) };
    case Pen.BALLPOINT_1: return { ...p, pressure: Math.max(204, p.pressure) };
    case Pen.MARKER_1: return { ...p, speed: Math.min(40, p.speed), pressure: Math.max(230, p.pressure) };
    default: return p;
  }
}

export function explorer(seed: number, mode: "viewport" | "fixture" = "viewport") {
  const { random, int, pick } = choices(seed);
  const brushes = mode === "fixture" ? fixturePens : tools;
  const colors = mode === "fixture" ? PenColor.YELLOW_2 + 1 : PenColor.LAST_COLOR;
  const zoom = () => pick([0.5, 0.75, 45 / 52, 1, 1, 1.375, 1.5, 2, 3, 5, 0.4 + random() * 3]);
  const phase = () => {
    // Keep the on-device fixture stream stable. In new searches also sample
    // the two float32 neighbours of a pixel centre.
    const phases = [0, 0.5, 0.5 - 2 ** -12, 0.5 + 2 ** -12, random()];
    if (mode === "viewport") phases.push(0.5 - 2 ** -25, 0.5 + 2 ** -24);
    return pick(phases);
  };
  const length = () => pick([0.25, 1, 4, 16, 32, 30 * random()]);
  function sample(x: number, y: number): Point {
    return {
      x: Math.fround(x),
      y: Math.fround(y),
      width: pick([0, 1, 2, 4, 8, 32, 1 + int(224), 1 + int(96), 1 + int(96)]),
      pressure: pick([0, 255, int(256)]),
      speed: pick([0, int(80), int(600)]),
      direction: int(256),
    };
  }

  function stroke({ x, y, width, height, scale }: NativeCamera): NativeStroke {
    const tool = pick(brushes);
    const color = int(colors) as PenColor;
    const cx = width >> 1,
      cy = height >> 1;
    const a = sample(
      (pick([0, cx, cx, cx, width]) - x + int(9) - 4 + phase()) / scale,
      (pick([0, cy, cy, cy, height]) - y + int(9) - 4 + phase()) / scale,
    );
    const points = [a];
    const n = int(16) === 0 ? 1 : 2 + int(5);
    for (let i = 1; i < n; i++) {
      const prev = points.at(-1)!;
      const angle = pick([(int(8) * Math.PI) / 4, random() * 2 * Math.PI, Math.PI * 2 ** -int(16)]);
      const d = length();
      const next = sample(prev.x + Math.cos(angle) * d, prev.y + Math.sin(angle) * d);
      const options = [next, next, next, next, a, prev, sample(prev.x, prev.y)];
      if (mode === "viewport") options.push(sample(a.x, a.y));
      points.push(pick(options));
    }
    const line = {
      kind: "line" as const,
      points,
      color,
      tool,
      startingLength: pick([0, Math.fround(random() * 64)]),
      thicknessScale: pick([0.5, 1, 2]),
      timestamp: END_MARKER,
      moveId: null,
    };
    const pencil = tool === PaperProPen.PENCIL_2 || tool === PaperProPen.MECHANICAL_PENCIL_2;
    if (pencil && int(4) === 0) Object.assign(line, { grainOrigin: { dx: int(64) + phase(), dy: int(160) + phase() } });
    return color === PenColor.HIGHLIGHT ? { line, argb: int(8) ? int(2 ** 32) : 0 } : { line };
  }

  function draw(corpus: readonly Scene[]): Scene {
    if (!corpus.length || int(3) === 0) {
      const scale = zoom();
      const width = 97,
        height = 81;
      const landscape = mode === "viewport" && !!int(2);
      const [tileWidth, tileHeight] = landscape ? [1080, 810] : [810, 1080];
      const camera = {
        width,
        height,
        scale,
        rasterScale: scale,
        landscape,
        x: (width >> 1) - pick([0, tileWidth, -tileWidth, int(1200) - 600, int(1000)]),
        y: (height >> 1) - pick([tileHeight, 0, int(2160), int(34000)]),
      };
      return { camera, strokes: Array.from({ length: 1 + int(3) }, () => stroke(camera)) };
    }
    const { strokes, camera } = pick(corpus);
    const i = int(strokes.length);
    const current = strokes[i]!;
    const points = current.line.points.slice();
    const j = int(points.length);
    const p = points[j]!;
    switch (int(11)) {
      case 0:
        return { camera, strokes: [...strokes, stroke(camera)] };
      case 1:
        if (strokes.length > 1) return { camera, strokes: [...strokes].reverse() };
        points.reverse();
        break;
      case 2: {
        const scale = zoom();
        return {
          strokes,
          camera: {
            ...camera,
            scale,
            rasterScale: scale,
            x: Math.round(int(camera.width) - p.x * scale),
            y: Math.round(int(camera.height) - p.y * scale),
          },
        };
      }
      case 3:
        points[j] = sample(p.x, p.y);
        break;
      case 4:
        points[j] = pick(points);
        break;
      case 5: {
        const start = points[0]!;
        points.push(int(2) ? start : sample(start.x, start.y));
        break;
      }
      case 7: {
        // The same position can be recorded at a different pressure or speed.
        const start = points[0]!;
        points.unshift(sample(start.x, start.y));
        break;
      }
      case 8:
        return { strokes, camera: { ...camera, landscape: !camera.landscape } };
      case 9: {
        // Move a nib onto a seam, including steps which survive the file
        // round trip but collapse after projection into a native tile.
        const axis = pick(["x", "y"] as const);
        const offset = pick([0, 2 ** -24, -(2 ** -24), 0.5, -0.5]) / camera.scale;
        const moved = points.map(q => ({ ...q, [axis]: Math.fround(q[axis] - p[axis] + offset) }));
        moved.splice(j + 1, 0, { ...p, [axis]: Math.fround(offset + 2 ** -22) });
        return {
          strokes: strokes.map((s, k) => k === i ? { ...s, line: { ...s.line, points: moved } } : s),
          camera: { ...camera, [axis]: (axis === "x" ? camera.width : camera.height) >> 1 },
        };
      }
      case 6: {
        // Force contact without choosing a particular brush pair. Randomly
        // scattered paths rarely make later brushes read a stored alpha.
        const alpha = pick([0, 1, 64, 127, 254, 255, int(256)]);
        const under = { line: { ...current.line, color: PenColor.HIGHLIGHT }, argb: alpha * 2 ** 24 + int(2 ** 24) };
        const over = stroke(camera);
        const next = strokes.slice();
        next.splice(i, 1, under, { ...over, line: { ...over.line, points: points.reverse() } });
        return { camera, strokes: next };
      }
      default:
        points[j] = { ...p, x: Math.fround(p.x + pick([-1, 1]) * 2 ** (int(20) - 16)) };
    }
    const edited = strokes.slice();
    edited[i] = { ...current, line: { ...current.line, points } };
    return { camera, strokes: edited };
  }

  // Use a separate stream so requesting another view never changes a saved
  // fixture or the next stroke. Keep the pan in the reduced replay file.
  if (mode === "fixture") return draw;
  const view = choices(seed ^ 0x7f4a7c15);
  const offset = () => view.pick([0, -0.5, -0.25, -0.125, 0.125, 0.25, 0.5, view.random() - 0.5]);
  const overlay = choices(seed ^ 0x5ef5ec11);
  let iteration = 0;

  // Scattered strokes often miss each other completely. At a regular
  // interval exercise every ordered pair on a shared, translucent base.
  // Vary the nib and colour independently of the retained parent queue.
  function crossing(camera: NativeCamera, index: number): NativeStroke[] {
    const n = tools.length, a = index % n;
    const under = tools[(a + (seed >>> 0)) % n]!;
    const over = tools[(a + Math.floor(index / n)) % n]!;
    return [under, over].map((tool, layer) => {
      const pressure = overlay.pick([127, 200, 255]);
      const points = [-15, -5, 0, 5, 15].map(d => ({
        x: Math.fround(((camera.width >> 1) - camera.x + (layer ? d / 4 : d)) / camera.scale),
        y: Math.fround(((camera.height >> 1) - camera.y + (layer ? d : -d / 4)) / camera.scale),
        pressure, speed: overlay.int(80), direction: overlay.int(256), width: 24 + overlay.int(48),
      }));
      const line = {
        kind: "line" as const, tool, points, startingLength: 0, thicknessScale: 1,
        color: layer ? overlay.pick([PenColor.RED, PenColor.BLUE, PenColor.BLACK]) : PenColor.HIGHLIGHT,
        timestamp: END_MARKER, moveId: null,
      };
      return layer ? { line } : { line, argb: (1 + overlay.int(254)) * 2 ** 24 + overlay.int(2 ** 24) };
    });
  }
  return (corpus: readonly Scene[]): Scene => {
    const scene = draw(corpus);
    const turn = iteration++;
    const input = turn % 4 === 3 ? crossing(scene.camera, turn >> 2) : scene.strokes;
    const strokes = input.map(s => {
      const { line } = s;
      const points = line.points.map(p => solidNib(line.tool, p));
      return { ...s, line: { ...line, points } };
    });
    return { ...scene, strokes, pan: { x: offset(), y: offset() } };
  };
}

// Keep a valid drawing and shrink to a fixed point under single deletions.
export async function shrink(scene: Scene, fails: (candidate: Scene) => Promise<boolean>) {
  for (;;) {
    const before = scene;
    for (let i = scene.strokes.length - 1; i >= 0; i--) {
      const next = { ...scene, strokes: scene.strokes.filter((_, j) => j !== i) };
      if (next.strokes.length && (await fails(next))) scene = next;
    }
    for (let i = 0; i < scene.strokes.length; i++) {
      for (let j = scene.strokes[i]!.line.points.length - 1; j >= 0; j--) {
        const strokes = scene.strokes.slice(),
          s = strokes[i]!;
        if (s.line.points.length <= 1) break;
        strokes[i] = { ...s, line: { ...s.line, points: s.line.points.filter((_, k) => k !== j) } };
        const next = { ...scene, strokes };
        if (await fails(next)) scene = next;
      }
    }
    if (before === scene) return scene;
  }
}

import { randomUUID } from "node:crypto";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { parseArgs } from "node:util";
import {
  END_MARKER,
  Pen,
  PenColor,
  RmDocument,
  type Line,
} from "../../packages/rm-format/src/index";

const usage = `weft-notebook make-rm STROKES.json OUTPUT.rm [--id AUTHOR_UUID]

Use '-' for stdout. A stroke batch is an array of {points:[[x,y],...],
width?:number, color?:string}. Coordinates are normalized to a 1404×1872 notebook
page. The supported colors are black, gray, blue, red, and green.`;

const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const colors = {
  black: PenColor.BLACK,
  gray: PenColor.GRAY,
  blue: PenColor.BLUE,
  red: PenColor.RED,
  green: PenColor.GREEN_2,
} as const;

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error("Expected a JSON object");
  return value as Record<string, unknown>;
}

function interval(value: unknown, low: number, high: number): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= low &&
    value <= high
  );
}

export function strokeLines(input: unknown): Line[] {
  if (!Array.isArray(input) || !input.length || input.length > 500)
    throw Error("Use an array of 1–500 strokes");
  let samples = 0;
  return input.map((value) => {
    const stroke = object(value);
    const width = stroke.width ?? 3;
    const color = stroke.color ?? "black";
    if (!interval(width, 0.5, 32)) throw Error("Stroke width must be 0.5–32");
    if (typeof color !== "string" || !Object.hasOwn(colors, color))
      throw Error("Unknown stroke color");
    if (
      !Array.isArray(stroke.points) ||
      !stroke.points.length ||
      stroke.points.length > 8192
    ) {
      throw Error("Each stroke needs 1–8192 points");
    }
    samples += stroke.points.length;
    if (samples > 65_536) throw Error("The batch exceeds 65,536 points");
    const points = stroke.points.map((point: unknown) => {
      if (
        !Array.isArray(point) ||
        point.length !== 2 ||
        !interval(point[0], 0, 1) ||
        !interval(point[1], 0, 1)
      ) {
        throw Error("Each point must be a pair [x,y] within 0–1");
      }
      return {
        x: (point[0] - 0.5) * 1404,
        y: point[1] * 1872,
        speed: 0,
        direction: 0,
        width: Math.round(width * 4),
        pressure: 180,
      };
    });
    return {
      kind: "line",
      tool: Pen.FINELINER_2,
      color: colors[color as keyof typeof colors],
      points,
      startingLength: 0,
      thicknessScale: 1,
      timestamp: END_MARKER,
      moveId: null,
    };
  });
}

async function linesOf(path: string) {
  const file = Bun.file(path);
  if (!(await file.exists()) || file.size < 1 || file.size > 4 << 20)
    throw Error(`Missing or oversized input: ${path}`);
  return strokeLines(
    JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(
        await file.arrayBuffer(),
      ),
    ),
  );
}

async function save(path: string, bytes: Uint8Array, strokes: number) {
  if (path === "-") {
    await Bun.write(Bun.stdout, bytes);
    return;
  }
  const staging = await mkdtemp(join(dirname(path), ".weft-page-"));
  try {
    const file = join(staging, basename(path));
    await writeFile(file, bytes, { flag: "wx", mode: 0o600 });
    await rename(file, path);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  console.log(JSON.stringify({ file: path, bytes: bytes.length, strokes }));
}

export async function run(argv: string[]) {
  const [command, ...rest] = argv;
  if (!command || command === "--help" || command === "help") {
    console.log(usage);
    return;
  }
  const { values, positionals: args } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: { id: { type: "string" } },
  });
  if (command !== "make-rm" || args.length !== 2) throw Error(usage);
  const author = values.id ?? randomUUID();
  if (!uuidPattern.test(author)) throw Error("Invalid author UUID");
  const authorUuid = author.toLowerCase();
  const lines = await linesOf(args[0]!);
  const doc = RmDocument.empty(authorUuid);
  doc.appendLines(lines, { authorUuid });
  await save(args[1]!, doc.serialize(), lines.length);
}

if (import.meta.main) {
  try {
    await run(process.argv.slice(2));
  } catch (error) {
    console.error(
      "weft-notebook:",
      error instanceof Error ? error.message : error,
    );
    process.exitCode = 1;
  }
}

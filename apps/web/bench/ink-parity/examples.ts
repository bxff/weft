// Verify the unscored gallery with the upstream .rm fixtures.
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { decode, encode } from "fast-png";
import type { RmDocument } from "@weft/rm-format";
import { rasterizePaperProInk } from "@weft/rm-ink/paper-pro";
import { strokesFor } from "./strokes";
import { fixtures, upstream } from "./upstream";
import examples from "./examples.json";

const { positionals: [library], values: { write, suite } } = parseArgs({
  args: Bun.argv.slice(2), allowPositionals: true,
  options: { write: { type: "boolean" }, suite: { type: "string" } },
});
if (!library) throw Error("Supply the librm_lines shared library path");
const output = join(import.meta.dir, "../../static/ink/pages");

function render(doc: RmDocument, x: number, y: number, width: number, height: number) {
  const strokes = strokesFor(doc);
  const rgba = rasterizePaperProInk(strokes, { x, y, width, height, scale: 1 });
  const data = new Uint8Array(width * height * 3);
  for (let i = 0, j = 0; i < rgba.length; i += 4) {
    data[j++] = rgba[i];
    data[j++] = rgba[i + 1];
    data[j++] = rgba[i + 2];
  }
  return { width, height, data, channels: 3 as const };
}

const manifest = [];
for await (const { doc, file, id, inkOnly } of fixtures()) {
  if (!inkOnly) continue;
  if (suite) {
    // Portrait frame, buttons excluded later when comparing actual tablet captures.
    const origin = [810, 0];
    const bounds = [0, 0, 1632, 2154];
    const frame = render(doc, origin[0], origin[1], bounds[2], bounds[3]);
    await Bun.write(join(suite, id + "-weft.png"), encode(frame));
    manifest.push({ file, sample: id, origin, bounds });
  }
  for (const example of examples.filter(e => e.file === file)) {
    const { sample, origin: [x, y], bounds: [left, top, right, bottom] } = example;
    const frame = example.tablet ? render(doc, x, y, 1632, 2154) : render(doc, x, y, right, bottom);
    const width = right - left, height = bottom - top;
    const data = new Uint8Array(width * height * 3);
    for (let row = 0; row < height; row++) {
      const start = ((top + row) * frame.width + left) * 3;
      data.set(frame.data.subarray(start, start + width * 3), row * width * 3);
    }
    const target = join(output, sample + "-weft.png");
    if (write) await Bun.write(target, encode({ width, height, data, channels: 3 }));
    const saved = decode(await Bun.file(target).bytes());
    if (saved.width !== width || saved.height !== height || saved.channels !== 3 ||
        !Buffer.from(data).equals(Buffer.from(saved.data.buffer, saved.data.byteOffset, saved.data.byteLength))) {
      throw Error(sample + ": weft render differs");
    }
    console.log(sample, "weft verified");
  }
}
if (suite) await Bun.write(join(suite, "pages.json"), JSON.stringify(manifest, null, 2));
execFileSync(process.env.PYTHON || "python3", [
  join(import.meta.dir, "compare-tools.py"), "--library", library, "--examples", upstream, ...(suite ? ["--suite", suite] : []),
  ...(write ? ["--write"] : []),
], { stdio: "inherit" });

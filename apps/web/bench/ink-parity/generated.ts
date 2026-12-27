import { strictEqual } from "node:assert";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { generate, endpoints } from "./fuzz";
import manifest from "./paper-pro/generated/manifest.json";

export { generatedCamera, generatedBounds } from "./fuzz";
export const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

// Input hashes tie the public generator to the bytes imported on the tablet.
export function* generatedCases() {
  strictEqual(manifest.length, 31);
  for (const [kind, start, count] of [
    ["seed", 1, 9],
    ["endpoints", 1, 9],
    ["seed", 20261227, 9],
    ["boundaries", 1, 4],
  ] as const) {
    for (let index = start; index < start + count; index++) {
      const row = manifest.find((r) => r.kind === kind && r.index === index);
      const name = kind + "-" + index;
      const base = join(import.meta.dir, "paper-pro/generated", name);
      const input =
        kind === "seed"
          ? generate(index)
          : kind === "endpoints"
            ? endpoints(index)
            : readFileSync(base + ".rm");
      strictEqual(digest(input), row?.input, name + ": imported page changed");
      yield {
        name,
        input,
        hash: row!.rgb,
        path: base + ".png",
      };
    }
  }
}

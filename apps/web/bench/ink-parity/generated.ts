import { strictEqual } from "node:assert";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { generate, endpoints } from "./fuzz";
import manifest from "./paper-pro/generated/manifest.json";

export { generatedCamera, generatedBounds } from "./fuzz";
export const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

// Input hashes tie the public generator to the bytes imported on the tablet.
export function* generatedCases() {
  strictEqual(manifest.length, 27);
  for (const [kind, start] of [
    ["seed", 1],
    ["endpoints", 1],
    ["seed", 20261227],
  ] as const) {
    for (let index = start; index < start + 9; index++) {
      const row = manifest.find((r) => r.kind === kind && r.index === index);
      const name = kind + "-" + index;
      const input = kind === "seed" ? generate(index) : endpoints(index);
      strictEqual(digest(input), row?.input, name + ": imported page changed");
      yield {
        name,
        input,
        hash: row!.rgb,
        path: join(import.meta.dir, "paper-pro/generated", name + ".png"),
      };
    }
  }
}

// Validate the Git blob IDs and lossless .rm round trips independently of rendering.
import { strictEqual } from "node:assert";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { RmDocument, linearizeRootText, type Group } from "@weft/rm-format";

export const upstream = join(import.meta.dir, "librm_lines/tests");
export async function* fixtures() {
  const list = await Bun.file(join(upstream, "../objects.txt")).text();
  const seen = new Set<string>();
  let count = 0;
  for (const entry of list.trimEnd().split("\n")) {
    const [, expected, file] = /^([a-f0-9]{40})  tests\/(.+)$/.exec(entry)!;
    if (seen.has(file)) throw Error("Duplicate test: " + file);
    seen.add(file);
    const bytes = await Bun.file(join(upstream, file)).bytes();
    const id = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
    strictEqual(id, expected, "Changed upstream fixture: " + file);
    if (!file.endsWith(".rm")) continue;
    const doc = RmDocument.parse(bytes);
    const { root, rootText } = doc.tree();
    let lines = 0, other = 0;
    function visit(group: Group) {
      if (group.visible?.value === false) return;
      for (const [, item] of group.children.entries()) {
        if (item.kind === "group") visit(item);
        else if (item.kind === "line") lines++;
        else other++;
      }
    }
    visit(root);
    const text = rootText && linearizeRootText(rootText).some(p => p.spans.some(s => s.text.trim()));
    if (!Buffer.from(doc.serialize()).equals(bytes)) throw Error("Round trip changed " + file);
    count++;
    yield { file, id, doc, inkOnly: lines > 0 && !other && !text };
  }
  strictEqual(count, 105);
  strictEqual(seen.size, 108);
}

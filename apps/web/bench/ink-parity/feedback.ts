// Instrument the TypeScript renderer and optional text paths in this Bun process. Leave the release
// WASM and the uninstrumented replay path independent of the coverage probes.
import ts from "typescript";

const hits: number[] = [];
const buckets: number[] = [];
const layout = new Set<number>(), edits = new Set<number>();

export function observe(id: number, value: unknown) {
  const index = value ? id + 1 : id;
  hits[index] = hits[index]! + 1;
  return value;
}

export function instrument(text = false) {
  const filter = text
    ? /\/(?:rm-ink\/src\/paper-pro\/.+|rm-format\/src\/text-(?:doc|edit)|sync-engine\/src\/apply-ops|tldraw\/(?:controller|text-metrics|text-anchor-layout|device-text-richtext|device-text-svg|device-text-ascii-edit|native-notes-text))\.tsx?$/
    : /\/rm-ink\/src\/paper-pro\/.*\.ts$/;
  Bun.plugin({
    name: "ink-decisions",
    setup(build) {
      build.onLoad({ filter }, async ({ path }) => {
        const source = await Bun.file(path).text();
        const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
        const inserts: [number, string][] = [];
        function visit(node: ts.Node) {
          if (ts.isIfStatement(node) || ts.isConditionalExpression(node)) {
            const test = ts.isIfStatement(node) ? node.expression : node.condition;
            const id = hits.length;
            hits.push(0, 0);
            if (path.includes("/tldraw/")) layout.add(id).add(id + 1);
            if (path.includes("/rm-format/") || path.includes("/sync-engine/")) edits.add(id).add(id + 1);
            inserts.push([test.getStart(file), "observe(" + id + ",("], [test.end, "))"]);
          }
          ts.forEachChild(node, visit);
        }
        visit(file);
        let contents = source;
        for (const [at, insert] of inserts.sort((a, b) => b[0] - a[0]))
          contents = contents.slice(0, at) + insert + contents.slice(at);
        return {
          contents: "import { observe } from " + JSON.stringify(import.meta.path) + ";\n" + contents,
          loader: path.endsWith(".tsx") ? "tsx" : "ts",
        };
      });
    },
  });
}

export function record() {
  let novel = false;
  // Retain the first visit and new powers of two, so loops can still
  // contribute after both outcomes of a condition have been seen.
  for (let i = 0; i < hits.length; i++) {
    const count = hits[i]!;
    if (!count) continue;
    const bit = 1 << Math.min(15, 31 - Math.clz32(count));
    if (!((buckets[i] ?? 0) & bit)) {
      buckets[i] = (buckets[i] ?? 0) | bit;
      novel = true;
    }
    hits[i] = 0;
  }
  const covered = buckets.filter(Boolean).length;
  if (!covered) throw Error("No renderer branches observed");
  const count = (ids: Set<number>) => buckets.filter((bucket, i) => bucket && ids.has(i)).length;
  return { novel, covered, textCovered: count(layout), editCovered: count(edits) };
}

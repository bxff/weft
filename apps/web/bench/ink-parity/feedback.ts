// Instrument the TypeScript renderer only in this Bun process. Leave the release
// WASM and the uninstrumented replay path independent of the coverage probes.
import ts from "typescript";

const hits: number[] = [];
const buckets: number[] = [];

export function observe(id: number, value: unknown) {
  const index = value ? id + 1 : id;
  hits[index] = hits[index]! + 1;
  return value;
}

export function instrument() {
  Bun.plugin({
    name: "ink-decisions",
    setup(build) {
      build.onLoad({ filter: /\/rm-ink\/src\/paper-pro\/.*\.ts$/ }, async ({ path }) => {
        const source = await Bun.file(path).text();
        const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
        const edits: [number, string][] = [];
        function visit(node: ts.Node) {
          if (ts.isIfStatement(node) || ts.isConditionalExpression(node)) {
            const test = ts.isIfStatement(node) ? node.expression : node.condition;
            const id = hits.length;
            hits.push(0, 0);
            edits.push([test.getStart(file), "observe(" + id + ",("], [test.end, "))"]);
          }
          ts.forEachChild(node, visit);
        }
        visit(file);
        let contents = source;
        for (const [at, insert] of edits.sort((a, b) => b[0] - a[0]))
          contents = contents.slice(0, at) + insert + contents.slice(at);
        return {
          contents: "import { observe } from " + JSON.stringify(import.meta.path) + ";\n" + contents,
          loader: "ts",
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
  return { novel, covered };
}

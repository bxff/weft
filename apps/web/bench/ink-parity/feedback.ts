// Only loaded TypeScript in this Bun process is instrumented. The release
// WASM, native controls and uninstrumented replay stay independent.
import ts from "typescript";
import { relative, resolve } from "node:path";

const hits: number[] = [], buckets: number[] = [];
const sites: { file: string; line: number; column: number; kind: string; id: number; outcomes: string[] }[] = [];
const layout = new Set<number>(), edits = new Set<number>();

// Return the original value, including falsey operands of ?? and &&.
export function observe(id: number, value: unknown, nullish = false) {
  const index = (nullish ? value == null : value) ? id + 1 : id;
  hits[index] = hits[index]! + 1;
  return value;
}

export function resetHits() {
  hits.fill(0);
}

export function coverage() {
  const locations = sites.map(({ id, outcomes, ...site }) => ({
    ...site,
    hit: outcomes.filter((_, i) => buckets[id + i]),
    missed: outcomes.filter((_, i) => !buckets[id + i]),
  })).sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column || a.kind.localeCompare(b.kind));
  return {
    scope: "Loaded TypeScript only. Switch entries include fallthrough.",
    covered: buckets.filter(Boolean).length,
    total: hits.length,
    locations,
  };
}

export function instrument(text = false) {
  const filter = text
    ? /\/(?:rm-ink\/src\/paper-pro\/.+|rm-format\/src\/(?:text-doc|text-edit|root-text|scene-tree|document|crdt-sequence)|sync-engine\/src\/apply-ops|tldraw\/(?:controller|text-metrics|text-anchor-layout|device-text-richtext|device-text-svg|device-text-ascii-edit|native-notes-text))\.tsx?$/
    : /\/rm-ink\/src\/paper-pro\/.*\.ts$/;
  Bun.plugin({
    name: "ink-decisions",
    setup(build) {
      build.onLoad({ filter }, async ({ path }) => {
        const source = await Bun.file(path).text();
        const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
        const name = relative(resolve(import.meta.dir, "../../../.."), path);
        const inserts: [number, string][] = [];
        function site(node: ts.Node, kind: string, outcomes: string[]) {
          const id = hits.length;
          const pos = file.getLineAndCharacterOfPosition(node.getStart(file));
          sites.push({ file: name, line: pos.line + 1, column: pos.character + 1, kind, id, outcomes });
          for (const _ of outcomes) {
            if (path.includes("/tldraw/")) layout.add(hits.length);
            if (path.includes("/rm-format/") || path.includes("/sync-engine/")) edits.add(hits.length);
            hits.push(0);
          }
          return id;
        }
        function visit(node: ts.Node) {
          let test: ts.Expression | undefined, kind: string | undefined;
          if (ts.isIfStatement(node)) { test = node.expression; kind = "if"; }
          else if (ts.isConditionalExpression(node)) { test = node.condition; kind = "?:"; }
          else if (ts.isWhileStatement(node) || ts.isDoStatement(node)) { test = node.expression; kind = "while"; }
          else if (ts.isForStatement(node)) { test = node.condition; kind = "for"; }
          else if (ts.isBinaryExpression(node)) {
            const op = node.operatorToken.getText(file);
            if (op === "&&" || op === "||" || op === "??") { test = node.left; kind = op; }
          } else if (ts.isCaseClause(node) || ts.isDefaultClause(node)) {
            const id = site(node, ts.isCaseClause(node) ? "case" : "default", ["entered"]);
            inserts.push([node.statements.pos, " observe(" + id + ",false);"]);
          }
          if (test && kind) {
            const location = ts.isBinaryExpression(node) ? node.operatorToken
              : ts.isConditionalExpression(node) ? node.questionToken : node;
            const id = site(location, kind, kind === "??" ? ["defined", "nullish"] : ["false", "true"]);
            // Outermost opening first, innermost closing first, including
            // when two expressions start or end at the same offset.
            inserts.push([test.getStart(file), "observe(" + id + ",("]);
            ts.forEachChild(node, visit);
            inserts.push([test.end, kind === "??" ? "),true)" : "))"]);
          } else ts.forEachChild(node, visit);
        }
        visit(file);
        let contents = "";
        let offset = 0;
        for (const [at, insert] of inserts.sort((a, b) => a[0] - b[0])) {
          contents += source.slice(offset, at) + insert;
          offset = at;
        }
        return {
          contents: "import { observe } from " + JSON.stringify(import.meta.path) + ";\n" + contents + source.slice(offset),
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

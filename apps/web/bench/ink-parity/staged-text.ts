// A small invented face. Load it in an isolated process so the rest of
// the test suite continues to exercise the open web fonts.
import assert from "node:assert/strict";

const widths = { A: .5, X: .5, f: .4, i: .25, fi: .6, ffi: .8, é: .625, o: .5, "-": .25, "•": .25 };
const profile = {
  advances: {}, staticAdvances: { sansRegular: widths, sansBold: { f: .5, i: .375 } },
  kerning: { sansRegular: { fo: -125, Af: -125, "A•": -125 } },
  latinKerning: { sansRegular: { unitsPerEm: 1000, left: { é: 0, fi: 1 }, right: { X: 0 }, values: [[-125], [125]] } },
};
Bun.plugin({
  name: "test-typeface",
  setup(build) {
    build.onLoad({ filter: /\/native-font-profile\.generated\.json$/ }, () => ({ loader: "object", exports: { default: profile } }));
  },
});
const { layoutText, metricsFor, positionedRows, caretXs } = await import("../../src/lib/tldraw/text-metrics");
const span = (text: string, bold = false) => ({ text, bold, italic: false });
function rows(text: string, width = 500, spans = [span(text)]) {
  const layout = layoutText([{ style: 1, spans }], width).paras[0]!;
  return Array.from(positionedRows(spans, metricsFor(1), layout.lineStarts),
    row => [row.from, row.to, row.runs.map(r => r.text), caretXs(row.runs, row.penEnd, width)]);
}

// Only the first row fits. A ligature has one origin and several caret
// stops. A combining sequence moves interior clocks to its far edge.
assert.deepEqual(rows("fiX", 28), [[0, 2, ["fi"], [4, 15.59375, 27.1875]], [2, 3, ["X"], [4, 20]]]);
assert.deepEqual(rows("éX", 24), [[0, 1, ["é"], [4, 20]], [1, 2, ["X"], [4, 20]]]);
assert.deepEqual(rows("Af", 20, [span("A"), span("f", true)]), [[0, 1, ["A"], [4, 20]], [1, 2, ["f"], [4, 20]]]);
assert.deepEqual(rows("fiX"), [[0, 3, ["fi","X"], [4, 15.59375, 27.1875, 43.1875]]]);
assert.deepEqual(rows("e\u0301X"), [[0, 3, ["e\u0301","X"], [4, 20, 20, 36]]]);
assert.deepEqual(rows("éX"), [[0, 2, ["éX"], [4, 20, 36]]]);
assert.deepEqual(rows("ffi"), [[0, 3, ["ffi"], [4, 12.53125, 21.0625, 29.59375]]]);
assert.deepEqual(rows("f\u00adi"), [[0, 3, ["f\u00adi"], [4, 10.390625, 16.78125, 23.1875]]]);
assert.deepEqual(rows("fi", 500, [span("f"), span("i", true)]), [[0, 2, ["f","i"], [4, 16.796875, 28.796875]]]);
assert.deepEqual(rows("f\u00ado", 28), [[0, 2, ["f-"], [4, 12.796875, 20.796875]], [2, 3, ["o"], [4, 20]]]);
// A kerns with f, but the letter after this break belongs to fi.
assert.deepEqual(rows("A\u00adfi", 33), [[0, 2, ["A-"], [4, 20, 28]], [2, 4, ["fi"], [4, 13.59375, 23.1875]]]);
assert.deepEqual(rows("A•"), [[0, 2, ["A•"], [4, 16, 24]]]);

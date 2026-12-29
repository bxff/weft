// A small invented face. Load it in an isolated process so the rest of
// the test suite continues to exercise the open web fonts.
import assert from "node:assert/strict";
import { spyOn } from "bun:test";

const widths = { " ": .25, A: .5, X: .5, f: .4, i: .25, fi: .6, ffi: .8, é: .625, o: .5, "-": .25, "•": .25 };
const profile = {
  fallbackFaces: { sansRegular: {
    primary: { unitsPerEm: 256, ascent: 192, descent: 64, lineGap: 0 },
    faces: [
      { unitsPerEm: 256, ascent: 256, descent: 64, lineGap: 0, advances: { 東: 256, A: 256 } },
      { unitsPerEm: 256, ascent: 160, descent: 128, lineGap: 0, advances: { 京: 256 } },
    ],
  } },
  advances: {}, staticAdvances: {
    sansRegular: widths, sansBold: { f: .5, i: .375 },
    sansMedium: { A: .5, K: .5, X: .5, " ": .25, "-": .25 },
  },
  kerning: { sansRegular: { fo: -125, Af: -125, "A•": -125, "A ": -125, "X ": 125, " A": -125 } },
  latinKerning: {
    sansRegular: { unitsPerEm: 1000, left: { é: 0, fi: 1 }, right: { X: 0 }, values: [[-125], [125]] },
    sansMedium: { unitsPerEm: 1000, left: {}, right: {}, values: [], overhang: { 36: { K: 2 } } },
  },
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

// A trailing space can kern without contributing its own advance.
// Keep that adjustment on a completed row and on its unwrapped suffix.
function widthsAt(text: string, width: number, spans = [span(text)]) {
  const p = layoutText([{ style: 1, spans }], width).paras[0]!;
  return [p.lineStarts, p.lineWidthsInk, p.wordsOnlyFrom];
}
assert.deepEqual(widthsAt("\u00adA ", 16), [[0, 1], [8, 12], 3]);
assert.deepEqual(widthsAt("A ", 16), [[0], [12], undefined]);
assert.deepEqual(widthsAt("A  XX", 24), [[0, 3, 4], [12, 16, 16], undefined]);
assert.deepEqual(widthsAt("A XXX", 20), [[0, 2, 3], [12, 16, 32], 3]);
assert.deepEqual(widthsAt("A XXX", 20 - 1 / 64), [[0, 2], [12, 48], 2]);
assert.deepEqual(widthsAt("X ", 24), [[0], [20], undefined]);
assert.deepEqual(widthsAt("A A", 40), [[0], [32], undefined]);
assert.deepEqual(widthsAt("A ", 24, [span("A"), span(" ", true)]), [[0], [16], undefined]);

// K and A each advance 18. K alone needs two more units of ink
// on the right. A discretionary dash can separate from that glyph.
function edged(text: string, column: number, spans = [span(text)]) {
  const p = layoutText([{ style: 1, sizeCode: 2, spans }], column + 8).paras[0]!;
  return [p.lineStarts, p.lineWidthsInk];
}
assert.deepEqual(edged("AK", 38), [[0], [36]]);
assert.deepEqual(edged("AK", 38 - 1 / 64), [[0, 1], [18, 18]]);
assert.deepEqual(edged("AA", 36), [[0], [36]]);
assert.deepEqual(edged("\u00adK ", 18), [[0, 1], [9, 18]]);
assert.deepEqual(edged("K  XX", 18), [[0, 3], [18, 36]]);
assert.deepEqual(edged("A  XX", 18), [[0, 3, 4], [18, 18, 18]]);
assert.deepEqual(edged("K  XX", 18, [span("K"), span("  ", true), span("XX")]), [[0, 3, 4], [18, 18, 18]]);

// The primary face still wins for A. Independent fallbacks contribute
// the tallest ascent and deepest descent on the row that uses them.
const { inspectHistory } = await import("./text-history");
const { Pen } = await import("@weft/rm-format");
const frames: number[][][] = [];
const issue = inspectHistory({
  tool: Pen.PENCIL_2, scale: 1, history: [
    { op: "type", at: 0, text: "東京A" },
    { op: "column", width: 72, x: -468, y: 234 },
    { op: "anchor", type: 1, target: "end", x: 0 },
    { op: "erase", at: 0, count: 2 },
  ],
}, (_, frame) => {
  frames.push([...frame.lines.map(l => [l.top, l.y, l.bottom, l.endX]), [frame.dx, frame.dy]]);
  return undefined;
});
assert.equal(issue, undefined);
const wrapped = [[0, 41.59375, 61.546875, 68], [61.546875, 95.140625, 107.09375, 20], [-464, 329.140625]];
assert.deepEqual(frames, [
  [[0, 41.59375, 61.546875, 84], [-464, 275.59375]],
  wrapped, wrapped,
  [[0, 33.59375, 45.546875, 20], [-464, 267.59375]],
]);
// A shaped cluster can have a different outline and baseline from the
// single Unicode character at its start. Use deliberately distinct values.
const { rowProvider } = await import("../../src/lib/tldraw/native-row-provider");
const notes = await import("../../src/lib/tldraw/native-notes-text");
const { prepareNotesTextPaint, sameNotesPaint } = notes;
const { paragraphsToRichText } = await import("../../src/lib/tldraw/device-text-richtext");
const { RM_SCALE } = await import("@weft/rm-ink/pure");
const { END_MARKER } = await import("@weft/rm-format");
const config = { fontBase: "", wasmUrl: "", faces: ["test"], decorations: true as const, glyphIds: true as const };
const setup = spyOn(notes, "notesRasterSetup").mockReturnValue({ ...config, faces: ["regular"] });
for (const [style, mode] of [
  [1, "native glyphs"], [1, "paint origin"], [1, "unexpected glyph path"],
  [5, "native markers"], [6, "native decorations"], [7, "native decorations"],
] as const) {
  const run = () => inspectHistory({ tool: Pen.PENCIL_2, scale: 1, history: [
    { op: "type", at: 0, text: "A" }, { op: "style", at: 0, style, size: 0, indent: null },
  ] }, () => undefined);
  assert.equal(run(), undefined);
  const changed = spyOn(notes, "prepareNotesTextPaint").mockImplementation((...args) => {
    const paint = prepareNotesTextPaint(...args)!;
    if (mode === "native glyphs") paint.glyphs[0]!.font = "bold";
    if (mode === "paint origin") paint.textOrigin.x++;
    if (mode === "unexpected glyph path") paint.browserGlyphs.push({ ...paint.glyphs[0]!, path: "M0 0H10" });
    if (style === 5) paint.glyphs = paint.glyphs.filter(g => !g.marker);
    if (style === 6 || style === 7) paint.boxes.pop();
    return paint;
  });
  assert.equal(run()?.mode, mode);
  changed.mockRestore();
}
rowProvider.rows = (_, m) => [{
  start: 0, end: 1, top: 0, baseline: m.baselineInk, height: m.lineStrideInk, advance: 16,
  carets: [[0, 4], [1, 20]], glyphs: [],
}];
assert.equal(inspectHistory({
  tool: Pen.PENCIL_2, scale: 1, history: [{ op: "type", at: 0, text: "A" }],
}, () => undefined)?.mode, "empty shaped row");
assert.equal(inspectHistory({
  tool: Pen.PENCIL_2, scale: 1, history: [{ op: "type", at: 0, text: "\u3164" }],
}, () => undefined), undefined);
setup.mockRestore();

const shape = (style: number) => ({
  x: 0, y: 0, opacity: 1, rotation: 0, meta: {},
  props: { w: 500 * RM_SCALE, richText: paragraphsToRichText([
    { startId: END_MARKER, style, spans: [span("fi")] },
  ]) },
}) as Parameters<typeof prepareNotesTextPaint>[0];
rowProvider.rows = (_, m) => {
  const x = m.indentInk || 4;
  return [{
    start: 0, end: 2, top: 0, height: 64, baseline: 43, advance: 22.75,
    carets: [[0, x], [1, x + 11], [2, x + 22.75]],
    glyphs: [{ glyphId: 37, font: "test", ch: "fi", x, dy: -3 }],
  }];
};
const checked = shape(7);
const paint = prepareNotesTextPaint(checked, config)!;
assert.deepEqual(paint.glyphs.map(g => [g.glyphId, g.font, g.ch, g.y]), [[37, "test", "fi", 40]]);
assert.equal(paint.boxes.length, 2);
assert.equal(paint.boxes[0]!.checked, true);
assert.equal(paint.boxes[1]!.size, 22);
assert.equal(prepareNotesTextPaint(checked, { ...config, decorations: undefined }), undefined);
assert.equal(prepareNotesTextPaint(checked, { ...config, faces: [] }), undefined);
assert.equal(prepareNotesTextPaint(checked, { ...config, glyphIds: undefined }), undefined);
assert(sameNotesPaint(paint, prepareNotesTextPaint(checked, config)));
assert(!sameNotesPaint(paint, prepareNotesTextPaint(shape(6), config)));
assert(!sameNotesPaint(paint, { ...paint, glyphs: [{ ...paint.glyphs[0]!, glyphId: 38 }] }));
const list = prepareNotesTextPaint(shape(5), config)!;
assert.deepEqual(list.glyphs.map(g => [g.ch, g.y]), [["◦", 34], ["fi", 40]]);
// Only an explicitly enabled profile can issue verified absence commands.
const enabled = { ...config, missingGlyphs: "stock-sdk-diagnostic-v1" as const };
const absent = { glyphId: 0, font: "test", ch: "𐐀", x: 4, dy: 0, stockNotdef: "no-cmap" as const };
const box = { x: 4, dy: 0 };
const qualifiedRow = rowProvider.rows!;
rowProvider.rows = (p, m, width) => qualifiedRow(p, m, width)!.map(r =>
  ({ ...r, glyphs: [absent], scriptBoxes: [box] }));
assert.equal(prepareNotesTextPaint(shape(1), enabled), undefined);
rowProvider.confirmsAbsence = g => g === absent || g === box;
assert.equal(prepareNotesTextPaint(shape(1), config), undefined);
const diagnostic = prepareNotesTextPaint(shape(1), enabled)!;
assert.equal(diagnostic.glyphs[0]!.stockNotdef, "no-cmap");
assert.equal(diagnostic.glyphs[0]!.glyphId, 0);
assert.equal(diagnostic.boxes[0]!.scriptBox, true);
assert(!sameNotesPaint(diagnostic, { ...diagnostic, boxes: [] }));
for (const glyph of [{ ...absent }, { ...absent, glyphId: 1 }, { ...absent, stockNotdef: undefined }]) {
  rowProvider.rows = (p, m, width) => qualifiedRow(p, m, width)!.map(r => ({ ...r, glyphs: [glyph] }));
  assert.equal(prepareNotesTextPaint(shape(1), enabled), undefined);
}
process.exit(0);

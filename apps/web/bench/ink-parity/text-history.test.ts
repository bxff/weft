import { expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { Pen, RmDocument } from "@weft/rm-format";
import { compressLegacySegments } from "tldraw";
import { rasterizePaperProInk } from "@weft/rm-ink/paper-pro";
import { StudioController } from "../../src/lib/tldraw/controller";
import { inspectHistory } from "./text-history";
import { textExplorer, reduceText, validateTextScene, type Edit, type TextScene } from "./text-scenes";
import { solidNib, tools, type Scene } from "./scenes";
import { rowProvider } from "../../src/lib/tldraw/native-row-provider";

test("shaped anchors use paragraph carets even when removing a prefix changes the next form", () => {
  const original = rowProvider.rows;
  try {
    rowProvider.rows = (p, m) => {
      const text = p.spans.map(s => s.text).join("");
      if (text !== "لع" && text !== "ع") return;
      return Array.from(text, (_, i) => ({
        start: i, end: i + 1, top: i * m.lineStrideInk, baseline: i * m.lineStrideInk + m.baselineInk,
        height: m.lineStrideInk, advance: text.length === 1 ? 16 : 17,
        carets: [[i, 41], [i + 1, 24]], glyphs: [],
      }));
    };
    const history: Edit[] = [
      { op: "type", at: 0, text: "لع" }, { op: "anchor", target: 1, type: 1, x: 0 },
    ];
    const offsets: number[] = [];
    const issue = inspectHistory({ tool: Pen.MARKER_2, scale: 1, history }, (_, frame) => {
      offsets.push(frame.dx - frame.doc.rootTextBlock!.text.posX);
      return undefined;
    });
    expect(issue).toBeUndefined();
    expect(offsets.at(-1)).toBe(41);
  } finally {
    if (original) rowProvider.rows = original;
    else delete rowProvider.rows;
  }
});

test("a shaped Latin line checks the native end caret with the following ligature still in context", () => {
  const original = rowProvider.rows;
  let end = 21, omit = false;
  try {
    rowProvider.rows = (p, m) => {
      const text = p.spans.map(s => s.text).join("");
      if (text !== "Tﬂ") return;
      return Array.from(text, (_, i) => ({
        start: i, end: i + 1, top: i * m.lineStrideInk, baseline: i * m.lineStrideInk + m.baselineInk,
        height: m.lineStrideInk, advance: 17, carets: omit ? [[i, 4]] : [[i, 4], [i + 1, end]], glyphs: [],
      }));
    };
    const scene: TextScene = { tool: Pen.MARKER_2, scale: 1, history: [{ op: "type", at: 0, text: "Tﬂ" }] };
    expect(inspectHistory(scene, () => undefined)).toBeUndefined();
    end = 22;
    expect(inspectHistory(scene, () => undefined)?.mode).toBe("painted width");
    omit = true;
    expect(inspectHistory(scene, () => undefined)?.mode).toBe("painted width");
  } finally {
    if (original) rowProvider.rows = original;
    else delete rowProvider.rows;
  }
});

test("a completed row leaves the next discretionary break alone", () => {
  const history: Edit[] = [
    { op: "type", at: 1, text: " " }, { op: "fit", at: 0, delta: 0 },
    { op: "type", at: 1, text: "\t" }, { op: "type", at: 11, text: "w\u00ad " },
  ];
  expect(inspectHistory({ tool: Pen.MARKER_2, scale: 2, history }, () => undefined)).toBeUndefined();
  const emoji: Edit[] = [
    { op: "type", at: 0, text: "👩" }, { op: "style", at: 0, style: 0, indent: null, size: 3 },
    { op: "column", x: -345.5, y: 0, width: 64 }, { op: "type", at: -1, text: "W\u00ad " },
  ];
  expect(inspectHistory({ tool: Pen.MARKER_2, scale: 1, history: emoji }, () => undefined)).toBeUndefined();
});

test("newline attachment distinguishes a painted discretionary dash from a literal one", () => {
  const dx: number[] = [];
  for (const ch of ["\u00ad", "-"]) {
    const history: Edit[] = [
      { op: "type", at: -1, text: ch + "\n" }, { op: "anchor", target: 1, type: 1, x: -468 },
    ];
    expect(inspectHistory({ tool: Pen.MARKER_2, scale: 0.75, history }, (_, frame) => {
      dx.push(frame.dx - frame.doc.rootTextBlock!.text.posX);
      return undefined;
    })).toBeUndefined();
  }
  expect(dx[1]).toBe(4);
  expect(dx[3]).toBeGreaterThan(dx[1]!);
});

test("an independent observer sees the same END attachment through terminal Enters and deletion", () => {
  const history: Edit[] = [
    { op: "type", at: 0, text: "ALPHA" },
    { op: "type", at: -1, text: "\n" },
    { op: "type", at: -1, text: "\n" },
    { op: "erase", at: -1, count: 1 },
  ];
  const offsets: number[] = [];
  const ids = new Set<string>();
  const failure = inspectHistory({ tool: Pen.MARKER_2, scale: 1, history }, ({ strokes }, frame) => {
    for (const d of [frame.doc, frame.saved]) ids.add(JSON.stringify(d.anchoredGroups()[0]!.anchorId));
    expect(frame.attached).toBe(true);
    expect(strokes[0]!.line.points[0]!.y).toBe(frame.dy);
    offsets.push(frame.dy);
    return undefined;
  });
  expect(failure).toBeUndefined();
  expect(ids.size).toBe(1);
  expect(offsets).toEqual([267.59375, 267.59375, 337.140625, 267.59375]);
});

test("earlier paragraph selectors survive typing, replacement and reopening", () => {
  const style = (size: number, indent: number | null): Extract<Edit, { op: "style" }> => ({ op: "style", at: 0, style: 1, size, indent });
  for (const first of [style(0, 1), style(1, null)]) {
    const history: Edit[] = [
      first, style(1, 1), { op: "type", at: 0, text: "Local first" },
      style(2, 1), style(0, 1), style(3, null),
    ];
    const rows: number[][] = [];
    const problem = inspectHistory({ tool: Pen.PENCIL_2, scale: 1, history }, (_, frame) => {
      const p = frame.paragraphs[0]!;
      rows.push([p.sizeCode ?? 0, p.indentLevel ?? -1, frame.lines[0]!.emInk, frame.dy]);
      return undefined;
    });
    expect(problem).toBeUndefined();
    const bullet = [32, 267.59375], heading = [64, 297.1875];
    expect(rows).toEqual([
      first.indent === 1 ? [0, 1, ...bullet] : [1, -1, ...heading],
      [1, 1, ...(first.indent === 1 ? bullet : heading)],
      [1, 1, ...(first.indent === 1 ? bullet : heading)],
      [2, 1, ...(first.indent === 1 ? bullet : [36, 271.296875])],
      [0, 1, ...bullet], [3, -1, 46, 280.546875],
    ]);
  }
});

test("seeded edits cover native ranges, column changes, all tools and mutations without changing parents", () => {
  const next = textExplorer(12), repeat = textExplorer(12);
  const corpus: TextScene[] = [];
  const kinds = new Set<string>(), pens = new Set<number>();
  const ranges = new Set<string>();
  const links = new Set<string>();
  for (let i = 0; i < 1024; i++) {
    const scene = next(corpus);
    expect(scene).toEqual(repeat(corpus));
    validateTextScene(scene);
    if (scene.range) ranges.add((scene.range.missing ?? "terminal") + scene.range.code);
    if (scene.peer) links.add(scene.peer.right);
    pens.add(scene.tool);
    for (const e of scene.history) {
      kinds.add(e.op);
      Object.freeze(e);
    }
    Object.freeze(scene.history);
    corpus.push(Object.freeze(scene));
  }
  expect([...ranges].sort()).toEqual(["close-right", "open-left", "open-right", "terminal"].flatMap(r => [r + 1, r + 3]));
  expect(pens.size).toBe(tools.length);
  expect([...links].sort()).toEqual(["absent", "end", "next"]);
  expect([...kinds].sort()).toEqual(["anchor", "column", "erase", "fit", "format", "move", "style", "transform", "type"]);
});

test("fresh histories exercise tapered copies and grain offsets with independently replayable inputs", () => {
  const next = textExplorer(44761), seen = new Set<string>();
  for (let i = 0; i < 512; i++) {
    const scene = next([]);
    for (const e of scene.history) {
      if (e.op !== "move" || (e.via !== "paste-ink" && e.via !== "duplicate")) continue;
      if (scene.ink?.tipWidth === 0) seen.add(e.via + "/tip");
      if (scene.ink?.startingLength) seen.add(e.via + "/length");
    }
  }
  expect(seen.size).toBe(4);
  const scene: TextScene = {
    tool: Pen.PAINTBRUSH_2, scale: 1, ink: { startingLength: 23.25, tipWidth: 0, speed: 401, pressure: 255 },
    history: [{ op: "move", via: "paste-ink", x: 0, y: 0 }],
  };
  for (const ink of [null, [], { tipWidth: -1 }, { pressure: 256 }, { speed: 1.5 }, { startingLength: Infinity }])
    expect(() => validateTextScene({ ...scene, ink } as TextScene)).toThrow();
  const reduced = reduceText(scene, s => s.ink?.tipWidth === 0);
  expect(reduced.ink).toEqual({ tipWidth: 0 });
  expect(scene.ink?.startingLength).toBe(23.25);
  expect(inspectHistory(scene, ({ strokes }) => {
    expect(strokes[0]!.line).toMatchObject({ startingLength: 23.25 });
    expect(strokes[0]!.line.points[0]).toMatchObject({ width: 0, speed: 401, pressure: 255 });
    return undefined;
  })).toBeUndefined();
});

test("shrinking keeps both clocks of a supplementary character and the edit that exposes the fault", () => {
  const scene: TextScene = {
    tool: Pen.MARKER_2, scale: 1, range: { code: 1, gap: 2 },
    history: [
      { op: "move", x: 15, y: 4 },
      { op: "type", at: 0, text: "first🐈last" },
      { op: "erase", at: 0, count: 1 },
    ],
  };
  const result = reduceText(scene, ({ history }) =>
    history.some(e => e.op === "type" && e.text.includes("🐈")) && history.some(e => e.op === "erase"));
  expect(result.history).toEqual([{ op: "type", at: 0, text: "🐈" }, scene.history[2]!]);
  expect(result.range).toBeUndefined();
  validateTextScene(result);
  expect(scene.history).toHaveLength(3);
  expect(() => validateTextScene({ ...scene, history: [] })).toThrow();
  expect(() => validateTextScene({ ...scene, history: [{ op: "type", at: 1, text: "\ud800" }] })).toThrow();
  expect(() => validateTextScene({ ...scene, range: { code: 1, gap: -1 } })).toThrow();
});

test("a stored snapshot and one-character edits keep the same terminal style after erasing across a run", () => {
  for (const code of [1, 3] as const) {
    const scene: TextScene = {
      tool: Pen.MARKER_2, scale: 2, range: { code, gap: 1 },
      history: [{ op: "type", at: 1, text: "wi" }, { op: "erase", at: 0, count: 2 }],
    };
    let frames = 0;
    expect(inspectHistory(scene, () => { frames++; return undefined })).toBeUndefined();
    expect(frames).toBe(2);
  }
});

test("either edge of a saved range can outlive one of its neighbours", () => {
  for (const missing of ["open-left", "open-right", "close-right"] as const) for (const code of [1, 3] as const) {
    for (const gap of [1, 27, 299]) {
      const scene: TextScene = {
        tool: Pen.FINELINER_2, scale: 1, range: { code, gap, missing },
        history: [{ op: "type", at: 1, text: "wi" }, { op: "erase", at: 1, count: 2 }],
      };
      validateTextScene(scene);
      expect(inspectHistory(scene, () => undefined)).toBeUndefined();
      scene.history = [{ op: "erase", at: 0, count: 1 }];
      expect(inspectHistory(scene, () => undefined)).toBeUndefined();
    }
  }
});

test("a deleted letter can follow different survivors in a saved word and in separate records", () => {
  // The two files display X日. The word keeps deleted B before X, whereas
  // separate records put B after 日. The Paper Pro draws at X and 日 respectively.
  for (const suffix of ["日", "abc", "\n日"]) {
    const positions: number[][] = [];
    const encodings: string[] = [];
    const scene: TextScene = {
      tool: Pen.MARKER_2, scale: 1, peer: { word: "AB", at: 1, right: "end" },
      history: [
        { op: "anchor", target: -2, type: 1, x: 0 },
        { op: "erase", at: 0, count: 2 }, { op: "type", at: -1, text: suffix },
      ],
    };
    const failure = inspectHistory(scene, ({ strokes }, frame) => {
      if (frame.paragraphs.flatMap(p => p.spans.map(s => s.text)).join("") === "X" + suffix.replace("\n", "")) {
        const { x, y } = strokes[0]!.line.points[0]!;
        positions.push([x, y]);
        encodings.push(frame.separateTarget!);
        expect(frame.saved).not.toBe(frame.doc);
        expect(frame.saved.serialize()).toEqual(frame.doc.serialize());
      }
      return undefined;
    });
    expect(failure).toBeUndefined();
    expect(encodings).toEqual(["word", "letters"]);
    const axis = suffix.startsWith("\n") ? 1 : 0;
    expect(positions[1]![axis]!).toBeGreaterThan(positions[0]![axis]!);
    expect(positions[1]![1 - axis]).toBe(positions[0]![1 - axis]);
    for (const target of encodings) {
      const caught = inspectHistory(scene, (_, f) => f.separateTarget === target ? { mode: target } : undefined);
      expect(caught).toMatchObject({ mode: target, step: 2 });
    }
  }
});

test("splitting an imported word cannot move a peer's insertion during deletion", () => {
  for (const right of ["end", "absent", "next"] as const) {
    const scene: TextScene = {
      tool: Pen.MARKER_2, scale: 1, peer: { word: "ABC", at: 1, right },
      history: [
        { op: "erase", at: 0, count: 1 }, { op: "anchor", target: 1, x: 25, type: 2 },
        { op: "type", at: 0, text: "i" }, { op: "erase", at: 0, count: 1 },
      ],
    };
    let declined = 0;
    validateTextScene(scene);
    expect(inspectHistory(scene, () => undefined, () => declined++)).toBeUndefined();
    expect(declined).toBe(right === "next" ? 0 : 1);
    expect(() => validateTextScene({ ...scene, peer: { ...scene.peer!, at: 3 } })).toThrow();
  }
});

test("a resized, rotated stroke follows the same baseline before and after reopening", () => {
  const scene: TextScene = {
    tool: Pen.HIGHLIGHTER_2, scale: 1.375,
    history: [
      { op: "transform", angle: Math.PI / 6, sx: 0.8, sy: 1.25 },
      { op: "type", at: 0, text: "Top\nBottom" },
      { op: "move", x: 1 / 3, y: 0 },
    ],
  };
  const base: number[] = [];
  expect(inspectHistory(scene, ({ strokes }) => {
    const [a, b] = strokes[0]!.line.points;
    expect(b!.y - a!.y).toBe(Math.fround(7.41));
    base.push(a!.y);
    return undefined;
  })).toBeUndefined();
  expect(base).toEqual([267.59375, 337.140625, 337.140625]);
});

test("paste, duplicate and undo retain native precision before a refresh and after reflow", () => {
  for (const via of ["paste-ink", "duplicate", "copy-ink", "restore-ink"] as const) {
    const scene: TextScene = {
      tool: Pen.PENCIL_2, scale: 1.375,
      history: [
        { op: "type", at: 0, text: "First" },
        { op: "move", x: 1 / 3, y: 1.1875, via },
        { op: "type", at: -1, text: "\nSecond" },
      ],
    };
    const points: number[][] = [];
    expect(inspectHistory(scene, ({ strokes }) => {
      const { x, y } = strokes[0]!.line.points[0]!;
      points.push([x, y]);
      return undefined;
    })).toBeUndefined();
    // Clipboard and SDK duplicates use page positions. The explicit
    // journal copy and undo round the group's local coordinate on save.
    const paste = via === "paste-ink" || via === "duplicate";
    const x = paste ? Math.fround(1 / 3) : Math.fround(464 + 1 / 3) - 464;
    expect(points).toEqual([[0, 267.59375], [x, 268.78125], [x, paste ? 268.78125 : 338.328125]]);
  }
});

test("a pasted stroke keeps the page position at the instant it leaves its text group", () => {
  const paste = { op: "move", x: 0, y: 2, via: "paste-ink" } as const;
  const reflow = { op: "type", at: -1, text: "\nZ" } as const;
  for (const first of [true, false]) {
    const scene: TextScene = {
      tool: Pen.FINELINER_2, scale: 1,
      history: [
        { op: "type", at: 0, text: "A" },
        ...(first ? [paste, reflow] : [reflow, paste]),
        { op: "column", x: 100, y: 125, width: 936 },
        { op: "anchor", target: "start", type: 1, x: 10 },
      ],
    };
    const ys: number[] = [];
    expect(inspectHistory(scene, ({ strokes }) => {
      ys.push(strokes[0]!.line.points[0]!.y);
      return undefined;
    })).toBeUndefined();
    expect(ys).toEqual(first
      ? [267.59375, 269.59375, 269.59375, 269.59375, 269.59375]
      : [267.59375, 337.140625, 339.140625, 339.140625, 339.140625]);
  }
});

test("the history check catches a clipboard that only carries compressed draw segments", () => {
  const scene: TextScene = { tool: Pen.MECHANICAL_PENCIL_2, scale: 1, history: [
    { op: "type", at: 0, text: "abc\nxyz" },
    { op: "move", via: "paste-ink", x: 1 / 3, y: 1.1875 },
  ] };
  const projection = StudioController.prototype;
  const original = projection.withInkPositions;
  const copy = spyOn(projection, "withInkPositions");
  const run = () => inspectHistory(scene, () => undefined);
  try {
    copy.mockImplementation(c => c);
    const problem = run();
    expect(problem).toMatchObject({ mode: "placed history", point: 1, step: 1 });
    for (const override of [
      { check: "" }, { xy: [0] }, { xy: [0, 0, 0, null, 0, 0] },
      { startingLength: 9 }, { startingLength: Number.MAX_VALUE }, { startingLength: null },
      { xy: [0, 337.140625, 19, 342.140625, 10, 337.140625] }, { x: -32 }, { y: 130 },
    ]) {
      copy.mockImplementation(function (this: StudioController, c) {
        const content = original.call(this, c);
        const meta = content.shapes[0]!.meta;
        meta.weftPositions = { ...meta.weftPositions as object, ...override };
        return content;
      });
      expect(run()).toEqual(problem);
    }
    // Older native clipboard records omitted the zero grain offset.
    copy.mockImplementation(function (this: StudioController, c) {
      const content = original.call(this, c);
      delete (content.shapes[0]!.meta.weftPositions as { startingLength?: number }).startingLength;
      return content;
    });
    expect(run()).toBeUndefined();
    // Editing a point before or after copying invalidates the precision
    // data even if the shape still has the same number of samples.
    const segments = compressLegacySegments([{
      type: "free", points: [0, 5, 10].map(x => ({ x, y: x === 5 ? 13 : 0, z: 0.5 })),
    }]);
    for (const before of [true, false]) {
      copy.mockImplementation(function (this: StudioController, c) {
        const source = c.shapes[0]!;
        if (source.type !== "draw") throw Error("missing source stroke");
        const edited = { ...source, props: { ...source.props, segments } };
        if (before) return original.call(this, { ...c, shapes: [edited] });
        const copied = original.call(this, c);
        return { ...copied, shapes: [{ ...edited, meta: copied.shapes[0]!.meta }] };
      });
      expect(run()).toMatchObject({ mode: "placed history", point: 1, step: 1 });
    }
  } finally {
    copy.mockRestore();
  }
  let last: Scene | undefined;
  expect(inspectHistory(scene, frame => { last = frame; return undefined })).toBeUndefined();
  const { strokes, camera } = last!;
  const expected = [0, 5, 10].map(d => ({
    x: Math.fround(d + 1 / 3), y: 338.328125 + (d === 5 ? 5 : 0), speed: 60, pressure: 120, direction: 0, width: 40,
  }));
  const stroke = strokes[0]!;
  expect(stroke.line.points).toEqual(expected);
  const reference = { ...stroke, line: { ...stroke.line, points: expected } };
  expect(rasterizePaperProInk(strokes, camera)).toEqual(rasterizePaperProInk([reference], camera));
});

test("baseline follows wrapping, a trailing newline and tombstones at every step", () => {
  const scene: TextScene = {
    tool: Pen.PENCIL_2, scale: 1,
    history: [
      { op: "type", at: 0, text: "Testing\nZ" },
      { op: "column", x: -468, y: 234, width: 118.4375 },
      { op: "style", at: 0, style: 1, indent: 0, size: 0 },
      { op: "column", x: -468, y: 234, width: 936 },
      { op: "erase", at: -1, count: 1 },
      { op: "type", at: -1, text: "\n" },
      { op: "move", x: 1 / 3, y: 0.5 },
    ],
  };
  const y: number[] = [];
  expect(inspectHistory(scene, ({ strokes }) => {
    y.push(strokes[0]!.line.grainOrigin!.dy);
    return undefined;
  })).toBeUndefined();
  expect(y).toEqual([337.140625, 337.140625, 382.6875, 337.140625, 267.59375, 337.140625, 337.140625]);
  let count = 0;
  const problem = inspectHistory(scene, () => ++count === 3 ? { mode: "injected" } : undefined);
  expect(problem).toEqual({ mode: "injected", step: 2 });
});

test("four identical lines keep the end anchor on the fourth baseline", () => {
  const run = "日".repeat(5);
  const scene: TextScene = {
    tool: Pen.PENCIL_2, scale: 1,
    history: [
      { op: "type", at: 0, text: run },
      { op: "fit", at: 0, delta: 0 },
      { op: "type", at: -1, text: run.repeat(3) },
      { op: "erase", at: 0, count: 5 },
    ],
  };
  const y: number[] = [];
  expect(inspectHistory(scene, ({ strokes }) => {
    y.push(strokes[0]!.line.points[0]!.y);
    return undefined;
  })).toBeUndefined();
  // The headless fallback advances each glyph by 17.6. Five fill the 88-unit line.
  expect(y).toEqual([267.59375, 267.59375, 267.59375 + 3 * 45.546875, 267.59375 + 2 * 45.546875]);
});

test("a UTF-16 tail follows its character through style edits, wrapping and deletion", () => {
  const scene: TextScene = {
    tool: Pen.CALLIGRAPHY, scale: 1.5,
    history: [
      { op: "type", at: 0, text: "One two 🐈\nnext" },
      { op: "anchor", target: 8, type: 2, x: -468 },
      { op: "anchor", target: 9, type: 2, x: -468 },
      { op: "format", at: 0, count: 5, marks: 3 },
      { op: "fit", at: 0, delta: -1 / 64 },
      { op: "erase", at: 8, count: 1 },
      { op: "style", at: 0, style: 2, indent: null, size: 3 },
      { op: "column", x: -468, y: 234, width: 936 },
    ],
  };
  const y: number[] = [];
  expect(inspectHistory(scene, ({ strokes }) => {
    y.push(strokes[0]!.line.points[0]!.y);
    return undefined;
  })).toBeUndefined();
  expect(y[1]).toBe(y[2]);
  expect(y[4]).toBeGreaterThan(y[3]!);
  expect(y[5]).toBe(y[2]);
  // The larger heading wraps the surviving word and its trailing tombstone.
  expect(y[6]).toBe(234 + 46.546875 + 55);
  expect(y[7]).toBe(234 + 46.546875);
});

function* orders(edits: Edit[]): Generator<Edit[]> {
  if (!edits.length) yield [];
  for (const [i, edit] of edits.entries()) {
    for (const rest of orders(edits.filter((_, j) => i !== j))) yield [edit, ...rest];
  }
}

const allOrders = process.env.WEFT_INK_ALL_ORDERS === "1";
const columns = [
  { width: 155, scale: 1.375, style: 1, size: 0, indent: 0, via: undefined },
  { width: 226.875, scale: 1, style: 1, size: 1, indent: null, via: "copy-ink" },
  { width: 710, scale: 45 / 52, style: 3, size: 2, indent: null, via: "copy-ink" },
  { width: 118.4375, scale: 2, style: 2, size: 3, indent: 1, via: "restore-ink" },
] as const;
for (const [i, tool] of tools.entries()) {
  test(`independent edits leave the same anchored ink in every order (pen ${tool})`, () => {
    const debug = spyOn(console, "debug").mockImplementation(() => {});
    try {
      const setup: Edit[] = [{ op: "type", at: 0, text: "AB\nZ" }, { op: "anchor", target: 1, x: -464, type: i % 2 ? 2 : 1 }];
      const { width, scale, via, ...style } = columns[i % columns.length]!;
      const edits: Edit[] = [
        { op: "type", at: 0, text: "Testing " },
        { op: "erase", at: -3, count: 1 }, // B stays third from the end until erased.
        { op: "format", at: -1, count: 1, marks: 3 }, // Z stays last.
        { op: "style", at: 0, ...style },
        { op: "column", width, x: -125, y: 115 },
        { op: "move", x: 1 / 3, y: 1.1875, via },
      ];
      if (!allOrders) setup.push(...edits.splice(0, 2));
      let expected: ReturnType<typeof result> | undefined, seen = 0;
      function result({ strokes, camera }: Scene) {
        const { points, grainOrigin } = strokes[0]!.line;
        return { points, grainOrigin, camera, pixels: rasterizePaperProInk(strokes, camera) };
      }
      for (const order of orders(edits)) {
        const scene = { tool, scale, ink: solidNib(tool, { speed: 60, pressure: 120 }), history: [...setup, ...order] };
        let last: Scene | undefined, frames = 0;
        const issue = inspectHistory(scene, frame => { frames++; last = frame; return undefined });
        expect(issue, JSON.stringify(scene)).toBeUndefined();
        expect(frames).toBe(8);
        const actual = result(last!);
        expected ??= actual;
        expect(actual, JSON.stringify(scene)).toEqual(expected);
        seen++;
      }
      expect(seen).toBe(allOrders ? 720 : 24);
    } finally {
      debug.mockRestore();
    }
  }, allOrders ? 480000 : 30000);
}

test("a broken save or missing editor scene fails before a refresh can repair it", () => {
  const scene: TextScene = {
    tool: Pen.FINELINER_2, scale: 1, history: [{ op: "move", x: 1 / 3, y: 0.5 }],
  };
  const inspect = () => inspectHistory(scene, () => undefined);
  const controller = StudioController.prototype;
  const save = spyOn(controller as unknown as { rebindTransformedInk(): void }, "rebindTransformedInk")
    .mockImplementation(() => {});
  try {
    expect(inspect()).toMatchObject({ mode: "saved drag", step: 0, reason: "wrong native line" });
  } finally {
    save.mockRestore();
  }
  const paint = spyOn(controller, "paperProInkScene");
  try {
    paint.mockReturnValueOnce(undefined);
    expect(inspect()).toEqual({ mode: "exception Error: missing editor scene", step: -1 });
    paint.mockReturnValueOnce({ strokes: [] });
    expect(inspect()).toEqual({ mode: "exception Error: expected one editor stroke", step: -1 });
  } finally {
    paint.mockRestore();
  }
  expect(inspect()).toBeUndefined();
});

test("staged letter forms preserve the original text clocks across breaks and styles", () => {
  const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "staged-text.ts")]);
  expect(result.exitCode, result.stderr.toString()).toBe(0);
});

test("text CLI gets feedback from both editing and layout and replays without probes", async () => {
  const cli = (...args: string[]) => Bun.spawnSync([process.execPath, join(import.meta.dir, "explore.ts"), ...args], {
    env: { ...process.env, WEFT_INK_FONT_PROFILE: undefined },
  });
  const run = (...args: string[]) => {
    const result = cli(...args);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return result.stdout.toString().trim();
  };
  const result = JSON.parse(run("--text", "--seed", "2", "--runs", "48"));
  expect(result.frames).toBeGreaterThan(48);
  expect(result.editCovered).toBeGreaterThan(0);
  expect(result.textCovered).toBeGreaterThan(0);
  expect(result.covered).toBeGreaterThan(result.textCovered + result.editCovered);
  expect(result.parents).toBeGreaterThan(0);
  const dir = mkdtempSync(join(tmpdir(), "ink-reflow-"));
  try {
    const pages = join(dir, "pages");
    expect(JSON.parse(run("--text", "--seed", "2", "--runs", "48", "--pages", pages))).toEqual(result);
    const cases = readdirSync(pages).filter(f => f.endsWith(".json"));
    expect(cases.length).toBe(result.parents);
    const first = join(pages, cases[0]!);
    expect(run("--replay", first)).toContain("Replay matched");
    let snapshot: Uint8Array[] = [];
    expect(inspectHistory(JSON.parse(readFileSync(first, "utf8")), (_, { doc, saved }) => {
      snapshot = [doc.serialize(), saved.serialize()];
      return undefined;
    })).toBeUndefined();
    for (const [i, suffix] of [".rm", "-reopened.rm"].entries())
      expect(readFileSync(first.replace(/\.json$/, suffix)).equals(snapshot[i]!)).toBe(true);
    expect(cli("--text", "--runs", "1", "--pages", pages).exitCode).not.toBe(0);
    const file = join(dir, "case.json");
    const scene = textExplorer(7)([]);
    await Bun.write(file, JSON.stringify(scene));
    expect(run("--replay", file)).toBe("Replay matched");
    await Bun.write(file, JSON.stringify({
      tool: Pen.MARKER_2, scale: 1, peer: { word: "ABC", at: 1, right: "end" },
      history: [{ op: "erase", at: 0, count: 1 }],
    }));
    expect(run("--replay", file)).toContain("1 declined deletion");
    for (const bad of [{ fresh: "false" }, { gpu: 0 }, { seed: "broken" }, { iteration: -2 }]) {
      await Bun.write(file, JSON.stringify({ ...scene, ...bad }));
      const result = cli("--replay", file);
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr.toString()).toContain("Invalid replay metadata");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 120000);

import { isDeepStrictEqual as same } from "node:util";
import { LineBreaker } from "linebreak";
import {
  ANCHOR_TEXT_END, ANCHOR_TEXT_START, END_MARKER, Pen, PenColor, RmDocument, crdtId,
  crdtIdKey, createRootText, deleteText, encodeStyleExtra, insertFormatCode, parseStyleExtra,
  insertText, linearizeRootText, lww, planFormatEdits, rootTextCharPositions, setParagraphStyle,
  RootTextOrderConflict, type Text, type TextParagraph,
} from "@weft/rm-format";
import { RM_SCALE } from "@weft/rm-ink/pure";
import type { NativeStroke } from "@weft/rm-ink/paper-pro";
import { RefResolver } from "@weft/sync-engine";
import { applyOps } from "../../../../packages/sync-engine/src/apply-ops";
import { addInkGroup } from "../../../../fixtures/text-group";
import { buildSvgLines } from "../../src/lib/tldraw/device-text-svg";
import { notesRasterSetup, notesTextOrigin, prepareNotesTextPaint, returnTextBounds } from "../../src/lib/tldraw/native-notes-text";
import { nativeFontProfile, PROFILE_SERIF } from "../../src/lib/tldraw/native-font-profile";
import {
  canvasMeasure, columnWidthInk, layoutText, metricsFor,
  DEVICE_TEXT_LEFT_MARGIN_INK, DEVICE_TEXT_RIGHT_MARGIN_INK,
} from "../../src/lib/tldraw/text-metrics";
import { strokesFor } from "./strokes";
import { checkCarets, view } from "./text-view";
import type { Edit, TextScene } from "./text-scenes";
import type { Scene } from "./scenes";

const authorUuid = "38471522-7735-4acc-807c-faaef91e3b19";
const measure = canvasMeasure();
// Distances between successive baselines in the Paper Pro's paired PDF exports.
const rowStrides = new Map([[32, 45.546875], [36, 43], [46, 55], [64, 76]]);
const index = (n: number, length: number) =>
  Math.max(0, Math.min(length - 1, n < 0 ? length + n : n));
const missing = crdtId(1, 12345678);

function points(x: number, y: number, ink: TextScene["ink"]) {
  return [0, 5, 10].map((d) => ({
    x: Math.fround(x + d), y: Math.fround(y + (d === 5 ? 5 : 0)),
    speed: ink?.speed ?? 60, pressure: ink?.pressure ?? 120, direction: 0, width: d ? 40 : ink?.tipWidth ?? 40,
  }));
}

function page({ tool, ink, range, peer }: TextScene, split: boolean) {
  const doc = RmDocument.empty(authorUuid);
  createRootText(doc);
  const group = addInkGroup(doc, authorUuid);
  doc.appendLine({
    kind: "line", tool, color: tool === Pen.HIGHLIGHTER_1 || tool === Pen.HIGHLIGHTER_2 ? PenColor.YELLOW : PenColor.BLACK,
    thicknessScale: 1, startingLength: Math.fround(ink?.startingLength ?? 0), points: points(464, 0, ink),
    timestamp: END_MARKER, moveId: null,
  }, { authorUuid, parentId: group.nodeId });
  apply(doc, { op: "anchor", target: "end", x: -464, type: 2 }, false);
  if (!range && !peer) return doc;
  // The same clocks can be saved as one word or as separate letters.
  const word = peer?.word ?? (range?.missing ? "ABC" : "AB");
  const first = range?.missing ? 50 : 100;
  const letter = (i: number) => crdtId(1, first + i);
  for (const [i, value] of (split ? Array.from(word) : [word]).entries()) {
    doc.rootTextBlock!.textItems.push({
      itemId: letter(i), leftId: i ? letter(i - 1) : END_MARKER, rightId: END_MARKER, deletedLength: 0, value,
    });
  }
  const earlier = "00000000-0000-4000-8000-000000000001";
  if (peer) {
    doc.rootTextBlock!.textItems.push({
      itemId: crdtId(doc.resolveAuthor(earlier), 399), leftId: letter(peer.at - 1),
      rightId: peer.right === "next" ? letter(peer.at) : peer.right === "end" ? END_MARKER : crdtId(1, 200),
      deletedLength: 0, value: "X",
    });
    return RmDocument.parse(doc.serialize());
  }
  if (!range) throw Error("Missing range");
  // Either edge of a saved range can name a clock missing from this
  // file. Keep the original two-letter terminal case replayable.
  const empty = range.missing === "open-right";
  const writer = doc.resolveAuthor(empty ? earlier : "ffffffff-ffff-4fff-8fff-ffffffffffff");
  const a = letter(0), b = letter(1), c = letter(2);
  const left = range.missing === "open-left" ? crdtId(1, 399 - range.gap) : a;
  const right = range.missing === "close-right" ? crdtId(1, 400 - range.gap) : c;
  doc.rootTextBlock!.textItems.push(
    { itemId: crdtId(writer, 399), leftId: left, rightId: empty ? crdtId(1, 399 - range.gap) : b, deletedLength: 0, value: range.code },
    { itemId: crdtId(writer, 400), leftId: range.missing ? b : crdtId(1, 400 - range.gap), rightId: range.missing && !empty ? right : END_MARKER,
      deletedLength: 0, value: range.code + 1 },
  );
  return RmDocument.parse(doc.serialize());
}

function content(paras: TextParagraph[]) {
  return paras.map(p => p.spans.map(s => s.text).join("")).join("\n");
}

function spanMarks(paras: TextParagraph[]) {
  return paras.flatMap(p => p.spans.flatMap(s => Array.from(s.text, () => ({ bold: s.bold, italic: s.italic }))));
}

function apply(doc: RmDocument, e: Edit, split: boolean) {
  const text = doc.rootTextBlock!.text;
  const live = (tails = false) =>
    rootTextCharPositions(text, { includeSurrogateTails: tails }).filter(c => !c.deleted);
  switch (e.op) {
    case "type": {
      const chars = live();
      const at = index(e.at, chars.length + 1);
      let after = chars[at - 1]?.id ?? null;
      // One paste vs typing each scalar separately. Their native IDs may differ.
      for (const part of split ? Array.from(e.text) : [e.text])
        after = insertText(doc, after, part, { authorUuid });
      break;
    }
    case "erase": {
      const chars = live();
      const at = index(e.at, chars.length);
      deleteText(doc, chars.slice(at, at + e.count).map(c => c.id));
      break;
    }
    case "format": {
      const marks = spanMarks(linearizeRootText(text));
      const at = index(e.at, marks.length);
      marks.fill({ bold: !!(e.marks & 1), italic: !!(e.marks & 2) }, at, at + e.count);
      const plan = planFormatEdits(text, marks)!;
      deleteText(doc, plan.deleteIds);
      for (const { afterId, codes } of plan.inserts) {
        let id = afterId;
        for (const code of codes) id = insertFormatCode(doc, id, code, { authorUuid });
      }
      return marks;
    }
    case "style": {
      const ps = linearizeRootText(text);
      setParagraphStyle(doc, ps[index(e.at, ps.length)]?.startId ?? END_MARKER, e.style, {
        authorUuid, extra: encodeStyleExtra({ size: e.size }), indent: e.indent,
      });
      break;
    }
    case "column":
      text.posX = e.x;
      text.posY = e.y;
      text.width = Math.fround(e.width);
      break;
    case "fit": {
      const ps = linearizeRootText(text);
      const p = ps[index(e.at, ps.length)];
      if (!p) break;
      const m = metricsFor(p.style, p.sizeCode, p.indentLevel);
      const left = m.indentInk || DEVICE_TEXT_LEFT_MARGIN_INK;
      const width = layoutText([p], Infinity, measure).paras[0]!.lineWidthsInk[0]!;
      text.width = Math.fround(Math.max(1, width + left + DEVICE_TEXT_RIGHT_MARGIN_INK + e.delta));
      break;
    }
    case "anchor": {
      const layer = crdtIdKey(doc.defaultLayerId()!);
      const child = doc.blocks.find(b => b.type === "sceneGroupItem" && crdtIdKey(b.parentId) === layer);
      if (child?.type !== "sceneGroupItem" || !child.nodeId) throw Error("Missing layer child");
      const id = crdtIdKey(child.nodeId);
      const group = doc.blocks.find(b => b.type === "treeNode" && crdtIdKey(b.nodeId) === id);
      if (group?.type !== "treeNode") throw Error("Missing ink group");
      const chars = live(true);
      const target = typeof e.target === "number" ? chars[index(e.target, chars.length)]?.id ?? missing
        : e.target === "start" ? ANCHOR_TEXT_START : e.target === "end" ? ANCHOR_TEXT_END : missing;
      const stamp = doc.nextId(authorUuid);
      group.anchorId = lww(stamp, target);
      group.anchorType = lww(stamp, e.type);
      group.anchorThreshold = lww(stamp, 35.75);
      group.anchorOriginX = lww(stamp, Math.fround(e.x));
      break;
    }
    case "transform":
    case "move": {
      const block = doc.blocks.find(b => b.type === "sceneLineItem" && !b.deletedLength);
      if (block?.type !== "sceneLineItem" || !block.line) throw Error("Missing native line");
      if (e.op === "transform") {
        // Rotation and resizing arrive from the editor as new samples in
        // the group's coordinate system. Exercise that journal path too.
        const { x, y } = block.line.points[0]!;
        const c = Math.cos(e.angle), s = Math.sin(e.angle);
        const points = block.line.points.map(p => {
          const u = (p.x - x) * e.sx, v = (p.y - y) * e.sy;
          return { ...p, x: x + u * c - v * s, y: y + u * s + v * c };
        });
        const ref = new RefResolver(doc).toRef(block.itemId)!;
        applyOps(doc, { shapes: [] }, [{ type: "transform-ink", items: [{ ref, points }] }], { authorUuid });
        break;
      }
      // The worker caches packed points by line identity, just like the editor.
      const detach = e.via === "paste-ink" || e.via === "duplicate";
      const points = detach ? strokesFor(doc)[0]!.line.points : block.line.points;
      if (detach && crdtIdKey(block.parentId) !== crdtIdKey(doc.defaultLayerId()!)) {
        block.leftId = doc.appendFrontier(doc.defaultLayerId()!);
        block.parentId = doc.defaultLayerId()!;
      }
      block.line = { ...block.line, points: points.map(p => ({
        ...p, x: Math.fround(p.x + e.x), y: Math.fround(p.y + e.y),
      })) };
      break;
    }
  }
}

// Count visible UTF-16 clocks and look them up in the actual painted
// runs. Ignore the paragraph indices and binary search used by the renderer.
function paintedOrigin(doc: RmDocument, lines: ReturnType<typeof buildSvgLines>, input: string) {
  const text = doc.rootTextBlock!.text;
  const a = doc.anchoredGroups()[0]!;
  const chars = rootTextCharPositions(text, { includeSurrogateTails: true });
  const key = crdtIdKey(a.anchorId);
  const target = key === crdtIdKey(ANCHOR_TEXT_START) ? 0 : key === crdtIdKey(ANCHOR_TEXT_END) ? chars.length
    : chars.findIndex(c => crdtIdKey(c.id) === key);
  if (target < 0) return { dx: 0, dy: 0 };
  const origin = (x: number, y: number) =>
    ({ dx: a.anchorType === 1 ? text.posX + x : a.originX!, dy: text.posY + y });
  const visible = chars.filter(c => !c.deleted).length;
  let at = Math.min(Math.max(0, visible - 1), chars.slice(0, target).filter(c => !c.deleted).length);
  // A discretionary hyphen painted at an explicit break has no advance
  // for the newline anchor. A literal hyphen still takes its full width.
  const beforeDash = input[at] === "\n" && input[at - 1] === "\u00ad";
  if (beforeDash) at--;
  for (const [i, line] of lines.entries()) {
    const last = lines[i + 1]?.source.paragraph !== line.source.paragraph;
    const length = line.source.to - line.source.from;
    if (at < length || (last && at === length)) {
      // The SVG runs carry fallback advances. A shaped line instead uses
      // paragraph-relative UTF-16 stops, including its own trailing stop.
      if (line.shaped) {
        const column = line.source.from + at + Number(beforeDash);
        const stop = line.shaped.carets.find(([offset]) => offset >= column);
        if (!stop) throw Error("Shaped line is missing its caret");
        return origin(stop[1], line.y);
      }
      // Distinct letters painted at one origin share the glyph advance.
      // A clock within one grapheme instead snaps to its far edge.
      const xs = new Map<number, number>();
      let row = "";
      for (const r of line.runs) {
        for (const [j, x] of r.xs.entries()) xs.set(row.length + j, x);
        row += r.text;
      }
      xs.set(length, line.source.penEnd);
      const clock = at;
      while (at < length && !xs.has(at)) at++;
      if (clock < at) {
        let start = clock - 1;
        while (!xs.has(start) && start > 0) start--;
        if (/^[A-Za-z\u00ad]+$/.test(row.slice(start, at))) {
          const left = xs.get(start)!;
          const advance = (xs.get(at)! - left) * 64;
          return origin(left + Math.floor(advance * (clock - start) / (at - start)) / 64, line.y);
        }
      }
      const trim = row.endsWith("\t") ? row.length - 1 : row.replace(/ +$/, "").length;
      let x = xs.get(at)!;
      if ((!last || trim) && at > trim) x = Math.min(x, Math.max(xs.get(trim)!, text.width - DEVICE_TEXT_RIGHT_MARGIN_INK));
      return origin(x, line.y);
    }
    at -= length + Number(last);
  }
  throw Error("Anchor outside painted text");
}

// External comparisons get this frame before the next edit mutates the
// working page. Snapshot the values you need inside the callback.
export type TextFrame = Readonly<{
  doc: RmDocument; saved: RmDocument; paragraphs: readonly TextParagraph[];
  lines: ReturnType<typeof buildSvgLines>; attached: boolean; dx: number; dy: number;
  separateTarget?: "word" | "letters";
  textPath: "layout" | "glyphs" | "browserFallback" | "unsupported";
  bounds: ReturnType<typeof returnTextBounds>;
}>;
type Check = (s: Scene, frame: TextFrame) => { mode: string } | undefined;

// A hyphen in the middle of a word can change to an initial hyphen
// after removal. Compare the suffix only when it retains the same breaks.
function sameBreaks(text: string, cut: number) {
  if (/^[a-zA-Z0-9 ]+$/.test(text)) return true;
  const before = Array.from(new LineBreaker(text), b => b.position - cut).filter(n => n > 0);
  return same(before, Array.from(new LineBreaker(text.slice(cut)), b => b.position));
}

// A root without any character clocks can still carry a heading or list.
// Read the stored properties independently of the editor's projection.
function expectedParagraphs(text: Text) {
  const ps = linearizeRootText(text);
  if (!ps.length) {
    const style = text.styles.get(crdtIdKey(END_MARKER)), attrs = parseStyleExtra(style?.extra);
    ps.push({ startId: END_MARKER, style: style?.value ?? 1, sizeCode: attrs.get(2), indentLevel: attrs.get(3), spans: [] });
  }
  return ps;
}

// A deletion keeps its clocks. A peer can sort between two deleted records,
// but cannot split a two-clock tombstone. Compare logical UTF-16 positions,
// since pasting a word and typing it letter by letter allocate different IDs.
function deletedTarget(text: Text, key: string) {
  const clocks = rootTextCharPositions(text, { includeSurrogateTails: true });
  const at = clocks.findIndex(c => crdtIdKey(c.id) === key);
  if (at < 0 || !clocks[at]!.deleted) return;
  const live = clocks.filter(c => !c.deleted);
  if (!live.length) return;
  return Math.min(live.length - 1, clocks.slice(0, at).filter(c => !c.deleted).length);
}

type FrameFailure = { mode: string; [key: string]: unknown };

function frame(doc: RmDocument, saved: RmDocument, scale: number, check: Check, live: ReturnType<typeof view>,
  source?: "peer" | "word" | "letters"): FrameFailure | undefined {
  const text = doc.rootTextBlock!.text;
  const stored = expectedParagraphs(text);
  const reopened = saved.rootTextBlock!.text;
  const visible = (source: Text, ps: TextParagraph[]) => ps.map(({ startId, ...p }) =>
    ({ ...p, extra: source.styles.get(crdtIdKey(startId))?.extra }));
  const actual = visible(text, stored), expected = visible(reopened, expectedParagraphs(reopened));
  for (let i = 0; i < Math.max(actual.length, expected.length); i++)
    if (!same(actual[i], expected[i]))
      return { mode: "styled history", paragraph: i, expected: expected[i], actual: actual[i] };
  if (text.width !== reopened.width || text.posX !== reopened.posX || text.posY !== reopened.posY)
    return { mode: "column history" };

  // This generator writes only the size and indent properties. The first
  // field is tagged 0x21, followed by its one-byte key. Check file order
  // without calling the editor's layout projection or changing stored styles.
  const paragraphs = stored.map(p => {
    if (p.sizeCode === undefined || p.indentLevel === undefined) return p;
    const field = text.styles.get(crdtIdKey(p.startId))?.extra?.[1];
    return field === 3 ? { ...p, sizeCode: undefined } : { ...p, indentLevel: undefined };
  });
  const layout = layoutText(paragraphs, text.width, measure);
  const bounds = returnTextBounds(text, layout.bottomInk);
  if (!same(bounds, returnTextBounds(reopened, layout.bottomInk))) return { mode: "reopened column repaint" };
  const edited = live.refresh();
  const shape = live.column();
  const width = columnWidthInk(shape.props.w);
  const origin = notesTextOrigin(shape);
  if (origin.x !== text.posX || origin.y !== text.posY)
    return { mode: "glyph origin", expected: [text.posX, text.posY], actual: [origin.x, origin.y] };
  const lines = buildSvgLines(shape.props.richText, width);
  if (shape.x !== text.posX * RM_SCALE || shape.y !== text.posY * RM_SCALE ||
      shape.props.h !== Math.max(24, layout.bottomInk * RM_SCALE)) return { mode: "column bounds" };
  let row = 0;
  for (const [i, p] of layout.paras.entries()) {
    const source = paragraphs[i]!;
    const str = content([source]);
    const m = metricsFor(source.style, source.sizeCode, source.indentLevel);
    const x = m.indentInk || DEVICE_TEXT_LEFT_MARGIN_INK;
    const stride = rowStrides.get(m.emInk);
    if (p.lineStrideInk !== stride) return { mode: "line height", paragraph: i, expected: stride, actual: p.lineStrideInk };
    // The stock reader switches to word wrapping after an oversized
    // first row. Only a fitting row leaves the same incoming wrap mode.
    const cut = p.lineStarts[1];
    if (cut !== undefined && !nativeFontProfile && /^[A-Za-z0-9 ]+$/.test(str)) {
      const unwrapped = layoutText([source], Infinity, measure).paras[0]!.lineWidthsInk[0]!;
      if (unwrapped <= Math.max(1, width - x - DEVICE_TEXT_RIGHT_MARGIN_INK))
        return { mode: "unnecessary wrap", paragraph: i, width, unwrapped };
    }
    // A shaped suffix can start with a different joining form once the
    // preceding text is removed, even with identical break opportunities.
    if (cut !== undefined && !p.glyphRows && p.wordsOnlyFrom !== cut && sameBreaks(str, cut)) {
      let skip = cut;
      const spans = source.spans.flatMap(span => {
        const text = span.text.slice(skip);
        skip = Math.max(0, skip - span.text.length);
        return text ? [{ ...span, text }] : [];
      });
      const tail = layoutText([{ ...source, spans }], text.width, measure).paras[0]!;
      const expected = p.lineStarts.slice(1).map(start => start - cut);
      if (!same(tail.lineStarts, expected))
        return { mode: "prefix wrap", paragraph: i, cut, expected, actual: tail.lineStarts };
      if (!same(tail.lineWidthsInk, p.lineWidthsInk.slice(1)))
        return { mode: "prefix width", paragraph: i, cut, expected: p.lineWidthsInk.slice(1), actual: tail.lineWidthsInk };
    } else if (cut !== undefined && !nativeFontProfile && /^[A-Za-z0-9 ]+$/.test(str)) {
      // In the unkerned public profile this overflow is unambiguous.
      for (const start of p.lineStarts.slice(2)) {
        if (str[start - 1] !== " ") return { mode: "oversized word split", paragraph: i, start };
      }
    }
    for (const [j, from] of p.lineStarts.entries()) {
      const line = lines[row++];
      const box = p.lineBoxes?.[j];
      const y = box?.baseline ?? p.firstBaselineInk + j * p.lineStrideInk;
      const top = box?.top ?? y - p.baselineOffsetInk;
      const height = box?.height ?? p.lineStrideInk;
      const to = p.lineStarts[j + 1] ?? str.length;
      if (!line || line.source.paragraph !== i || line.source.from !== from || line.source.to !== to)
        return { mode: "wrap", row, width, expected: [i, from, to], actual: line?.source };
      if (!!line.marker !== (!j && !!m.marker) || !!line.checkbox !== (!j && !!m.checkbox) ||
        (line.checkbox && line.checkbox.checked !== m.checkbox?.checked) ||
        (line.marker && m.marker?.glyph !== "#" && line.marker.text !== m.marker?.glyph))
        return { mode: "list marker", row, marker: line.marker, checkbox: line.checkbox };
      // The tablet exposes the dash before spaces dropped at the right
      // edge, while retaining the original UTF-16 positions for anchors.
      const trimsSpaces = to < str.length || line.source.penEnd > width - DEVICE_TEXT_RIGHT_MARGIN_INK;
      const dash = trimsSpaces ? /\u00ad(?= *$)/ : /\u00ad$/;
      if (line.runs.map(r => r.text).join("") !== str.slice(from, to).replace(dash, "-"))
        return { mode: "glyphs", row };
      if (source.spans.length === 1 && /^[A-Za-z0-9 ]*[A-Za-z0-9\u00ad]$/.test(str.slice(from, to))) {
        // The fallback SVG pen can omit kerning against the next row's first
        // glyph. A native LTR row ends at its last caret, except for a
        // discretionary dash whose ink extends beyond the hidden clock.
        const compareEnd = !line.shaped ||
          (str[to - 1] !== "\u00ad" && !/[\p{Script=Arabic}\p{Script=Hebrew}]/u.test(str));
        const end = line.shaped ? line.shaped.carets.find(([offset]) => offset === to)?.[1] : line.source.penEnd;
        if (compareEnd && end !== line.endX)
          return { mode: "painted width", row, expected: line.endX, actual: end };
      }
      if (line.y !== y || line.top !== top || line.bottom !== top + height ||
        line.emInk !== m.emInk || line.endX !== x + p.lineWidthsInk[j]!)
        return { mode: "line box", row, width, expected: [x + p.lineWidthsInk[j]!, y], actual: [line.endX, line.y] };
    }
  }
  if (row !== lines.length || (row && layout.bottomInk !== lines.at(-1)!.bottom)) return { mode: "height" };
  const raster = notesRasterSetup();
  let textPath: TextFrame["textPath"] = "layout";
  if (raster && row) {
    const caret = checkCarets(shape, width, lines.map(l => l.y));
    if (caret) return caret;
    const paint = prepareNotesTextPaint(shape, raster, text);
    if (paint && !same(bounds, paint.repaint)) return { mode: "column repaint" };
    // A missing paint must not quietly turn a native run into a layout test.
    // Older profiles explicitly opt out of shaped rows and decorations.
    if (!paint) {
      const unsupported = lines.some(l => (!raster.glyphIds && l.shaped) ||
        (!raster.decorations && (l.strike || l.checkbox?.checked)));
      if (!unsupported) return { mode: "missing native paint" };
      textPath = "unsupported";
    }
    if (paint) {
      if (paint.textOrigin.x !== text.posX || paint.textOrigin.y !== text.posY)
        return { mode: "paint origin", expected: origin, actual: paint.textOrigin };
      // A measured missing-glyph rendering is still absent font coverage.
      if (lines.some(l => l.shaped?.scriptBoxes?.length || l.shaped?.glyphs.some(g => g.stockNotdef !== undefined)) ||
          paint.boxes.some(b => b.scriptBox !== undefined) || paint.glyphs.some(g => g.stockNotdef !== undefined))
        return { mode: "stock glyph absence" };
      if (lines.some(l => l.shaped && !l.shaped.glyphs.length &&
          l.runs.some(r => /(?!\p{Default_Ignorable_Code_Point})[\p{L}\p{N}]/u.test(r.text))))
        return { mode: "empty shaped row" };
      textPath = paint.browserGlyphs.length ? "browserFallback" : "glyphs";
      // Compare against the SVG rows. Markers use the paragraph face even
      // when the first run is bold or uses a taller fallback.
      const markers: typeof paint.glyphs = [];
      const boxes: [number, number, number, number | undefined, boolean][] = [];
      // Keep the measured ink-unit offsets independent of the painter.
      const strikeWidth = 1.59375, strikeRise = 9.864583;
      for (const l of lines) {
        const m = l.marker;
        if (m) Array.from(m.text).forEach((ch, i) => markers.push({
          ch, marker: true, font: l.family.includes(PROFILE_SERIF) ? "serif" : "regular",
          em: l.emInk, x: m.xs?.[i] ?? m.x, y: (m.baseline ?? l.y) + 0.40625,
        }));
        if (l.checkbox) boxes.push([l.checkbox.x, l.top + 26 / 3, 80 / 3, undefined, l.checkbox.checked]);
        if (l.strike) {
          const size = Math.floor(l.strike.x1) - l.strike.x0;
          if (size > 0) boxes.push([l.strike.x0, l.y - strikeRise - strikeWidth / 2, size, strikeWidth, false]);
        }
      }
      if (!same(markers, paint.glyphs.filter(g => g.marker))) return { mode: "native markers" };
      const actual = paint.boxes.map(b => [b.x, b.y, b.size, b.height, b.checked ?? false]);
      if (!same(boxes, actual)) return { mode: "native decorations", expected: boxes, actual };
      const expected = lines.flatMap(l => l.shaped
        ? l.shaped.glyphs.map(g => [g.ch, g.x, l.y + g.dy, l.emInk, true, g.font, g.glyphId])
        : l.runs.flatMap(r => {
        const serif = l.family.includes(PROFILE_SERIF);
        const font = [serif && "serif", (r.bold || l.weight === 700) && "bold", r.italic && "italic"]
          .filter(Boolean).join("-") || (l.weight === 500 ? "medium" : "regular");
        const chars = r.xs.length === 1 ? [r.text] : Array.from(r.text);
        return r.xs.map((x, i) => {
          const ch = chars[i]!;
          // Match a single positioned cluster to its mapped character.
          // Do not fold unrelated characters or alter source clock counts.
          const ligature = !serif && ["ﬁ", "ﬂ"].find(c => c.normalize("NFKD") === ch);
          const composed = ch.normalize("NFC");
          const native = ligature || (/^[ -~]$/.test(ch) && ch) || (/^[À-ÿ]$/.test(composed) && composed);
          return [native || ch, x, l.y, l.emInk, !!native, font];
        });
      }));
      const positions = paint.glyphs.filter(g => !g.marker).map(g => g.glyphId === undefined
        ? [g.ch, g.x, g.y, g.em, true, g.font] : [g.ch, g.x, g.y, g.em, true, g.font, g.glyphId]);
      for (const g of paint.browserGlyphs) {
        if ("path" in g || !("ch" in g)) return { mode: "unexpected glyph path" };
        positions.push([g.ch, g.x, g.y, g.em, false, g.font]);
      }
      // The worker separates native glyphs and browser fallbacks.
      if (!same(expected.sort(), positions.sort())) return { mode: "native glyphs" };
    }
  }

  const strokes = strokesFor(doc);
  const s = strokes[0]?.line;
  const [a] = doc.anchoredGroups();
  const raw = doc.blocks.find(b => b.type === "sceneLineItem" && !b.deletedLength);
  const line = raw?.type === "sceneLineItem" ? raw.line : undefined;
  if (!s || !line || !a || strokes.length !== 1) return { mode: "missing stroke" };
  if (!samePaint(s, edited.line)) return { mode: "editor placement", ...disagreement(s, edited.line) };
  const cold = strokesFor(saved)[0]?.line;
  const attached = raw?.type === "sceneLineItem" && crdtIdKey(raw.parentId) === crdtIdKey(a.nodeId);
  if (source === "peer" && attached && (a.anchorType === 1 || a.anchorType === 2)) {
    const key = crdtIdKey(a.anchorId);
    const [other] = saved.anchoredGroups();
    const copy = saved.blocks.find(b => b.type === "sceneLineItem" && !b.deletedLength);
    const left = deletedTarget(text, key), right = deletedTarget(reopened, key);
    if (left !== undefined && right !== undefined && left !== right &&
        other && crdtIdKey(other.anchorId) === key && other.anchorType === a.anchorType && other.originX === a.originX &&
        copy?.type === "sceneLineItem" && crdtIdKey(copy.parentId) === crdtIdKey(other.nodeId) && samePaint(copy.line ?? undefined, line)) {
      // These are two different native placements. Require both to survive
      // their own cold read, painted-caret check, editor and pixel checks.
      const first = frame(doc, RmDocument.parse(doc.serialize()), scale, check, live, "word");
      if (first) return first;
      const second = view(saved, { authorUuid });
      second.refresh();
      return frame(saved, RmDocument.parse(saved.serialize()), scale, check, second, "letters");
    }
  }
  if (!samePaint(cold, s)) return { mode: "placed history", ...disagreement(cold, s) };
  const { dx, dy } = attached ? paintedOrigin(doc, lines, content(paragraphs)) : { dx: 0, dy: 0 };
  for (const [i, p] of line.points.entries()) {
    const q = s.points[i]!;
    if (p.x + dx !== q.x || p.y + dy !== q.y)
      return { mode: "attachment", expected: [p.x + dx, p.y + dy], actual: [q.x, q.y] };
  }
  // A placed legacy stroke selects its texture in the original page coordinates.
  const localPattern = [0, 1, 2, 3, 7, 13, 14].includes(s.tool);
  if (!same(s.grainOrigin, localPattern && (dx || dy) ? { dx, dy } : undefined)) return { mode: "grain" };
  const p = s.points[0]!;
  const camera = { scale, rasterScale: scale, width: 61, height: 53,
    x: 21 - Math.round(p.x * scale), y: 18 - Math.round(p.y * scale) };
  return check({ strokes, camera }, { doc, saved, lines, paragraphs: stored, attached, dx, dy, textPath, bounds,
    ...(source && source !== "peer" ? { separateTarget: source } : {}) });
}

// A copy intentionally has a different timestamp and move ID.
function samePaint(a: NativeStroke["line"] | undefined, b: NativeStroke["line"]) {
  return a && a.tool === b.tool && a.color === b.color && a.thicknessScale === b.thicknessScale &&
    a.startingLength === b.startingLength && same(a.grainOrigin, b.grainOrigin) && same(a.points, b.points);
}

function disagreement(expected: NativeStroke["line"] | undefined, actual: NativeStroke["line"]) {
  const i = actual.points.findIndex((point, j) => !same(point, expected?.points[j]));
  if (i >= 0) return { point: i, expected: expected?.points[i], actual: actual.points[i] };
  return { expected, actual };
}

// A reader can reject a deletion that would move another writer's text.
// Check that it did so atomically and compare both encodings' decisions.
function erase(doc: RmDocument, edit: Extract<Edit, { op: "erase" }>, peer: TextScene["peer"]) {
  const before = peer && doc.serialize();
  try {
    apply(doc, edit, false);
    return true;
  } catch (error) {
    if (!before || !(error instanceof RootTextOrderConflict)) throw error;
    if (!same(before, doc.serialize())) throw Error("A declined deletion changed the page");
    return false;
  }
}

export function inspectHistory(scene: TextScene, check: Check, declined?: () => void) {
  const { history, scale, peer, range } = scene;
  let step = -1;
  try {
    const doc = page(scene, false);
    const live = view(doc, { authorUuid });
    live.refresh();
    let saved = page(scene, true);
    const plain = Array.from(peer?.word ?? (range ? range.missing ? "ABC" : "AB" : ""));
    if (peer) {
      // The tablet only splits a run when both origins locate the gap.
      plain.splice(peer.right === "next" ? peer.at : plain.length, 0, "X");
    }
    const off = { bold: false, italic: false };
    let styles = plain.map(() => off);
    if (range) {
      const on = { bold: range.code === 1, italic: range.code === 3 };
      styles = range.missing === "open-left" ? [on, on, off]
        : range.missing === "close-right" ? [off, on, on]
        : range.missing === "open-right" ? [off, off, off] : [off, on];
    }
    for (const source of [doc, saved]) {
      const text = source.rootTextBlock!.text, paragraphs = linearizeRootText(text);
      const actual = content(paragraphs);
      if (actual !== plain.join("")) return { mode: "imported order", step, expected: plain.join(""), actual };
      if (!same(spanMarks(paragraphs), styles)) return { mode: "imported range", step };
      const plan = planFormatEdits(text, styles);
      if (!plan || plan.inserts.length || plan.deleteIds.length) return { mode: "spurious format edit", step: -1 };
    }
    for (const edit of history) {
      step++;
      // Either history can lose the same formatting. Track the old characters
      // independently, leaving the style inherited by new input unspecified.
      let i = 0;
      const keep = plain.map(ch => ch === "\n" ? undefined : styles[i++]);
      if (edit.op === "type") {
        const at = index(edit.at, plain.length + 1);
        plain.splice(at, 0, ...edit.text);
        keep.splice(at, 0, ...Array.from(edit.text, () => undefined));
      }
      if (edit.op === "erase") {
        const accepted = erase(doc, edit, peer);
        if (accepted !== erase(saved, edit, peer)) return { mode: "deletion agreement", step };
        if (accepted) {
          const at = index(edit.at, plain.length);
          plain.splice(at, edit.count);
          keep.splice(at, edit.count);
        } else declined?.();
      } else if (edit.op === "move") {
        const { x, y, accept } = edit.via ? live.replace(edit.via, edit.x, edit.y) : live.move(edit.x, edit.y);
        const preview = !edit.via && live.paint().line;
        accept();
        // A later projection can silently repair an out-of-date binding.
        if (!live.boundToSavedLine()) return { mode: edit.via ?? "saved drag", step, reason: "wrong native line" };
        const accepted = live.paint().line, committed = strokesFor(doc)[0]?.line;
        if (!samePaint(committed, accepted)) return { mode: edit.via ?? "saved drag", step, ...disagreement(committed, accepted) };
        if (preview && !samePaint(accepted, preview)) return { mode: "drag preview", step, ...disagreement(accepted, preview) };
        apply(saved, { ...edit, x, y }, true);
      } else {
        const marks = apply(doc, edit, false);
        apply(saved, edit, true);
        if (marks && !same(marks, spanMarks(linearizeRootText(doc.rootTextBlock!.text)))) return { mode: "marks", step };
      }
      saved = RmDocument.parse(saved.serialize());
      const ps = expectedParagraphs(doc.rootTextBlock!.text);
      if (content(ps) !== plain.join("")) return { mode: "edit", step, expected: plain.join(""), actual: content(ps) };
      if (edit.op === "style") {
        const p = ps[index(edit.at, ps.length)]!;
        const actual = [p.style, p.sizeCode ?? 0, p.indentLevel ?? null];
        const expected = [edit.style, edit.size, edit.indent];
        if (!same(actual, expected)) return { mode: "paragraph style", step, expected, actual };
      }
      styles = spanMarks(ps);
      if (edit.op !== "format") {
        let k = 0;
        for (const [j, ch] of plain.entries()) {
          if (ch === "\n") continue;
          const actual = styles[k++];
          if (keep[j] && !same(keep[j], actual)) return { mode: "surviving style", step, at: j, expected: keep[j], actual };
        }
      }
      const failure = frame(doc, saved, scale, check, live, peer ? "peer" : undefined);
      if (failure) return { ...failure, step };
    }
  } catch (error) {
    // Keep thrown failures replayable without reducing one error into another.
    return { mode: "exception " + String(error), step };
  }
}

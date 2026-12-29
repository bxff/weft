import { createRoot } from "react-dom/client";
import {
  Box, createShapeId, createTLStore, defaultAssetUtils, defaultBindingUtils, defaultShapeUtils,
  Editor, EditorProvider, toRichText,
} from "tldraw";
import { END_MARKER, Pen, PenColor, RmDocument, type Line } from "@weft/rm-format";
import { RM_SCALE } from "@weft/rm-ink";
import { paintTextRows } from "../../src/lib/tldraw/device-text-canvas";
import { buildSvgLines } from "../../src/lib/tldraw/device-text-svg";
import { PDF_INK_PER_PT } from "@weft/rm-ink/sheet";
import { rasterizePaperProInk } from "@weft/rm-ink/paper-pro";
import { PaperProInk } from "../../src/lib/tldraw/PaperProInk";
import { weftRendererOptions } from "../../src/lib/tldraw/renderer-options";
import type { ProjectionFontLoader } from "../../src/lib/tldraw/projection-fonts";
import { StudioController } from "../../src/lib/tldraw/controller";
import { paperProHighlights, paperProPaint } from "../../src/lib/tldraw/ink-ownership";

// A contrasty JPEG uses the same decoder and coordinate conversion as a PDF
// page. The recovered area includes a white stroke and parts of the original.
export async function checkPaperSurface() {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const width = 192, height = 120;
  const options = {
    ...weftRendererOptions,
    shapeUtils: [
      ...defaultShapeUtils.filter(u => !weftRendererOptions.shapeUtils.some(s => s.type === u.type)),
      ...weftRendererOptions.shapeUtils,
    ],
    bindingUtils: defaultBindingUtils, assetUtils: defaultAssetUtils,
  };
  const store = createTLStore(options);
  const editor = new Editor({ ...options, store, tools: [], getContainer: () => host });
  editor.updateViewportScreenBounds(new Box(0, 0, width, height));
  const text = {
    id: createShapeId("device-text"), type: "device-text" as const, x: -65 * RM_SCALE, y: 15 * RM_SCALE,
    props: { richText: toRichText("ink"), w: 150 * RM_SCALE },
  };
  const line = (tool: Pen, color: PenColor, w: number): Line => ({
    kind: "line", tool, color, thicknessScale: 2, startingLength: 0, timestamp: END_MARKER, moveId: null,
    points: [-28, 28].map(x => ({ x, y: 48, speed: 60, pressure: 190, direction: 0, width: w })),
  });
  const white = line(Pen.MARKER_2, PenColor.WHITE, 18);
  const red = line(Pen.MARKER_2, PenColor.RED, 28);
  const erase = line(Pen.ERASER, PenColor.BLACK, 240);
  const authorUuid = "88d9ec19-979a-4d44-8056-bfd889d42f93";
  const doc = RmDocument.empty(authorUuid);
  doc.appendLine(white, { authorUuid });
  const parentId = doc.createLayer("overlay", { authorUuid });
  function highlight(y: number) {
    const stub = doc.appendLine(white, { authorUuid, parentId });
    const { line: _line, ...base } = stub;
    doc.blocks[doc.blocks.indexOf(stub)] = { ...base, type: "sceneGlyphItem", glyph: {
      kind: "glyphRange", start: 0, length: 1, text: "x", color: PenColor.GREEN,
      rectangles: [{ x: -14, y, w: 25, h: 7 }],
    } };
  }
  highlight(41);
  doc.appendLine(red, { authorUuid, parentId });
  highlight(49);
  doc.appendLine(erase, { authorUuid, parentId });
  highlight(46);
  let commits = 0;
  const journal = {
    doc: RmDocument.parse(doc.serialize()), overlay: { shapes: [] }, revision: "one", authorUuid,
    source: { docType: "pdf" as const, fileIndex: 0, pdfId: "test", zoom: null },
    async commit() { commits++; throw Error("Unexpected PDF edit"); },
  };
  const controller = new StudioController({
    clientId: "paper", fonts: { ensure: async () => null } as unknown as ProjectionFontLoader,
    notebook: { journal, current: () => true, status: () => {}, asset: async () => undefined },
  });
  let previous: HTMLCanvasElement | null = null;
  let current: { base: string; paper: { data: string; w: number; h: number } } | undefined;
  async function compare(base: string, level: number) {
    const sheet = Object.assign(document.createElement("canvas"), { width, height });
    const ctx = sheet.getContext("2d", { willReadFrequently: true })!;
    ctx.fillStyle = base;
    ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = "#05629f";
    ctx.fillRect(34, 38, 76, 30);
    const changed = current?.base !== base;
    if (!current || changed) current = { base, paper: {
      data: sheet.toDataURL("image/jpeg", .85), w: width / PDF_INK_PER_PT, h: height / PDF_INK_PER_PT,
    } };
    const { paper } = current;
    const image = new Image();
    image.src = paper.data;
    const textVisible = !!editor.getShape(text.id);
    const z = level / RM_SCALE;
    editor.setCamera({ x: 96 / z, y: level === 1 ? 0 : -38 / z, z }, { immediate: true, force: true });
    root.render(<EditorProvider editor={editor}>
      <PaperProInk controller={controller} confirmedBlank={false} paper={paper} />
    </EditorProvider>);
    await image.decode();

    const until = performance.now() + 10_000;
    while (performance.now() < until) {
      await new Promise(requestAnimationFrame);
      const canvas = host.querySelector<HTMLCanvasElement>("canvas[data-camera]");
      if (!canvas || (changed && canvas === previous)) continue;
      const camera = JSON.parse(canvas.dataset.camera!);
      if (camera.scale !== level) continue;
      ctx.drawImage(image, 96 - 96 * level, level === 1 ? 0 : -38, width * level, height * level);
      if (textVisible) {
        const plain = ctx.getImageData(0, 0, width, height);
        ctx.save();
        ctx.setTransform(level, 0, 0, level, 96, level === 1 ? 0 : -38);
        ctx.textRendering = "geometricPrecision";
        paintTextRows(ctx, buildSvgLines(text.props.richText, 150), -65, 15);
        ctx.restore();
        const painted = ctx.getImageData(0, 0, width, height);
        if (plain.data.every((v, i) => v === painted.data[i])) throw Error("Invisible text");
      }
      if (host.hasAttribute("data-weft-exact-notes") !== textVisible) throw Error("Missing PDF text ownership");
      const original = ctx.getImageData(0, 0, width, height);
      // The first two highlights and the red line disappear. Only the last
      // highlight should darken the white stroke and the original paper.
      const whiteInk = rasterizePaperProInk([{ line: white }], camera, original.data.slice());
      if (whiteInk.every((v, i) => v === original.data[i])) throw Error("Invisible white ink control");
      original.data.set(whiteInk);
      ctx.putImageData(original, 0, 0);
      ctx.globalCompositeOperation = "darken";
      ctx.fillStyle = "rgb(172,255,133)";
      ctx.fillRect(96 - 14 * level, (level === 1 ? 0 : -38) + 46 * level, 25 * level, 7 * level);
      const expected = ctx.getImageData(0, 0, width, height).data;
      if (expected.every((v, i) => v === whiteInk[i])) throw Error("Invisible highlight control");
      const actual = canvas.getContext("2d")!.getImageData(0, 0, width, height).data;
      const i = expected.findIndex((v, j) => v !== actual[j]);
      if (i >= 0) throw Error(JSON.stringify({ level, i, expected: expected[i], actual: actual[i] }));
      if (!paperProHighlights(editor).get() || !paperProPaint(editor).get()) throw Error("Duplicate PDF paint");
      previous = canvas;
      return;
    }
    throw Error("No PDF surface");
  }
  try {
    if (!await controller.start(editor)) throw Error("PDF editor failed to start");
    controller.initialCameraReady.set(true);
    const scene = controller.paperProInkScene(false, true);
    if (scene?.strokes.length !== 3 || scene.highlights?.map(h => h.before).join() !== "1,2,3")
      throw Error("Lost PDF paint order");
    await compare("#a0435e", 1);
    await compare("#86cc43", 1);
    await compare("#86cc43", 2);
    await compare("#86cc43", 1);
    store.mergeRemoteChanges(() => { editor.createShape(text).sendToBack([text.id]); });
    await compare("#86cc43", 2);
    if (!editor.getShape(text.id)) throw Error("Missing SDK text");
    editor.setEditingShape(text.id);
    if (paperProPaint(editor).get() || host.hasAttribute("data-weft-exact-notes")) throw Error("Covered active editor");
    editor.setEditingShape(null);
    store.mergeRemoteChanges(() => { editor.deleteShape(text.id); });
    await compare("#a0435e", 1);
    store.mergeRemoteChanges(() => {
      const id = createShapeId("overlay");
      editor.createShape({ id, type: "geo" }).sendToBack([id]);
    });
    controller.onPaperProInkImported!();
    if (paperProPaint(editor).get() || paperProHighlights(editor).get()) throw Error("Stale PDF paint");
    const saved = doc.serialize();
    const after = journal.doc.serialize();
    if (commits || saved.length !== after.length || saved.some((v, i) => v !== after[i]))
      throw Error("Reading a PDF changed its journal");
  } finally {
    root.unmount();
    controller.dispose();
    editor.dispose();
    host.remove();
  }
}

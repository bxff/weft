// Same SDK, records, camera and viewport; only DrawShapeUtil differs.
import { installVisibleInkProbe } from "./visible-ink";
installVisibleInkProbe();
import React from "react";
import { createRoot } from "react-dom/client";
import { getAssetUrls } from "@tldraw/assets/selfHosted";
import {
  Tldraw,
  createShapeId,
  getIndices,
  setUserPreferences,
  type Editor,
  type TLShapePartial,
  type TLDrawShape,
} from "tldraw";
import "tldraw/tldraw.css";
import { RmDrawShapeUtil } from "../src/lib/tldraw/RmDrawShapeUtil";
import { lineToDrawShape } from "../../../packages/rm-ink/src/render-tldraw";
import {
  Pen,
  PenColor,
  END_MARKER,
} from "../../../packages/rm-format/src/index";

setUserPreferences({
  id: "ink-benchmark",
  name: "Local",
  color: "#008080",
  locale: "en",
  colorScheme: "light",
});
const frame = () =>
  new Promise<number>((resolve) => requestAnimationFrame(resolve));
const paint = async () => {
  await frame();
  await document.fonts.ready;
  await frame();
  await frame();
};
export type Renderer = "stock" | "weft";
export type Scene = "plain" | "native";
// SDK fractional indices use random jitter; fix only fixture construction.
function makeRecords(count: number) {
  const dense = count >= 10000;
  const tools = [
    Pen.FINELINER_2,
    Pen.MECHANICAL_PENCIL_2,
    Pen.BALLPOINT_2,
    Pen.HIGHLIGHTER_2,
    ...(dense ? [Pen.PENCIL_2, Pen.SHADER] : []),
  ];
  const random = Math.random;
  let seed = 539211;
  Math.random = () =>
    (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
  try {
    return getIndices(count - 1).map((index, i) => ({
      ...lineToDrawShape(createShapeId(`ink${i}`), {
        kind: "line",
        tool: tools[i % tools.length]!,
        color: i % tools.length === 3 ? PenColor.YELLOW : PenColor.BLACK,
        thicknessScale: 2,
        startingLength: 0,
        timestamp: END_MARKER,
        moveId: null,
        points: Array.from({ length: 80 }, (_, n) => ({
          x: (i % 40) * (dense ? 38 : 70) + n * 0.7,
          y: Math.floor(i / 40) * (dense ? 27 : 35) + Math.sin(n / 8) * 8,
          width: 16,
          pressure: 30 + n * 2.5,
          speed: 4,
          direction: 0,
        })),
      }),
      index,
    })) as TLShapePartial<TLDrawShape>[];
  } finally {
    Math.random = random;
  }
}

const standardRecords = makeRecords(1000);
let captureEditor: Editor | undefined;
async function open(renderer: Renderer, scene: Scene, count: number) {
  const root = createRoot(document.querySelector("#app")!);
  const begin = performance.now();
  const records = count === 1000 ? standardRecords : makeRecords(count);
  const projected = performance.now();
  const editor = await new Promise<Editor>((resolve) =>
    root.render(
      <Tldraw
        assetUrls={getAssetUrls({ baseUrl: "/sdk" })}
        shapeUtils={renderer === "weft" ? [RmDrawShapeUtil] : []}
        options={{ maxShapesPerPage: 32_768 }}
        onMount={resolve}
      />,
    ),
  );
  const mounted = performance.now();
  editor.createShapes(
    records.map((record) =>
      scene === "native" ? record : { ...record, meta: {} },
    ),
  );
  editor.setCamera({ x: 40, y: 40, z: 1 }, { immediate: true });
  const inserted = performance.now();
  return {
    root,
    editor,
    begin,
    inserted,
    projectionMs: projected - begin,
    mountMs: mounted - projected,
    insertMs: inserted - mounted,
  };
}

async function run(
  renderer: Renderer,
  scene: Scene,
  count = 1000,
  capture = false,
) {
  const { root, editor, begin, inserted, ...phases } = await open(
    renderer,
    scene,
    count,
  );
  await paint();
  if (!window.benchHasVisibleInk()) throw Error("No visible viewport ink");
  const visible = performance.now();
  const openMs = visible - begin;
  const paintMs = visible - inserted;
  const serialized = JSON.stringify([
    editor.getCamera(),
    editor.getCurrentPageShapes().map(({ id, props, meta, x, y, index }) => ({
      id,
      props,
      meta,
      x,
      y,
      index,
    })),
  ]);
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(serialized),
  );
  const fingerprint = Array.from(new Uint8Array(hash), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  const counts = {
    shapes: editor.getCurrentPageShapeIds().size,
    rendered: document.querySelectorAll(".tl-shape").length,
    paths: document.querySelectorAll(
      ".tl-shape path,.tl-shape polyline,.tl-shape circle",
    ).length,
  };
  if (!counts.rendered || !counts.paths) throw Error("No rendered ink");
  if (capture) {
    captureEditor = editor;
    return { openMs, ...phases, paintMs, ...counts, fingerprint };
  }
  const frames: number[] = [];
  let last = await frame();
  for (let i = 0; i < 48; i++) {
    editor.setCamera(
      {
        x: 40 + 120 * Math.sin((i * Math.PI) / 24),
        y: 40 - (count >= 10000 ? 960 * (1 - Math.cos((i * Math.PI) / 24)) : 0),
        z: 1,
      },
      { immediate: true },
    );
    const now = await frame();
    frames.push(now - last);
    last = now;
  }
  const moveStart = performance.now();
  editor.updateShapes(
    editor
      .getCurrentPageShapes()
      .map((s) => ({ id: s.id, type: s.type, x: s.x + 3 })),
  );
  await paint();
  const moveMs = performance.now() - moveStart;
  frames.sort((a, b) => a - b);
  root.unmount();
  return {
    openMs,
    ...phases,
    paintMs,
    moveMs,
    panP95Ms: frames[Math.ceil(frames.length * 0.95) - 1]!,
    panSlowFrames: frames.filter((ms) => ms > 25).length,
    ...counts,
    fingerprint,
  };
}
async function jump(y: number) {
  if (!captureEditor) throw Error("Mount a captured benchmark before a jump");
  captureEditor.setCamera({ x: 40, y, z: 1 }, { immediate: true });
  await paint();
  if (!window.benchHasVisibleInk())
    throw Error("No visible ink after a camera jump");
}

window.inkBench = { run, jump };
declare global {
  interface Window {
    inkBench: { run: typeof run; jump: typeof jump };
  }
}

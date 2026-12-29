import { choices, solidNib, tools } from "./scenes";

// Clamp positions after mutation or reduction. Count negative positions from the end.
export type Edit =
  | { op: "type"; at: number; text: string }
  | { op: "erase"; at: number; count: number }
  | { op: "format"; at: number; count: number; marks: number }
  | { op: "style"; at: number; style: number; size: number; indent: number | null }
  | { op: "column"; x: number; y: number; width: number }
  | { op: "fit"; at: number; delta: number }
  | { op: "anchor"; target: number | "start" | "end" | "missing"; type: 1 | 2; x: number }
  | { op: "transform"; angle: number; sx: number; sy: number }
  | { op: "move"; x: number; y: number; via?: "paste-ink" | "duplicate" | "copy-ink" | "restore-ink" };
export type TextScene = {
  tool: number;
  scale: number;
  ink?: { startingLength?: number; tipWidth?: number; speed?: number; pressure?: number };
  history: Edit[];
  range?: { code: 1 | 3; gap: number; missing?: "open-left" | "open-right" | "close-right" };
  peer?: { word: string; at: number; right: "next" | "end" | "absent" };
};

export function textExplorer(seed: number) {
  const { pick, int } = choices(seed);
  // Keep fresh text edits comparable when varying the anchored stroke.
  // A partial stroke can start mid-grain or taper all the way to zero.
  const pen = choices(seed ^ 0x51a47);
  const ink = () => pen.int(3) ? {} : { ink: {
    startingLength: pen.pick([0, Math.fround(pen.random() * 64)]),
    tipWidth: pen.pick([0, 0, 1, 40]),
    speed: pen.pick([0, 12, 20, 120, 201, 401]),
    pressure: pen.pick([0, 120, 178, 179, 255]),
  } };
  const brush = () => {
    const tool = pick(tools);
    const initial = ink().ink;
    const sample = { speed: 60, pressure: 120, ...initial };
    const solid = solidNib(tool, sample);
    return solid === sample && !initial ? { tool } : { tool, ink: solid };
  };
  const token = () => pick([
    "A", "We", "office", "AV", "water", "window", "1.", "notebook", "ooo", "Type", "W".repeat(9),
    " ", "  ", "-", "a-b", "!", "é", "e\u0301", "🐈", "👩‍💻", "日", "\n", "\n\n",
    "\t", "\t\t", "a\u00a0b", "は\u3099", "office\u00adline", "\u00ad", "a\u200bb", "العربية",
    "fi", "ﬂ", "ffh", "ffl", "f\u00adi", "ﬀ", "f i", "Vfly", "éA", "A\u0301", "אבג 12", "กิ", "π",
  ]);
  const at = () => pick([0, 1, -1, -2, int(22)]);
  const type = (): Edit => ({
    op: "type", at: at(),
    text: Array.from({ length: 1 + int(5) }, token).join(pick(["", "", " ", "\n"])),
  });
  const style = (): Edit => ({
    op: "style", at: at(), style: pick([0, 1, 1, 2, int(12), int(12), int(12)]),
    indent: pick([null, null, 0, 1, 2, 3]), size: pick([0, 0, 0, 1, 2, 3]),
  });
  const column = (): Edit => int(2)
    ? { op: "fit", at: at(), delta: pick([0, 0, 0, -1 / 64, 1 / 64]) }
    : { op: "column", x: pick([-468, -345.5, -int(512), -int(4000) / 13]), y: pick([0, 234, 240.25, int(2600)]),
        width: pick([936, 710, 155, 64, 24 + int(540)]) };
  const anchor = (): Edit => ({
    op: "anchor", target: pick(["start", "end", "end", "missing", at(), at(), at()] as const),
    type: pick([1, 2, 2]), x: pick([-464, -468, 0, int(900) - 460 + 0.25]),
  });
  const edit = (): Edit => {
    switch (int(11)) {
      case 0: return { op: "erase", at: at(), count: pick([1, 2, 32]) };
      case 1: return { op: "format", at: at(), count: 1 + int(12), marks: int(4) };
      case 2: return {
        op: "move", x: pick([0, -464, 1 / 3, int(96) + 0.5]), y: int(250) - 125,
        via: pick([undefined, undefined, undefined, "paste-ink", "duplicate", "copy-ink", "restore-ink"] as const),
      };
      case 3: return style();
      case 4: return anchor();
      case 5: case 6: return column();
      case 7: return {
        op: "transform", angle: pick([0, Math.PI / 2, Math.PI / 6, int(360) * Math.PI / 180]),
        sx: pick([-1, 0.8, 1, 1.25]), sy: pick([-1, 0.75, 1, 1.25]),
      };
      default: return type();
    }
  };

  return (corpus: readonly TextScene[]): TextScene => {
    if (!corpus.length || int(3) === 0) {
      // Fill a column, then keep typing the same run across several wraps.
      if (int(6) === 0) {
        const run = token().repeat(1 + int(7));
        return {
          ...brush(), scale: pick([1, 1.375, 45 / 52]),
          history: [
            { op: "type", at: 0, text: run }, style(), { op: "fit", at: 0, delta: 0 },
            { op: "type", at: -1, text: run.repeat(2 + int(4)) }, anchor(), edit(),
          ],
        };
      }
      if (!int(8)) {
        const word = pick(["AB", "ABC", "letter", "pencil", "window"]);
        return {
          ...brush(), scale: pick([1, 1.375, 2]),
          peer: { word, at: 1 + int(word.length - 1), right: pick(["next", "end", "absent"]) },
          history: [anchor(), { op: "erase", at: at(), count: 1 + int(3) }, type(), style(), column(), edit()],
        };
      }
      return {
        ...brush(), scale: pick([1, 1, 0.75, 1.375, 2, 45 / 52]),
        history: [type(), anchor(), style(), column(), ...Array.from({ length: 2 + int(7) }, edit)],
        // Only earlier origins are editable. Future links are read-only codec controls.
        ...(int(6) === 0 && { range: {
          code: pick([1, 3] as const), gap: pick([1, 2, 299, 1 + int(298)]),
          ...(int(4) && { missing: pick(["open-left", "open-right", "close-right"] as const) }),
        } }),
      };
    }
    const parent = pick(corpus);
    const history = parent.history.slice();
    const i = int(history.length);
    switch (int(5)) {
      case 0: history[i] = edit(); break;
      case 1: history.splice(i, 1); break;
      case 2: history.splice(int(history.length + 1), 0, history[i]!); break;
      case 3: history.splice(int(history.length + 1), 0, history.splice(i, 1)[0]!); break;
      default: history.push(edit());
    }
    if (!history.length) history.push(type());
    return { ...parent, history: history.slice(-32) };
  };
}

export function validateTextScene(scene: TextScene) {
  const uint = (x: number, max: number) => Number.isInteger(x) && x >= 0 && x <= max;
  function valid(e: Edit) {
    if (!e || typeof e !== "object") return false;
    if (e.op !== "column" && e.op !== "move" && e.op !== "transform" && e.op !== "anchor" &&
        !Number.isSafeInteger(e.at)) return false;
    const pos = (n: number) => Number.isFinite(n) && Math.abs(n) < 1e5;
    switch (e.op) {
      case "type": return typeof e.text === "string" && !!e.text && e.text.length <= 512 && !/[\ud800-\udfff]/u.test(e.text);
      case "erase": return uint(e.count, 32768) && e.count > 0;
      case "format": return uint(e.count, 32768) && e.count > 0 && uint(e.marks, 3);
      case "style": return uint(e.style, 11) && uint(e.size, 3) && (e.indent === null || uint(e.indent, 32));
      case "column": return pos(e.x) && pos(e.y) && e.width > 0 && pos(e.width);
      case "fit": return pos(e.delta);
      case "anchor": return (Number.isSafeInteger(e.target) || e.target === "start" || e.target === "end" || e.target === "missing") &&
        (e.type === 1 || e.type === 2) && pos(e.x);
      case "move": return pos(e.x) && pos(e.y) &&
        (e.via === undefined || ["paste-ink", "duplicate", "copy-ink", "restore-ink"].includes(e.via));
      case "transform": return pos(e.angle) && [e.sx, e.sy].every(s => Math.abs(s) >= 0.5 && Math.abs(s) <= 1.25 && Number.isFinite(s));
      default: return false;
    }
  }
  if (!scene || !tools.includes(scene.tool) || !Number.isFinite(scene.scale) || !(scene.scale > 0 && scene.scale <= 5) ||
    (scene.ink !== undefined && (!scene.ink || typeof scene.ink !== "object" || Array.isArray(scene.ink) ||
      (scene.ink.startingLength !== undefined && (!Number.isFinite(scene.ink.startingLength) ||
        scene.ink.startingLength < 0 || scene.ink.startingLength > 1e5)) ||
      (scene.ink.tipWidth !== undefined && !uint(scene.ink.tipWidth, 65535)) ||
      (scene.ink.speed !== undefined && !uint(scene.ink.speed, 65535)) ||
      (scene.ink.pressure !== undefined && !uint(scene.ink.pressure, 255)))) ||
    (scene.peer !== undefined && (!scene.peer || scene.range !== undefined || typeof scene.peer.word !== "string" ||
      !/^[a-zA-Z]{2,32}$/.test(scene.peer.word) || !uint(scene.peer.at, scene.peer.word.length - 1) || !scene.peer.at ||
      !["next", "end", "absent"].includes(scene.peer.right))) ||
    (scene.range !== undefined && (!scene.range || ![1, 3].includes(scene.range.code) ||
      ![undefined, "open-left", "open-right", "close-right"].includes(scene.range.missing) ||
      !uint(scene.range.gap, 299) || scene.range.gap < 1)) ||
    !Array.isArray(scene.history) || !scene.history.length || scene.history.length > 64 || !scene.history.every(valid))
    throw Error("Expected a valid text and ink history");
}

export function reduceText(scene: TextScene, fails: (candidate: TextScene) => boolean) {
  // Delete entire operations first. Keep supplementary characters intact.
  for (;;) {
    const before = scene;
    if (scene.ink) {
      const { ink, ...plain } = scene;
      if (fails(plain)) scene = plain;
      else for (const key of Object.keys(ink)) {
        const reduced = { ...scene.ink };
        delete reduced[key as keyof typeof ink];
        const next = { ...scene, ink: reduced };
        if (fails(next)) scene = next;
      }
    }
    if (scene.range) {
      const { range, ...plain } = scene;
      if (fails(plain)) scene = plain;
    }
    if (scene.peer) {
      const { peer, ...plain } = scene;
      if (fails(plain)) scene = plain;
    }
    for (let i = scene.history.length - 1; i >= 0; i--) {
      const history = scene.history.filter((_, j) => j !== i);
      if (history.length && fails({ ...scene, history })) scene = { ...scene, history };
    }
    for (let i = 0; i < scene.history.length; i++) {
      const e = scene.history[i]!;
      if (e.op !== "type") continue;
      let chars = Array.from(e.text);
      for (let j = chars.length - 1; j >= 0 && chars.length > 1; j--) {
        const next = chars.filter((_, k) => k !== j);
        const history = scene.history.slice();
        history[i] = { ...e, text: next.join("") };
        if (fails({ ...scene, history })) {
          scene = { ...scene, history };
          chars = next;
        }
      }
    }
    if (scene === before) return scene;
  }
}

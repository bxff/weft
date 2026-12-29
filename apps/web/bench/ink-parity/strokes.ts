import { crdtIdKey, type RmDocument } from "@weft/rm-format";
import { walkPagePaint, placeNativeLine, readViewerInkArgb, type NativeStroke } from "@weft/rm-ink/paper-pro";
import { computeAnchorOffsets } from "../../src/lib/tldraw/text-anchor-layout";

// Resolve the same group placement, grain origin and explicit colours as the editor.
export function strokesFor(doc: RmDocument) {
  const offsets = computeAnchorOffsets(doc);
  const colours = new Map<string, number | undefined>();
  for (const b of doc.blocks) {
    if (b.type === "sceneLineItem" && b.extraValueData.length) {
      colours.set(crdtIdKey(b.itemId), readViewerInkArgb(b.extraValueData));
    }
  }
  const strokes: NativeStroke[] = [];
  walkPagePaint(doc.tree("display").root, (group, id, item, snapshot) => {
    if (item.kind !== "line") return;
    const offset = offsets.get(crdtIdKey(group.nodeId));
    const line = offset ? placeNativeLine(item, offset.dx, offset.dy) : item;
    strokes.push({ line, argb: colours.get(crdtIdKey(id)), ...snapshot });
    return line;
  }, undefined, group => offsets.get(crdtIdKey(group.nodeId)));
  return strokes;
}

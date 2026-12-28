import { crdtIdKey, type RmDocument, type Group } from "@weft/rm-format";
import { placeNativeLine, readViewerInkArgb, type NativeStroke } from "@weft/rm-ink/paper-pro";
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
  function visit(group: Group) {
    if (group.visible?.value === false) return;
    const offset = offsets.get(crdtIdKey(group.nodeId));
    for (const [id, item] of group.children.entries()) {
      if (item.kind === "group") visit(item);
      if (item.kind !== "line") continue;
      const line = offset ? placeNativeLine(item, offset.dx, offset.dy) : item;
      strokes.push({ line, argb: colours.get(crdtIdKey(id)) });
    }
  }
  visit(doc.tree("display").root);
  return strokes;
}

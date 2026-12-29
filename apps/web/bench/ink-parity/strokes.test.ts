import { expect, test } from "bun:test";
import { END_MARKER, Pen, PenColor, RmDocument, type Line } from "@weft/rm-format";
import { rasterizePaperProInk } from "@weft/rm-ink/paper-pro";
import { addInkGroup } from "../../../../fixtures/text-group";
import { strokesFor } from "./strokes";

// Paper Pro 3.29, portrait tile at (0,0). The child replaces the saved
// background for a later parent eraser only if the group enters this tile.
test("nested erasing groups use the union of their bounds before stroke culling", () => {
  const authorUuid = "88d9ec19-979a-4d44-8056-bfd889d42f93";
  const point = (x: number, y: number, width: number) => ({ x, y, width, speed: 0, pressure: 128, direction: 0 });
  const blue: Line = {
    kind: "line", tool: Pen.FINELINER_2, color: PenColor.BLUE, thicknessScale: 2, startingLength: 0,
    timestamp: END_MARKER, moveId: null, points: [point(10, 50, 40), point(70, 50, 40)],
  };
  const erase = (x: number) => ({ ...blue, tool: Pen.ERASER, color: PenColor.BLACK,
    points: [point(x, 50, 20), point(x, 60, 20)] });
  function center(x: number, eraser: number, hidden = false) {
    const doc = RmDocument.empty(authorUuid);
    doc.appendLine(blue, { authorUuid });
    const parentId = addInkGroup(doc, authorUuid).nodeId;
    doc.appendLine({ ...blue, color: PenColor.RED, points: [point(x, 50, 40), point(x + 40, 50, 40)] },
      { authorUuid, parentId });
    doc.appendLine(erase(eraser), { authorUuid, parentId });
    doc.appendLine(erase(30), { authorUuid });
    if (hidden) doc.setLayerVisible(parentId, false, { authorUuid });
    const strokes = strokesFor(RmDocument.parse(doc.serialize()));
    const camera = { x: 0, y: 0, width: 810, height: 1080, scale: 1 };
    const pixels = rasterizePaperProInk(strokes, camera);
    const i = 4 * (50 * camera.width + 30);
    return [...pixels.slice(i, i + 4)];
  }
  expect(center(855, 831)).toEqual([255, 255, 255, 255]); // left bound exactly 810
  expect(center(855, 830)).toEqual([0, 0, 255, 255]); // left bound 809
  expect(center(-100, 920)).toEqual([0, 0, 255, 255]); // both marks outside
  expect(center(-100, 920, true)).toEqual([255, 255, 255, 255]);
});

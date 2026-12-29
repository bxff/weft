import { PaperProPen, Pen, type Line } from "@weft/rm-format";
import { multiplyAdd } from "./pencil-fill";

const portrait = { width: 810, height: 1080 } as const;
const landscape = { width: 1080, height: 810 } as const;

// A crop of a landscape frame can be taller than it is wide. Keep the
// original tile lattice when clipping, panning or replaying a dirty strip.
export function paperProTileSize(camera: { landscape?: boolean | undefined }) {
  return camera.landscape ? landscape : portrait;
}

// The tablet selects tiles using the pen setting before it reads the
// recorded sample widths. A wide nib alone cannot enter the next tile.
const widths: Partial<Record<Pen, number>> = {
  [Pen.PAINTBRUSH_1]: 50,
  [Pen.PENCIL_1]: 50,
  [Pen.BALLPOINT_1]: 2,
  [Pen.MARKER_1]: 20,
  [Pen.MECHANICAL_PENCIL_1]: 3,
  [PaperProPen.PENCIL_2]: 18,
  [PaperProPen.MECHANICAL_PENCIL_2]: 4,
  [PaperProPen.BALLPOINT_2]: 2,
  [Pen.MARKER_2]: 20,
  [Pen.SOLID_PEN]: 2,
  [Pen.RESERVED_PEN]: 2,
  [Pen.HIGHLIGHTER_1]: 30,
  [Pen.HIGHLIGHTER_2]: 30,
  [Pen.PAINTBRUSH_2]: 15,
  [Pen.CALLIGRAPHY]: 6,
  [Pen.SHADER]: 10,
};

function pointBounds(line: Line) {
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (const { x, y } of line.points) {
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x);
    bottom = Math.max(bottom, y);
  }
  return { left, top, right, bottom };
}

/** Page-space bounds for tile selection. Packers can supply the centreline extent. */
export function paperProTileBounds(line: Line, extent = pointBounds(line)) {
  const { left, top, right, bottom } = extent;
  const margin = multiplyAdd(Math.fround(line.thicknessScale), widths[line.tool] ?? 3, 2) * 0.5;
  return {
    left: left - margin,
    top: top - margin,
    right: left + Math.fround(right - left) + margin,
    bottom: top + Math.fround(bottom - top) + margin,
  };
}

export function nominalStrokeBounds(
  line: Line,
  camera: { scale: number; x: number; y: number },
) {
  const box = paperProTileBounds(line);
  // A worker strip changes the integer origin. Adding it before rounding
  // can hide a fraction at a tile edge and drop an entire span of ink.
  const x = Math.round(camera.x), y = Math.round(camera.y);
  const dx = camera.x - x, dy = camera.y - y;
  return {
    left: Math.floor(box.left * camera.scale + dx) + x,
    top: Math.floor(box.top * camera.scale + dy) + y,
    right: Math.ceil(box.right * camera.scale + dx) + x,
    bottom: Math.ceil(box.bottom * camera.scale + dy) + y,
  };
}

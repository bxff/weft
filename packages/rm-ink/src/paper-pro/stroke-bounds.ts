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
  // Zoom and Selection share a dashed nib, but Zoom enters more tiles.
  [Pen.ZOOM]: 10,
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
  // Eraser applies the thickness setting twice. Radius for paint still follows each sample.
  const nominal = line.tool === Pen.ERASER || line.tool === Pen.MASKED_ERASER
    ? Math.fround(10 * line.thicknessScale)
    : widths[line.tool] ?? 3;
  const margin = multiplyAdd(Math.fround(line.thicknessScale), nominal, 2) * 0.5;
  return {
    left: left - margin,
    top: top - margin,
    right: left + Math.fround(right - left) + margin,
    bottom: top + Math.fround(bottom - top) + margin,
  };
}

// Qt maps the origin of a QRectF with one fused double multiply-add,
// then adds its scaled size. Recover the product and sum residuals before
// rounding, since even a fraction of one ulp can bring in a whole tile.
function mapOrigin(value: number, scale: number, offset: number) {
  const product = value * scale;
  if (offset === 0 || scale === 1) return product + offset;
  const a = value * 134217729, b = scale * 134217729; // Dekker split at 2^27 + 1
  const ah = a - (a - value), bh = b - (b - scale);
  const al = value - ah, bl = scale - bh;
  const productError = ((ah * bh - product) + ah * bl + al * bh) + al * bl;
  const sum = product + offset, d = sum - product;
  const sumError = product - (sum - d) + (offset - d);
  return sum + (sumError + productError);
}

type TileCamera = { scale: number; x: number; y: number; landscape?: boolean | undefined };
type TileGrid = { x: number; y: number; width: number; height: number };

// Only an edge next to a tile seam can change the selected tiles. Test
// the start in the previous tile and the end in the next tile. Keep the
// viewport translation out of both tests so nested crops agree.
function alignedEdge(start: number, end: number, scale: number, phase: number, size: number, far: boolean) {
  const value = (far ? end : start) * scale + phase;
  const seam = Math.round(value / size) * size;
  if (Math.abs(value - seam) >= 1) return far ? Math.ceil(value) : Math.floor(value);
  return far
    ? seam + Math.ceil(mapOrigin(start, scale, phase - seam) + (end - start) * scale)
    : seam - size + Math.floor(mapOrigin(start, scale, phase - (seam - size)));
}

export function projectTileBounds(
  box: ReturnType<typeof paperProTileBounds>,
  camera: TileCamera,
  grid?: TileGrid,
) {
  const { width, height } = grid ?? paperProTileSize(camera);
  const x = grid?.x ?? Math.round(camera.x), y = grid?.y ?? Math.round(camera.y);
  const dx = camera.x - x, dy = camera.y - y, scale = camera.scale;
  return {
    left: alignedEdge(box.left, box.right, scale, dx, width, false) + x,
    top: alignedEdge(box.top, box.bottom, scale, dy, height, false) + y,
    right: alignedEdge(box.left, box.right, scale, dx, width, true) + x,
    bottom: alignedEdge(box.top, box.bottom, scale, dy, height, true) + y,
  };
}

export function nominalStrokeBounds(line: Line, camera: TileCamera, grid?: TileGrid) {
  return projectTileBounds(paperProTileBounds(line), camera, grid);
}

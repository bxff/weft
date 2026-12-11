import type { Line } from "@weft/rm-format";
import { multiplyAdd } from "./pencil-fill";

/** Bounds used by the scene to decide which tiles receive the stroke mesh. */
export function nominalStrokeBounds(
  line: Line,
  camera: { scale: number; x: number; y: number },
  toolWidth: number,
) {
  const margin =
    multiplyAdd(Math.fround(line.thicknessScale), toolWidth, 2) * 0.5;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const point of line.points) {
    minX = Math.min(minX, point.x);
    minY = Math.min(minY, point.y);
    maxX = Math.max(maxX, point.x);
    maxY = Math.max(maxY, point.y);
  }
  const left = Math.floor((minX - margin) * camera.scale + camera.x);
  const top = Math.floor((minY - margin) * camera.scale + camera.y);
  const right = Math.ceil(
    (minX + Math.fround(maxX - minX) + margin) * camera.scale + camera.x,
  );
  const bottom = Math.ceil(
    (minY + Math.fround(maxY - minY) + margin) * camera.scale + camera.y,
  );
  return { left, top, right, bottom };
}

import type { Line } from "@weft/rm-format";
import { solidStrokeSpans } from "./fineliner-stroke";
import { multiplyAdd, pencilValueNoise } from "./pencil-fill";
import type { PencilCamera } from "./pencil-stroke";

const f32 = Math.fround;
const feather = 0.75;

function smoothstep(t: number) {
  return f32(f32(t * t) * multiplyAdd(-2, t, 3));
}

export function mechanicalPencilStrokeSpans(
  line: Line,
  camera: PencilCamera,
  table: Uint8Array,
) {
  const scale = f32(camera.scale);
  const reciprocal = f32(1 / scale);
  const lengthFrequency = f32(0.01 / scale);
  return solidStrokeSpans(
    line,
    camera,
    2,
    (point) => {
      const pressure = f32(point.pressure / 255);
      const force =
        pressure <= f32(0.7)
          ? multiplyAdd(smoothstep(f32(pressure / f32(0.7))), 0.5, 0.5)
          : 1;
      const speed = f32(point.speed * 0.25);
      const brightness =
        speed < 5
          ? 255
          : speed > 30
            ? 205
            : multiplyAdd(-50, smoothstep(f32(f32(speed - 5) / 25)), 255);
      const center = f32(Math.trunc(f32(force * brightness)) / 255);
      const low = f32(center - f32(0.1));
      const high = f32(center + f32(0.1));
      const radius = f32(
        multiplyAdd(f32(point.width * 0.25), scale, feather) * 0.5,
      );
      const clear = f32(radius - feather);
      return (u, distance) => {
        const dist = Math.abs(distance);
        if (dist > radius) return 0;
        const noise = f32(
          pencilValueNoise(table, u, f32(distance * reciprocal)) / 255,
        );
        if (noise > high) return 0;
        const grain =
          noise < low ? 1 : f32(1 - f32(f32(noise - low) / f32(high - low)));
        const coverage =
          dist < clear
            ? grain
            : f32(
                grain * f32(1 - f32(f32(dist - clear) / f32(radius - clear))),
              );
        return Math.trunc(f32(coverage * 255));
      };
    },
    lengthFrequency,
  );
}

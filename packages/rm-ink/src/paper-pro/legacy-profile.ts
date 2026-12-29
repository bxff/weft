import type { LegacyProfile } from "./legacy-stroke";

// A local build can supply an authenticated, immutable mask set per worker.
// Public builds can draw the solid segments without any device resources.
export const legacyProfile: LegacyProfile | undefined = undefined;
export const paintbrushMasks: Uint8Array | undefined = undefined;

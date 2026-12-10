/** Experimental paired-device protocol. The companion authenticates with
 * its normal account-scoped device token. Its source journal must identify
 * an editor-attributed save of the exact current native bytes. If a native
 * save was missed, overwritten or merely received from stock, submit it as
 * unbased recovery instead. A relay grant checks sequencing and freshness
 * of the companion's assertion, while the marker checks ink ancestry only.
 * Neither is a proof of the current tablet disk or whole-page ancestry. */
export type NativeInkEnrollment = {
  requestId: string;
  journalAnchor: string;
  baseRevision: string;
  baseSha256: string;
  authority: string;
  continuation?: { enrollmentId: string; captureId: string; captureSha256: string };
  observed?: true;
};

export type NativeInkWitness = {
  enrollmentId: string;
  journalAnchor: string;
  captureId: string;
  captureSha256: string;
  generation: number;
  authority: string;
  witness: "editor-current-v1";
  ancestry?: string;
};

export type NativeInkReceipt = {
  status: "merged";
  captureId: string;
  sha256: string;
  revision: string;
  nativeSha256: string;
};

export type NativeInkPublication = { geometry: string | null; erased: boolean };

export type NativeInkUndo = { id: string; geometry: string };

type NativeInkGrant = Omit<NativeInkWitness, "ancestry"> & {
  grantId: string; expiresAt: number; ancestryHash?: string;
};

export type NativeInkOriginState = {
  enrollment: NativeInkEnrollment;
  marker?: { author: string; clock: number };
  markedSha256: string;
  generation: number;
  lastCaptureId?: string;
  pending?: NativeInkGrant;
  orderedAncestry?: true;
  undo?: NativeInkUndo;
};

export const NATIVE_INK_GRANT_MS = 15_000;

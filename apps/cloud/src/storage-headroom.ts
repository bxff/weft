import { statfsSync } from "node:fs";

const HOSTED_STORAGE_RESERVE = 256n * 1024n * 1024n;

export function hasStorageHeadroom(path: string, incoming: number | bigint = 0): boolean {
  try {
    const { bsize, bavail } = statfsSync(path, { bigint: true });
    const needed = BigInt(incoming);
    return bsize > 0n && bsize * bavail >= HOSTED_STORAGE_RESERVE + (needed > 0n ? needed : 0n);
  } catch {
    // An unmeasurable filesystem cannot safely admit a growing write.
    return false;
  }
}

export function isStorageCapacityError(error: unknown) {
  return error instanceof Error && ("errno" in error && error.errno === "53100" ||
    "code" in error && (error.code === "ENOSPC" || error.code === "EDQUOT" || error.code === "53100"));
}

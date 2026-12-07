import { statfsSync } from "node:fs";

export const HOSTED_STORAGE_RESERVE = 256 * 1024 * 1024;

export class StorageHeadroomError extends Error {
  readonly code = "ENOSPC";

  constructor(path: string) {
    super(`Not enough free space on the filesystem at ${path}`);
  }
}

export function hasStorageHeadroom(path: string, reserve: number, incoming: number | bigint = 0): boolean {
  if (!reserve) return true;
  try {
    const { bsize, bavail } = statfsSync(path, { bigint: true });
    const needed = BigInt(incoming);
    return bsize > 0n && bsize * bavail >= BigInt(reserve) + (needed > 0n ? needed : 0n);
  } catch {
    // An unmeasurable filesystem cannot safely admit a growing write.
    return false;
  }
}

export function requireStorageHeadroom(path: string, reserve: number, incoming: number | bigint = 0): void {
  if (!hasStorageHeadroom(path, reserve, incoming)) throw new StorageHeadroomError(path);
}

export function isStorageCapacityError(error: unknown): error is Error & { code: "ENOSPC" | "EDQUOT" | "SQLITE_FULL" } {
  return error instanceof Error && "code" in error &&
    (error.code === "ENOSPC" || error.code === "EDQUOT" || error.code === "SQLITE_FULL");
}

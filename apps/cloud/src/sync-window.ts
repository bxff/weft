import { CloudStore, type StorageClass } from "./store";
import type { RetentionSyncProof } from "./retention-proof";

function readSyncWindowConfig(env: NodeJS.ProcessEnv) {
  const accounts = new Set((env.WEFT_FREE_SYNC_WINDOW_ACCOUNTS ?? "").split(",").map(s => s.trim()).filter(Boolean));
  const paths: unknown = JSON.parse(env.WEFT_RETENTION_RESTORES ?? "[]");
  if (!Array.isArray(paths) || paths.length > 16 || !paths.every(p => typeof p === "string" && p.startsWith("/"))) {
    throw new Error("WEFT_RETENTION_RESTORES must list absolute paths to independently restored databases");
  }
  if (accounts.has("*")) throw new Error("Free sync window enrollment requires explicit account IDs");
  const cap = Number(env.WEFT_FREE_SYNC_CAP_BYTES ?? 4 * 1024 ** 3);
  if (!Number.isSafeInteger(cap) || cap <= 0) throw new Error("WEFT_FREE_SYNC_CAP_BYTES must be a positive integer");
  return { accounts, paths: paths as string[], cap };
}

export function isRetentionReceipt(value: unknown): value is RetentionSyncProof {
  if (!value || typeof value !== "object") return false;
  const proof = value as Partial<RetentionSyncProof>;
  const hash = (s: unknown) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
  return proof.pendingEdits === false && (proof.openedAt === null ||
    (Number.isSafeInteger(proof.openedAt) && Number(proof.openedAt) >= 0)) &&
    (proof.sourceSha256 === null || hash(proof.sourceSha256)) &&
    Array.isArray(proof.pages) && proof.pages.length > 0 && proof.pages.every(p =>
      p && typeof p.id === "string" && p.id.length > 0 && p.id.length <= 128 &&
      (p.sha256 === null || hash(p.sha256)) && Array.isArray(p.assets) && p.assets.every(a =>
        a && typeof a.name === "string" && a.name.length <= 255 && hash(a.sha256)));
}

export class HostedSyncWindow {
  private readonly archives: CloudStore[] = [];
  private readonly freeAccounts: Set<string>;
  readonly capBytes: number;

  constructor(private readonly store: CloudStore, env: NodeJS.ProcessEnv) {
    const { accounts, paths, cap } = readSyncWindowConfig(env);
    this.freeAccounts = accounts;
    this.capBytes = cap;
    if (env.WEFT_RETENTION_CAPSULE_DIR) {
      try { store.setRetentionArchiveDirectory(env.WEFT_RETENTION_CAPSULE_DIR); }
      catch (error) { console.warn("weft-cloud: cold archive unavailable; new expirations suspended", error instanceof Error ? error.message : error); }
    }
    // The current release has no production billing resolver. An operator's
    // Free cohort must never override an active payment integration.
    if (env.WEFT_BILLING_PREVIEW === "1" || env.WEFT_CREEM_ENABLED === "1") this.freeAccounts.clear();
    if (this.freeAccounts.size) store.setRetentionCaps(this.freeAccounts, cap);
    for (const path of paths) {
      try { this.archives.push(new CloudStore(path, { readOnly: true })); }
      catch { console.warn("weft-cloud: retention restore unavailable; its documents will be kept"); }
    }
  }

  free(user: string) { return this.freeAccounts.has(user); }

  close() { for (const archive of this.archives) archive.close(); }

  sourceArchives(user: string) {
    return this.free(user) ? this.archives : undefined;
  }

  fetch(user: string, doc: string, limits: Record<StorageClass, number>) {
    return this.store.startRetentionFetch(user, doc, limits);
  }

  // Expire only on a fresh tablet attestation. A request from the tablet is
  // also the first chance to verify an old document after a long offline spell.
  expire(user: string, doc: string, now: number) {
    if (!this.free(user) || !this.store.retentionCanExpire(user, doc, now)) return false;
    for (const archive of this.archives) {
      if (this.store.expireRetentionDocument(user, doc, now, archive)) return true;
    }
    return false;
  }
}

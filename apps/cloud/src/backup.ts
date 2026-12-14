import { Database } from "bun:sqlite";
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  readFileSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { EncryptedRevisions, type Recovery } from "./encrypted-revisions";
import { requireStorageHeadroom } from "./storage-headroom";

// A restored database starts a new series. Its scheduled rotation must
// never consume the archives it may still need for recovery.
export const BACKUP_SERIES = "backup-series";

export function syncPath(path: string): void {
  const fd = openSync(path, "r");
  try { fsyncSync(fd); }
  finally { closeSync(fd); }
}

// Use the same verification for an offline restore and a replacement
// read-only copy. No access grants or accounts are imported by this check.
export function verifyRestoredHistory(db: Database, archive: string) {
  const check = db.query<{ quick_check: string }, []>("PRAGMA quick_check").all();
  if (check.length !== 1 || check[0]?.quick_check !== "ok") {
    throw new Error("Restored SQLite database did not pass quick_check");
  }
  const digest = EncryptedRevisions.backupDigest(db);
  const summary = join(archive, "encrypted.sha256");
  const stat = lstatSync(summary, { throwIfNoEntry: false });
  if (stat ? !stat.isFile() || stat.size !== 64 || readFileSync(summary, "utf8") !== digest.checksum : digest.required) {
    throw new Error("Encrypted history differs from the backup");
  }
}

// A backup cannot know which devices were revoked after it was taken.
// A restored service issues new grants after the owner signs in.
export function forgetRelayGrants(db: Database): void {
  db.exec("DELETE FROM device_tokens; DELETE FROM api_keys; DELETE FROM config WHERE key='jwt_secret';");
}

/** Write a compact SQLite snapshot, checking every packet before publication. */
export function publishBackup(db: Database, destDir: string, reserve = 0, source?: Recovery): string {
  destDir = resolve(destDir);
  const created = mkdirSync(destDir, { recursive: true });
  if (reserve) {
    const pages = db.query<{ page_count: number }, []>("PRAGMA page_count").get()!.page_count;
    const pageSize = db.query<{ page_size: number }, []>("PRAGMA page_size").get()!.page_size;
    requireStorageHeadroom(destDir, reserve, BigInt(pages) * BigInt(pageSize) + 64n);
  }
  const staging = mkdtempSync(join(destDir, ".incomplete-"));
  try {
    const dbPath = join(staging, "weft.db");
    db.run("VACUUM INTO ?", [dbPath]);
    const capture = new Database(dbPath, { readwrite: true, create: false });
    const files = join(staging, "files");
    try {
      const history = EncryptedRevisions.open(capture, true);
      capture.run("PRAGMA journal_mode=DELETE");
      forgetRelayGrants(capture);
      for (const row of history.markers()) {
        requireStorageHeadroom(staging, reserve, row.charge);
        capture.transaction(() => history.copy(source, row)).immediate();
      }
      // Only the private staging copy may omit damaged preview images.
      // Keep valid covers and verify every history packet as on restore.
      const damaged: [string, string | Uint8Array][] = [];
      const { checksum } = history.digest(undefined, damaged);
      if (damaged.length) {
        capture.transaction(() => {
          for (const key of damaged) capture.run("DELETE FROM encrypted_covers WHERE user_id=? AND library=?", key);
        }).immediate();
        console.warn(`weft-cloud: omitted ${damaged.length} damaged notebook cover(s) from backup`);
      }
      const path = join(staging, "encrypted.sha256");
      requireStorageHeadroom(staging, reserve, checksum.length);
      writeFileSync(path, checksum, { flag: "wx", mode: 0o600 });
      syncPath(path);
      // Preserve the archive layout used by existing restore tooling.
      mkdirSync(files);
    } finally {
      capture.close();
    }

    // VACUUM INTO does not guarantee the copied database is fsynced. Flush
    // every staged file and then its ancestors before exposing the archive.
    for (const path of [dbPath, files, staging]) syncPath(path);

    const prefix = new Date().toISOString().replace(/[:.]/g, "-") + "-";
    let nextSeq = 0;
    for (const name of readdirSync(destDir)) {
      if (!name.startsWith(prefix)) continue;
      const suffix = name.slice(prefix.length);
      if (/^\d{6}$/.test(suffix)) nextSeq = Math.max(nextSeq, Number(suffix) + 1);
    }
    for (let seq = nextSeq; seq < 1_000_000; seq++) {
      const dir = join(destDir, `${prefix}${String(seq).padStart(6, "0")}`);
      if (existsSync(dir)) continue;
      try {
        renameSync(staging, dir);
      } catch (error) {
        // Another publisher can claim the name after our check. A completed
        // archive is nonempty, so rename cannot replace it.
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "EEXIST" && code !== "ENOTEMPTY") throw error;
        continue;
      }
      try {
        // The caller can prune older archives only after the rename is
        // durable, including any ancestors mkdir just created.
        const ancestor = created ? dirname(created) : destDir;
        for (let path = destDir; ; path = dirname(path)) {
          syncPath(path);
          if (path === ancestor) break;
        }
      } catch (error) {
        renameSync(dir, staging); // do not leave an unconfirmed archive in rotation
        throw error;
      }
      return dir;
    }
    throw new Error("No free backup name for the current timestamp");
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

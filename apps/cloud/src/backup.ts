import { Database } from "bun:sqlite";
import {
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, win32 } from "node:path";
import { hasBlobStore } from "./account-purge-plan";
import { EncryptedRevisions } from "./encrypted-revisions";
import { requireStorageHeadroom } from "./storage-headroom";

function syncPath(path: string): void {
  const fd = openSync(path, "r");
  try { fsyncSync(fd); }
  finally { closeSync(fd); }
}

export function verifyAndSyncBlob(path: string, size: number, digest: string | null, buffer: Uint8Array): void {
  const fd = openSync(path, "r");
  try {
    const stat = fstatSync(fd);
    const invalid = () => new Error(`Backup blob differs from its saved revision: ${win32.basename(path)}`);
    if (!stat.isFile() || stat.size !== size) throw invalid();
    if (digest !== null) {
      const hash = new Bun.CryptoHasher("sha256");
      for (let count = readSync(fd, buffer); count > 0; count = readSync(fd, buffer)) {
        hash.update(buffer.subarray(0, count));
      }
      if (hash.digest("hex") !== digest) throw invalid();
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function* backupBlobReferences(db: Database) {
  if (!hasBlobStore(db)) return;
  const blobs = db.query<
    { folder: "" | "snapshots"; path: string; size: number; digest: string | null }, []
  >(`SELECT '' AS folder, path, size, etag AS digest FROM files
     UNION ALL SELECT 'snapshots', path, size, sha256 FROM page_snapshots`);
  for (const blob of blobs.iterate()) {
    const name = win32.basename(blob.path);
    if (name.length !== 64 || /[^0-9a-f]/.test(name)) {
      throw new Error("Invalid stored blob name in backup database");
    }
    yield { folder: blob.folder, size: blob.size, digest: blob.digest, name };
  }
  const capsule = db.query("SELECT 1 FROM pragma_table_info('document_retention') WHERE name='capsule_id'").get();
  if (!capsule) return;
  for (const { name, size, digest } of db.query<{ name: string; size: number; digest: string }, []>(
    "SELECT capsule_id AS name, capsule_size AS size, capsule_digest AS digest FROM document_retention WHERE capsule_id IS NOT NULL",
  ).iterate()) {
    if (!/^[0-9a-f]{64}$/.test(name) || !/^[0-9a-f]{64}$/.test(digest) || !Number.isSafeInteger(size) || size <= 0) {
      throw new Error("Invalid cold capsule backup record");
    }
    yield { folder: "capsules" as const, name, size, digest };
  }
}

/** A source blob can change after the database capture. Verify the copied
 * bytes against the captured rows before making the archive visible. */
export function publishBackup(db: Database, filesDir: string, destDir: string, capsuleDir: string | null = null, reserve = 0): string {
  destDir = resolve(destDir);
  if (capsuleDir) {
    const within = (parent: string, child: string) => {
      const path = relative(parent, child);
      return !path || path !== ".." && !path.startsWith("../") && !isAbsolute(path);
    };
    if (within(capsuleDir, destDir) || within(destDir, capsuleDir)) {
      throw new Error("Backup destination must be separate from cold capsule storage");
    }
  }
  const created = mkdirSync(destDir, { recursive: true });
  if (reserve) {
    const pages = db.query<{ page_count: number }, []>("PRAGMA page_count").get()!.page_count;
    const pageSize = db.query<{ page_size: number }, []>("PRAGMA page_size").get()!.page_size;
    // Budget for the captured DB and all of its referenced blobs before
    // staging anything. This deliberately counts allocated SQLite pages.
    let incoming = BigInt(pages) * BigInt(pageSize);
    for (const blob of backupBlobReferences(db)) {
      if (!Number.isSafeInteger(blob.size) || blob.size < 0) throw new Error("Invalid backup blob size");
      incoming += BigInt(blob.size);
    }
    requireStorageHeadroom(destDir, reserve, incoming);
  }
  const staging = mkdtempSync(join(destDir, ".incomplete-"));
  try {
    const dbPath = join(staging, "weft.db");
    db.run("VACUUM INTO ?", [dbPath]);
    const capture = new Database(dbPath, { readonly: true });
    const files = join(staging, "files");
    const snapshots = join(files, "snapshots");
    const capsules = join(files, "capsules");
    try {
      const digest = EncryptedRevisions.backupDigest(capture);
      if (digest) {
        const path = join(staging, "encrypted.sha256");
        writeFileSync(path, digest.checksum, { flag: "wx", mode: 0o600 });
        syncPath(path);
      }
      mkdirSync(snapshots, { recursive: true });
      // A captured deletion queue can still name a capsule whose key was
      // removed. Replay needs the empty directory to confirm its absence.
      mkdirSync(capsules, { mode: 0o700 });
      const buffer = new Uint8Array(128 * 1024);
      for (const blob of backupBlobReferences(capture)) {
        const { name } = blob;
        const copy = join(files, blob.folder, name);
        const source = blob.folder === "capsules" ? capsuleDir : join(filesDir, blob.folder);
        if (!source) throw new Error("Cold capsule storage is unavailable");
        const sourcePath = join(source, name);
        if (reserve && statSync(sourcePath).size !== blob.size) throw new Error(`Backup blob differs from its saved revision: ${name}`);
        requireStorageHeadroom(staging, reserve, blob.size);
        copyFileSync(sourcePath, copy, constants.COPYFILE_EXCL);
        verifyAndSyncBlob(copy, blob.size, blob.digest, buffer);
      }
    } finally {
      capture.close();
    }

    // VACUUM INTO does not guarantee the copied database is fsynced. Flush
    // every staged file and then its ancestors before exposing the archive.
    for (const path of [dbPath, snapshots, capsules, files, staging]) syncPath(path);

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

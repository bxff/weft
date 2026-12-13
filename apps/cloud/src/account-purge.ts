import type { Database } from "bun:sqlite";
import { withFullDurability } from "./sqlite-durability";
import { closeSync, fsyncSync, lstatSync, openSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { accountTables, hasBlobStore, planRelayAccountPurge } from "./account-purge-plan";

type BlobKey = { folder: "" | "snapshots" | "capsules"; name: string };

function installAccountWriteFence(db: Database, table: string): void {
  for (const event of ["INSERT", "UPDATE"] as const) {
    db.run(`CREATE TRIGGER IF NOT EXISTS account_fence_${table}_${event}
      BEFORE ${event} ON ${table}
      WHEN EXISTS(SELECT 1 FROM account_purge_fences WHERE user_id=NEW.user_id)
      BEGIN SELECT RAISE(ABORT, 'Account is fenced'); END`);
  }
}

export function initAccountPurge(db: Database): void {
  db.transaction(() => {
    db.run(`CREATE TABLE IF NOT EXISTS account_purge_fences (
      user_id TEXT PRIMARY KEY, fenced_at INTEGER NOT NULL
    ) WITHOUT ROWID`);
    const previous = db.query<{ sql: string }, []>(
      "SELECT sql FROM sqlite_schema WHERE type='table' AND name='account_purge_files'",
    ).get();
    if (previous && !previous.sql.includes("'capsules'")) db.run("ALTER TABLE account_purge_files RENAME TO account_purge_files_old");
    db.run(`CREATE TABLE IF NOT EXISTS account_purge_files (
      user_id TEXT NOT NULL, folder TEXT NOT NULL CHECK(folder IN ('', 'snapshots', 'capsules')),
      name TEXT NOT NULL, PRIMARY KEY(user_id, folder, name)
    ) WITHOUT ROWID`);
    if (previous && !previous.sql.includes("'capsules'")) {
      db.run("INSERT INTO account_purge_files SELECT * FROM account_purge_files_old");
      db.run("DROP TABLE account_purge_files_old");
    }
    db.run(`CREATE TABLE IF NOT EXISTS account_manual_deletions (
      user_id TEXT PRIMARY KEY, provider_tag TEXT NOT NULL, due_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
      completed_at INTEGER
    ) WITHOUT ROWID`);
    db.run("CREATE INDEX IF NOT EXISTS account_manual_deletions_due ON account_manual_deletions(provider_tag, due_at) WHERE completed_at IS NULL");
    // Authoritative admission even for body reads that started before the
    // fence was written. Device tokens/configuration alone cannot recreate it.
    for (const table of accountTables(db)) {
      installAccountWriteFence(db, table);
    }
  }).immediate();
}

export function isAccountFenced(db: Database, userId: string): boolean {
  return db.query("SELECT 1 FROM account_purge_fences WHERE user_id=?").get(userId) !== null;
}

/** External writes must check the same fence while holding the writer lock,
 * before writing any bytes. SQL-only writes are protected by the triggers. */
export function withAccountBlobWrite<T>(db: Database, userId: string, write: () => T): T {
  const guarded = () => {
    if (isAccountFenced(db, userId)) throw new Error("Account is fenced");
    return write();
  };
  // Existing surrounding CloudStore publication already owns the writer lock.
  return db.inTransaction ? guarded() : db.transaction(guarded).immediate();
}

export function stageAccountPurge(db: Database, userId: string, providerTag?: string): void {
  durableAccountWrite(db, () => {
    if (!isAccountFenced(db, userId)) {
      const plan = planRelayAccountPurge(db, userId);
      const record = db.query("INSERT OR IGNORE INTO account_purge_files VALUES (?,?,?)");
      for (const { folder, name } of plan.blobs) record.run(userId, folder, name);
      for (const { table } of plan.rows) {
        // A compatible migration may have run since this connection opened.
        installAccountWriteFence(db, table);
        db.run(`DELETE FROM ${table} WHERE user_id=?`, [userId]);
      }
      // Derived trigger rows must be removed before the fence starts blocking writes.
      db.run("INSERT INTO account_purge_fences VALUES (?,?)", [userId, Date.now()]);
    }
    // This marker is written ONLY by the verified, explicit manual route.
    // Its commit and the fence must survive or roll back together.
    if (providerTag) {
      db.run("INSERT OR IGNORE INTO account_manual_deletions (user_id,provider_tag,due_at) VALUES (?,?,?)",
        [userId, providerTag, Date.now()]);
      const saved = db.query<{ provider_tag: string }, [string]>(
        "SELECT provider_tag FROM account_manual_deletions WHERE user_id=?",
      ).get(userId);
      if (saved?.provider_tag !== providerTag) throw new Error("Deletion provider binding changed");
    }
  });
}

export function durableAccountWrite(db: Database, change: () => void): void {
  withFullDurability(db, () => db.transaction(change).immediate(), "at-least-FULL");
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function removeTrackedBlob(filesDir: string, key: BlobKey, capsuleDir: string | null): void {
  if (key.name.length !== 64 || /[^0-9a-f]/.test(key.name) || (!["", "snapshots", "capsules"].includes(key.folder))) {
    throw new Error("Invalid queued relay blob key");
  }
  const folder = key.folder === "capsules" ? capsuleDir ?? join(filesDir, "capsules") : join(filesDir, key.folder);
  // unlink does not follow a symlink at the file itself. Never traverse a
  // symlink at either managed blob directory. Missing directories need manual
  // inspection; a missing file in its existing directory is a safe replay.
  if (!lstatSync(filesDir).isDirectory() ||
      (key.folder && !lstatSync(folder).isDirectory())) {
    throw new Error("Invalid relay blob directory");
  }
  const fd = openSync(folder, "r");
  try {
    try {
      unlinkSync(join(folder, key.name));
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    // Do not retire the queued key until its absence is synced to disk.
    // Unsupported fsync fails closed and leaves work available for retry.
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Retry a bounded batch of tracked blobs. A false capsule directory defers
 * external files while their configured volume is unavailable. */
export function drainAccountPurge(db: Database, filesDir: string, userId: string, capsuleDir: string | null | false = null): {
  removed: number;
  remaining: number;
} {
  if (db.inTransaction) throw new Error("Account purge requires its own writer transaction");
  return db.transaction(() => {
    if (!isAccountFenced(db, userId)) throw new Error("Account is not fenced");
    if (!hasBlobStore(db)) {
      if (db.query("SELECT 1 FROM account_purge_files WHERE user_id=?").get(userId)) {
        throw new Error("Unexpected external files for encrypted account");
      }
      return { removed: 0, remaining: 0 };
    }
    const capsules = db.query("SELECT 1 FROM pragma_table_info('document_retention') WHERE name='capsule_id'").get();
    // Restored rows can store a different absolute path for the same
    // digest. Filter shared refs before LIMIT so one stuck batch cannot
    // starve cleanup of unrelated keys later in the queue.
    const files = db.query<BlobKey, [string, number]>(`
      SELECT q.folder,q.name FROM account_purge_files q WHERE q.user_id=?1
      AND (?2=0 OR q.folder!='capsules')
      AND NOT EXISTS (SELECT 1 FROM files f
        WHERE q.folder='' AND substr(f.path,-64)=q.name)
      AND NOT EXISTS (SELECT 1 FROM page_snapshots s
        WHERE q.folder='snapshots' AND substr(s.path,-64)=q.name)
      ${capsules ? `AND NOT EXISTS (SELECT 1 FROM document_retention r
        WHERE q.folder='capsules' AND r.capsule_id=q.name)` : ""}
      ORDER BY q.folder,q.name LIMIT 64
    `).all(userId, Number(capsuleDir === false));
    let removed = 0;
    for (const key of files) {
      removeTrackedBlob(filesDir, key, capsuleDir || null);
      db.run("DELETE FROM account_purge_files WHERE user_id=? AND folder=? AND name=?", [
        userId, key.folder, key.name,
      ]);
      removed++;
    }
    const remaining = db.query<{ n: number }, [string]>(
      "SELECT count(*) AS n FROM account_purge_files WHERE user_id=?",
    ).get(userId)!.n;
    return { removed, remaining };
  }).immediate();
}

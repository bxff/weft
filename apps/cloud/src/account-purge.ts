import { creemLedger } from "./creem-billing";
import type { Database } from "bun:sqlite";
import { withFullDurability } from "./sqlite-durability";
import { accountTables, checkAccountTables } from "./account-purge-plan";

function installAccountWriteFence(db: Database, table: string): void {
  for (const event of ["INSERT", "UPDATE"] as const) {
    db.run(`CREATE TRIGGER IF NOT EXISTS account_fence_${table}_${event}
      BEFORE ${event} ON ${table}
      WHEN EXISTS(SELECT 1 FROM account_purge_fences WHERE user_id=NEW.user_id)
      BEGIN SELECT RAISE(ABORT, 'Account is fenced'); END`);
  }
}

export function initAccountPurge(db: Database): void {
  creemLedger(db).initialize();
  db.transaction(() => {
    db.run(`CREATE TABLE IF NOT EXISTS account_purge_fences (
      user_id TEXT PRIMARY KEY, fenced_at INTEGER NOT NULL
    ) WITHOUT ROWID`);
    // Kept empty as an explicit restore invariant for existing archives.
    db.run(`CREATE TABLE IF NOT EXISTS account_purge_files (
      user_id TEXT NOT NULL, folder TEXT NOT NULL, name TEXT NOT NULL,
      PRIMARY KEY(user_id, folder, name)
    ) WITHOUT ROWID`);
    db.run(`CREATE TABLE IF NOT EXISTS account_manual_deletions (
      user_id TEXT PRIMARY KEY, provider_tag TEXT NOT NULL, due_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
      completed_at INTEGER
    ) WITHOUT ROWID`);
    db.run("CREATE INDEX IF NOT EXISTS account_manual_deletions_due ON account_manual_deletions(provider_tag, due_at) WHERE completed_at IS NULL");
    db.run(`CREATE TABLE IF NOT EXISTS sync_window (
      user_id TEXT NOT NULL, library BLOB NOT NULL CHECK(typeof(library)='blob' AND length(library)=16),
      root TEXT NOT NULL, anchor TEXT NOT NULL, used INTEGER NOT NULL, opened INTEGER NOT NULL, returned INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL CHECK(state IN ('online','tablet','requested','returning')),
      replica TEXT, device TEXT, checksum TEXT, charge INTEGER, prefix TEXT,
      CHECK((charge IS NULL AND checksum IS NULL) OR
        (charge>0 AND checksum IS NOT NULL AND state IN ('tablet','requested'))),
      PRIMARY KEY(user_id, library)
    ) WITHOUT ROWID`);
    db.run(`CREATE TABLE IF NOT EXISTS library_access (
      user_id TEXT PRIMARY KEY, root TEXT NOT NULL, tag TEXT NOT NULL, envelope TEXT NOT NULL
    ) WITHOUT ROWID`);
    db.run(`CREATE TABLE IF NOT EXISTS encrypted_covers (
      user_id TEXT NOT NULL, library BLOB NOT NULL, tip TEXT NOT NULL, id TEXT NOT NULL, bytes BLOB NOT NULL,
      PRIMARY KEY(user_id, library)
    )`);
    db.run("CREATE INDEX IF NOT EXISTS encrypted_cover_sizes ON encrypted_covers(user_id,library,length(bytes))");
    // Authoritative admission even for body reads that started before the
    // fence was written. Device tokens/configuration alone cannot recreate it.
    for (const table of accountTables) {
      installAccountWriteFence(db, table);
    }
  }).immediate();
}

export function isAccountFenced(db: Database, userId: string): boolean {
  return db.query("SELECT 1 FROM account_purge_fences WHERE user_id=?").get(userId) !== null;
}

export function stageAccountPurge(db: Database, userId: string, providerTag?: string): void {
  if (!userId) throw new Error("Account ID is required");
  durableAccountWrite(db, () => {
    const tables = checkAccountTables(db);
    if (!isAccountFenced(db, userId)) {
      for (const table of tables) {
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

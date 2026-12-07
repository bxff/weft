/** Offline prototype. Not a production migration or deletion endpoint. */
import { Database } from "bun:sqlite";
import { closeSync, cpSync, existsSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, realpathSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { backupBlobReferences, verifyAndSyncBlob } from "./backup";
import { drainAccountPurge, initAccountPurge, stageAccountPurge } from "./account-purge";
import { RETENTION_CAPSULE_STORAGE_KEY } from "./retention-capsule";

export const RESTORE_LEDGER_KEY = "restore-deletion-ledger-id";
const inside = (path: string, tree: string) => {
  const rel = relative(tree, path);
  return !rel || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith("../"));
};
function syncPath(path: string) {
  const fd = openSync(path, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
function checkTree(path: string, sync = false) {
  const stat = lstatSync(path);
  if (!stat.isFile() && !stat.isDirectory()) throw new Error("Restore tree contains a non-regular path");
  if (stat.isDirectory()) for (const child of readdirSync(path)) checkTree(join(path, child), sync);
  if (sync) syncPath(path);
}

/** Provision explicitly, never called by restore. Database path is external to relay backups. */
export function provisionLedger(path: string, deployment: string) {
  if (!deployment || existsSync(path)) throw new Error("A new external ledger is required");
  // Create with restrictive permissions before letting SQLite initialize it.
  closeSync(openSync(path, "wx", 0o600));
  const ledger = new Database(path, { readwrite: true });
  try {
    ledger.run("PRAGMA synchronous=FULL");
    ledger.transaction(() => {
      ledger.run("CREATE TABLE installation (id TEXT PRIMARY KEY)");
      ledger.run("CREATE TABLE deletion_intents (seq INTEGER PRIMARY KEY, user_id TEXT NOT NULL UNIQUE)");
      ledger.run("INSERT INTO installation VALUES (?)", [deployment]);
    }).immediate();
    syncPath(dirname(path));
  } finally { ledger.close(); }
}

/** Acknowledge nothing until intent commits on the separate volume. */
export function recordDeletion(path: string, deployment: string, user: string, providerTag?: string) {
  if (!user || !lstatSync(path).isFile()) throw new Error("An existing external ledger is required");
  if (providerTag !== undefined && !validProviderTag(providerTag)) throw new Error("Invalid deletion provider binding");
  const ledger = new Database(path, { readwrite: true, create: false });
  try {
    ledger.run("PRAGMA synchronous=FULL");
    return ledger.transaction(() => {
      if (ledger.query<{ id: string }, string[]>("SELECT id FROM installation").get()?.id !== deployment) {
        throw new Error("Wrong ledger identity");
      }
      const inserted = ledger.run("INSERT INTO deletion_intents(user_id) VALUES (?) ON CONFLICT(user_id) DO NOTHING", [user]).changes > 0;
      if (providerTag !== undefined) {
        // Add provider routing only for explicitly bound jobs. Existing
        // ledger rows continue to mean storage deletion alone.
        ledger.run(`CREATE TABLE IF NOT EXISTS deletion_provider_jobs (
          user_id TEXT PRIMARY KEY, provider_tag TEXT NOT NULL
        ) WITHOUT ROWID`);
        const saved = ledger.query<{ provider_tag: string }, [string]>(
          "SELECT provider_tag FROM deletion_provider_jobs WHERE user_id=?",
        ).get(user);
        if (inserted) {
          ledger.run("INSERT INTO deletion_provider_jobs VALUES (?, ?)", [user, providerTag]);
        } else if (!saved) {
          // Changing an old storage-only sequence would let a stale ledger at
          // that same trusted generation omit the new provider job.
          throw new Error("Existing deletion intent has no provider binding");
        } else if (saved.provider_tag !== providerTag) {
          throw new Error("Deletion provider binding changed");
        }
      }
      return ledger.query<{ seq: number }, [string]>("SELECT seq FROM deletion_intents WHERE user_id=?").get(user)!.seq;
    }).immediate();
  } finally { ledger.close(); }
}

type DeletionIntent = { seq: number; user_id: string; provider_tag: string | null };
const validProviderTag = (tag: string): boolean => tag.length === 64 && !/[^0-9a-f]/.test(tag);

function externalLedgerPath(path: string): string {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) {
    throw new Error("An existing external ledger is required");
  }
  return realpathSync(path);
}

export function readDeletionIntents(path: string, deployment: string, minimumGeneration: number): DeletionIntent[] {
  if (!deployment || !Number.isSafeInteger(minimumGeneration) || minimumGeneration < 0) {
    throw new Error("Deployment identity and a trusted generation are required");
  }
  const ledger = new Database(externalLedgerPath(path), { readonly: true });
  try {
    return ledger.transaction(() => {
      if (ledger.query<{ id: string }, []>("SELECT id FROM installation").get()?.id !== deployment) {
        throw new Error("Wrong ledger identity");
      }
      const hasJobs = ledger.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='deletion_provider_jobs'").get();
      const items = ledger.query<DeletionIntent, []>(hasJobs
        ? `SELECT i.seq,i.user_id,j.provider_tag FROM deletion_intents i
           LEFT JOIN deletion_provider_jobs j ON j.user_id=i.user_id ORDER BY i.seq`
        : "SELECT seq,user_id,NULL AS provider_tag FROM deletion_intents ORDER BY seq",
      ).all();
      if (items.length < minimumGeneration || items.some(({ seq, user_id, provider_tag }, i) =>
        seq !== i + 1 || !user_id || (provider_tag !== null && !validProviderTag(provider_tag)))) {
        throw new Error("Ledger is stale or malformed");
      }
      return items;
    })();
  } finally { ledger.close(); }
}

function replayDeletionFences(db: Database, intents: DeletionIntent[]): void {
  const approved = new Set(intents.map(row => row.user_id));
  const fenced = db.query<{ user_id: string }, []>("SELECT user_id FROM account_purge_fences").all();
  if (fenced.some(({ user_id }) => !approved.has(user_id))) {
    throw new Error("Stored deletion fence is absent from the external ledger");
  }
  const already = new Set(fenced.map(row => row.user_id));
  for (const { user_id, provider_tag } of intents) {
    if (!already.has(user_id) || provider_tag !== null) stageAccountPurge(db, user_id, provider_tag ?? undefined);
  }
}

/** Tagged deployments require an independent current ledger even when no
 * deletion handler is exposed. Never enroll or provision a ledger at boot. */
export function guardDeletionLedgerStartup(db: Database, dbPath: string, filesDir: string, env: NodeJS.ProcessEnv): void {
  const tagged = db.query<{ value: string }, [string]>(
    "SELECT value FROM config WHERE key=?",
  ).get(RESTORE_LEDGER_KEY)?.value;
  const path = env.WEFT_DELETION_LEDGER_PATH, deployment = env.WEFT_DELETION_DEPLOYMENT;
  const generation = env.WEFT_DELETION_MIN_GENERATION;
  if (!tagged && !path && !deployment && generation === undefined) return;
  if (!tagged || tagged !== deployment || !path || generation === undefined ||
      !/^(0|[1-9][0-9]*)$/.test(generation) || dbPath === ":memory:") {
    throw new Error("Tagged relay requires its configured external deletion ledger and trusted generation");
  }
  const ledgerPath = externalLedgerPath(path);
  const primary = realpathSync(dbPath);
  const backups = env.WEFT_BACKUP_DIR;
  if (ledgerPath === primary || inside(ledgerPath, realpathSync(filesDir)) ||
      (backups && inside(ledgerPath, existsSync(backups) ? realpathSync(backups) : resolve(backups)))) {
    throw new Error("Ledger must be outside relay data and backups");
  }
  replayDeletionFences(db, readDeletionIntents(ledgerPath, deployment, Number(generation)));
}

/** Caller must quiesce the previous primary and independently supply the latest trusted generation. */
/**
 * Unwired. Do not start a listener until this offline step succeeds. A
 * replacement must own the deployment, including the external ledger, and
 * know its latest trusted generation independently of the chosen archive.
 */
export function restoreWithLedger(options: {
  archive: string; finalDir: string; ledger: string; deployment: string; minimumGeneration: number;
}) {
  const { deployment, minimumGeneration } = options;
  const destination = resolve(options.finalDir);
  const parent = realpathSync(dirname(destination));
  const finalDir = join(parent, basename(destination));
  if (!deployment || !Number.isSafeInteger(minimumGeneration) || minimumGeneration < 0 ||
      lstatSync(finalDir, { throwIfNoEntry: false })) {
    throw new Error("Restore requires identity, trusted generation and a fresh destination");
  }
  if (!lstatSync(options.archive).isDirectory()) throw new Error("Expected a published backup directory");
  const archive = realpathSync(options.archive);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-\d{6}$/.test(basename(archive))) {
    throw new Error("Expected a published backup directory");
  }
  if (inside(finalDir, archive) || inside(archive, finalDir)) {
    throw new Error("Restore destination cannot overlap the source archive");
  }
  const ledgerPath = externalLedgerPath(options.ledger);
  if (inside(ledgerPath, archive) || inside(ledgerPath, finalDir)) throw new Error("Ledger must be outside the restore image");

  // Cooperating restore commands cannot race to publish the same destination.
  const claim = join(parent, ".weft-restore-lock-" + basename(finalDir));
  mkdirSync(claim, { mode: 0o700 });
  let staging: string | undefined;
  try {
    staging = mkdtempSync(join(parent, ".weft-restore-"));
    const path = join(staging, "relay.db");
    // External ledger reads are one SQLite snapshot. No live primary should exist during restore.
    const intents = readDeletionIntents(ledgerPath, deployment, minimumGeneration);
    const archiveDb = join(archive, "weft.db"), files = join(archive, "files");
    checkTree(archiveDb);
    checkTree(files);
    cpSync(archiveDb, path, { errorOnExist: true });
    cpSync(files, path + "-files", { recursive: true, errorOnExist: true });
    const db = new Database(path, { readwrite: true, create: false });
    try {
      const check = db.query<{ quick_check: string }, []>("PRAGMA quick_check").all();
      if (check.length !== 1 || check[0]?.quick_check !== "ok") {
        throw new Error("Restored SQLite database did not pass quick_check");
      }
      if (db.query<{ value: string }, [string]>("SELECT value FROM config WHERE key=?").get(RESTORE_LEDGER_KEY)?.value !== deployment) {
        throw new Error("Wrong archive identity");
      }
      initAccountPurge(db);
      replayDeletionFences(db, intents);
      for (const { user_id } of intents) {
        for (;;) {
          const { removed, remaining } = drainAccountPurge(db, path + "-files", user_id);
          if (!remaining) break;
          if (!removed) throw new Error("Restore cannot finish a recorded deletion; shared or unsafe file");
        }
      }
      const buffer = new Uint8Array(128 * 1024);
      for (const { folder, name, size, digest } of backupBlobReferences(db)) {
        verifyAndSyncBlob(join(path + "-files", folder, name), size, digest, buffer);
      }
      // Copies restored from an older recovery point must never adopt or
      // clean the original primary's external capsule directory.
      db.run("INSERT OR REPLACE INTO config(key,value) VALUES (?,?)", [RETENTION_CAPSULE_STORAGE_KEY, crypto.randomUUID()]);
      db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally { db.close(); }
    checkTree(staging, true);
    if (lstatSync(finalDir, { throwIfNoEntry: false })) throw new Error("Restore destination appeared during validation");
    renameSync(staging, finalDir);
    try {
      syncPath(parent);
    } catch (error) {
      try {
        renameSync(finalDir, staging);
      } catch (rollback) {
        throw new Error("Restore publication could not be confirmed and its destination could not be removed. Do not serve it.", {
          cause: new AggregateError([error, rollback]),
        });
      }
      throw error;
    }
    return join(finalDir, "relay.db");
  } finally {
    if (staging) rmSync(staging, { recursive: true, force: true });
    rmSync(claim, { recursive: true, force: true });
  }
}

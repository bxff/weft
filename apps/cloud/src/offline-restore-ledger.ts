/** External intent mirror and offline replay for hosted account deletion. */
import { Database } from "bun:sqlite";
import { closeSync, cpSync, existsSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, realpathSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { BACKUP_SERIES, forgetRelayGrants, verifyRestoredHistory } from "./backup";
import { EncryptedRevisions } from "./encrypted-revisions";
import { durableAccountWrite, initAccountPurge, isAccountFenced, stageAccountPurge } from "./account-purge";

export const RESTORE_WITNESS_KEY = "restore-deletion-witness-required";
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

export type DeletionIntent = { seq: number; user_id: string; provider_tag: string | null };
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

export type WitnessSnapshot = { binding: string; rows: DeletionIntent[] };

function reconcileWitness(
  path: string, deployment: string, minimumGeneration: number, witness: WitnessSnapshot,
): DeletionIntent[] {
  if (witness.rows.length < minimumGeneration) throw new Error("Deletion witness is below the trusted generation");
  const local = readDeletionIntents(path, deployment, 0);
  if (local.length > witness.rows.length || local.some((row, i) => {
    const remote = witness.rows[i]!;
    return row.seq !== remote.seq || row.user_id !== remote.user_id || row.provider_tag !== remote.provider_tag;
  })) throw new Error("Local deletion ledger diverges from its witness");
  for (const row of witness.rows.slice(local.length)) {
    if (!row.provider_tag || recordDeletion(path, deployment, row.user_id, row.provider_tag) !== row.seq) {
      throw new Error("Deletion witness reconciliation failed");
    }
  }
  return witness.rows;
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
export function guardDeletionLedgerStartup(
  db: Database, dbPath: string, filesDir: string, env: NodeJS.ProcessEnv, witness?: WitnessSnapshot, adopt = false,
): void {
  const tagged = db.query<{ value: string }, [string]>(
    "SELECT value FROM config WHERE key=?",
  ).get(RESTORE_LEDGER_KEY)?.value;
  const binding = db.query<{ value: string }, [string]>("SELECT value FROM config WHERE key=?")
    .get(RESTORE_WITNESS_KEY)?.value;
  const enrollment = adopt && witness && !binding;
  if (binding !== witness?.binding && !enrollment) throw new Error("Hosted relay requires its enrolled deletion witness");
  const path = env.WEFT_DELETION_LEDGER_PATH, deployment = env.WEFT_DELETION_DEPLOYMENT;
  const generation = env.WEFT_DELETION_MIN_GENERATION;
  if (!tagged && !path && !deployment && generation === undefined && !witness) return;
  if ((tagged !== deployment && !(enrollment && tagged === undefined && deployment)) || !deployment || !path || generation === undefined ||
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
  const floor = Number(generation);
  if (!Number.isSafeInteger(floor)) throw new Error("Invalid trusted deletion generation");
  replayDeletionFences(db, witness
    ? reconcileWitness(ledgerPath, deployment, floor, witness)
    : readDeletionIntents(ledgerPath, deployment, floor));
  if (enrollment) durableAccountWrite(db, () => {
    db.run("INSERT INTO config(key,value) VALUES (?,?) ON CONFLICT(key) DO NOTHING", [RESTORE_LEDGER_KEY, deployment]);
    db.run("INSERT INTO config(key,value) VALUES (?,?)", [RESTORE_WITNESS_KEY, witness.binding]);
  });
}

/** Read-only preflight so a missing mount or an old untagged image cannot be initialized on startup. */
export function requireWitnessEnrollment(dbPath: string | undefined, binding: string): void {
  if (!dbPath || !lstatSync(dbPath, { throwIfNoEntry: false })?.isFile() ||
      !lstatSync(dbPath + "-files", { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error("Hosted deletion witness requires existing relay storage");
  }
  EncryptedRevisions.preflight(dbPath);
  const db = new Database(dbPath, { readonly: true });
  try {
    if (db.query<{ value: string }, [string]>("SELECT value FROM config WHERE key=?").get(RESTORE_WITNESS_KEY)?.value !== binding) {
      throw new Error("Hosted relay requires its enrolled deletion witness");
    }
  } finally { db.close(); }
}

/** Enroll an existing, independently identified deployment while its primary is stopped. */
export function enrollDeletionWitness(dbPath: string, env: NodeJS.ProcessEnv, witness: WitnessSnapshot): void {
  const filesDir = dbPath + "-files";
  if (!lstatSync(dbPath).isFile() || !lstatSync(filesDir).isDirectory()) throw new Error("Expected the existing relay storage");
  EncryptedRevisions.preflight(dbPath);
  const db = new Database(dbPath, { readwrite: true, create: false });
  try {
    EncryptedRevisions.open(db, true);
    guardDeletionLedgerStartup(db, dbPath, filesDir, env, witness, true);
  }
  finally { db.close(); }
}

// Only the stopped primary can attest today's sign-in methods. An archive
// (including the read-only Free recovery copy) may predate their revocation.
function restoreLibraryAccess(db: Database, archive: string, primary?: string) {
  if (!primary) return db.run("DELETE FROM library_access");
  if (!lstatSync(primary, { throwIfNoEntry: false })?.isFile() || inside(realpathSync(primary), archive) ||
      !lstatSync(primary + "-files", { throwIfNoEntry: false })?.isDirectory()) {
    throw Error("CLOUD_DB must point to the stopped primary");
  }
  const source = new Database(primary, { readonly: true });
  try {
    source.transaction(() => {
      const binding = (store: Database, key: string) =>
        store.query<{ value: string }, [string]>("SELECT value FROM config WHERE key=?").get(key)?.value;
      if (source.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode !== "wal" ||
          !binding(db, BACKUP_SERIES) || [BACKUP_SERIES, RESTORE_LEDGER_KEY, RESTORE_WITNESS_KEY]
            .some(key => binding(source, key) !== binding(db, key))) {
        throw Error("CLOUD_DB must be the stopped primary for this backup series");
      }
      for (const { user } of source.query<{ user: string }, []>("SELECT user_id user FROM account_purge_fences").iterate()) {
        if (!isAccountFenced(db, user)) throw Error("Deletion ledger predates the stopped primary");
      }
      const live = EncryptedRevisions.open(source, true);
      const restored = EncryptedRevisions.open(db, true);
      // Only consider owners still present after deletion replay. Password
      // changes rewrap the same profile. A rotation replaces the profile and
      // can require newer revisions, so never splice across that boundary.
      for (const { user } of db.query<{ user: string }, []>("SELECT user_id user FROM library_access").all()) {
        const { root, tag, envelope } = restored.access(user);
        const current = live.access(user);
        const anchor = root && restored.head(user, root);
        if (current.envelope && new Bun.CryptoHasher("sha256").update(current.envelope).digest("hex") !== current.tag)
          throw Error("Invalid library access on the stopped primary");
        const profile = current.envelope && JSON.parse(current.envelope);
        if (!root || !anchor || !envelope || current.root !== root || !profile ||
            !live.anchored(user, root, anchor) || JSON.parse(envelope)[0] !== profile[0]) {
          db.run("DELETE FROM library_access WHERE user_id=?", [user]);
          continue;
        }
        // Omit browser grants and single-use links. Reuse enrollment's
        // validation and version hashing for the retained methods.
        const [box, { password, salt, passkey, credential, recovery }] = profile;
        restored.enroll(user, { root, anchor, before: tag,
          envelope: JSON.stringify([box, { password, salt, passkey, credential, recovery }]) });
      }
    })();
  } finally { source.close(); }
}

type Capture = { archive: string; finalDir: string; currentPrimary?: string | undefined };
type Ledger = {
  ledger: string;
  deployment: string;
  minimumGeneration: number;
  witness?: WitnessSnapshot;
  adoptWitness?: boolean;
};

/** Quiesce the previous primary. Obtain the trusted generation independently. */
export function restoreWithLedger(options: Capture & Ledger) {
  return restoreCapture(options, options);
}

export function restoreCapture(options: Capture, ledger?: Ledger) {
  const destination = resolve(options.finalDir);
  const parent = realpathSync(dirname(destination));
  const finalDir = join(parent, basename(destination));
  if (ledger && (!ledger.deployment || !Number.isSafeInteger(ledger.minimumGeneration) || ledger.minimumGeneration < 0)) {
    throw new Error("Restore requires identity, trusted generation and a fresh destination");
  }
  if (lstatSync(finalDir, { throwIfNoEntry: false })) throw new Error("Restore requires a fresh destination");
  if (!lstatSync(options.archive).isDirectory()) throw new Error("Expected a published backup directory");
  const archive = realpathSync(options.archive);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-\d{6}$/.test(basename(archive))) {
    throw new Error("Expected a published backup directory");
  }
  if (inside(finalDir, archive) || inside(archive, finalDir)) {
    throw new Error("Restore destination cannot overlap the source archive");
  }
  const ledgerPath = ledger && externalLedgerPath(ledger.ledger);
  if (ledgerPath && (inside(ledgerPath, archive) || inside(ledgerPath, finalDir))) throw new Error("Ledger must be outside the restore image");

  // Cooperating restore commands cannot race to publish the same destination.
  const claim = join(parent, ".weft-restore-lock-" + basename(finalDir));
  mkdirSync(claim, { mode: 0o700 });
  let staging: string | undefined;
  try {
    staging = mkdtempSync(join(parent, ".weft-restore-"));
    const path = join(staging, ledger ? "relay.db" : "weft.db");
    // External ledger reads are one SQLite snapshot. No live primary should exist during restore.
    const archiveDb = join(archive, "weft.db"), files = join(archive, "files");
    checkTree(archiveDb);
    // Older encrypted archives included empty snapshots and capsules directories.
    if (!lstatSync(files).isDirectory() || readdirSync(files).some(name =>
        !["snapshots", "capsules"].includes(name) || !lstatSync(join(files, name)).isDirectory() ||
        readdirSync(join(files, name)).length > 0)) {
      throw new Error("Unexpected external files in encrypted archive");
    }
    cpSync(archiveDb, path, { errorOnExist: true });
    mkdirSync(path + "-files");
    const db = new Database(path, { readwrite: true, create: false });
    try {
      verifyRestoredHistory(db, archive);
      const config = db.query<{ value: string }, [string]>("SELECT value FROM config WHERE key=?");
      const archiveDeployment = config.get(RESTORE_LEDGER_KEY)?.value;
      const archiveWitness = config.get(RESTORE_WITNESS_KEY)?.value;
      const adoption = ledger?.adoptWitness && ledger.witness && !archiveWitness;
      if ((archiveDeployment !== ledger?.deployment && !(adoption && archiveDeployment === undefined)) ||
          (archiveWitness !== ledger?.witness?.binding && !adoption)) {
        throw new Error("Wrong archive identity or deletion witness");
      }
      initAccountPurge(db);
      if (ledger && ledgerPath) {
        const { witness, deployment, minimumGeneration } = ledger;
        const intents = witness
          ? reconcileWitness(ledgerPath, deployment, minimumGeneration, witness)
          : readDeletionIntents(ledgerPath, deployment, minimumGeneration);
        if (adoption) {
          db.run("INSERT INTO config(key,value) VALUES (?,?) ON CONFLICT(key) DO NOTHING", [RESTORE_LEDGER_KEY, deployment]);
          db.run("INSERT INTO config(key,value) VALUES (?,?)", [RESTORE_WITNESS_KEY, witness!.binding]);
        }
        replayDeletionFences(db, intents);
      } else {
        replayDeletionFences(db, []);
      }
      forgetRelayGrants(db);
      restoreLibraryAccess(db, archive, options.currentPrimary);
      // A refund can post after the backup. Preserve the binding and
      // reversals, but recheck the invoice before restoring paid capacity.
      db.run("UPDATE creem_subscriptions SET paid_until=0 WHERE paid_until>0");
      // A first checkout can postdate the entire capture. The backup alone
      // cannot establish that an unlisted account is Free. Inert until bound.
      db.run("INSERT OR REPLACE INTO config VALUES ('creem_restore_pending','1')");
      db.run("DELETE FROM config WHERE key=?", [BACKUP_SERIES]);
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
    return join(finalDir, basename(path));
  } finally {
    if (staging) rmSync(staging, { recursive: true, force: true });
    rmSync(claim, { recursive: true, force: true });
  }
}

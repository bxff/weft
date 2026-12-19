/** Independent deletion-intent mirror. The relay database lives in PostgreSQL.
 * Existing external SQLite ledgers keep their original identity and sequence. */
import { Database } from "bun:sqlite";
import type { SQL } from "bun";
import { closeSync, existsSync, fsyncSync, lstatSync, openSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { bind, config, purge, verifySchema } from "./account-purge";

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

async function replayDeletionFences(tx: SQL, intents: DeletionIntent[]) {
  const approved = new Map(intents.map(row => [row.user_id, row.provider_tag]));
  const fenced = await tx<{ user_id: string; provider_tag: string | null }[]>`SELECT f.user_id,j.provider_tag FROM account_purge_fences f
    LEFT JOIN account_manual_deletions j USING(user_id)`;
  if (fenced.some(row => !approved.has(row.user_id) ||
      row.provider_tag && approved.get(row.user_id) !== row.provider_tag)) {
    throw Error("Stored deletion fence or provider binding is absent from the external ledger");
  }
  const known = new Map(fenced.map(row => [row.user_id, row.provider_tag]));
  for (const { user_id, provider_tag } of intents) {
    if (known.get(user_id) !== provider_tag) await purge(tx, user_id, provider_tag ?? undefined);
  }
}

/** Startup only checks a previously enrolled identity. Enroll offline, with writers stopped. */
export async function guardDeletionLedgerStartup(
  tx: SQL, env: NodeJS.ProcessEnv, witness?: WitnessSnapshot, adopt = false,
) {
  const tagged = await config(tx, RESTORE_LEDGER_KEY);
  const binding = await config(tx, RESTORE_WITNESS_KEY);
  if (binding !== witness?.binding && !(adopt && witness && !binding)) {
    throw Error("Hosted relay requires its enrolled deletion witness");
  }
  const path = env.WEFT_DELETION_LEDGER_PATH, deployment = env.WEFT_DELETION_DEPLOYMENT;
  const generation = env.WEFT_DELETION_MIN_GENERATION;
  if (!tagged && !path && !deployment && generation === undefined && !witness) {
    await replayDeletionFences(tx, []);
    return;
  }
  if ((tagged !== deployment && !(adopt && !tagged)) || !deployment || !path ||
      !generation || !/^(0|[1-9][0-9]*)$/.test(generation) || !Number.isSafeInteger(Number(generation))) {
    throw Error("Tagged relay requires its configured external deletion ledger and trusted generation");
  }
  const ledgerPath = externalLedgerPath(path);
  for (const dir of [env.WEFT_BACKUP_DIR, env.WEFT_PG_DATA]) {
    if (dir && inside(ledgerPath, existsSync(dir) ? realpathSync(dir) : resolve(dir))) {
      throw Error("Ledger must be outside relay data and backups");
    }
  }
  const intents = witness
    ? reconcileWitness(ledgerPath, deployment, Number(generation), witness)
    : readDeletionIntents(ledgerPath, deployment, Number(generation));
  await replayDeletionFences(tx, intents);
  if (adopt) {
    await bind(tx, RESTORE_LEDGER_KEY, deployment);
    if (witness) await bind(tx, RESTORE_WITNESS_KEY, witness.binding);
  }
}

export async function enrollDeletionLedger(sql: SQL, env: NodeJS.ProcessEnv, witness?: WitnessSnapshot) {
  if (!env.WEFT_DELETION_DEPLOYMENT || !env.WEFT_DELETION_LEDGER_PATH) throw Error("Set the independent ledger identity and path");
  await sql.begin(async tx => {
    await tx`SELECT pg_advisory_xact_lock(1877,1)`;
    if (!(await tx`SELECT pg_try_advisory_xact_lock(1877,3) ok`)[0].ok || await config(tx,"recovery_boundary")) {
      throw Error("Stop the relay before enrolling on an unsealed deployment");
    }
    await verifySchema(tx);
    await guardDeletionLedgerStartup(tx, env, witness, true);
  });
}

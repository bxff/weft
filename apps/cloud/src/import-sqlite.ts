// Offline, one-shot transfer of the stopped encrypted relay. Keep this out
// of the HTTP process. The client converts ciphertext after authentication.
import type { SQL } from "bun";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { outside } from "./archive";
import { BACKUP_SERIES, verifySchema } from "./account-purge";
import { deletionWitnessConfig } from "./deletion-witness";
import { legacyPage } from "./legacy-read";
import { accountTables, checkAccountTables } from "./legacy-schema";
import { hex, LegacySnapshot, rollbackCopy, REVISION_OVERHEAD, validEnvelope } from "./legacy-snapshot";
import { readEnvelope } from "./library-access";
import { guardDeletionLedgerStartup, RESTORE_LEDGER_KEY, RESTORE_WITNESS_KEY } from "./offline-restore-ledger";
import { CloudStore } from "./store";
import { transfers } from "./transfers";
import { mountedSnapshot } from "./snapshot-file";

type Options = {
  source: string;
  rollback: string;
  owners: number;
  archive?: string;
  env?: NodeJS.ProcessEnv;
};
type Owner = { user_id: string };
type Window = Owner & {
  library: Uint8Array; root: string; anchor: string; opened: number; used: number; returned: number;
  state: string; replica: string | null; device: string | null; checksum: string | null; charge: number | null;
  prefix: string | null;
};

const scope = (id: string) => /^[a-f0-9]{32}$/.test(id);
const digest = (id: string) => /^[a-f0-9]{64}$/.test(id);
const safe = (n: number) => Number.isSafeInteger(n) && n >= 0;
const settings = new Set([BACKUP_SERIES, "jwt_secret", "creem_billing_scope", "creem_restore_pending",
  RESTORE_LEDGER_KEY, RESTORE_WITNESS_KEY]);

async function copyAccounts(tx: SQL, primary: LegacySnapshot, count: number) {
  const db = primary.db;
  const tables: ReadonlySet<string> = new Set(checkAccountTables(db));
  const owners = db.query<Owner,[]>(accountTables.filter(table => tables.has(table))
    .map(table => `SELECT user_id FROM ${table}`).join(" UNION ") + " ORDER BY user_id").all();
  if (!count || !safe(count) || owners.length !== count) throw Error("Unexpected number of owners on the stopped primary");
  for (const { user_id } of owners) {
    if (!user_id || user_id.includes("\0")) throw Error("Invalid owner");
    await tx`INSERT INTO accounts(user_id) VALUES (${user_id})`;
  }

  for (const {key,value} of db.query<{key:string;value:string},[]>("SELECT key,value FROM config").iterate()) {
    if (!settings.has(key) || !value || key === "jwt_secret" && !digest(value)) throw Error("Unrecognized primary settings");
    if (key !== BACKUP_SERIES) await tx`INSERT INTO config VALUES (${key},${value})`;
  }
  for (const {user_id,created_bytes:quota} of db.query<Owner & {created_bytes:number|null},[]>("SELECT * FROM user_quotas").iterate()) {
    if (quota !== null && !safe(quota)) throw Error("Invalid quota");
    await tx`UPDATE accounts SET quota=${quota} WHERE user_id=${user_id}`;
  }
  let credentials = 0;
  for (const [table,kind,field,prefix] of [["device_tokens","device","token","che_"],["api_keys","apikey","key","chs_"]] as const) {
    type Grant = Owner & { id:string; label:string; created_at:number; last_used_at:number|null; verifier:string };
    for (const {user_id,id,label,created_at,last_used_at,verifier} of db.query<Grant,[]>(
      `SELECT *,${field} AS verifier FROM ${table}`).iterate()) {
      if (!verifier.startsWith(prefix) || !/^[a-f0-9]{76}$/.test(verifier.slice(4)) || !id ||
          !safe(created_at) || last_used_at !== null && !safe(last_used_at)) throw Error("Invalid pairing or API verifier");
      await tx`INSERT INTO credentials(user_id,id,kind,verifier,label,created_at,last_used_at)
        VALUES (${user_id},${id},${kind},${verifier},${label},${created_at},${last_used_at})`;
      credentials++;
    }
  }
  if (tables.has("library_access")) {
    type Access = Owner & {root:string;tag:string;envelope:string};
    for (const {user_id,root,tag,envelope} of db.query<Access,[]>("SELECT * FROM library_access").iterate()) {
      try { readEnvelope(envelope); } catch { throw Error("Invalid account envelope"); }
      await tx`INSERT INTO library_access(user_id,root,tag,envelope) VALUES (${user_id},${root},${tag},${envelope})`;
    }
  }
  if (tables.has("encrypted_covers")) {
    type Cover = Owner & {library:Uint8Array;tip:string;id:string;bytes:Uint8Array};
    for (const {user_id,library,tip,id,bytes} of db.query<Cover,[]>("SELECT * FROM encrypted_covers").iterate()) {
      if (!scope(hex(library)) || !digest(tip) || !validEnvelope(bytes) || bytes.length > (4<<20)+57) {
        throw Error("Invalid encrypted cover");
      }
      await tx`INSERT INTO encrypted_covers VALUES (${user_id},${hex(library)},${tip},${id},${Buffer.from(bytes)})`;
    }
  }
  if (tables.has("creem_checkouts")) {
    type Payment = Owner & {id:string;customer:string;period:string;updated:number;status:string;
      paid_until:number;invoice_id:string|null;invoice_period_start:number|null};
    for (const sub of db.query<Payment,[]>("SELECT * FROM creem_subscriptions").iterate()) {
      await tx`INSERT INTO creem_customers VALUES (${sub.customer},${sub.user_id}) ON CONFLICT(customer,user_id) DO NOTHING`;
      await tx`INSERT INTO creem_subscriptions VALUES (${sub.id},${sub.user_id},${sub.customer},${sub.period},${sub.updated},
        ${sub.status},${sub.paid_until},${sub.invoice_id},${sub.invoice_period_start})`;
    }
    type Reversal = Owner & {subscription_id:string; invoice_id:string};
    for (const r of db.query<Reversal,[]>("SELECT * FROM creem_invoice_reversals").iterate()) {
      await tx`INSERT INTO creem_invoice_reversals VALUES (${r.user_id},${r.subscription_id},${r.invoice_id})`;
    }
    type Checkout = Owner & {id:string;period:string;remote_id:string|null;checkout_url?:string|null};
    for (const c of db.query<Checkout,[]>("SELECT * FROM creem_checkouts ORDER BY rowid").iterate()) {
      await tx`INSERT INTO creem_checkouts(id,user_id,period,remote_id,checkout_url)
        VALUES (${c.id},${c.user_id},${c.period},${c.remote_id},${c.checkout_url ?? null})`;
    }
  }
  if (db.query("SELECT 1 FROM sqlite_schema WHERE name='account_purge_fences'").get()) {
    type Fence = Owner & {fenced_at:number};
    for (const { user_id, fenced_at } of db.query<Fence,[]>("SELECT * FROM account_purge_fences").iterate()) {
      if (owners.some(row => row.user_id===user_id)) throw Error("A purged owner still has primary data");
      await tx`INSERT INTO account_purge_fences VALUES (${user_id},${fenced_at})`;
    }
  }
  if (db.query("SELECT 1 FROM sqlite_schema WHERE name='account_manual_deletions'").get()) {
    type Job = Owner & {provider_tag:string; due_at:number; attempts:number; completed_at:number|null};
    for (const job of db.query<Job,[]>("SELECT * FROM account_manual_deletions").iterate()) {
      await tx`INSERT INTO account_manual_deletions VALUES (${job.user_id},${job.provider_tag},${job.due_at},
        ${job.attempts},${job.completed_at})`;
    }
  }
  return { owners, credentials };
}

async function copyHistory(tx: SQL, primary: LegacySnapshot, archive: LegacySnapshot | undefined, owners: Owner[]) {
  let packets = 0, bytes = 0, pending = 0;
  const copy = async (source: LegacySnapshot, marker?: Window) => {
    for (const row of source.packets(marker && [marker.user_id,marker.library])) {
      await tx`INSERT INTO legacy_ciphertext VALUES (${row.user},${row.library},${row.seq},${row.branch},${row.parent},
        ${row.id},${Buffer.from(row.bytes)})`;
      packets++;
      bytes += row.bytes.length;
    }
  };
  const { charge } = primary.digest(undefined,true);
  await copy(primary);
  if (packets * REVISION_OVERHEAD + bytes !== charge) throw Error("Primary usage verification failed");
  if (archive) {
    if (!primary.get(BACKUP_SERIES) || archive.get(BACKUP_SERIES) !== primary.get(BACKUP_SERIES)) {
      throw Error("Wrong legacy cold backup series");
    }
    archive.verifyArchive();
  }

  if (primary.db.query("SELECT 1 FROM sqlite_schema WHERE name='sync_window'").get()) {
    const incomplete = new Map<string,number>();
    for (const row of primary.db.query<Window,[]>("SELECT * FROM sync_window").iterate()) {
      const {user_id:user, root, anchor, opened, used, returned, state, replica, device, checksum, charge, prefix} = row;
      const stream = hex(row.library);
      if (!scope(root) || !scope(stream) || root===stream || !digest(anchor) || !safe(opened) || !safe(used) ||
          !safe(returned) || !primary.sequence(user,root)) throw Error("Invalid legacy Free registration");
      if (charge !== null) {
        if (!checksum || !digest(checksum) || !safe(charge) || charge <= 0 || !archive) {
          throw Error("Provide the independent legacy backup containing all archived Free notebooks");
        }
        const marker = {user_id:user, library:row.library, checksum, charge};
        archive.validate(marker);
        if (primary.sequence(user,stream)) primary.validate(marker);
        else await copy(archive,row);
      }
      const held = !(await tx`SELECT 1 FROM legacy_ciphertext WHERE user_id=${user} AND library=${stream}
        AND id=${anchor}`).length;
      if (held) {
        // The legacy directory can intentionally refer to a tablet-only item.
        // Preserve its pin and any uploaded prefix without advertising completion.
        const error = () => Error("Complete sync in the previous release for notebook " + stream + " before cutover");
        if (!prefix || !replica || !scope(replica) || charge !== null || state==="online") throw error();
        let ids;
        try { ids = JSON.parse(prefix); } catch { throw error(); }
        if (!Array.isArray(ids) || ids.at(-1)!==anchor || !ids.every(id => typeof id==="string" && digest(id))) throw error();
        const partial = await tx`SELECT id,branch FROM legacy_ciphertext WHERE user_id=${user} AND library=${stream} ORDER BY seq`;
        if (partial.some((r:{id:string;branch:string},i:number) => r.id!==ids[i] || r.branch!==stream)) throw error();
        const count = (incomplete.get(user) ?? 0) + 1;
        if (count > 8192) throw error();
        incomplete.set(user,count);
        pending++;
        await tx`INSERT INTO sync_window(user_id,library,root,anchor,used,opened,returned,state,replica,device,initial)
          VALUES (${user},${stream},${root},${anchor},${used},${opened},${returned},
            ${state==="tablet" ? "tablet" : "requested"},${replica},${device},true)`;
      }
      await tx`INSERT INTO legacy_activity VALUES (${user},${stream},${root},${anchor},${used},${opened},${returned},
        ${state},${replica},${device},${checksum},${charge},${prefix},${held})`;
    }
  }
  // Physical capacity includes all retained bytes. Count the online history
  // only once against the allowance while the client creates its v3 saves.
  await tx`UPDATE accounts a SET legacy_bytes=coalesce((SELECT sum(octet_length(bytes)+${REVISION_OVERHEAD})
    FROM legacy_ciphertext WHERE user_id=a.user_id),0)-coalesce((
    SELECT sum(charge) FROM legacy_activity WHERE user_id=a.user_id),0)`;
  let seen = 0, retained = 0;
  // Verify that every retained page really is readable via the conversion path.
  for (const {user_id:user} of owners) {
    let after: string | null = null;
    do {
      const page = await legacyPage(tx,user,after);
      for (const row of page.rows) { seen++; retained += row.bytes.length; }
      after = page.next;
    } while (after);
  }
  if (seen!==packets || retained!==bytes) throw Error("Imported packet verification failed");
  return { packets, bytes, pending };
}

async function verifyRetiredClaims(tx: SQL, env: NodeJS.ProcessEnv) {
  const dir=env.WEFT_PENDING_TRANSFER_DIR || env.WEFT_LIBRARY_UPGRADE_DIR;
  if (!dir) return;
  // A consumed claim must still have its rotated root (or the owner's fence).
  // Never import the old transfer secret or silently adopt a stale primary.
  const issuer = env.WEFT_ACCOUNT_PROVIDER_ISSUER;
  const seen = new Set<string>();
  for (const name of readdirSync(dir)) {
    if (env.WEFT_PENDING_TRANSFER_DIR && /^user_[A-Za-z0-9_-]+\.json$/.test(name)) continue;
    const match = /^([a-f0-9]{32})\.([a-f0-9]{64})\.used$/.exec(name);
    if (!issuer || !match || seen.has(match[1]!)) throw Error("Check retired transfer receipts before importing");
    const root = match[1]!;
    seen.add(root);
    const users = await tx<Owner[]>`SELECT user_id FROM account_purge_fences UNION
      SELECT user_id FROM legacy_ciphertext WHERE library=${root} AND get_byte(bytes,0)=2`;
    if (!users.some(row => Bun.SHA256.hash(JSON.stringify([issuer,root,row.user_id]),"hex")===match[2])) {
      throw Error("Missing rotated root or deletion fence for a consumed library claim");
    }
  }
}

export async function importSQLite(address: string, options: Options) {
  const { source, rollback, owners, archive, env = process.env } = options;
  if (env.WEFT_PENDING_TRANSFER_DIR && env.WEFT_LIBRARY_UPGRADE_DIR &&
      realpathSync(env.WEFT_PENDING_TRANSFER_DIR)!==realpathSync(env.WEFT_LIBRARY_UPGRADE_DIR)) {
    throw Error("Use the same private transfer directory throughout cutover");
  }
  if (!env.WEFT_PENDING_TRANSFER_DIR && env.WEFT_LIBRARY_UPGRADE_DIR && readdirSync(env.WEFT_LIBRARY_UPGRADE_DIR).some(name => !/^[a-f0-9]{32}\.[a-f0-9]{64}\.used$/.test(name))) {
    throw Error("Complete outstanding library claims in the previous release before importing");
  }
  const files=[source,rollback,...(archive ? [join(archive,"weft.db")] : [])].map(path=>realpathSync(path));
  const separate = (dir:string|undefined) => {
    if (dir && existsSync(dir) && files.some(file => !outside(file,realpathSync(dir)))) {
      throw Error("Keep legacy snapshots and rollback copies outside PostgreSQL and its archive");
    }
  };
  separate(env.WEFT_PG_DATA || env.PGDATA);
  separate(env.WEFT_BACKUP_DIR);
  rollbackCopy(source,rollback);
  using primary = LegacySnapshot.open(source);
  const previous=env.WEFT_PREVIOUS_SQLITE_PATH;
  const checkMount=()=>{
    if (!previous || previous===source && previous.startsWith("/")) return;
    const mounted=mountedSnapshot(previous);
    if (mounted && mounted!==primary.checksum) throw Error("Mounted primary differs from the selected SQLite source");
  };
  checkMount();
  using cold = archive ? LegacySnapshot.open(join(archive,"weft.db")) : undefined;
  const witness = deletionWitnessConfig(env);
  const snapshot = witness && { binding:witness.binding, rows:await witness.list() };
  const store = await CloudStore.open(address);
  try {
    return await store.sql.begin(async tx => {
      // The offline verifier may hash a large snapshot between SQL statements.
      // Keep the HTTP connection limits unchanged on every other transaction.
      await tx`SET LOCAL idle_in_transaction_session_timeout='30min'`;
      await tx`SET LOCAL statement_timeout='15min'`;
      const [data]=await tx`SELECT setting FROM pg_settings WHERE name='data_directory'`;
      separate(data?.setting);
      await tx`SELECT pg_advisory_xact_lock(1877,1)`;
      await tx`LOCK TABLE config,accounts,account_purge_fences IN ACCESS EXCLUSIVE MODE`;
      await verifySchema(tx);
      if ((await tx`SELECT 1 FROM accounts UNION ALL SELECT 1 FROM account_purge_fences
        UNION ALL SELECT 1 FROM config WHERE key NOT IN ('schema','inventory',${BACKUP_SERIES}) LIMIT 1`).length) {
        throw Error("Require an empty, never-served PostgreSQL deployment for one-shot import");
      }
      const imported = await copyAccounts(tx,primary,owners);
      const counts = await copyHistory(tx,primary,cold,imported.owners);
      // Independent intent receipts always win, including newly recorded
      // deletions that were not present at the primary's last checkpoint.
      await guardDeletionLedgerStartup(tx, env, snapshot ?? undefined);
      await verifyRetiredClaims(tx,env);
      const claims=await transfers(tx,env,true);
      if ((await tx`SELECT 1 FROM accounts a WHERE a.transfer_digest IS NULL AND left(a.user_id,5)='user_'
        AND EXISTS(SELECT 1 FROM legacy_ciphertext WHERE user_id=a.user_id)
        AND NOT EXISTS(SELECT 1 FROM credentials WHERE user_id=a.user_id)
        AND NOT EXISTS(SELECT 1 FROM library_access WHERE user_id=a.user_id) LIMIT 1`).length) {
        throw Error("Check unclaimed libraries before importing. Set WEFT_PENDING_TRANSFER_DIR to the private transfer directory.");
      }
      cold?.verify();
      primary.verify();
      checkMount();
      rollbackCopy(source,rollback);
      const [totals] = await tx`SELECT count(*)::int AS active,
        (SELECT count(*)::int FROM credentials) AS credentials,
        (SELECT count(*)::int FROM legacy_ciphertext) AS retained FROM accounts`;
      const receipt = {
        source:primary.checksum, recovery:cold?.checksum, owners, transfers:claims?.size ?? 0, ...counts, active:totals.active,
        credentials:totals.credentials, retained:totals.retained, series:primary.get(BACKUP_SERIES),
      };
      if (owners===totals.active && (imported.credentials!==totals.credentials || counts.packets!==totals.retained)) {
        throw Error("Cutover counts differ");
      }
      await tx`INSERT INTO config VALUES ('import_receipt',${JSON.stringify(receipt)})`;
      return receipt;
    });
  } finally { await store.close(); }
}

if (import.meta.main) {
  const env = process.env;
  if (!env.WEFT_DATABASE_URL || !env.WEFT_SQLITE_PRIMARY || !env.WEFT_SQLITE_ROLLBACK ||
      !env.WEFT_SQLITE_OWNERS || !/^[1-9][0-9]*$/.test(env.WEFT_SQLITE_OWNERS)) {
    throw Error("Set WEFT_DATABASE_URL, WEFT_SQLITE_PRIMARY, WEFT_SQLITE_ROLLBACK and WEFT_SQLITE_OWNERS");
  }
  try {
    console.log(JSON.stringify(await importSQLite(env.WEFT_DATABASE_URL, {
      source:env.WEFT_SQLITE_PRIMARY, rollback:env.WEFT_SQLITE_ROLLBACK, owners:Number(env.WEFT_SQLITE_OWNERS),
      ...(env.WEFT_SQLITE_RECOVERY && { archive:env.WEFT_SQLITE_RECOVERY }),
    })));
  } catch (error) {
    // Don't expose PostgreSQL credentials, SQL values or provider data.
    console.error("Cutover stopped.", error instanceof Error && error.constructor===Error ? error.message : "Check configuration and the stopped source.");
    process.exitCode=1;
  }
}

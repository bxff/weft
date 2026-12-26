import type { SQL } from "bun";
import { initializeStorageUsage } from "./storage-usage";

export const SCHEMA_VERSION = "3";
export const BACKUP_SERIES = "backup-series";
export const closed = () => Response.json({ error: "account-closed" },
  { status: 410, headers: { "cache-control": "no-store" } });

export async function config(sql: SQL, key: string): Promise<string | undefined> {
  return (await sql`SELECT value FROM config WHERE key=${key}`)[0]?.value;
}

export async function bind(sql: SQL, key: string, value: string) {
  await sql`INSERT INTO config(key,value) VALUES (${key},${value}) ON CONFLICT(key) DO NOTHING`;
  if (await config(sql, key) !== value) throw Error("Database deployment binding differs");
}

/** Verify the actual schema, including constraints, rather than silently rebuilding a lost ledger. */
async function inventory(sql: SQL) {
  const relations = await sql`SELECT c.relname, c.relkind, c.relpersistence,
    (SELECT string_agg(a.attname || ' ' || format_type(a.atttypid,a.atttypmod) || ' ' || a.attnotnull::text,
      ',' ORDER BY a.attnum) FROM pg_attribute a WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped) AS cols,
    (SELECT string_agg(pg_get_constraintdef(t.oid),',' ORDER BY t.conname)
      FROM pg_constraint t WHERE t.conrelid=c.oid) AS constraints,
    (SELECT string_agg(t.tgname || t.tgenabled::text,',' ORDER BY t.tgname) FROM pg_trigger t
      WHERE t.tgrelid=c.oid AND NOT t.tgisinternal) AS triggers
    FROM pg_class c WHERE c.relnamespace='public'::regnamespace AND c.relkind IN ('r','p','m','v','f')
    ORDER BY c.relname COLLATE "C"`;
  return relations.length ? new Bun.CryptoHasher("sha256").update(JSON.stringify(relations)).digest("hex") : null;
}

export async function verifySchema(sql: SQL) {
  if (!(await sql`SELECT to_regclass('public.config') cfg`)[0].cfg ||
      await config(sql, "schema") !== SCHEMA_VERSION || await config(sql, "inventory") !== await inventory(sql)) {
    throw Error("Relay schema changed. Check the deployment and account purge inventory.");
  }
}

/** The database is dedicated to Weft. Boot may initialize an empty deployment only. */
export async function initialize(sql: SQL, provision: (tx: SQL) => Promise<void>, fresh = true) {
  await sql.begin(async tx => {
    await tx`SELECT pg_advisory_xact_lock(1877,1)`;
    if (!fresh || await inventory(tx)) {
      // Verify before migrating. Never record an unrelated schema change as
      // trusted or recreate a missing table on an existing installation.
      await verifySchema(tx);
      const [snapshot] = await tx`SELECT 1 FROM pg_attribute WHERE attrelid='public.pack_streams'::regclass
        AND attname='shared_snapshot' AND NOT attisdropped`;
      if (!snapshot) {
        // Old view links continue syncing. A constant default avoids a
        // rewrite of the existing encrypted stream inventory.
        await tx`ALTER TABLE pack_streams ADD COLUMN shared_snapshot boolean NOT NULL DEFAULT false`;
        // Enforce one publication even while older relay instances drain.
        // Every existing row has the constant false default, so skip a scan.
        await tx`ALTER TABLE pack_streams ADD CONSTRAINT pack_streams_snapshot
          CHECK (NOT shared_snapshot OR (shared AND revision <= 1)) NOT VALID`;
      }
      const [covers] = await tx`SELECT 1 FROM pg_attribute WHERE attrelid='public.encrypted_covers'::regclass
        AND attname='renderer' AND NOT attisdropped`;
      if (!covers) {
        // Unversioned previews remain usable by existing clients. A newer
        // renderer may replace them without changing the notebook itself.
        // A rolled-back relay only writes id, tip and bytes on conflict.
        // Pin the version to the ciphertext it was actually declared on.
        await tx`ALTER TABLE encrypted_covers ADD COLUMN renderer smallint NOT NULL DEFAULT 0,
          ADD COLUMN renderer_id text`;
      }
      if (!snapshot || !covers) {
        await tx`UPDATE config SET value=${await inventory(tx)} WHERE key='inventory'`;
      }
      return;
    }
    await tx.unsafe(`
      CREATE TABLE config(key text PRIMARY KEY, value text NOT NULL);
      CREATE TABLE account_purge_fences(user_id text PRIMARY KEY, fenced_at bigint NOT NULL);
      CREATE TABLE account_manual_deletions(
        user_id text PRIMARY KEY REFERENCES account_purge_fences(user_id), provider_tag text NOT NULL,
        due_at bigint NOT NULL, attempts int NOT NULL DEFAULT 0, completed_at bigint
      );
      CREATE INDEX account_manual_deletions_due ON account_manual_deletions(provider_tag,due_at)
        WHERE completed_at IS NULL;
      CREATE TABLE accounts(
        user_id text PRIMARY KEY CHECK(length(user_id) BETWEEN 1 AND 512),
        bytes bigint NOT NULL DEFAULT 0 CHECK(bytes BETWEEN 0 AND 9007199254740991),
        legacy_bytes bigint NOT NULL DEFAULT 0 CHECK(legacy_bytes>=0),
        cover_bytes bigint NOT NULL DEFAULT 0 CHECK(cover_bytes>=0),
        quota bigint CHECK(quota BETWEEN 0 AND 9007199254740991),
        generation integer NOT NULL DEFAULT 0 CHECK(generation>=0),
        transfer_digest text CHECK(transfer_digest ~ '^[a-f0-9]{64}$'),
        deletion_pending text
      );
      CREATE FUNCTION refuse_deleted_owner() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF EXISTS (SELECT 1 FROM account_purge_fences WHERE user_id=NEW.user_id) THEN
          RAISE EXCEPTION 'Account is fenced';
        END IF;
        RETURN NEW;
      END; $$;
      CREATE TRIGGER account_gate BEFORE INSERT OR UPDATE OF user_id ON accounts
        FOR EACH ROW EXECUTE FUNCTION refuse_deleted_owner();
      CREATE TABLE credentials(
        user_id text NOT NULL REFERENCES accounts ON DELETE CASCADE, id text NOT NULL,
        kind text NOT NULL CHECK(kind IN ('device','apikey')), verifier text UNIQUE NOT NULL,
        label text NOT NULL, created_at bigint NOT NULL, last_used_at bigint, generation integer NOT NULL DEFAULT 0,
        PRIMARY KEY(user_id,id)
      );
      CREATE INDEX credentials_by_age ON credentials((coalesce(last_used_at,created_at))) WHERE kind='device';
      CREATE UNLOGGED TABLE tablet_reports(
        user_id text NOT NULL, device text NOT NULL, library text NOT NULL,
        observed_at bigint NOT NULL, bytes bytea NOT NULL, PRIMARY KEY(user_id, device),
        FOREIGN KEY(user_id, device) REFERENCES credentials(user_id, id) ON DELETE CASCADE
      );
      CREATE TABLE library_access(
        user_id text PRIMARY KEY REFERENCES accounts ON DELETE CASCADE,
        root text NOT NULL, tag text NOT NULL, envelope text NOT NULL, receipt text
      );
      CREATE TABLE encrypted_covers(
        user_id text REFERENCES accounts ON DELETE CASCADE, library text NOT NULL, tip text NOT NULL,
        id text NOT NULL, bytes bytea NOT NULL, renderer smallint NOT NULL DEFAULT 0, renderer_id text,
        PRIMARY KEY(user_id,library)
      );
      CREATE TABLE sync_window(
        user_id text REFERENCES accounts ON DELETE CASCADE, library text NOT NULL, root text NOT NULL,
        anchor text NOT NULL, used bigint NOT NULL, opened bigint NOT NULL, returned bigint NOT NULL DEFAULT 0,
        state text NOT NULL CHECK(state IN ('online','tablet','requested','returning')),
        replica text, device text, charge bigint CHECK(charge IS NULL OR (charge>0 AND state IN ('tablet','requested'))),
        initial boolean NOT NULL DEFAULT false,
        PRIMARY KEY(user_id,library), CHECK (root <> library)
      );
      CREATE INDEX window_roots ON sync_window(user_id,root);
      CREATE INDEX window_returning ON sync_window(user_id,returned) WHERE state='returning';
      CREATE INDEX window_unavailable ON sync_window(user_id,root,library) WHERE state<>'online';
      CREATE TABLE recovery_receipts(
        user_id text REFERENCES accounts ON DELETE CASCADE, stream text NOT NULL, revision bigint NOT NULL,
        backup text NOT NULL, proof text NOT NULL, PRIMARY KEY(user_id,stream)
      );
      CREATE TABLE legacy_activity(
        user_id text REFERENCES accounts ON DELETE CASCADE, library text NOT NULL, root text NOT NULL,
        anchor text NOT NULL, used bigint NOT NULL, opened bigint NOT NULL, returned bigint NOT NULL,
        state text NOT NULL, replica text, device text, checksum text, charge bigint, prefix text, pending boolean NOT NULL,
        PRIMARY KEY(user_id,library)
      );
      CREATE TABLE legacy_ciphertext(
        user_id text REFERENCES accounts ON DELETE CASCADE, library text NOT NULL, seq bigint NOT NULL,
        branch text NOT NULL, parent text NOT NULL, id text NOT NULL, bytes bytea NOT NULL,
        PRIMARY KEY(user_id,library,seq), UNIQUE(user_id,library,id)
      );
      ALTER TABLE legacy_ciphertext ALTER COLUMN bytes SET STORAGE EXTERNAL;
    `).simple();
    await provision(tx);
    await initializeStorageUsage(tx);
    // Connection pools reconnect after a PostgreSQL restart, losing session
    // locks. Protect every mutating statement (including asynchronous provider
    // jobs) using the persistent boundary and a transaction lock as well.
    await tx.unsafe(`
      CREATE FUNCTION require_open_deployment() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NOT pg_try_advisory_xact_lock_shared(1877,3) OR
           EXISTS(SELECT 1 FROM config WHERE key='recovery_boundary') THEN
          RAISE EXCEPTION 'Deployment sealed for recovery' USING ERRCODE='55006';
        END IF;
        RETURN NULL;
      END; $$;
      DO $$
      DECLARE r record;
      BEGIN
        FOR r IN SELECT relname FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind='r'
        LOOP
          EXECUTE format('CREATE TRIGGER recovery_gate BEFORE INSERT OR UPDATE OR TRUNCATE %s ON %I
            FOR EACH STATEMENT EXECUTE FUNCTION require_open_deployment()',
            CASE WHEN r.relname='config' THEN '' ELSE 'OR DELETE' END,r.relname);
        END LOOP;
      END; $$;
    `).simple();
    await tx`INSERT INTO config VALUES ('schema',${SCHEMA_VERSION}), ('inventory',${await inventory(tx)}),
      (${BACKUP_SERIES},${crypto.randomUUID()})`;
  });
}

/**
 * Shared read and exclusive write locks cover account creation, grant changes,
 * concurrent charging and deletion, including the first write to a new account.
 * Use separate two-int advisory locks for global operations.
 */
export async function lockAccount(tx: SQL, user: string, write = true) {
  if (!user || user.length > 512 || user.includes("\0")) throw Error("Account ID is required");
  if (write) await tx`SELECT pg_advisory_xact_lock(hashtextextended(${user}, 1877))`;
  else await tx`SELECT pg_advisory_xact_lock_shared(hashtextextended(${user}, 1877))`;
}

export async function isAccountFenced(tx: SQL, user: string): Promise<boolean> {
  return !!(await tx`SELECT 1 FROM account_purge_fences WHERE user_id=${user}
    UNION ALL SELECT 1 FROM accounts WHERE user_id=${user} AND deletion_pending IS NOT NULL`).length;
}

export async function authorizeAccount(tx: SQL, user: string, write: boolean) {
  if (await config(tx,"recovery_boundary")) throw Response.json({error:"Recovery in progress"},{status:503});
  await lockAccount(tx, user, write);
  if (await isAccountFenced(tx, user)) throw closed();
  if (write) await tx`INSERT INTO accounts(user_id) VALUES (${user}) ON CONFLICT DO NOTHING`;
}

export async function purge(tx: SQL, user: string, providerTag?: string) {
  await lockAccount(tx, user);
  await verifySchema(tx);
  await tx`DELETE FROM accounts WHERE user_id=${user}`;
  await tx`INSERT INTO account_purge_fences VALUES (${user},${Date.now()}) ON CONFLICT DO NOTHING`;
  // Only an explicitly bound deletion may cause provider work. Old ledger
  // entries without this marker continue to mean storage deletion alone.
  if (providerTag) {
    const [job] = await tx`INSERT INTO account_manual_deletions(user_id,provider_tag,due_at)
      VALUES (${user},${providerTag},${Date.now()}) ON CONFLICT(user_id) DO UPDATE
      SET provider_tag=account_manual_deletions.provider_tag RETURNING provider_tag`;
    if (job.provider_tag !== providerTag) throw Error("Deletion provider binding changed");
  }
}

import type { SQL } from "bun";
import type { AuthContext } from "./auth";
import { authorizeAccount, config, initialize, isAccountFenced, lockAccount, purge } from "./account-purge";
import { creemLedger, initializeBilling } from "./creem-billing";
import { guardDeletionLedgerStartup, type WitnessSnapshot } from "./offline-restore-ledger";
import { initializePacks } from "./packs";
import { initializeShares } from "./shares";
import { checkPostgres, postgres, withinTransaction } from "./postgres";

type Kind = "device" | "apikey";
export type DeviceGrant = { userId: string; via: Kind; grant: string };
type ListedGrant = { id: string; label: string; preview: string; createdAt: number; lastUsedAt: number | null };

// Keep the exact verifier format from cfc14857. No raw grant is stored.
export function encryptedVerifier(token: string) {
  return token.slice(0, 12) + Bun.SHA256.hash(token, "hex") + token.slice(-4);
}

export class CloudStore {
  readonly creem: ReturnType<typeof creemLedger>;

  private constructor(readonly sql: SQL) {
    this.creem = creemLedger(sql);
  }

  static async open(address: string, fresh = true) {
    const sql = postgres(address);
    try {
      await checkPostgres(sql);
      await initialize(sql, async tx => {
        await initializeBilling(tx);
        await initializePacks(tx);
        await initializeShares(tx);
      }, fresh);
      return new CloudStore(sql);
    } catch (error) {
      await sql.close();
      throw error;
    }
  }

  close() { return this.sql.close({ timeout: 5 }); }

  /** The HTTP credential lookup is a hint. Revalidate after the entire body
   * arrives, under the same owner lock used for revocation and the mutation. */
  transaction<T>(auth: AuthContext | {userId: string; via: "share"; expires?: never}, write: boolean, work: (tx: SQL) => Promise<T>): Promise<T> {
    return this.sql.begin(async tx => {
      await authorizeAccount(tx, auth.userId, write);
      if (auth.via === "device" || auth.via === "apikey") {
        const [grant] = await tx`SELECT c.generation AS credential,a.generation FROM credentials c JOIN accounts a USING(user_id) WHERE user_id=${auth.userId}
          AND kind=${auth.via} AND id=${auth.grant ?? ""} FOR SHARE OF c`;
        if (!grant) {
          throw Response.json({ error: "unauthorized" }, { status: 401 });
        }
        if (grant.credential !== grant.generation) throw Response.json(
          { error: "reconnect-required", generation: grant.generation }, { status: 409 });
      }
      if (auth.expires && Date.now() >= auth.expires * 1000) throw Response.json({ error: "unauthorized" }, { status: 401 });
      return work(tx);
    });
  }

  isAccountFenced(user: string) { return this.sql.begin(tx => isAccountFenced(tx, user)); }

  // Persist a hold before contacting an external witness so all workers and
  // in-flight bodies observe the same decision. A lost reply stays fenced.
  holdAccountDeletion(user: string, tag: string) {
    return this.sql.begin(async tx => {
      await lockAccount(tx, user);
      if (await isAccountFenced(tx, user)) return false;
      if (await this.creem.pending(user, tx)) {
        throw Response.json({ error: "resolve-billing-before-deletion" }, { status: 409 });
      }
      await tx`INSERT INTO accounts(user_id,deletion_pending) VALUES (${user},${tag})
        ON CONFLICT(user_id) DO UPDATE SET deletion_pending=excluded.deletion_pending`;
      return true;
    });
  }

  releaseAccountDeletion(user: string) {
    return this.sql.begin(async tx => {
      await lockAccount(tx, user);
      await tx`UPDATE accounts SET deletion_pending=NULL WHERE user_id=${user}`;
    });
  }

  guardDeletionLedgerStartup(env: NodeJS.ProcessEnv, witness?: WitnessSnapshot) {
    return this.sql.begin(tx => guardDeletionLedgerStartup(tx, env, witness));
  }

  stageAccountPurge(user: string, providerTag?: string) {
    return this.sql.begin(tx => purge(tx, user, providerTag));
  }

  async manualDeletion(user: string, tag: string): Promise<{ completed: boolean } | null> {
    return this.sql.begin(async tx => {
      return (await tx`SELECT completed_at IS NOT NULL AS completed FROM account_manual_deletions
        WHERE user_id=${user} AND provider_tag=${tag}`)[0] ?? null;
    });
  }

  async dueManualDeletions(tag: string, now: number): Promise<string[]> {
    return this.sql.begin(async tx => {
      const jobs = await tx<{user_id:string}[]>`SELECT user_id FROM account_manual_deletions
        WHERE provider_tag=${tag} AND completed_at IS NULL AND due_at<=${now} ORDER BY due_at LIMIT 4`;
      return jobs.map(job => job.user_id);
    });
  }

  async claimManualDeletion(user: string, tag: string, now: number, base: number) {
    return this.sql.begin(async tx => {
      return !!(await tx`UPDATE account_manual_deletions
        SET due_at=${now}::bigint+least(3600000,${base}::bigint*(1<<least(attempts,7))), attempts=attempts+1
        WHERE user_id=${user} AND completed_at IS NULL AND due_at<=${now} AND provider_tag=${tag}
        AND EXISTS (SELECT 1 FROM account_purge_fences WHERE user_id=${user}) RETURNING attempts`).length;
    });
  }

  async completeManualDeletion(user: string, tag: string) {
    return this.sql.begin(async tx => {
      await tx`UPDATE account_manual_deletions SET completed_at=${Date.now()}
        WHERE user_id=${user} AND provider_tag=${tag} AND completed_at IS NULL`;
    });
  }

  async getOrCreateJwtSecret() {
    const secret = await config(this.sql, "jwt_secret");
    if (secret) return secret;
    await this.sql`INSERT INTO config VALUES ('jwt_secret',${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex")})
      ON CONFLICT DO NOTHING`;
    return (await config(this.sql, "jwt_secret"))!;
  }

  private async mint(user: string, kind: Kind, label: string, tx?: SQL): Promise<{ id: string; key: string }> {
    if (!tx) return this.sql.begin(async scope => {
      await authorizeAccount(scope, user, true);
      return this.mint(user, kind, label, scope);
    });
    const id = crypto.randomUUID();
    const key = (kind === "device" ? "che_" : "chs_") + Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
    await tx`INSERT INTO credentials(user_id,id,kind,verifier,label,created_at,generation)
      VALUES (${user},${id},${kind},${encryptedVerifier(key)},${label},${Date.now()},(SELECT generation FROM accounts WHERE user_id=${user}))`;
    return { id, key };
  }

  async mintDeviceToken(user: string, label: string, tx?: SQL) { return (await this.mint(user, "device", label, tx)).key; }
  mintApiKey(user: string, label: string, tx?: SQL) { return this.mint(user, "apikey", label, tx); }

  async lookup(kind: Kind, token: string): Promise<DeviceGrant | null> {
    if (token.length !== 68 || !token.startsWith(kind === "device" ? "che_" : "chs_")) return null;
    const verifier = encryptedVerifier(token);
    return this.sql.begin(async tx => {
      const [row] = await tx`SELECT user_id,id,last_used_at FROM credentials WHERE kind=${kind} AND verifier=${verifier}`;
      if (!row) return null;
      const now = Date.now();
      if (!row.last_used_at || Number(row.last_used_at) < now - 60_000) {
        await tx`UPDATE credentials SET last_used_at=${now} WHERE user_id=${row.user_id} AND id=${row.id}
          AND (last_used_at IS NULL OR last_used_at<${now - 60_000})`;
      }
      return { userId: row.user_id, via: kind, grant: row.id };
    });
  }

  async hasDeviceGrant(user: string, digest: string, tx = this.sql) {
    return withinTransaction(this.sql, tx, async db => {
      return !!(await db`SELECT 1 FROM credentials c JOIN accounts a USING(user_id) WHERE user_id=${user} AND kind='device' AND c.generation=a.generation
        AND substr(verifier,13,64)=${digest}`).length;
    });
  }

  async pruneStaleDeviceTokens(maxAgeMs = 30 * 24 * 60 * 60 * 1000) {
    return this.sql.begin(async tx => {
      const result = await tx`DELETE FROM credentials WHERE kind='device'
        AND coalesce(last_used_at,created_at)<${Date.now()-maxAgeMs}`;
      return result.count;
    });
  }

  list(user: string, kind: Kind, tx = this.sql) {
    return withinTransaction(this.sql, tx, async db => {
      return db<ListedGrant[]>`SELECT id,label,created_at::float8 AS "createdAt",last_used_at::float8 AS "lastUsedAt",
        left(verifier,12)||'…'||right(verifier,4) AS preview, c.generation<>a.generation AS "reconnectRequired"
        FROM credentials c JOIN accounts a USING(user_id) WHERE user_id=${user} AND kind=${kind} ORDER BY created_at DESC,id`;
    });
  }

  async revoke(user: string, kind: Kind, id: string, tx?: SQL): Promise<boolean> {
    if (!tx) return this.sql.begin(async scope => {
      await authorizeAccount(scope, user, true);
      return this.revoke(user, kind, id, scope);
    });
    return !!(await tx`DELETE FROM credentials WHERE user_id=${user} AND kind=${kind} AND id=${id} RETURNING id`).length;
  }

  async usageTotal(user: string, tx = this.sql): Promise<number> {
    return withinTransaction(this.sql, tx, async db => {
      return (await db`SELECT greatest(bytes,legacy_bytes)::float8 AS bytes FROM accounts WHERE user_id=${user}`)[0]?.bytes ?? 0;
    });
  }

  async totalUsageBytes(tx = this.sql): Promise<number> {
    return withinTransaction(this.sql, tx, async db => {
      return (await db`SELECT coalesce(sum(greatest(bytes,legacy_bytes)),0)::float8 n FROM accounts`)[0].n;
    });
  }

  async userQuotaOverride(user: string, tx = this.sql): Promise<number | null> {
    return withinTransaction(this.sql, tx, async db => {
      return (await db`SELECT quota::float8 FROM accounts WHERE user_id=${user}`)[0]?.quota ?? null;
    });
  }

  async setUserQuota(user: string, bytes: number | null) {
    await this.sql.begin(async tx => {
      await authorizeAccount(tx, user, true);
      await tx`UPDATE accounts SET quota=${bytes} WHERE user_id=${user}`;
    });
  }
}

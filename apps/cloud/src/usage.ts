import type { SQL } from "bun";
import { isAbsolute } from "node:path";
import type { AuthContext } from "./auth";
import type { createCreemBilling, StoragePlan } from "./creem-billing";
import { inventoryTag, type PackContext } from "./packs";
import type { authorizeShare } from "./shares";
import { hasStorageHeadroom, HOSTED_STORAGE_RESERVE } from "./storage-headroom";
import type { CloudStore } from "./store";

type Billing = Awaited<ReturnType<typeof createCreemBilling>>;
type Guest = NonNullable<Awaited<ReturnType<typeof authorizeShare>>>;
type Need = {
  time: number; scope: string; growth: number; revision: number; held: boolean;
  guarded?: ReadonlyMap<string, number>; staged?: number;
};
type Batch = { guarded: Map<string, number>; refusal?: { need: Need; limit: number; error: Response } };
type ChargeOptions = {
  staging?: boolean; useReserve?: boolean; prior?: number; guest?: boolean; batch?: Batch; directory?: string;
};
type Counters = { quota507: number; capacity: number };
const pause = () => Response.json({ error: "server storage is full; try again when space is available", reason: "capacity" }, { status: 507 });
export const unavailable = () => Response.json({ error: "Open this item on your tablet to sync it", reason: "tablet" }, { status: 423 });
const MB = 1 << 20;
export const RETURN_GRACE = 5 * 60_000;
const reserveFor = (delta: number, limit: number, useReserve = false) =>
  !useReserve && delta > 256 * 1024 ? Math.min(8 * MB, Math.floor(limit / 100)) : 0;

export function envInt(name: string, fallback: number) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < 0) throw Error("Invalid numeric setting " + name);
  return value;
}

export async function checkStream(tx: SQL, user: string, stream: string, device?: string) {
  if ((await tx`SELECT 1 FROM sync_window WHERE user_id=${user} AND library=${stream}
      AND state!='online' AND (state!='returning' OR device IS DISTINCT FROM ${device ?? ""})`).length) {
    throw unavailable();
  }
}

async function pressureTarget(tx: SQL, user: string, scope: string) {
  const [row] = await tx<{ revision: number; held: boolean; used: number | null }[]>`
    SELECT s.revision::float8,w.charge IS NOT NULL AS held,
      CASE WHEN w.state='online' THEN w.used::float8 END AS used
    FROM pack_streams s LEFT JOIN sync_window w ON w.user_id=s.user_id AND w.library=s.stream
    WHERE s.user_id=${user} AND s.stream=${scope}`;
  return row ?? { revision: 0, held: false, used: null };
}

export class Usage {
  readonly capacity = envInt("WEFT_CAPACITY_BYTES", 0);
  private readonly defaultQuota = envInt("WEFT_QUOTA_CREATED_BYTES", 1 << 30);
  private readonly freeLimit = envInt("WEFT_FREE_SYNC_CAP_BYTES", 1 << 30);
  private readonly free = new Set(process.env.WEFT_FREE_SYNC_WINDOW_ACCOUNTS?.split(",").map(s => s.trim()).filter(Boolean));
  private readonly pressure = new Map<string, Need>();
  private readonly full = new Map<string, number>();

  private constructor(readonly store: CloudStore, readonly billing: Billing, private disk: string | null,
                      private counters: Counters, hosted: boolean) {
    if (this.free.has("*")) throw Error("Name each Free account explicitly");
    if (!hosted) this.free.clear();
    if ((this.free.size || this.billing) && this.freeLimit <= 0) throw Error("Invalid Free storage limit");
  }

  static async open(store: CloudStore, billing: Billing, counters: Counters, hosted: boolean) {
    // A separate PG container can expose a read-only path on the same volume.
    const required = hosted || envInt("WEFT_CAPACITY_BYTES", 0) > 0 || !!process.env.WEFT_PG_STORAGE_PATH;
    const disk = required
      ? process.env.WEFT_PG_STORAGE_PATH || (await store.sql`SELECT setting FROM pg_settings WHERE name='data_directory'`)[0]?.setting
      : null;
    if (required && (!disk || !isAbsolute(disk))) throw Error("Set WEFT_PG_STORAGE_PATH to a local mount on the PostgreSQL volume");
    return new Usage(store, billing, disk, counters, hosted);
  }

  get enabled() { return !!this.billing || this.free.size > 0; }

  tracks(user: string) { return !!this.billing || this.free.has(user); }

  async plan(user: string, tx = this.store.sql): Promise<StoragePlan | undefined> {
    if (this.billing) return this.billing.plan(user, tx);
    if (this.free.has(user)) return await this.store.creem.pending(user, tx) ? "unknown" : "free";
  }

  async limit(user: string, tx = this.store.sql) {
    const plan = await this.plan(user, tx);
    const override = await this.store.userQuotaOverride(user, tx);
    if (plan === "plus") return override ?? this.billing!.plusLimit;
    if (override && override > this.freeLimit) return override;
    const quota = override ?? this.defaultQuota;
    return plan ? Math.min(quota || this.freeLimit, this.freeLimit) : quota;
  }

  async report(user: string, tx = this.store.sql) {
    return { bytes: await this.store.usageTotal(user, tx), limit: await this.limit(user, tx) };
  }

  hasSpace(incoming = 0) {
    return this.disk === null || hasStorageHeadroom(this.disk, HOSTED_STORAGE_RESERVE, incoming);
  }

  capacityPause(user: string) {
    this.counters.capacity++;
    this.pressure.delete(user);
    this.full.set(user, Date.now() + 60_000);
    if (this.full.size > 4096) this.full.delete(this.full.keys().next().value!);
    return pause();
  }

  paused(user: string) { return (this.full.get(user) ?? 0) > Date.now(); }

  private remember(user: string, need: Need) {
    this.full.delete(user);
    this.pressure.set(user, need);
    if (this.pressure.size > 4096) this.pressure.delete(this.pressure.keys().next().value!);
  }

  async need(tx: SQL, user: string, limit: number) {
    const need = this.pressure.get(user);
    if (!need || Date.now() - need.time >= 60_000 || !limit) return;
    // Use the same active bytes as charge(). A retained legacy copy affects
    // the storage report, but rotating more notebooks cannot reduce it.
    const [account] = await tx`SELECT bytes::float8 FROM accounts WHERE user_id=${user}`;
    const active = account?.bytes ?? 0;
    if (active + need.growth <= limit) return;
    // A successful return changes the charge without changing the revision.
    const { revision, held, used } = await pressureTarget(tx, user, need.scope);
    if (revision !== need.revision || held !== need.held) return;
    if (need.staged !== undefined) {
      const [current] = await tx`SELECT coalesce(sum(octet_length(bytes)+64),0)::float8 AS n
        FROM pack_objects WHERE user_id=${user} AND stream=${need.scope} AND expires_at>statement_timestamp()`;
      if (current.n !== need.staged || active + current.n > limit && active + need.growth - current.n <= limit) return;
    }
    // Count only known online notebooks outside the pending transaction.
    // Directories, shares and other fixed bytes cannot fund a new upload.
    const cutoff = used ?? need.time;
    const protectedStreams = Array.from(need.guarded ?? [], ([stream, revision]) => ({ stream, revision }));
    const [budget] = await tx`WITH guarded AS (SELECT * FROM jsonb_to_recordset(${protectedStreams}::jsonb)
        AS g(stream text, revision bigint))
      SELECT EXISTS(SELECT 1 FROM guarded g LEFT JOIN pack_streams s ON s.user_id=${user} AND s.stream=g.stream
        WHERE coalesce(s.revision,0)<>g.revision) AS changed,
        (SELECT coalesce(sum(s.bytes),0)::float8 FROM sync_window w
          JOIN pack_streams s ON s.user_id=w.user_id AND s.stream=w.library
          WHERE w.user_id=${user} AND w.state='online' AND w.library<>${need.scope}
            AND w.used<${cutoff} AND w.returned<=${Date.now() - RETURN_GRACE}
            AND NOT EXISTS(SELECT 1 FROM pack_objects o WHERE o.user_id=w.user_id AND o.stream=w.library
              AND o.expires_at>now())
            AND EXISTS(SELECT 1 FROM recovery_receipts r WHERE r.user_id=w.user_id AND r.stream=w.library
              AND r.revision=s.revision)
            AND NOT EXISTS(SELECT 1 FROM guarded g WHERE g.stream=w.library)) AS movable`;
    if (!budget.changed) return { ...need, cutoff, fits: active - budget.movable + need.growth <= limit };
  }

  // Held Free history remains durable, so still occupies the physical budget.
  async physical(tx: SQL) {
    const [row] = await tx`SELECT sum(bytes)::float8 AS total FROM storage_buckets`;
    return row.total as number;
  }

  async admission(tx: SQL, user: string, growth: number, fresh: boolean, preview = false) {
    if (!this.hasSpace(growth * 2)) throw this.capacityPause(user);
    if (!this.capacity) return;
    // Keep the global critical section at commit. Expensive pack work, key
    // verification and per-owner quota decisions happen before this lock.
    await tx`SELECT pg_advisory_xact_lock(1877,2)`;
    const total = await this.physical(tx);
    const before = total - growth;
    if (before >= this.capacity * 0.85) throw this.capacityPause(user);
    if (fresh && before >= this.capacity * 0.80) {
      this.counters.capacity++;
      throw Response.json({ error: "No capacity for new accounts", reason: "capacity" }, { status: 503 });
    }
    if (total > this.capacity * (preview ? 0.80 : 0.85)) throw this.capacityPause(user);
  }

  async charge(tx: SQL, user: string, scope: string, delta: number,
               { staging, useReserve, prior = 0, guest, batch, directory }: ChargeOptions = {}) {
    if (!Number.isSafeInteger(delta)) throw Error("Invalid charge");
    if (!delta) return;
    if (batch?.refusal) {
      // Still validate the complete atomic save before recording pressure.
      // The transaction will roll back. Include every remaining stream and
      // the peak reserve needed at any step, without charging it twice.
      const { need, limit } = batch.refusal;
      need.growth = Math.max(need.growth, prior + delta + reserveFor(delta, limit, useReserve));
      return;
    }
    if (delta > 0) {
      const limit = await this.limit(user, tx);
      if (limit) {
        const [account] = await tx`SELECT bytes::float8,legacy_bytes::float8 FROM accounts WHERE user_id=${user}`;
        const reserve = reserveFor(delta, limit, useReserve);
        // Temporary uploads compete for the same remaining allowance across
        // all streams. A committed edit still takes priority over staging.
        const staged = staging ? (await tx`SELECT coalesce(sum(octet_length(bytes)+64),0)::float8 AS total,
          coalesce(sum(octet_length(bytes)+64) FILTER (WHERE stream=${scope}),0)::float8 AS own
          FROM pack_objects WHERE user_id=${user} AND expires_at>statement_timestamp()`)[0] : { total: 0, own: 0 };
        const growth = staged.own + delta + reserve;
        if (account.bytes + staged.total + delta + reserve > limit) {
          this.counters.quota507++;
          const error = Response.json({ error: "storage quota exceeded", reason: "quota", class: "created",
            usage: Math.max(account.bytes - prior, account.legacy_bytes), limit, reserved: reserve }, { status: 507 });
          // Neither a guest nor unrelated temporary uploads may displace
          // the owner's recent notebooks or supersede a pending edit.
          const overbooked = account.bytes + staged.own > limit && account.bytes + delta + reserve <= limit;
          if (!guest && !overbooked && account.bytes + growth > limit) {
            const { revision, held } = await pressureTarget(tx, user, scope);
            const guarded = directory ? new Map([[directory, (await pressureTarget(tx, user, directory)).revision]]) : batch?.guarded;
            const need = { time: Date.now(), scope, growth: growth + prior, revision, held, ...(staging && { staged: staged.own }),
              ...(guarded && { guarded }) };
            if (batch && !staging) {
              batch.refusal = { need, limit, error };
              return;
            }
            this.remember(user, need);
          }
          throw error;
        }
      }
    }
    if (!staging) await tx`UPDATE accounts SET bytes=bytes+${delta} WHERE user_id=${user}`;
    else {
      // Admitting another object replaces the prior staging request, even
      // if an expired object had exactly the same length.
      const pending = this.pressure.get(user);
      if (pending?.scope === scope && pending.staged !== undefined) this.pressure.delete(user);
    }
  }

  context(auth: AuthContext | { userId: string; via: "share" }, owner: boolean, guest?: Guest, directory?: string | null): PackContext {
    const user = auth.userId;
    const device = auth.via === "device" ? auth.grant : undefined;
    return {
      user, via: auth.via, owner, ...(device && { device }), ...(guest && { allowedStream: guest.allowedStream }),
      transaction: (write, action, stream, beforeCommit) => this.store.transaction(auth, write, async tx => {
        const generation = guest ? await guest.revalidate(tx, write) :
          (await tx`SELECT generation FROM accounts WHERE user_id=${user}`)[0]?.generation ?? 0;
        const check = async (scope: string) => {
          if (guest && scope !== guest.allowedStream) throw Response.json({ error: "access denied" }, { status: 403 });
          await checkStream(tx, user, scope, device);
        };
        let batch: Batch | undefined;
        let guardedDirectory: string | undefined;
        if (stream) {
          await check(stream);
          if (write && directory != null) {
            const match = /^([a-f0-9]{32})\/([a-f0-9]{64})$/.exec(directory);
            if (!match || stream === match[1] || guest || !(await tx`SELECT 1 FROM pack_streams
                WHERE user_id=${user} AND stream=${match[1]!} AND NOT shared AND revision>0
                AND NOT EXISTS(SELECT 1 FROM sync_window WHERE user_id=${user} AND library=${match[1]!})`).length ||
                await inventoryTag(tx, user, match[1]!) !== match[2]) {
              throw Response.json({ error: "Directory changed" }, { status: 409 });
            }
            guardedDirectory = match[1];
          }
        }
        const fresh = write && this.capacity > 0 && await this.store.usageTotal(user, tx) === 0;
        let growth = 0, charged = 0;
        const result = await action(tx, async (delta, scope, staging, smallEdits = false) => {
          if (!write) throw Error("Charge in a read transaction");
          if (scope !== stream) await check(scope);
          // Atomic commits preflight every dependency with a zero charge.
          // All must remain online for the same transaction to be retried.
          if (!delta) {
            batch ??= { guarded: new Map(stream ? [[stream, 0]] : []) };
            batch.guarded.set(scope, 0);
            return;
          }
          if (batch && !charged) {
            // Snapshot before the first publication advances its revision.
            const rows = await tx`SELECT stream,revision::float8 FROM pack_streams
              WHERE user_id=${user} AND stream IN (SELECT jsonb_array_elements_text(${[...batch.guarded.keys()]}::jsonb))`;
            for (const row of rows) batch.guarded.set(row.stream, row.revision);
          }
          if (guest && delta > 0) await guest.charge(tx, delta, staging);
          await this.charge(tx, user, scope, delta, {
            staging: !!staging, useReserve: smallEdits, prior: charged, guest: !!guest, ...(batch && { batch }),
            ...(guardedDirectory && { directory: guardedDirectory }),
          });
          if (!staging) charged += delta;
          growth += delta;
        }, generation);
        if (batch?.refusal) {
          this.remember(user, batch.refusal.need);
          throw batch.refusal.error;
        }
        if (growth > 0) await this.admission(tx, user, growth, fresh);
        beforeCommit?.();
        return result;
      }).catch(error => {
        if (guest && error instanceof Response && error.status === 507) {
          throw Response.json({ error: "shared storage limit reached" }, { status: 507 });
        }
        throw error;
      }),
    };
  }
}

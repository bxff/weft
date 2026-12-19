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
type Need = { time: number; scope: string; growth: number; revision: number };
type Counters = { quota507: number; capacity: number };
const pause = () => Response.json({ error: "server storage is full; try again when space is available", reason: "capacity" }, { status: 507 });
export const unavailable = () => Response.json({ error: "Open this item on your tablet to sync it", reason: "tablet" }, { status: 423 });
const MB = 1 << 20;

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

  async need(tx: SQL, user: string, limit: number) {
    const need = this.pressure.get(user);
    if (!need || Date.now() - need.time >= 60_000 || !limit ||
      await this.store.usageTotal(user, tx) + need.growth <= limit) return;
    const [row] = await tx`SELECT revision::float8 FROM pack_streams WHERE user_id=${user} AND stream=${need.scope}`;
    if ((row?.revision ?? 0) === need.revision) return need;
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

  /** Return a verified cold copy at its original charge without bulk reserve. */
  async charge(tx: SQL, user: string, scope: string, delta: number, staging = false, useReserve = false, prior = 0) {
    if (!Number.isSafeInteger(delta)) throw Error("Invalid charge");
    if (!delta) return;
    if (delta > 0) {
      const limit = await this.limit(user, tx);
      if (limit) {
        const [account] = await tx`SELECT bytes::float8,legacy_bytes::float8 FROM accounts WHERE user_id=${user}`;
        const reserve = !useReserve && delta > 256 * 1024 ? Math.min(8 * MB, Math.floor(limit / 100)) : 0;
        const staged = staging ? (await tx`SELECT coalesce(sum(octet_length(bytes)+64),0)::float8 AS n
          FROM pack_objects WHERE user_id=${user} AND stream=${scope} AND expires_at IS NOT NULL`)[0].n : 0;
        const growth = staged + delta + reserve;
        if (account.bytes + growth > limit) {
          this.counters.quota507++;
          this.full.delete(user);
          const [row] = await tx`SELECT revision::float8 FROM pack_streams WHERE user_id=${user} AND stream=${scope}`;
          this.pressure.set(user, { time: Date.now(), scope, growth: growth + prior, revision: row?.revision ?? 0 });
          if (this.pressure.size > 4096) this.pressure.delete(this.pressure.keys().next().value!);
          throw Response.json({ error: "storage quota exceeded", reason: "quota", class: "created",
            usage: Math.max(account.bytes - prior, account.legacy_bytes), limit, reserved: reserve }, { status: 507 });
        }
      }
    }
    if (!staging) await tx`UPDATE accounts SET bytes=bytes+${delta} WHERE user_id=${user}`;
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
          }
        }
        const fresh = write && this.capacity > 0 && await this.store.usageTotal(user, tx) === 0;
        let growth = 0, charged = 0;
        const result = await action(tx, async (delta, scope, staging, smallEdits = false) => {
          if (!write) throw Error("Charge in a read transaction");
          if (scope !== stream) await check(scope);
          if (guest && delta > 0) await guest.charge(tx, delta, staging);
          await this.charge(tx, user, scope, delta, staging, smallEdits, charged);
          if (!staging) charged += delta;
          growth += delta;
        }, generation);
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

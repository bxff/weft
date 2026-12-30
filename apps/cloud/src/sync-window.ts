import type { SQL } from "bun";
import { verifiedBackup } from "./backup-proof";
import { containsSave, inventoryTag, isStream, notifyChanges, streamProof, type PackContext } from "./packs";
import { RETURN_GRACE, Usage } from "./usage";
import { withinTransaction } from "./postgres";

const DAY = 86_400_000;
const WINDOW = 50 * DAY;
const BATCH = 8;
const PROOF_INTERVAL = 30_000;
const hash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const invalid = () => Response.json({ error: "Invalid sync window request" }, { status: 400 });
const retry = () => Response.json({ error: "Sync the library again" }, { status: 409 });

type Book = {
  root: string; anchor: string; used: number; opened: number; returned: number; initial: boolean;
  replica: string | null; device: string | null; charge: number | null; state: "online" | "tablet" | "requested" | "returning";
};
type Proof = {
  user: string; device: string; root: string; head: string; scope: string; replica: string;
  opened: number; used: number; state: Book["state"]; revision: number; generation: number; expires: number;
};
type Pressure = Awaited<ReturnType<Usage["need"]>>;

function books(tx: SQL, user: string, scope: string | string[]) {
  const match = typeof scope === "string" ? tx`library=${scope}`
    : tx`library IN (SELECT jsonb_array_elements_text(${scope}::jsonb))`;
  return tx<(Book & { library: string })[]>`SELECT library,root,anchor,used::float8,opened::float8,returned::float8,initial,
    replica,device,charge::float8,state FROM sync_window WHERE user_id=${user} AND ${match}`;
}

async function book(tx: SQL, user: string, scope: string) {
  return (await books(tx, user, scope))[0];
}

async function active(tx: SQL, user: string, scope: string) {
  const [row] = await tx`SELECT revision::float8,bytes::float8,shared,
    EXISTS (SELECT 1 FROM pack_objects WHERE user_id=${user} AND stream=${scope} AND expires_at>now()) staged
    FROM pack_streams WHERE user_id=${user} AND stream=${scope}`;
  if (row?.shared) throw invalid();
  return row as {revision:number; bytes:number; staged:boolean} | undefined;
}

async function anchored(tx: SQL, user: string, scope: string, anchor: string) {
  // A valid key change can leave a notebook's original pin in a prior generation.
  return containsSave(tx, user, scope, null, anchor);
}

async function lastBillingChange(tx: SQL, user: string) {
  const [billing] = await tx`SELECT coalesce(max(updated),0)::float8 AS since FROM creem_subscriptions WHERE user_id=${user}`;
  return billing.since as number;
}

function eligible(scope: string, entry: Book, need: Pressure, since: number) {
  if (Date.now() - entry.returned < RETURN_GRACE || need?.scope === scope || need?.guarded?.has(scope)) return false;
  if (Date.now() - Math.max(entry.used, since) >= WINDOW) return true;
  return !!need?.fits && entry.used < need.cutoff;
}

export class SyncWindow {
  private readonly proofs = new Map<string, Proof>();
  private readonly lastChecked = new Map<string, number>();
  private turn = 0;

  constructor(private usage: Usage, private directory = process.env.WEFT_BACKUP_DIR) {}

  async ready() {
    if (this.usage.enabled && !await verifiedBackup(this.usage.store.sql, this.directory)) {
      throw Error("Verify an independent PostgreSQL backup before enabling Free sync");
    }
  }

  async tracks(user: string, tx = this.usage.store.sql) {
    return this.usage.tracks(user) || withinTransaction(this.usage.store.sql, tx, async db =>
      !!(await db`SELECT 1 FROM sync_window WHERE user_id=${user} LIMIT 1`).length);
  }

  confirmingOffload(user: string, device: string, root: string, input: unknown) {
    if (!input || typeof input !== "object" || !("confirm" in input) || !Array.isArray(input.confirm)) return false;
    const proof = this.proofs.get(input.confirm[0]);
    return proof?.state === "online" && proof.user === user && proof.device === device &&
      proof.root === root && proof.expires > Date.now();
  }

  private async confirm(tx: SQL, user: string, device: string, root: string, head: string,
                        nonce: string, digest: string, limit: number, generation: number) {
    const grant = this.proofs.get(nonce);
    if (!grant || grant.user !== user || grant.device !== device || grant.root !== root || grant.head !== head ||
        grant.generation !== generation) throw retry();
    this.proofs.delete(nonce);
    const { scope, used, state, revision, expires } = grant;
    const record = await book(tx, user, scope);
    const current = await active(tx, user, scope);
    if (!record || !current || record.used !== used || record.state !== state || current.staged ||
        current.revision !== revision || expires <= Date.now() ||
        state === "returning" && record.device !== device ||
        !await anchored(tx, user, scope, record.anchor) || await streamProof(tx, user, scope, nonce) !== digest) throw retry();
    if (state === "returning") {
      // Requesting a return does not count as a successful open.
      await tx`UPDATE sync_window SET state='online',returned=${Date.now()},
        used=${grant.opened > record.opened ? Math.max(used, Math.min(grant.opened, Date.now())) : used},opened=${grant.opened},
        replica=NULL,device=NULL,initial=false WHERE user_id=${user} AND library=${scope}`;
    } else {
      const backup = await verifiedBackup(tx, this.directory);
      const [receipt] = await tx`SELECT proof FROM recovery_receipts WHERE user_id=${user} AND stream=${scope}
        AND revision=${revision} AND backup=${backup}`;
      if (!backup || !receipt || receipt.proof !== await streamProof(tx, user, scope, backup) ||
          await verifiedBackup(tx, this.directory) !== backup) {
        throw Response.json({ error: "Recovery copy not current", reason: "backup" }, { status: 409 });
      }
      // Another account may have used the remaining capacity while the
      // tablet or the backup was being verified.
      const need = await this.usage.need(tx, user, limit, true);
      if (await this.usage.plan(user, tx) !== "free" ||
          !eligible(scope, record, need, await lastBillingChange(tx, user))) throw retry();
      // Keep the complete history in PostgreSQL. Exclude held bytes from
      // the online allowance, but continue to count them against disk capacity.
      await tx`UPDATE sync_window SET state='tablet',charge=${current.bytes},device=${device},replica=${grant.replica}
        WHERE user_id=${user} AND library=${scope}`;
      await this.usage.charge(tx, user, scope, -current.bytes);
    }
    if (expires <= Date.now()) throw retry();
    return { scope, online: state === "returning" };
  }

  async handle(ctx: PackContext, root: string, input: unknown) {
    if (!input || typeof input !== "object") throw invalid();
    const { head, open, openedAt, request, items, confirm, scopes } = input as Record<string, unknown>;
    if (!hash(head) || [open, request, items, confirm].filter(x => x !== undefined).length > 1) throw invalid();
    if (openedAt !== undefined && (open === undefined || typeof openedAt !== "number" ||
        !Number.isSafeInteger(openedAt) || openedAt < 1)) throw invalid();
    if (scopes !== undefined && (!Array.isArray(scopes) || scopes.length > 8192 || !scopes.every(isStream))) throw invalid();
    const { user, device } = ctx;
    for (const [key, grant] of this.proofs) if (grant.expires <= Date.now()) this.proofs.delete(key);
    const released: string[] = [];
    const result = await ctx.transaction(true, async (tx, _, generation) => {
      if (!await this.tracks(user, tx)) return {};
      const plan = await this.usage.plan(user, tx);
      const free = plan === "free" || plan === "unknown";
      const limit = await this.usage.limit(user, tx);
      if (!(await active(tx, user, root))?.revision || await book(tx, user, root) ||
          await inventoryTag(tx, user, root) !== head) throw retry();

      const visible = new Set<string>(scopes ?? []);
      const checks: [string, string][] = [];
      const register = async (scope: string, anchor: string, opened: number, replica: string | null, action: string) => {
        if (!plan || plan !== "free" && action !== "open") return;
        if (scope === root || (await tx`SELECT 1 FROM sync_window WHERE user_id=${user} AND root=${scope}`).length) throw invalid();
        const stream = await active(tx, user, scope);
        if (stream?.staged) return;
        const exists = await anchored(tx, user, scope, anchor);
        if (!exists && (action !== "defer" || !opened || Date.now() - opened < WINDOW || stream?.revision)) return;
        const [priorUse] = await tx`SELECT used::float8,opened::float8,returned::float8 FROM legacy_activity
          WHERE user_id=${user} AND library=${scope} AND root=${root} AND NOT pending`;
        const used = priorUse?.used ?? (opened ? Math.min(opened, Date.now()) : Date.now());
        const tabletOpened = priorUse?.opened ?? (action === "open" ? 0 : opened);
        await tx`INSERT INTO sync_window(user_id,library,root,anchor,used,opened,returned,state,replica,device,initial)
          VALUES (${user},${scope},${root},${anchor},${used},${tabletOpened},
                  ${priorUse?.returned ?? 0},${exists ? "online" : "tablet"},
                  ${exists ? null : replica},${exists ? null : device},${!exists})`;
        return book(tx, user, scope);
      };

      if (confirm !== undefined) {
        if (!device || !Array.isArray(confirm) || confirm.length !== 2 || !isStream(confirm[0]) || !hash(confirm[1])) throw invalid();
        const { scope, online } = await this.confirm(tx, user, device, root, head, confirm[0], confirm[1], limit, generation);
        visible.add(scope);
        if (online) released.push(scope);
      } else if (open !== undefined) {
        if (!Array.isArray(open) || open.length !== 3 || !isStream(open[0]) || !hash(open[1]) || !hash(open[2])) throw invalid();
        const [scope, anchor, tip] = open;
        // Older clients send live opens without a timestamp. Offline retries
        // must retain their original date and cannot renew a later return.
        const now = Date.now();
        const visit = openedAt ?? now;
        if (await inventoryTag(tx, user, scope) !== tip || !await anchored(tx, user, scope, anchor)) throw retry();
        visible.add(scope);
        // A slightly fast browser can retry with the same visit. Ignore an
        // implausible future date instead of renewing it on every retry.
        if (visit > now) {
          if (visit - now <= 5 * 60_000) throw retry();
        } else {
          const entry = await book(tx, user, scope) ?? await register(scope, anchor, visit, null, "open");
          if (entry?.state !== "online") throw retry();
          await tx`UPDATE sync_window SET used=greatest(used,${visit})
            WHERE user_id=${user} AND library=${scope} AND returned<=${visit}`;
        }
      } else if (request !== undefined) {
        if (!isStream(request)) throw invalid();
        const entry = await book(tx, user, request);
        if (!entry || entry.root !== root && !visible.has(request)) throw invalid();
        visible.add(request);
        await tx`UPDATE sync_window SET state='requested' WHERE user_id=${user} AND library=${request} AND state='tablet'`;
      } else if (items !== undefined) {
        if (!device || !Array.isArray(items) || items.length > 512) throw invalid();
        type Candidate = { scope: string; replica: string; entry: Book; opened: number };
        const candidates: Candidate[] = [], returns: Candidate[] = [];
        const seen = new Set<string>();
        for (const row of items) {
          if (!Array.isArray(row) || row.length !== 5 && row.length !== 6) throw invalid();
          const [scope, anchor, replica, opened, action] = row;
          if (!isStream(scope) || !hash(anchor) || !isStream(replica) || !Number.isSafeInteger(opened) || opened < 0 ||
              !["seen","defer","open","resume"].includes(action) || seen.has(scope)) throw invalid();
          seen.add(scope);
          visible.add(scope);
        }
        // The owner lock covers this batch and scopes are unique. Existing
        // entries still go through the visit and recovery checks below.
        const known = new Map((await books(tx, user, [...seen])).map(entry => [entry.library, entry]));
        for (const row of items) {
          const [scope, anchor, replica, opened, action, legacy] = row;
          const time = opened <= Date.now() + DAY ? opened : 0;
          const entry = known.get(scope) ?? await register(scope, anchor, time, replica, action === "open" ? "seen" : action);
          if (!entry) continue;
          // An imported first upload can predate device attribution. Only
          // its original tablet survey can identify a holder before proof.
          if (entry.initial && entry.state === "tablet" && !entry.charge && !entry.device &&
              entry.root === root && entry.anchor === anchor && entry.replica === replica) {
            await tx`UPDATE sync_window SET device=${device} WHERE user_id=${user} AND library=${scope}`;
          }
          // A request or paid upgrade may normally turn a "seen" item into
          // an upload. A v2 ID cannot identify a v3 save. Wait for the same
          // tablet to bind its original pin before allowing any bytes in.
          if (row.length === 5 && entry.initial && (await tx`SELECT 1 FROM legacy_activity
              WHERE user_id=${user} AND library=${scope} AND pending AND anchor=${entry.anchor}`).length) continue;
          if (row.length === 6) {
            // Bind a deferred v2 pin once. A lost response can safely retry.
            if (!hash(legacy) || legacy===anchor || action!=="resume" || root!==entry.root ||
                (entry.state!=="online" && entry.replica!==replica) ||
                (entry.anchor!==legacy && entry.anchor!==anchor)) throw retry();
            const [pin]=await tx`SELECT root,anchor,replica FROM legacy_activity
              WHERE user_id=${user} AND library=${scope} AND pending`;
            // A tablet can retain an old local alias even when its first
            // reservation was made in v3. Accept a retry without a v2 row
            // only if the existing v3 reservation already matches exactly.
            if (pin ? pin.root!==root || pin.anchor!==legacy || pin.replica!==replica
                    : !entry.initial || entry.anchor!==anchor || entry.replica!==replica) throw retry();
            if (entry.anchor!==anchor) {
              if (!entry.initial || entry.state==="online" || (await active(tx,user,scope))?.revision) throw retry();
              await tx`UPDATE sync_window SET anchor=${anchor} WHERE user_id=${user} AND library=${scope}`;
              entry.anchor=anchor;
            }
          }
          const renewed = action === "open" && time > entry.opened &&
            (entry.state === "online" || time > entry.used && Date.now() - time < WINDOW);
          if (renewed && entry.state === "online" && await anchored(tx, user, scope, anchor)) {
            // Retain the raw tablet clock for deduplication, but never give
            // a clock running ahead more than 50 days from this survey.
            await tx`UPDATE sync_window SET used=greatest(used,${Math.min(time, Date.now())}),opened=${time}
              WHERE user_id=${user} AND library=${scope}`;
            continue;
          }
          const original = entry.root === root && entry.anchor === anchor;
          const candidate = { scope, replica, entry, opened: renewed ? time : entry.opened };
          if (entry.state === "online") {
            if (original) candidates.push(candidate);
            continue;
          }
          // A device name on a deferred upload confers no replacement rights.
          const retired = (entry.charge || entry.state === "returning") && entry.device && !(await tx`SELECT 1 FROM credentials WHERE user_id=${user}
            AND kind='device' AND id=${entry.device} AND generation=${generation}`).length;
          if (entry.state === "tablet" && entry.charge && (action === "resume" || renewed) &&
              (!original || entry.replica !== replica) && !retired) {
            await tx`UPDATE sync_window SET state='requested' WHERE user_id=${user} AND library=${scope}`;
            continue;
          }
          if (!original && ((!retired && !(entry.state === "returning" && entry.device === device)) ||
            !await anchored(tx, user, scope, anchor))) continue;
          if (entry.replica !== replica && !(retired && (entry.charge || await anchored(tx, user, scope, anchor)))) continue;
          if (entry.state === "returning" && retired) {
            await tx`UPDATE sync_window SET replica=${replica},device=${device} WHERE user_id=${user} AND library=${scope}`;
            released.push(scope);
          } else if (entry.state === "requested" || entry.state === "tablet" && (renewed || action === "resume" || !free)) {
            returns.push(candidate);
          } else if (entry.state === "returning" && entry.device === device) candidates.push(candidate);
        }

        const rank = (scope: string) => this.lastChecked.get(device + scope) ?? 0;
        const attempted = (scope: string) => {
          this.lastChecked.set(device + scope, ++this.turn);
          if (this.lastChecked.size > 32768) this.lastChecked.delete(this.lastChecked.keys().next().value!);
        };
        const [pending] = await tx`SELECT count(*)::int AS n FROM sync_window
          WHERE user_id=${user} AND state='returning' AND returned>${Date.now() - PROOF_INTERVAL}`;
        let slots = BATCH - pending.n;
        for (const { scope, replica, entry } of returns.sort((a,b) => rank(a.scope) - rank(b.scope))) {
          if (slots <= 0) break;
          const need = await this.usage.need(tx, user, limit);
          if (need?.fits && need.scope !== scope) continue;
          attempted(scope);
          try {
            // Restore a verified copy at its original charge, without bulk reserve.
            if (entry.charge) await this.usage.charge(tx, user, scope, entry.charge, { useReserve: true, returning: true });
          } catch (error) {
            if (error instanceof Response && error.status === 507) continue;
            throw error;
          }
          await tx`UPDATE sync_window SET state='returning',charge=NULL,returned=${Date.now()},device=${device},replica=${replica}
            WHERE user_id=${user} AND library=${scope}`;
          released.push(scope);
          slots--;
        }

        const need = await this.usage.need(tx, user, limit);
        // Billing can only postpone offload. Skip the archive and billing reads
        // if even the earliest possible date leaves every notebook online.
        const possible = plan === "free" && candidates.some(({ scope, entry }) =>
          entry.state === "online" && eligible(scope, entry, need, 0));
        const backup = possible ? await verifiedBackup(tx, this.directory) : null;
        const since = backup ? await lastBillingChange(tx, user) : 0;
        for (const { scope, replica, entry, opened } of candidates.sort((a,b) =>
          rank(a.scope) - rank(b.scope) || Number(b.entry.state === "returning") - Number(a.entry.state === "returning") ||
          a.entry.used - b.entry.used)) {
          if (entry.state === "online" && (!backup || !eligible(scope, entry, need, since))) continue;
          const current = await active(tx, user, scope);
          if (!current?.revision || current.staged || entry.state === "online" && !(await tx`SELECT 1 FROM recovery_receipts
            WHERE user_id=${user} AND stream=${scope} AND revision=${current.revision} AND backup=${backup}`).length) continue;
          if (entry.initial && !await anchored(tx, user, scope, entry.anchor)) continue;
          const nonce = crypto.randomUUID().replaceAll("-", "");
          this.proofs.set(nonce, { user, device, root, head, scope, replica, opened, used: entry.used,
            state: entry.state, revision: current.revision, generation, expires: Date.now() + PROOF_INTERVAL });
          if (this.proofs.size > 32768) this.proofs.delete(this.proofs.keys().next().value!);
          attempted(scope);
          checks.push([scope, nonce]);
          if (checks.length === BATCH) break;
        }
      }
      const all = scopes === undefined && items === undefined && !visible.size;
      const held = await tx<{library:string;state:string;device:string|null}[]>`
        SELECT library,state,device FROM sync_window WHERE user_id=${user} AND state!='online' AND
          (CASE WHEN ${all} THEN root=${root} ELSE library IN (SELECT jsonb_array_elements_text(${[...visible]}::jsonb)) END)
          ORDER BY library LIMIT 8193`;
      if (held.length > 8192) throw invalid();
      const status = held.map(row => [row.library, row.state === "returning" && row.device === device ? "upload" : row.state]);
      // Use the same owner boundary as GET /status. Tablet and API-key
      // clients need their own status, never peer identifiers.
      const holders = ctx.owner ? Object.fromEntries(held
        .filter(row => row.state === "tablet" && row.device)
        .map(row => [row.library, row.device])) : undefined;
      return { free, limit, status, checks, ...(holders && { holders }),
        paused: !!await this.usage.need(tx, user, limit), capacity: this.usage.paused(user) };
    });
    // A waiting reader can consume the append hint while the notebook is still held.
    // Recheck visibility only after the holder change or return proof commits.
    for (const scope of released) notifyChanges(user, scope);
    return result;
  }
}

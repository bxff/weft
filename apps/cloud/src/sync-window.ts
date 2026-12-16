import { creemLedger, type StoragePlan } from "./creem-billing";
import type { Database } from "bun:sqlite";
import type { Admission, EncryptedRevisions, Recovery } from "./encrypted-revisions";
import { withFullDurability } from "./sqlite-durability";

export type WindowBilling = { plan(user: string): StoragePlan; plusLimit: number };

const DAY = 86_400_000;
const WINDOW = 50 * DAY;
const BATCH = 8;
const PROOF_INTERVAL = 30_000;
const id = (value: unknown, length = 32): value is string =>
  typeof value === "string" && value.length === length && /^[a-f0-9]+$/.test(value);
const key = (scope: string) => Buffer.from(scope, "hex");
const invalid = () => Response.json({ error: "Invalid sync window request" }, { status: 400 });
const retry = () => Response.json({ error: "Sync the library again" }, { status: 409 });

type Book = {
  root: string; anchor: string; used: number; opened: number; returned: number;
  replica: string | null; device: string | null; charge: number | null; state: "online" | "tablet" | "requested" | "returning";
};
type Proof = {
  user: string; device: string; root: string; head: string; scope: string; replica: string;
  rootSeq: number; opened: number; used: number; state: Book["state"]; seq: number; expires: number;
};

// A pressure request is a hint to look for colder books. It never authorizes
// removal by itself. Both it and unfinished proofs expire on restart.
export class SyncWindow {
  private readonly free: Set<string>;
  private readonly cap: number;
  private readonly lastChecked = new Map<string, number>();
  private turn = 0;
  private readonly proofs = new Map<string, Proof>();
  private readonly capacity = new Map<string, number>();
  private readonly pressure = new Map<string, { scope: string; growth: number; time: number; seq: number }>();

  constructor(private db: Database, private log: EncryptedRevisions, private source: Recovery | undefined,
              env: NodeJS.ProcessEnv, hosted: boolean, private billing?: WindowBilling) {
    this.free = new Set(env.WEFT_FREE_SYNC_WINDOW_ACCOUNTS?.split(",").map(s => s.trim()).filter(Boolean));
    if (this.free.has("*")) throw Error("Name each Free account explicitly");
    if (!hosted) this.free.clear();
    const enabled = this.free.size > 0 || !!billing;
    if (enabled && !log.binary)
      throw Error("Free sync requires BLOB revision IDs. Remove WEFT_FREE_SYNC_WINDOW_ACCOUNTS for this preview database.");
    if (enabled && !source) throw Error("Set WEFT_SYNC_WINDOW_RESTORE before enrolling a Free account");
    this.cap = Number(env.WEFT_FREE_SYNC_CAP_BYTES ?? 1024 ** 3);
    if (enabled && (!Number.isSafeInteger(this.cap) || this.cap <= 0)) throw Error("Invalid Free storage limit");
  }

  tracks(user: string) {
    return !!this.billing || this.free.has(user) || !!this.db.query("SELECT 1 FROM sync_window WHERE user_id=?").get(user);
  }

  private plan(user: string) {
    if (this.billing) return this.billing.plan(user);
    if (!this.free.has(user)) return;
    // Disabling billing must not return an existing subscriber to the
    // manual Free rollout while payment reconciliation is unavailable.
    return creemLedger(this.db).pending(user) ? "unknown" : "free";
  }

  limit(user: string, quota: number, override: number | null = null) {
    const plan = this.plan(user);
    if (plan === "plus") return override ?? this.billing!.plusLimit;
    // A named storage allowance survives Free enrollment. The 50-day window still applies.
    if (override && override > this.cap) return override;
    const limit = override ?? quota;
    return plan ? Math.min(limit || this.cap, this.cap) : limit;
  }

  full(user: string) {
    this.pressure.delete(user);
    if (this.plan(user) === "free") this.capacity.set(user, Date.now() + 60_000);
  }

  refused(user: string, scope: string, growth: number) {
    this.capacity.delete(user);
    if (this.plan(user) === "free") this.pressure.set(user, { scope, growth, time: Date.now(), seq: this.log.sequence(user, scope) });
  }

  private waiting(user: string, limit: number) {
    const need = this.pressure.get(user);
    if (!need || Date.now() - need.time >= 60_000 || this.log.sequence(user, need.scope) > need.seq) return;
    const usage = this.db.query<{ bytes: number }, [string]>(
      "SELECT bytes FROM user_usage WHERE user_id=? AND class='created'").get(user)?.bytes ?? 0;
    if (usage + need.growth <= limit) return;
    const target = this.book(user, need.scope);
    return { ...need, restore: target?.state === "requested" || target?.state === "tablet",
      priority: target?.state === "online" ? target.used : need.time };
  }

  private book(user: string, scope: string) {
    return this.db.query<Book, [string, Uint8Array]>("SELECT * FROM sync_window WHERE user_id=? AND library=?")
      .get(user, key(scope));
  }

  private member(user: string, root: string, scope: string, anchor: string, opened: number,
                 replica: string | null, action: string, plan: StoragePlan | undefined, parts: string[] = []) {
    const prior = this.book(user, scope);
    // Library.add can register a notebook at a later pin in a second
    // directory. Only its original registration can authorize rotation.
    if (prior) return prior;
    // An editable open may have been queued while the account was Free.
    if (!plan || plan !== "free" && action !== "open" || this.staged(user, scope)) return;
    const exists = this.log.anchored(user, scope, anchor);
    if (!exists && (action !== "defer" || !opened || Date.now() - opened < WINDOW || this.log.head(user, scope))) return;
    // A library is never eligible as a child, including through another registration.
    if (scope === root || this.db.query("SELECT 1 FROM sync_window WHERE user_id=? AND root=?").get(user, scope))
      throw invalid();
    this.db.run(`INSERT INTO sync_window (user_id,library,root,anchor,used,opened,state,replica,prefix)
      VALUES (?,?,?,?,?,?,?,?,?)`, [user, key(scope), root, anchor, action === "open" ? Date.now() : opened || Date.now(), opened,
      exists ? "online" : "tablet", exists ? null : replica, exists ? null : JSON.stringify([...parts, anchor])]);
    return this.book(user, scope)!;
  }

  private staged(user: string, scope: string) {
    return this.db.query("SELECT 1 FROM temp.uploads WHERE user=? AND scope=? AND expires>?").get(user, scope, Date.now());
  }

  // Browsers don't report opens on Plus. A Free account has only terminal
  // subscriptions. Start the age test at the last downgrade, even for a book
  // first surveyed after cancellation. Storage pressure still uses real recency.
  private freeSince(user: string) {
    return creemLedger(this.db).forUser(user).reduce((latest, row) => Math.max(latest, row.updated), 0);
  }

  private eligible(scope: string, book: Book, limit: number, need: ReturnType<SyncWindow["waiting"]>, freeSince: number) {
    if (scope === need?.scope || Date.now() - book.returned < 5 * 60_000) return false;
    return Date.now() - Math.max(book.used, freeSince) >= WINDOW || !!need && need.growth <= limit && book.used < need.priority;
  }

  // Only a live offload proof needs a final billing lookup. Returning a
  // notebook must still work if the payment provider is unavailable.
  confirmingOffload(user: string, device: string, root: string, input: unknown) {
    if (!input || typeof input !== "object" || !("confirm" in input) || !Array.isArray(input.confirm)) return false;
    const grant = this.proofs.get(input.confirm[0]);
    return grant?.state === "online" && grant.user === user && grant.device === device &&
      grant.root === root && grant.expires > Date.now();
  }

  // Challenge every ciphertext in a stable order. The tablet's local insert
  // order may differ from both the relay and a second offline writer.
  private confirm(user: string, device: string, root: string, head: string, nonce: string, proof: string, limit: number) {
    const grant = this.proofs.get(nonce);
    if (!grant || grant.user !== user || grant.device !== device || grant.root !== root || grant.head !== head)
      throw retry();
    this.proofs.delete(nonce);
    const { scope, used, replica, state, seq, expires } = grant;
    const book = this.book(user, scope);
    // Staging a directory packet does not move its head. A refused
    // registration may need this very proof to make room for its retry.
    if (expires <= Date.now() || book?.used !== used || book.state !== state || this.log.sequence(user, scope) !== seq ||
        (state === "returning" ? book.device !== device : this.plan(user) !== "free" || !this.eligible(scope, book, limit, this.waiting(user, limit), this.freeSince(user))) ||
        this.log.sequence(user, root) !== grant.rootSeq ||
        this.staged(user, scope)) throw retry();
    const hash = new Bun.CryptoHasher("sha256").update(nonce);
    for (const row of this.db.query<{ id: Uint8Array; bytes: Uint8Array }, [string, Uint8Array]>(
      "SELECT id, bytes FROM encrypted_revisions WHERE user_id=? AND library=? ORDER BY id"
    ).iterate(user, key(scope))) hash.update(row.id).update(row.bytes);
    if (hash.digest("hex") !== proof || !this.log.anchored(user, scope, book.anchor)) throw retry();
    if (state === "returning") {
      // A request allows time to open the returned item. Only a completed
      // editable open can renew its 50 days, even after a successful return.
      const now = Date.now();
      this.db.run(`UPDATE sync_window SET state='online', returned=?, used=?, opened=?, replica=NULL, device=NULL, prefix=NULL
        WHERE user_id=? AND library=?`, [now, grant.opened > book.opened ? Math.max(used, grant.opened) : used, grant.opened, user, key(scope)]);
    } else {
      try {
        this.log.freeze(this.source!, user, scope, replica, device);
      } catch {
        // A backup can legitimately lag the tablet. Keep the live copy.
        throw Response.json({ error: "Recovery copy not current", reason: "backup" }, { status: 409 });
      }
    }
    if (expires <= Date.now()) throw retry();
    return scope;
  }

  handle(user: string, device: string | undefined, root: string, input: unknown, limit: number, admit: Admission, showHolders = false) {
    if (!input || typeof input !== "object") throw invalid();
    const { head, open, request, items, confirm, scopes } = input as Record<string, unknown>;
    if (!id(head, 64) || [open, request, items, confirm].filter(x => x !== undefined).length > 1) throw invalid();
    if (scopes !== undefined && (!Array.isArray(scopes) || scopes.length > 8192 || scopes.some(scope => !id(scope)))) throw invalid();
    const plan = this.plan(user);
    // Unknown keeps Free limits and existing copies in place. Only a
    // verified upgrade can start recalling cold books automatically.
    const free = plan === "free" || plan === "unknown";
    if (!this.tracks(user)) return {};
    for (const [nonce, grant] of this.proofs) if (grant.expires <= Date.now()) this.proofs.delete(nonce);
    return withFullDurability(this.db, () => this.db.transaction(() => {
      if (!this.log.currentDirectory(user, root, head)) throw retry();
      const checks: [string, string][] = [];
      const visible = new Set(scopes ?? []);
      if (confirm !== undefined) {
        if (!device || !Array.isArray(confirm) || confirm.length !== 2 || !id(confirm[0]) || !id(confirm[1], 64)) throw invalid();
        visible.add(this.confirm(user, device, root, head, confirm[0], confirm[1], limit));
      } else if (open !== undefined) {
        if (!Array.isArray(open) || open.length !== 3 || !id(open[0]) || !id(open[1], 64) || !id(open[2], 64)) throw invalid();
        const [scope, anchor, tip] = open;
        if (this.log.head(user, scope) !== tip || !this.log.anchored(user, scope, anchor) ||
            this.member(user, root, scope, anchor, 0, null, "open", plan)?.state !== "online")
          throw retry();
        visible.add(scope);
        this.db.run("UPDATE sync_window SET used=max(used+1,?) WHERE user_id=? AND library=?", [Date.now(), user, key(scope)]);
      } else if (request !== undefined) {
        if (!id(request)) throw invalid();
        const book = this.book(user, request);
        // A second directory may list the same notebook under a later pin.
        if (!book || book.root !== root && !visible.has(request)) throw invalid();
        visible.add(request);
        this.db.run(`UPDATE sync_window SET state='requested' WHERE user_id=? AND library=? AND state='tablet'`,
          [user, key(request)]);
      } else if (items !== undefined) {
        if (!device || !Array.isArray(items) || items.length > 512) throw invalid();
        const rootSeq = this.log.sequence(user, root);
        const candidates: { scope: string; replica: string; book: Book; opened: number }[] = [];
        const returns: { scope: string; replica: string; book: Book; active: boolean }[] = [];
        const seen = new Set<string>();
        for (const row of items) {
          if (!Array.isArray(row) || row.length < 5 || row.length > 6) throw invalid();
          const [scope, anchor, replica, opened, action, parts = []] = row;
          if (!Array.isArray(parts) || parts.length > 256 || parts.some(p => !id(p, 64)) ||
              parts.length && (action !== "defer" || new Set([...parts, anchor]).size !== parts.length + 1)) throw invalid();
          if (!id(scope) || !id(anchor, 64) || !id(replica) || !Number.isSafeInteger(opened) || opened < 0 ||
              !["seen", "defer", "open", "resume"].includes(action) || seen.has(scope)) throw invalid();
          seen.add(scope);
          visible.add(scope);
          const time = opened <= Date.now() + DAY ? opened : 0;
          // The first survey can describe a tablet's existing reading position.
          const book = this.member(user, root, scope, anchor, time, replica, action === "open" ? "seen" : action, plan, parts);
          if (!book) continue;
          // A deferred first upload has no archive proof yet. Attribute it
          // only to the original replica, including on the next legacy survey.
          if (book.state === "tablet" && !book.charge && !book.device &&
              book.root === root && book.anchor === anchor && book.replica === replica) {
            this.db.run("UPDATE sync_window SET device=? WHERE user_id=? AND library=?", [device, user, key(scope)]);
          }
          const renewed = action === "open" && time > book.opened;
          if (renewed && book.state === "online" && this.log.anchored(user, scope, anchor)) {
            this.db.run("UPDATE sync_window SET used=max(used,?), opened=? WHERE user_id=? AND library=?",
              [time, time, user, key(scope)]);
            continue;
          }
          // A different tablet can request the original holder's copy. It
          // cannot replace that copy with its own, possibly older, journal.
          if (book.state === "tablet" && book.charge && (action === "resume" || renewed) &&
              (book.replica !== replica || book.root !== root || book.anchor !== anchor)) {
            this.db.run("UPDATE sync_window SET state='requested' WHERE user_id=? AND library=?", [user, key(scope)]);
            continue;
          }
          const original = book.root === root && book.anchor === anchor;
          if (book.state === "online" && !original) continue;
          if (book.state !== "online") {
            // A display association on a deferred book grants no replacement rights.
            const retired = (book.charge || book.state === "returning") && book.device && !this.db.query("SELECT 1 FROM device_tokens WHERE user_id=? AND id=?")
              .get(user, book.device);
            // A retired holder's replacement may use a later directory pin.
            // Check that pin against the archived live branch, then against
            // the restored copy during proof. Never change the original pin.
            if (!original) {
              if (!retired && !(book.state === "returning" && book.device === device)) continue;
              const history = book.charge ? this.source?.log : this.log;
              if (!history?.anchored(user, scope, anchor)) continue;
            }
            if (book.replica !== replica && !(retired && (book.charge || this.log.anchored(user, scope, anchor)))) continue;
            if (book.state === "requested" || book.state === "tablet" && (renewed || action === "resume" || !free) ||
                book.state === "returning" && retired) {
              // Reauthentication of an interrupted upload never consumes another slot.
              if (book.state === "returning") this.log.thaw(this.source, user, scope, device, replica, admit);
              else returns.push({ scope, replica, book, active: renewed || action === "resume" });
              continue;
            }
            if (book.state !== "returning" || book.device !== device) continue;
          }
          candidates.push({ scope, replica, book, opened: renewed ? time : book.opened });
        }
        const pending = new Map([...this.proofs].filter(([, p]) => p.device === device && p.root === root &&
          p.rootSeq === rootSeq).map(([nonce, p]) => [p.scope, { nonce, p }]));
        // Rotate checks across batches even when some books never finish a
        // proof. This order is only a scheduling hint and may be forgotten.
        const rank = (scope: string) => this.lastChecked.get(device + scope) ?? 0;
        const attempted = (scope: string) => {
          const slot = device + scope;
          this.lastChecked.delete(slot);
          this.lastChecked.set(slot, ++this.turn);
          if (this.lastChecked.size > 32768) this.lastChecked.delete(this.lastChecked.keys().next().value!);
        };
        if (returns.length) {
          // A return reserves one slot through confirmation or one proof
          // interval. An interrupted tablet must not block the next one.
          const busy = this.db.query<{ n: number }, [string, number]>(
            "SELECT count(*) n FROM sync_window WHERE user_id=? AND state='returning' AND returned>?")
            .get(user, Date.now() - PROOF_INTERVAL)!.n;
          let slots = BATCH - busy;
          for (const { scope, replica, book } of returns.sort((a, b) =>
            rank(a.scope) - rank(b.scope) || Number(b.active) - Number(a.active))) {
            if (slots <= 0) break;
            // Do not take space just freed for a refused write before its
            // retry arrives. A newer sequence or timeout releases the hint.
            const need = this.waiting(user, limit - (book.charge ?? limit));
            if (need && need.growth <= limit && !need.restore) continue;
            attempted(scope);
            try {
              this.log.thaw(this.source, user, scope, device, replica, admit);
            } catch (error) {
              // A full account needs the other, colder books in this very batch.
              if (!(error instanceof Response && error.status === 507)) throw error;
            }
            slots--;
          }
        }
        const need = this.waiting(user, limit);
        const freeSince = plan === "free" ? this.freeSince(user) : 0;
        for (const { scope, replica, book, opened } of candidates.sort((a, b) =>
          rank(a.scope) - rank(b.scope) || Number(b.book.state === "returning") - Number(a.book.state === "returning")
            || a.book.used - b.book.used)) {
          if (book.state === "online" && (plan !== "free" || !this.eligible(scope, book, limit, need, freeSince))) continue;
          const seq = this.log.sequence(user, scope);
          if (!seq || this.staged(user, scope) || book.state === "online" && this.source?.log.sequence(user, scope) !== seq)
            continue;
          const existing = pending.get(scope);
          if (existing && existing.p.seq === seq && existing.p.used === book.used && existing.p.opened === opened &&
              existing.p.state === book.state && existing.p.replica === replica) {
            checks.push([scope, existing.nonce]);
          } else {
            if (existing) this.proofs.delete(existing.nonce);
            const nonce = crypto.randomUUID().replaceAll("-", "");
            this.proofs.set(nonce, { user, device, root, rootSeq, head, scope, replica, opened, used: book.used,
              state: book.state, seq, expires: Date.now() + PROOF_INTERVAL });
            checks.push([scope, nonce]);
          }
          attempted(scope);
          if (checks.length === BATCH) break;
        }
      }
      // Bound each response by the requested scopes, including the tablet's
      // proof or survey. A large library can span several such requests.
      const all = scopes === undefined && items === undefined && !visible.size;
      const filter = all ? "root=?" : "library IN (SELECT unhex(value) FROM json_each(?))";
      const held = this.db.query<{ scope: string; state: string; device: string | null }, [string, string]>(
        `SELECT lower(hex(library)) scope,state,device FROM sync_window
          WHERE user_id=? AND state!='online' AND ${filter} LIMIT 8193`
      ).all(user, all ? root : JSON.stringify([...visible]));
      if (held.length > 8192) throw invalid();
      const status = held.map(row => [row.scope, row.state === "returning" && row.device === device ? "upload" : row.state]);
      const holders = showHolders ? Object.fromEntries(held
        .filter(row => row.state === "tablet" && row.device)
        .map(row => [row.scope, row.device])) : undefined;
      return { free, limit, status, checks, ...(holders && { holders }), paused: !!this.waiting(user, limit), capacity: (this.capacity.get(user) ?? 0) > Date.now() };
    }).immediate());
  }
}

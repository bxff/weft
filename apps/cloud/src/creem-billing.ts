import { withFullDurability } from "./sqlite-durability";
import type { Database } from "bun:sqlite";
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";

type Period = "month" | "annual";
type Json = Record<string, unknown>;
type Checkout = { id: string; user_id: string; period: Period; remote_id: string | null; checkout_url: string | null };
type Subscription = {
  id: string; user_id: string; customer: string; period: Period; updated: number;
  status: string; paid_until: number;
};
type StoredSubscription = Subscription & { invoice_id: string | null; invoice_period_start: number | null };
type Invoice = { id: string; periodStart: number; reversed: boolean };
export type CreemProvider = (path: string, body?: Json) => Promise<unknown>;
export type StoragePlan = "free" | "plus" | "unknown";
const active = (row: Subscription) => row.paid_until > Date.now();
const terminal = (row: Subscription) => row.status === "canceled" || row.status === "expired";

const blocksCheckout = (row: Subscription) => !terminal(row) || active(row);
const unpaidCheckout = (state: Json) => state.status === "pending" && !state.subscription && !state.order;
const checkoutStates = new Set(["pending", "processing", "completed", "expired"]);
const subscriptionStates = new Set(["active", "scheduled_cancel", "trialing", "past_due", "unpaid", "paused", "canceled", "expired", "incomplete", "error"]);
const paidInvoiceStates = new Set(["paid", "partialRefund", "partially_refunded"]);
const acceptedInvoiceStates = new Set([...paidInvoiceStates, "refunded", "chargedBack", "chargeback"]);
const prices = { month: 399, annual: 3999 } as const;
const portalOrigins = new Set(["https://creem.io", "https://www.creem.io", "https://portal.creem.io"]);
const checkoutOrigins = new Set(["https://checkout.creem.io", "https://test-checkout.creem.io", "https://www.creem.io", "https://creem.io"]);
const maxDate = 8.64e15;

const object = (v: unknown): Json => v !== null && typeof v === "object" && !Array.isArray(v) ? v as Json : {};
const time = (v: unknown): number => {
  const ms = typeof v === "string" ? Date.parse(v) : typeof v === "number" ? v : 0;
  return Number.isSafeInteger(ms) && ms > 0 && ms <= maxDate ? ms : 0;
};
function entityId(v: unknown, prefix: string): string {
  const id = typeof v === "string" ? v : object(v).id;
  return typeof id === "string" && id.startsWith(prefix + "_") && /^[a-zA-Z0-9_-]{3,150}$/.test(id) ? id : "";
}
const checkoutIdOf = (value: unknown) => entityId(value, "ch") || entityId(value, "chk");
function urlAt(v: unknown, allowed: Set<string>): string {
  if (typeof v !== "string") throw new Error("Unexpected Creem link");
  const url = new URL(v);
  if (!allowed.has(url.origin) || url.username || url.password) throw new Error("Unexpected Creem link");
  return url.href;
}

// An account may have one link per billing period. Keep both receipt
// bindings until Creem confirms payment or expiry, even across restarts.
const checkoutTable = `CREATE TABLE IF NOT EXISTS creem_checkouts (
  id TEXT PRIMARY KEY NOT NULL, user_id TEXT NOT NULL, period TEXT NOT NULL,
  remote_id TEXT UNIQUE, checkout_url TEXT, UNIQUE(user_id, period)
)`;
// Never persist customer portal links, card details, raw events or credentials.
export function creemLedger(db: Database) {
  return {
    initialize: () => db.transaction(() => {
      db.exec(`
        ${checkoutTable};
        CREATE TABLE IF NOT EXISTS creem_subscriptions (
          id TEXT PRIMARY KEY NOT NULL, user_id TEXT NOT NULL, customer TEXT NOT NULL,
          period TEXT NOT NULL, updated INTEGER NOT NULL, status TEXT NOT NULL, paid_until INTEGER NOT NULL,
          invoice_id TEXT, invoice_period_start INTEGER
        );
        CREATE TABLE IF NOT EXISTS creem_invoice_reversals (
          user_id TEXT NOT NULL, subscription_id TEXT NOT NULL, invoice_id TEXT NOT NULL,
          PRIMARY KEY (user_id, subscription_id, invoice_id)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS creem_subscriptions_user ON creem_subscriptions(user_id);
        CREATE INDEX IF NOT EXISTS creem_customer ON creem_subscriptions(customer);
      `);
      if (!db.query("SELECT 1 FROM pragma_table_info('creem_checkouts') WHERE name='checkout_url'").get())
        db.exec("ALTER TABLE creem_checkouts ADD COLUMN checkout_url TEXT");
      // SQLite cannot drop the old inline UNIQUE(user_id). Preserve every
      // request, including a lost create response with no remote ID.
      if (db.query(`SELECT 1 FROM pragma_index_list('creem_checkouts') i WHERE i."unique"=1
          AND (SELECT group_concat(name) FROM pragma_index_info(i.name))='user_id'`).get()) {
        db.exec(`ALTER TABLE creem_checkouts RENAME TO previous_creem_checkouts;
          ${checkoutTable};
          INSERT INTO creem_checkouts SELECT id,user_id,period,remote_id,checkout_url FROM previous_creem_checkouts;
          DROP TABLE previous_creem_checkouts;`);
      }
    }).immediate(),
    bind(mode: string, issuer: string, monthly: string, annual: string) {
      const key = JSON.stringify([mode, issuer, monthly, annual]);
      withFullDurability(db, () => db.transaction(() => {
        db.run("INSERT OR IGNORE INTO config(key,value) VALUES ('creem_billing_scope',?)", [key]);
        if (db.query<{ value: string }, []>("SELECT value FROM config WHERE key='creem_billing_scope'").get()?.value !== key) {
          throw new Error("Creem billing scope differs from this relay database");
        }
      }).immediate(), "at-least-FULL");
    },
    checkoutsFor: (userId: string) => db.query<Checkout, [string]>("SELECT * FROM creem_checkouts WHERE user_id=? ORDER BY rowid DESC").all(userId),
    checkoutFor(userId: string) { return this.checkoutsFor(userId)[0] ?? null; },
    checkoutBy: (id: string) => db.query<Checkout, [string]>("SELECT * FROM creem_checkouts WHERE id=?").get(id),
    reserve(userId: string, period: Period) {
      withFullDurability(db, () => db.run("INSERT INTO creem_checkouts(id, user_id, period) VALUES (?,?,?) ON CONFLICT(user_id, period) DO NOTHING", [randomUUID(), userId, period]), "at-least-FULL");
      return this.checkoutsFor(userId).find(row => row.period === period)!;
    },
    attachCheckout(id: string, remoteId: string, url: string | null = null) {
      withFullDurability(db, () => db.run(`UPDATE creem_checkouts SET remote_id=?, checkout_url=COALESCE(checkout_url,?)
        WHERE id=? AND (remote_id IS NULL OR remote_id=?)`, [remoteId, url, id, remoteId]), "at-least-FULL");
      const row = this.checkoutBy(id);
      if (!row || row.remote_id !== remoteId) throw new Error("Checkout binding changed");
    },
    closeCheckout(id: string) {
      withFullDurability(db, () => db.run("DELETE FROM creem_checkouts WHERE id=?", [id]), "at-least-FULL");
    },
    subscription: (id: string) => db.query<Subscription, [string]>("SELECT * FROM creem_subscriptions WHERE id=?").get(id),
    forUser: (userId: string) => db.query<Subscription, [string]>("SELECT * FROM creem_subscriptions WHERE user_id=? ORDER BY paid_until DESC, updated DESC").all(userId),
    restoring() {
      return !!db.query(`SELECT 1 FROM config WHERE key='creem_restore_pending'
        AND EXISTS(SELECT 1 FROM config WHERE key='creem_billing_scope')`).get();
    },
    pending(userId: string) {
      return this.restoring() || !!this.checkoutFor(userId) || this.forUser(userId).some(blocksCheckout);
    },
    // An unpaid checkout is still Free only while the provider confirms it.
    // A lost response, processing payment or overdue renewal is inconclusive.
    plan(userId: string, unpaid?: ReadonlyMap<string, number>): StoragePlan {
      const rows = this.forUser(userId);
      if (rows.some(active)) return "plus";
      const uncertain = this.checkoutsFor(userId).some(row => (unpaid?.get(row.id) ?? 0) <= Date.now());
      return this.restoring() || uncertain || rows.some(row => !terminal(row)) ? "unknown" : "free";
    },
    publish: (row: Subscription, checkoutId: string | undefined, canWrite: (id: string) => boolean, invoice?: Invoice) => withFullDurability(db, () => db.transaction(() => {
      if (!canWrite(row.user_id)) return;
      if (db.query("SELECT 1 FROM creem_subscriptions WHERE customer=? AND user_id<>?").get(row.customer, row.user_id)) {
        throw new Error("Customer account binding mismatch");
      }
      const existing = db.query<StoredSubscription, [string]>("SELECT * FROM creem_subscriptions WHERE id=?").get(row.id);
      if (existing && (existing.user_id !== row.user_id || existing.customer !== row.customer)) throw new Error("Subscription binding mismatch");
      const invoiceKey = invoice ? [row.user_id, row.id, invoice.id] : null;
      if (invoice?.reversed && invoiceKey) {
        db.run("INSERT OR IGNORE INTO creem_invoice_reversals VALUES (?,?,?)", invoiceKey);
        // The provider may update an invoice without updating the subscription.
        db.run("UPDATE creem_subscriptions SET paid_until=0 WHERE user_id=? AND id=? AND invoice_id=?", invoiceKey);
      }
      if (invoice && existing?.invoice_period_start != null) {
        const older = invoice.periodStart < existing.invoice_period_start;
        const unordered = invoice.periodStart === existing.invoice_period_start &&
          row.updated === existing.updated && invoice.id !== existing.invoice_id;
        if (older || unordered) return;
      }
      const wasReversed = invoiceKey && db.query("SELECT 1 FROM creem_invoice_reversals WHERE user_id=? AND subscription_id=? AND invoice_id=?").get(...invoiceKey);
      db.run(`INSERT INTO creem_subscriptions
        (id,user_id,customer,period,updated,status,paid_until,invoice_id,invoice_period_start) VALUES (?,?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET period=excluded.period, updated=excluded.updated,
        status=excluded.status, paid_until=excluded.paid_until,
        invoice_id=COALESCE(excluded.invoice_id,creem_subscriptions.invoice_id),
        invoice_period_start=COALESCE(excluded.invoice_period_start,creem_subscriptions.invoice_period_start)
        WHERE excluded.updated >= creem_subscriptions.updated
          AND (creem_subscriptions.status NOT IN ('canceled','expired') OR excluded.status IN ('canceled','expired'))`,
      [row.id, row.user_id, row.customer, row.period, row.updated, row.status, wasReversed ? 0 : row.paid_until,
        invoice?.id ?? null, invoice?.periodStart ?? null]);
      if (checkoutId) db.run("DELETE FROM creem_checkouts WHERE id=? AND user_id=?", [checkoutId, row.user_id]);
    }).immediate(), "at-least-FULL"),
  };
}

export function createCreemBilling(env: NodeJS.ProcessEnv, ledger: ReturnType<typeof creemLedger>,
  isOpen: (userId: string) => boolean, diskBacked: boolean, testProvider?: CreemProvider) {
  if (env.WEFT_CREEM_ENABLED !== "1") return;
  const plusLimit = Number(env.WEFT_CREEM_PLUS_CREATED_BYTES);
  const freeLimit = Number(env.WEFT_FREE_SYNC_CAP_BYTES ?? 1024 ** 3);
  const capacity = Number(env.WEFT_CAPACITY_BYTES ?? 0);
  const origin = env.WEFT_ACCOUNT_AUTHORIZED_ORIGIN;
  const issuer = env.WEFT_ACCOUNT_PROVIDER_ISSUER;
  const apiKey = env.WEFT_CREEM_API_KEY;
  const secret = env.WEFT_CREEM_WEBHOOK_SECRET;
  const mode = env.WEFT_CREEM_MODE;
  const products = { month: env.WEFT_CREEM_MONTHLY_PRODUCT_ID, annual: env.WEFT_CREEM_ANNUAL_PRODUCT_ID };
  if (!origin || new URL(origin).origin !== origin || !origin.startsWith("https://") || !issuer ||
      !apiKey || !secret || !diskBacked || !entityId(products.month, "prod") || !entityId(products.annual, "prod") ||
      products.month === products.annual || (mode !== "test" && mode !== "live") ||
      !(mode === "test" ? env.CLERK_SECRET_KEY?.startsWith("sk_test_") : env.CLERK_SECRET_KEY?.startsWith("sk_live_"))) {
    throw new Error("Invalid Weft+ Creem billing configuration");
  }
  if (!Number.isSafeInteger(plusLimit) || plusLimit <= freeLimit || !Number.isSafeInteger(freeLimit) || freeLimit <= 0 ||
      mode === "live" && (!Number.isSafeInteger(capacity) || plusLimit >= capacity * 0.85)) {
    throw new Error("Weft+ needs more storage than Free and must fit within hosted capacity");
  }
  ledger.bind(mode, issuer, products.month!, products.annual!);
  const restoring = ledger.restoring();
  const checkoutEnabled = env.WEFT_CREEM_CHECKOUT_ENABLED === "1" && !restoring;
  const expectedMode = (v: unknown) => mode === "live" ? v === "prod" : v === "test" || v === "sandbox";
  const base = mode === "live" ? "https://api.creem.io/v1/" : "https://test-api.creem.io/v1/";
  const provider: CreemProvider = testProvider ?? (async (path, body) => {
    const response = await fetch(base + path, {
      method: body ? "POST" : "GET", headers: { "x-api-key": apiKey, "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(4_000), redirect: "error",
    });
    if (!response.ok) throw new Error("Creem request failed");
    return response.json();
  });
  const periodOf = (id: string): Period | undefined => id === products.month ? "month" : id === products.annual ? "annual" : undefined;
  const queued = new Map<string, Promise<unknown>>();
  async function serialize<T>(key: string, job: () => Promise<T>): Promise<T> {
    const next = (queued.get(key) ?? Promise.resolve()).catch(() => {}).then(job);
    queued.set(key, next);
    try { return await next; }
    finally { if (queued.get(key) === next) queued.delete(key); }
  }

  async function reconcile(id: string, bound?: Checkout) {
    return serialize("subscription:" + id, async () => {
      const sub = object(await provider("subscriptions?subscription_id=" + encodeURIComponent(id)));
      const existing = ledger.subscription(id);
      const meta = object(sub.metadata).referenceId;
      const pending = typeof meta === "string" ? ledger.checkoutBy(meta) : null;
      const owner = existing?.user_id ?? bound?.user_id ?? pending?.user_id;
      const product = entityId(sub.product, "prod");
      const period = periodOf(product);
      const customer = entityId(sub.customer, "cust");
      if (!owner || !isOpen(owner)) return;
      if (!period || !customer || sub.id !== id || !expectedMode(sub.mode) ||
          (bound && meta != null && meta !== bound.id) ||
          (bound && (bound.period !== period || bound.user_id !== owner)) ||
          (pending && (pending.user_id !== owner || (!bound && pending.period !== period))) ||
          (existing && existing.customer !== customer)) throw new Error("Invalid subscription binding");
      const updated = time(sub.updated_at);
      const status = typeof sub.status === "string" ? sub.status : "";
      if (!updated || !subscriptionStates.has(status)) throw new Error("Invalid Creem subscription state");
      let paidUntil = 0;
      let invoice: Invoice | undefined;
      const transactionId = entityId(sub.last_transaction_id, "tran");
      if (["active", "scheduled_cancel"].includes(status) && !transactionId)
        throw new Error("Missing Creem payment");
      if (transactionId && ["active", "scheduled_cancel", "past_due", "unpaid"].includes(status)) {
        const tx = object(await provider("transactions?transaction_id=" + encodeURIComponent(transactionId)));
        const from = time(tx.period_start);
        const through = time(tx.period_end);
        const paymentState = typeof tx.status === "string" ? tx.status : "";
        if (tx.id !== transactionId || entityId(tx.subscription, "sub") !== id ||
            (tx.customer != null && entityId(tx.customer, "cust") !== customer) || !expectedMode(tx.mode) ||
            tx.type !== "invoice" || tx.currency !== "USD" || tx.amount !== prices[period] || !from || through <= from ||
            !acceptedInvoiceStates.has(paymentState) ||
            (paidInvoiceStates.has(paymentState) && tx.amount_paid != null &&
              (typeof tx.amount_paid !== "number" || !Number.isSafeInteger(tx.amount_paid) || tx.amount_paid <= 0))) {
          throw new Error("Invalid Creem subscription payment state");
        }
        invoice = { id: transactionId, periodStart: from, reversed: !paidInvoiceStates.has(paymentState) };
        if (!invoice.reversed) {
          // A paid invoice may arrive just before our clock reaches its
          // start. Keep the current term and let the webhook retry.
          if (from > Date.now()) throw new Error("Creem payment period has not started");
          paidUntil = Math.min(through, time(sub.current_period_end_date) || through);
        }
      }
      ledger.publish({ id, user_id: owner, customer, period, updated, status, paid_until: paidUntil },
        bound?.id ?? pending?.id, isOpen, invoice);
    });
  }

  // Cache only the survey decision. Moving a notebook requires another
  // provider check at proof time. Losing this cache always defers rotation.
  const unpaid = new Map<string, number>();
  async function settle(checkout: Checkout, remoteId: string) {
    return serialize("settle:" + checkout.id, async () => {
      unpaid.delete(checkout.id);
      const state = object(await provider("checkouts?checkout_id=" + encodeURIComponent(remoteId)));
      const period = periodOf(entityId(state.product, "prod"));
      if (state.id !== remoteId || state.request_id !== checkout.id || !expectedMode(state.mode) ||
          !period || !checkoutStates.has(String(state.status)) ||
          (period !== checkout.period && state.status !== "completed")) {
        throw new Error("Invalid Creem checkout binding");
      }
      if (state.status === "completed") {
        const id = entityId(state.subscription, "sub");
        if (!id) throw new Error("Missing checkout subscription");
        // A bundle can change the product in this same checkout. Verify
        // the final catalogue price, subscription and invoice together.
        if (period !== checkout.period) await requireCatalog(period);
        await reconcile(id, { ...checkout, period });
      } else if (state.status === "expired") ledger.closeCheckout(checkout.id);
      else if (unpaidCheckout(state)) {
        if (unpaid.size >= 4096) unpaid.delete(unpaid.keys().next().value!);
        unpaid.set(checkout.id, Date.now() + 60_000);
      }
      return state;
    });
  }

  async function requireCatalog(period: Period) {
    const product = object(await provider("products/" + encodeURIComponent(products[period]!)));
    if (product.id !== products[period] || !expectedMode(product.mode) || product.status !== "active" ||
        product.billing_type !== "recurring" || product.currency !== "USD" || product.price !== prices[period] ||
        product.billing_period !== (period === "month" ? "every-month" : "every-year") ||
        Number(product.trial_period_days ?? 0) !== 0) throw new Error("Creem product differs from Weft pricing");
  }

  // Check every link, including ones the user left open in other tabs. A
  // processing order or a checkout without a usable link blocks new sales.
  async function inspect(userId: string) {
    const links = new Map<string, string>();
    const attempts = ledger.checkoutsFor(userId);
    await Promise.all(attempts.map(async row => {
      if (!row.remote_id) return;
      const state = await settle(row, row.remote_id);
      const url = row.checkout_url ?? state.checkout_url;
      if (unpaidCheckout(state) && url)
        links.set(row.id, urlAt(url, checkoutOrigins));
    }));
    const remaining = ledger.checkoutsFor(userId);
    const retry = remaining.find(row => !row.remote_id);
    const blocked = remaining.some(row => row.remote_id && !links.has(row.id));
    return { links, retry, blocked, pending: retry ?? remaining[0] };
  }

  function status(userId: string, { links, retry, blocked, pending }: Awaited<ReturnType<typeof inspect>>) {
    const rows = ledger.forUser(userId);
    // A second renewal can still collect even after its paid term ends.
    const open = rows.filter(blocksCheckout);
    const paid = open.filter(active);
    const current = paid[0];
    if (current) return { plan: "plus", plusLimit, period: current.period, paidThrough: current.paid_until,
      ending: current.status === "scheduled_cancel", manage: true,
      ...(open.length > 1 && { multipleSubscriptions: true, bothPaid: paid.length > 1 }),
      ...pending && { otherCheckout: true } };
    if (restoring) throw new Error("Billing reconciliation required after restore");
    const paymentDue = rows.some(row => row.status === "past_due" || row.status === "unpaid");
    return { plan: "free", plusLimit, ...paymentDue && { paymentDue }, checkout: checkoutEnabled && !blocked && open.length === 0,
      ...(open.length > 1 && { multipleSubscriptions: true }),
      ...retry && { retryPeriod: retry.period },
      ...(links.size > 1 && { bothPeriods: true }),
      // Let the tab dismiss only this prompt without storing the payment link or request ID.
      ...pending && { pendingPeriod: pending.period, pendingRef: createHash("sha256").update(pending.id).digest("hex") },
      manage: rows.length > 0 };
  }

  return {
    origin, plusLimit, checkoutEnabled,
    plan(userId: string) {
      return ledger.plan(userId, unpaid);
    },
    // Offline operator recovery. A lost create response can leave no
    // provider ID to poll, even after checkout has been disabled.
    async recoverCheckout(requestId: string, remoteId: string) {
      const pending = ledger.checkoutBy(requestId);
      if (!pending || pending.remote_id || !checkoutIdOf(remoteId) || !isOpen(pending.user_id))
        throw new Error("Expected an unresolved checkout");
      const state = await settle(pending, remoteId);
      if (state.status === "pending" || state.status === "processing") ledger.attachCheckout(requestId, remoteId);
      return state.status;
    },
    async refresh(userId: string) {
      return serialize("checkout:" + userId, async () => {
        const existing = ledger.forUser(userId).filter(blocksCheckout);
        const [attempts] = await Promise.all([
          inspect(userId), ...existing.map(row => reconcile(row.id)),
        ]);
        return status(userId, attempts);
      });
    },
    async checkout(userId: string, period: Period, email?: string) {
      return serialize("checkout:" + userId, async () => {
        if (!checkoutEnabled || !isOpen(userId)) return {};
        const { links, retry, blocked } = await inspect(userId);
        if (blocked || !isOpen(userId) || ledger.forUser(userId).some(blocksCheckout)) return {};
        // Only an idempotent retry can resolve a lost create response.
        if (retry && retry.period !== period) return { pendingPeriod: retry.period };
        const attempts = ledger.checkoutsFor(userId);
        const previous = attempts.find(row => row.period === period);
        if (previous?.remote_id) {
          const url = links.get(previous.id);
          return url ? { url, period } : {};
        }
        await requireCatalog(period);
        const rows = ledger.forUser(userId);
        if (!isOpen(userId) || rows.some(blocksCheckout)) return {};
        const pending = ledger.reserve(userId, period);
        const record = rows[0];
        const state = object(await provider("checkouts", {
          product_id: products[pending.period], request_id: pending.id, metadata: { referenceId: pending.id },
          success_url: origin + "/billing/return.html",
          ...(record ? { customer: { id: record.customer } } : email ? { customer: { email } } : {}),
        }));
        const remoteId = checkoutIdOf(state.id);
        if (!remoteId || state.request_id !== pending.id || !expectedMode(state.mode) ||
            entityId(state.product, "prod") !== products[pending.period] || !checkoutStates.has(String(state.status))) {
          throw new Error("Invalid Creem checkout response");
        }
        if (!isOpen(userId)) return {};
        const url = unpaidCheckout(state) ? urlAt(state.checkout_url, checkoutOrigins) : null;
        ledger.attachCheckout(pending.id, remoteId, url);
        if (!url) {
          await settle(pending, remoteId);
          return {};
        }
        // Payment may have started on the other link while creating this one,
        // even if its webhook has not arrived yet.
        const other = attempts.find(row => row.period !== period);
        if (other?.remote_id && ledger.checkoutBy(other.id)) {
          const latest = await settle(other, other.remote_id);
          if (!unpaidCheckout(latest) && latest.status !== "expired") return {};
        }
        if (!isOpen(userId) || ledger.forUser(userId).some(blocksCheckout)) return {};
        return { url, period };
      });
    },
    async portal(userId: string) {
      const rows = ledger.forUser(userId);
      const row = rows.find(blocksCheckout) ?? rows[0];
      if (!row) return {};
      const link = object(await provider("customers/billing", { customer_id: row.customer }));
      return { url: urlAt(link.customer_portal_link, portalOrigins) };
    },
    // Retries and manual replays are announcements, never a source of billing
    // state. Re-read the current subscription and actual payment from Creem.
    async event(raw: Uint8Array, signature: string | null): Promise<204 | 400 | 401> {
      if (!signature || !/^[0-9a-f]{64}$/i.test(signature) ||
          !timingSafeEqual(createHmac("sha256", secret).update(raw).digest(), Buffer.from(signature, "hex"))) return 401;
      let event: Json;
      try { event = object(JSON.parse(new TextDecoder().decode(raw))); }
      catch { return 400; }
      if (typeof event.eventType !== "string" || !entityId(event.id, "evt")) return 400;
      const payload = object(event.object);
      if (event.eventType === "checkout.completed") {
        const checkout = typeof payload.request_id === "string" ? ledger.checkoutBy(payload.request_id) : null;
        const id = checkoutIdOf(payload.id);
        if (checkout && id && (!checkout.remote_id || checkout.remote_id === id)) await settle(checkout, id);
        else if (restoring && !checkout) throw new Error("Unreconciled checkout");
      } else if (event.eventType.startsWith("subscription.") || event.eventType === "refund.created" || event.eventType === "dispute.created") {
        const sub = event.eventType.startsWith("subscription.") ? payload : object(payload.subscription);
        const id = entityId(sub, "sub") || entityId(payload.subscription, "sub") || entityId(object(payload.transaction).subscription, "sub");
        const meta = object(sub.metadata).referenceId;
        const pending = typeof meta === "string" ? ledger.checkoutBy(meta) : null;
        // A subscription notification may arrive first. Only the checkout
        // read can establish that the buyer switched to a bundled product.
        if (id && pending?.remote_id && periodOf(entityId(sub.product, "prod")) !== pending.period)
          await settle(pending, pending.remote_id);
        else if (id && (ledger.subscription(id) || pending)) await reconcile(id);
        else if (restoring && id) throw new Error("Unreconciled subscription");
      }
      return 204;
    },
  };
}

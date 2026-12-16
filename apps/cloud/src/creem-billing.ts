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

// The pending row holds Creem's checkout link until completion or expiry.
// Never persist customer portal links, card details, raw events or credentials.
export function creemLedger(db: Database) {
  return {
    initialize: () => db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS creem_checkouts (
          id TEXT PRIMARY KEY NOT NULL, user_id TEXT UNIQUE NOT NULL,
          period TEXT NOT NULL, remote_id TEXT UNIQUE, checkout_url TEXT
        );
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
    checkoutFor: (userId: string) => db.query<Checkout, [string]>("SELECT * FROM creem_checkouts WHERE user_id=?").get(userId),
    checkoutBy: (id: string) => db.query<Checkout, [string]>("SELECT * FROM creem_checkouts WHERE id=?").get(id),
    reserve(userId: string, period: Period) {
      withFullDurability(db, () => db.run("INSERT INTO creem_checkouts(id, user_id, period) VALUES (?,?,?) ON CONFLICT(user_id) DO NOTHING", [randomUUID(), userId, period]), "at-least-FULL");
      return this.checkoutFor(userId)!;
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
      return this.restoring() || !!this.checkoutFor(userId) || this.forUser(userId).some(row => !terminal(row) || active(row));
    },
    // An unpaid checkout is still Free only while the provider confirms it.
    // A lost response, processing payment or overdue renewal is inconclusive.
    plan(userId: string, unpaid?: string): StoragePlan {
      const rows = this.forUser(userId);
      if (rows.some(active)) return "plus";
      const checkout = this.checkoutFor(userId);
      return this.restoring() || (checkout && checkout.id !== unpaid) || rows.some(row => !terminal(row)) ? "unknown" : "free";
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
  const unpaid = new Map<string, { id: string; until: number }>();
  async function settle(checkout: Checkout, remoteId: string) {
    return serialize("settle:" + checkout.id, async () => {
      unpaid.delete(checkout.user_id);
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
      else if (state.status === "pending" && !state.subscription && !state.order) {
        if (unpaid.size >= 4096) unpaid.delete(unpaid.keys().next().value!);
        unpaid.set(checkout.user_id, { id: checkout.id, until: Date.now() + 60_000 });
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

  function status(userId: string) {
    const rows = ledger.forUser(userId);
    const current = rows.find(active);
    if (current) return { plan: "plus", plusLimit, period: current.period, paidThrough: current.paid_until,
      ending: current.status === "scheduled_cancel", manage: true };
    if (restoring) throw new Error("Billing reconciliation required after restore");
    const pending = ledger.checkoutFor(userId);
    const paymentDue = rows.some(row => row.status === "past_due" || row.status === "unpaid");
    return { plan: "free", plusLimit, ...paymentDue && { paymentDue }, checkout: checkoutEnabled && rows.every(terminal),
      // Let the tab dismiss only this prompt without storing the payment link or request ID.
      ...pending && { pendingPeriod: pending.period, pendingRef: createHash("sha256").update(pending.id).digest("hex") },
      manage: rows.length > 0 };
  }

  return {
    origin, plusLimit, checkoutEnabled,
    plan(userId: string) {
      const check = unpaid.get(userId);
      return ledger.plan(userId, check && check.until > Date.now() ? check.id : undefined);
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
      const pending = ledger.checkoutFor(userId);
      if (pending?.remote_id) {
        const remote = await settle(pending, pending.remote_id);
        const current = status(userId);
        // A recovered checkout can have a provider ID but no usable link.
        // Continue polling it without suggesting a second payment.
        if ("pendingPeriod" in current && current.pendingPeriod &&
            (remote.status !== "pending" || !pending.checkout_url && !remote.checkout_url))
          return { ...current, checkout: false };
        return current;
      }
      const existing = ledger.forUser(userId).find(row => !terminal(row) || active(row));
      if (existing) await reconcile(existing.id);
      return status(userId);
    },
    async checkout(userId: string, period: Period, email?: string) {
      return serialize("checkout:" + userId, async () => {
        if (!checkoutEnabled || !isOpen(userId)) return {};
        let pending = ledger.checkoutFor(userId);
        if (pending?.remote_id) {
          const state = await settle(pending, pending.remote_id);
          if (state.status === "pending") {
            if (pending.period !== period) return { pendingPeriod: pending.period };
            // Retrieval verifies the binding and status but can omit the link.
            const link = pending.checkout_url ?? state.checkout_url;
            return link ? { url: urlAt(link, checkoutOrigins), period } : { pendingPeriod: pending.period };
          }
          if (state.status !== "expired") return {};
          pending = null;
        }
        if (!isOpen(userId) || !ledger.forUser(userId).every(terminal)) return {};
        // A lost checkout response still has a durable request ID. Never
        // send an annual buyer to the previous monthly checkout or vice versa.
        if (pending && pending.period !== period) return { pendingPeriod: pending.period };
        await requireCatalog(period);
        if (!isOpen(userId)) return {};
        const rows = ledger.forUser(userId);
        if (!rows.every(terminal)) return {};
        pending = ledger.reserve(userId, period);
        if (pending.period !== period) return { pendingPeriod: pending.period };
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
        const url = state.status === "pending" ? urlAt(state.checkout_url, checkoutOrigins) : null;
        ledger.attachCheckout(pending.id, remoteId, url);
        if (state.status !== "pending") {
          await settle(pending, remoteId);
          return {};
        }
        return { url: url!, period };
      });
    },
    async portal(userId: string) {
      const row = ledger.forUser(userId)[0];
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

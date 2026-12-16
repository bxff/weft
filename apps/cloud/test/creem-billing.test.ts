import { expect, setSystemTime, test } from "bun:test";
import { Database } from "bun:sqlite";
import { CloudStore } from "../src/store";
import { createHmac, generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { provisionLedger, restoreWithLedger, RESTORE_LEDGER_KEY } from "../src/offline-restore-ledger";
import { libraryId, revision, seedRevision } from "./revision-fixture";
import { REVISION_OVERHEAD } from "../src/encrypted-revisions";
import { startCloud } from "../src/server";
import { createCreemBilling, type CreemProvider } from "../src/creem-billing";

const origin = "https://weft-fixture.example";
const issuer = "https://clerk-fixture.example";
const secret = "fixture-webhook-verifier";
const owner = "user_own";
const stranger = "user_stranger";
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const publicPem = publicKey.export({ type: "spki", format: "pem" }).toString();

const free = 4096, plus = 16384;

function auth(sub = owner, claims: Record<string, string> = {}) {
  const encode = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const iat = Math.floor(Date.now() / 1000);
  const token = encode({ alg: "RS256", typ: "JWT", kid: "fixture" }) + "." +
    encode({ sub, sid: "sess_fixture", fva: [0, -1], iat, nbf: iat - 10, exp: iat + 90, iss: issuer, azp: origin, ...claims });
  return "Bearer " + token + "." + sign("RSA-SHA256", Buffer.from(token), privateKey).toString("base64url");
}

function fixture(flags: NodeJS.ProcessEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), "weft-creem-test-"));
  const db = join(dir, "relay.db"), ledger = join(dir, "ledger.db");
  const deployment = "creem-fixture";
  provisionLedger(ledger, deployment);
  const store = new CloudStore(db);
  const root = "ab".repeat(16);
  const head = revision(10);
  const child = seedRevision(store, owner, 1);
  store.encrypted.append(owner, { ...head, library: root, branch: root }, () => null);
  store["db"].run("INSERT INTO config VALUES (?, ?)", [RESTORE_LEDGER_KEY, deployment]);
  const archive = join(store.backup(join(dir, "backup")), "weft.db");
  store.close();
  const rawEnv: NodeJS.ProcessEnv = {
    HOST: "127.0.0.1", WEFT_PASSWORD: undefined, CLERK_SECRET_KEY: "sk_test_fixture",
    WEFT_ACCOUNT_AUTHORIZED_ORIGIN: origin, WEFT_ACCOUNT_PROVIDER_ISSUER: issuer,
    WEFT_SYNC_WINDOW_RESTORE: archive, WEFT_DELETION_LEDGER_PATH: ledger,
    WEFT_DELETION_DEPLOYMENT: deployment, WEFT_DELETION_MIN_GENERATION: "0", WEFT_ACCOUNT_DELETION: "1",
    WEFT_FREE_SYNC_WINDOW_ACCOUNTS: undefined, WEFT_FREE_SYNC_CAP_BYTES: String(free), WEFT_CREEM_PLUS_CREATED_BYTES: String(plus),
    WEFT_CREEM_ENABLED: "1", WEFT_CREEM_CHECKOUT_ENABLED: "1",
    WEFT_CREEM_MODE: "test", WEFT_CREEM_API_KEY: "fixture-api-token", WEFT_CREEM_WEBHOOK_SECRET: secret,
    WEFT_CREEM_MONTHLY_PRODUCT_ID: "prod_monthly", WEFT_CREEM_ANNUAL_PRODUCT_ID: "prod_annual",
    ...flags,
  };
  const savedEnv = { ...process.env };
  const set = (k: string, v: string | undefined) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };
  for (const [k, v] of Object.entries(rawEnv)) set(k, v);
  type Data = Record<string, unknown>;
  const checkouts = new Map<string, Data>();
  const subscriptions = new Map<string, Data>(), invoices = new Map<string, Data>();
  const requests = new Map<string, string>();
  const calls: { path: string; body: Data | undefined }[] = [];
  const from = Date.now() - 60_000;
  const end = Date.now() + 86400_000;
  const sub: Data = {
    id: "sub_fixture", product: "prod_monthly", customer: "cust_fixture", mode: "test",
    status: "active", current_period_end_date: new Date(end).toISOString(),
    last_transaction_id: "tran_fixture", updated_at: new Date().toISOString(),
  };
  const tx: Data = {
    id: "tran_fixture", subscription: "sub_fixture", customer: "cust_fixture", mode: "test",
    currency: "USD", amount: 399, type: "invoice", status: "paid", period_start: from, period_end: end,
  };
  const faults = { transactionDown: false, wrongPrice: false, lostCheckout: false, providerDown: false, outbound: false, duringCreate: undefined as (() => void) | undefined };
  const fakeProvider: CreemProvider = async (path, body) => {
    calls.push({ path, body });
    if (faults.providerDown || faults.transactionDown && path.startsWith("transactions?")) throw new Error("fixture provider is offline");
    if (/^products\/prod_(monthly|annual)$/.test(path)) {
      const id = path.split("/")[1];
      const monthly = id === "prod_monthly";
      return { id, mode: "test", status: "active", currency: "USD", price: faults.wrongPrice ? 1 : monthly ? 399 : 3999,
        billing_type: "recurring", billing_period: monthly ? "every-month" : "every-year" };
    }
    if (path === "checkouts") {
      faults.duringCreate?.();
      const request = body!.request_id as string;
      let id = requests.get(request);
      if (!id) {
        id = (body!.product_id === "prod_annual" ? "chk" : "ch") + "_fixture_" + (requests.size + 1);
        requests.set(request, id);
        checkouts.set(id, { id, request_id: request, product: body!.product_id, mode: "test", status: "pending",
          checkout_url: faults.outbound ? "https://checkout.creem.io.example.invalid/" : "https://checkout.creem.io/" + id, });
      }
      if (faults.lostCheckout) { faults.lostCheckout = false; throw new Error("fixture lost checkout response"); }
      return checkouts.get(id)!;
    }
    if (path.startsWith("checkouts?")) return { ...checkouts.get(path.split("=")[1]!), checkout_url: undefined };
    if (path.startsWith("subscriptions?")) return { ...(subscriptions.get(path.split("=")[1]!) ?? sub) };
    if (path.startsWith("transactions?")) return { ...(invoices.get(path.split("=")[1]!) ?? tx) };
    if (path === "customers/billing") return { customer_portal_link: "https://creem.io/portal/fixture-only" };
    throw new Error("Unexpected fixture call");
  };
  const start = (path = db) => startCloud({ port: 0, db: path, testAccountDeletionRetryMs: 3600_000,
    testClerkJwtKey: publicPem, testCreemProvider: fakeProvider });
  const clean = () => {
    rmSync(dir, { recursive: true, force: true });
    for (const k of Object.keys(rawEnv)) set(k, savedEnv[k]);
  };
  let relay: ReturnType<typeof startCloud>;
  try { relay = start(); } catch (e) { clean(); throw e; }
  function request(path: string, payload?: unknown, bearer = auth(), from = origin) {
    return fetch("http://127.0.0.1:" + relay.port + "/api/account/creem/" + path, {
      method: "POST", body: payload === undefined ? null : JSON.stringify(payload),
      headers: { origin: from, authorization: bearer },
    });
  }
  function event(type: string, payload: unknown, valid = true, id = "evt_fixture") {
    const body = JSON.stringify({ id, eventType: type, object: payload });
    const signature = createHmac("sha256", valid ? secret : "wrong-fixture-secret").update(body).digest("hex");
    return fetch("http://127.0.0.1:" + relay.port + "/api/creem/webhook", {
      method: "POST", body, headers: { "creem-signature": signature },
    });
  }
  function complete(id = [...checkouts.keys()].at(-1)!) {
    const checkout = checkouts.get(id)!;
    checkout.status = "completed";
    checkout.subscription = sub.id;
    sub.metadata = { referenceId: checkout.request_id };
    sub.product = checkout.product;
    tx.amount = checkout.product === "prod_annual" ? 3999 : 399;
    return { id, request_id: checkout.request_id };
  }
  return { request, event, complete, sub, tx, subscriptions, invoices, calls, faults, checkouts, requests, end, fakeProvider,
    get store() { return relay.store; },
    child, root, head,
    raw(path: string, method = "GET", body?: string | Uint8Array<ArrayBuffer>, headers = {}) {
      return fetch("http://127.0.0.1:" + relay.port + path, {
        method, body: body ?? null, headers: { origin, authorization: auth(), ...headers },
      });
    },
    async usage() {
      const result = await this.raw("/api/account/library", "POST", "null");
      return (await result.json()).usage;
    },
    restart(path = db) { relay.stop(); relay.store.close(); relay = start(path); },
    dir, ledger, deployment,
    close() { relay.stop(); relay.store.close(); clean(); },
  };
}

test("disabled billing neither contacts Creem nor exposes UI authority", async () => {
  const f = fixture({ WEFT_CREEM_ENABLED: "0" });
  try {
    expect(await (await f.raw("/api/health")).json()).toMatchObject({ creemBilling: false, creemCheckout: false });
    expect((await f.request("status")).status).toBe(404);
    expect((await f.event("subscription.paid", f.sub)).status).toBe(404);
    expect(f.calls).toHaveLength(0);
  } finally { f.close(); }
});

test("a new checkout passes the email only as a billing hint", async () => {
  const f = fixture();
  try {
    const email = "person+weft@example.com";
    expect((await f.request("checkout", { period: "month", email })).status).toBe(200);
    const body = f.calls.find(call => call.path === "checkouts")!.body!;
    expect(body.customer).toEqual({ email });
    expect(body.metadata).toEqual({ referenceId: body.request_id });
  } finally { f.close(); }
});

test("checkout requires Clerk origin and exact planned product; retry is one durable checkout", async () => {
  const f = fixture();
  try {
    expect(await (await f.raw("/api/health")).json()).toMatchObject({ creemBilling: true, creemCheckout: true });
    const status = await f.request("status");
    expect(status.headers.get("cache-control")).toContain("no-store");
    expect(await status.json()).toMatchObject({ plan: "free", plusLimit: plus, checkout: true, manage: false });
    for (const [token, from, status] of [
      [auth(), "https://other.example", 404],
      [auth(owner, { iss: "https://other-issuer.example" }), origin, 404],
      [auth(owner, { azp: "https://other.example" }), origin, 404],
      [auth(owner, { act: "fixture-delegated" }), origin, 404],
      ["Bearer dev:someone", origin, 401],
    ] as const) expect((await f.request("checkout", { period: "month" }, token, from)).status).toBe(status);
    expect((await f.request("checkout", { period: "bogus" })).status).toBe(400);
    expect(f.calls).toHaveLength(0);
    f.faults.wrongPrice = true;
    expect((await f.request("checkout", { period: "month" })).status).toBe(503);
    expect(f.requests.size).toBe(0);
    f.faults.wrongPrice = false;
    f.faults.lostCheckout = true;
    expect((await f.request("checkout", { period: "month" })).status).toBe(503);
    f.restart();
    const wrongPeriod = async () => {
      const response = await f.request("checkout", { period: "annual" });
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ pendingPeriod: "month" });
    };
    await wrongPeriod(); // No remote ID yet.
    expect(await (await f.request("status")).json()).toMatchObject({ retryPeriod: "month", checkout: true });
    const created = await f.request("checkout", { period: "month" });
    expect(created.status).toBe(200);
    const repeats = f.calls.filter(c => c.path === "checkouts").map(c => c.body);
    expect(repeats).toHaveLength(2);
    expect(repeats[0]).toEqual(repeats[1]);
    expect(f.requests.size).toBe(1);
    f.restart();
    expect(await (await f.request("checkout", { period: "month" })).json()).toEqual(await created.json());
    expect(f.calls.filter(c => c.path === "checkouts")).toHaveLength(2);
    const checkout = f.checkouts.get("ch_fixture_1")!;
    const ref = (await (await f.request("status")).json()).pendingRef;
    expect(ref).toMatch(/^[0-9a-f]{64}$/);
    expect((await (await f.request("status")).json()).pendingRef).toBe(ref);
    checkout.status = "expired";
    expect(await (await f.request("checkout", { period: "annual" })).json()).toMatchObject({ period: "annual" });
    expect(f.requests.size).toBe(2);
    expect((await (await f.request("status")).json()).pendingRef).not.toBe(ref);
  } finally { f.close(); }
});

test("the old checkout migrates in place and both periods reuse one link across switches and restarts", async () => {
  const f = fixture();
  try {
    const buy = async (period: string) => (await f.request("checkout", { period })).json();
    const monthly = await buy("month");
    f.store["db"].exec(`ALTER TABLE creem_checkouts RENAME TO tmp_checkout;
      CREATE TABLE creem_checkouts (id TEXT PRIMARY KEY NOT NULL, user_id TEXT UNIQUE NOT NULL,
        period TEXT NOT NULL, remote_id TEXT UNIQUE, checkout_url TEXT);
      INSERT INTO creem_checkouts SELECT * FROM tmp_checkout;
      DROP TABLE tmp_checkout;`);
    f.restart();
    const [first, second] = await Promise.all([buy("annual"), buy("annual")]);
    expect(first).toEqual({ period: "annual", url: "https://checkout.creem.io/chk_fixture_2" });
    expect(second).toEqual(first);
    expect(await buy("month")).toEqual(monthly);
    f.restart();
    expect(await buy("annual")).toEqual(first);
    expect(f.calls.filter(c => c.path === "checkouts")).toHaveLength(2);
    expect(f.store.creem.checkoutsFor(owner)).toHaveLength(2);
    expect(await (await f.request("status")).json()).toMatchObject({ checkout: true, bothPeriods: true });
    expect(f.store.creem.pending(owner)).toBe(true);
    const old = f.checkouts.get("ch_fixture_1")!;
    old.order = "ord_processing";
    expect(await (await f.request("status")).json()).toMatchObject({ checkout: false });
    expect((await f.request("checkout", { period: "annual" })).status).toBe(409);
    delete old.order;
    old.status = "processing";
    expect((await f.request("checkout", { period: "annual" })).status).toBe(409);
    old.status = "expired";
    expect(await buy("annual")).toEqual(first);
    expect(f.store.creem.pending(owner)).toBe(true);
    expect(f.store.creem.checkoutsFor(owner)).toHaveLength(1);
  } finally { f.close(); }
});

test("payment on the original link during a switch blocks redirect even without a webhook", async () => {
  const f = fixture();
  try {
    await f.request("checkout", { period: "month" });
    f.faults.duringCreate = () => f.complete("ch_fixture_1");
    const response = await f.request("checkout", { period: "annual" });
    expect(response.status).toBe(409);
    expect(await response.json()).not.toHaveProperty("url");
    expect(await (await f.request("status")).json()).toMatchObject({
      plan: "plus", period: "month", otherCheckout: true,
    });
    expect(f.store.creem.checkoutFor(owner)?.period).toBe("annual");
  } finally { f.close(); }
});

test("an earlier link can still be paid and a second receipt is surfaced without doubling storage", async () => {
  const f = fixture();
  try {
    await f.request("checkout", { period: "annual" });
    await f.request("checkout", { period: "month" });
    const first = f.complete("chk_fixture_1");
    f.sub.current_period_end_date = f.tx.period_end = f.end + 364 * 86400_000;
    expect((await f.event("checkout.completed", first)).status).toBe(204);
    expect((await f.request("checkout", { period: "month" })).status).toBe(409);
    expect(f.store.creem.checkoutsFor(owner)).toHaveLength(1);
    f.subscriptions.set(String(f.sub.id), { ...f.sub });
    f.invoices.set(String(f.tx.id), { ...f.tx });
    f.sub.id = f.tx.subscription = "sub_second";
    f.sub.customer = f.tx.customer = "cust_second";
    f.sub.current_period_end_date = f.tx.period_end = f.end;
    f.sub.last_transaction_id = f.tx.id = "tran_second";
    const second = f.complete("ch_fixture_2");
    expect((await f.event("subscription.paid", f.sub)).status).toBe(204);
    expect((await f.event("checkout.completed", second)).status).toBe(204);
    f.restart();
    expect(await (await f.request("status")).json()).toMatchObject({
      plan: "plus", multipleSubscriptions: true, bothPaid: true, usage: { limit: plus },
    });
    // The second customer can still incur a renewal while the first has
    // paid coverage. A portal for one customer cannot manage the other.
    setSystemTime(f.end + 1);
    f.sub.updated_at = Date.now();
    for (const status of ["past_due", "unpaid"]) {
      f.sub.status = status;
      expect(await (await f.request("status")).json()).toMatchObject({
        plan: "plus", multipleSubscriptions: true, bothPaid: false, usage: { limit: plus },
      });
      expect((await f.request("checkout", { period: "month" })).status).toBe(409);
    }
    f.sub.status = "canceled";
    expect(await (await f.request("status")).json()).not.toHaveProperty("multipleSubscriptions");
    expect(f.store.creem.checkoutsFor(owner)).toHaveLength(0);
    expect(f.store.creem.forUser(owner)).toHaveLength(2);
    expect(f.requests.size).toBe(2);
  } finally { setSystemTime(); f.close(); }
});

test("signed announcements resolve only linked payments, renewals, scheduled cancellation and revoked periods", async () => {
  const f = fixture();
  try {
    await f.request("checkout", { period: "month" });
    const completed = f.complete();
    expect((await f.event("checkout.completed", completed, false)).status).toBe(401);
    expect((await f.event("subscription.paid", { id: "sub_wrong", metadata: { referenceId: "arbitrary" } })).status).toBe(204);
    expect(f.calls.filter(c => c.path.startsWith("subscriptions?"))).toHaveLength(0);
    f.sub.status = "trialing";
    expect((await f.event("checkout.completed", completed)).status).toBe(204);
    expect(await (await f.request("status")).json()).toMatchObject({ plan: "free", checkout: false });
    f.sub.status = "active";
    expect((await f.event("subscription.paid", f.sub)).status).toBe(204);
    expect(await (await f.request("status")).json()).toMatchObject({ plan: "plus", period: "month", paidThrough: f.end });
    expect(await (await f.request("status", undefined, auth(stranger))).json()).toMatchObject({ plan: "free", manage: false });
    expect(await (await f.request("portal", undefined, auth(stranger))).json()).toEqual({});
    expect(await (await f.request("portal")).json()).toMatchObject({ url: "https://creem.io/portal/fixture-only" });
    expect((await f.request("checkout", { period: "annual" })).status).toBe(409);
    f.sub.status = "scheduled_cancel";
    const renewal = f.end + 86400_000;
    f.sub.current_period_end_date = new Date(renewal).toISOString();
    f.tx.period_end = renewal;
    expect((await f.event("subscription.scheduled_cancel", f.sub)).status).toBe(204);
    expect(await (await f.request("status")).json()).toMatchObject({ plan: "plus", paidThrough: renewal, ending: true });
    f.tx.status = "refunded";
    expect((await f.event("refund.created", { subscription: { id: f.sub.id } })).status).toBe(204);
    // Manual resend has a new event ID and may carry an old paid snapshot.
    expect((await f.event("subscription.paid", { ...f.sub, status: "active" }, true, "evt_manual_resend")).status).toBe(204);
    expect(await (await f.request("status")).json()).toMatchObject({ plan: "free", checkout: false });
    f.sub.status = "canceled";
    expect((await f.event("subscription.canceled", f.sub)).status).toBe(204);
    expect(await (await f.request("status")).json()).toMatchObject({ plan: "free", checkout: true });
  } finally { f.close(); }
});

test("a webhook arriving before checkout.completed binds annual billing and persists across restart", async () => {
  const f = fixture();
  try {
    await f.request("checkout", { period: "annual" });
    f.complete();
    expect((await f.event("subscription.paid", f.sub)).status).toBe(204);
    f.restart();
    f.faults.providerDown = true;
    expect((await f.event("subscription.paid", f.sub)).status).toBe(503);
    expect((await f.request("status")).status).toBe(503);
    f.faults.providerDown = false;
    expect(await (await f.request("status")).json()).toMatchObject({ plan: "plus", period: "annual" });
  } finally { f.close(); }
});

test("copied checkout return parameters cannot grant either account access", async () => {
  const f = fixture();
  try {
    expect((await f.request("checkout", { period: "month" })).status).toBe(200);
    const checkout = f.checkouts.get("ch_fixture_1")!;
    const callback = "status?" + new URLSearchParams({
      checkout_id: String(checkout.id), request_id: String(checkout.request_id),
      subscription_id: String(f.sub.id), product_id: "prod_monthly", signature: "fixture-browser-signature",
    });
    expect(await (await f.request(callback)).json()).toMatchObject({ plan: "free", pendingPeriod: "month" });

    const completed = f.complete();
    const previousCalls = f.calls.length;
    expect(await (await f.request(callback, undefined, auth(stranger))).json()).toMatchObject({ plan: "free", manage: false });
    expect(f.calls).toHaveLength(previousCalls);
    expect((await f.event("checkout.completed", completed, false)).status).toBe(401);
    expect((await f.event("checkout.completed", completed)).status).toBe(204);
    expect(await (await f.request(callback)).json()).toMatchObject({ plan: "plus", paidThrough: f.end });
    expect(await (await f.request(callback, undefined, auth(stranger))).json()).toMatchObject({ plan: "free", manage: false });
  } finally { f.close(); }
});

test("a bundled annual purchase on a monthly checkout uses the final product and invoice in either event order", async () => {
  for (const first of ["checkout", "subscription"]) {
    const f = fixture();
    try {
      await f.request("checkout", { period: "month" });
      f.checkouts.get("ch_fixture_1")!.product = "prod_annual";
      const completed = f.complete();
      const notify = () => first === "checkout" ? f.event("checkout.completed", completed) : f.event("subscription.paid", f.sub);
      f.tx.amount = 399;
      expect((await notify()).status).toBe(503);
      expect((await f.usage()).limit).toBe(free);
      f.tx.amount = 3999;
      f.sub.product = "prod_monthly";
      expect((await notify()).status).toBe(503);
      f.sub.product = "prod_annual";
      f.faults.wrongPrice = true;
      expect((await notify()).status).toBe(503);
      f.faults.wrongPrice = false;
      expect((await notify()).status).toBe(204);
      expect((await f.event("checkout.completed", completed)).status).toBe(204);
      expect(await (await f.request("status")).json()).toMatchObject({ plan: "plus", period: "annual" });
      expect(f.requests.size).toBe(1);
    } finally { f.close(); }
  }
});

test("a signed checkout needs an authoritative invoice for the matching product and current period", async () => {
  const f = fixture();
  try {
    expect((await f.request("checkout", { period: "month" })).status).toBe(200);
    const completed = f.complete();
    const invoice = { ...f.tx };
    for (const mismatch of [
      { type: "payment" }, { currency: "EUR" }, { amount: 3999 }, { subscription: "sub_other" },
      { customer: "cust_other" }, { mode: "prod" }, { amount_paid: 0 },
    ]) {
      Object.assign(f.tx, invoice, mismatch);
      expect((await f.event("checkout.completed", completed)).status).toBe(503);
      expect(await f.usage()).toMatchObject({ limit: free });
    }

    delete f.tx.amount_paid;
    Object.assign(f.tx, invoice, { period_start: Date.now() - 120_000, period_end: Date.now() - 60_000 });
    expect((await f.event("checkout.completed", completed)).status).toBe(204);
    expect(await (await f.request("status")).json()).toMatchObject({ plan: "free" });

    Object.assign(f.tx, invoice);
    expect((await f.event("subscription.paid", f.sub)).status).toBe(204);
    expect(await (await f.request("status")).json()).toMatchObject({ plan: "plus", paidThrough: f.end });
    expect(await f.usage()).toMatchObject({ limit: plus });
  } finally { f.close(); }
});

test("duplicate and old invoices cannot revoke a newer period, while a current chargeback can", async () => {
  const f = fixture();
  try {
    expect((await f.request("checkout", { period: "month" })).status).toBe(200);
    expect((await f.event("checkout.completed", f.complete())).status).toBe(204);
    const firstSubscription = { ...f.sub };
    const firstInvoice = { ...f.tx };
    const nextEnd = f.end + 86400_000;
    f.tx.id = f.sub.last_transaction_id = "tran_renewal";
    f.sub.updated_at = Date.now() + 1000;
    f.sub.current_period_end_date = new Date(nextEnd).toISOString();
    f.tx.period_end = nextEnd;

    const renewalEvent = () => f.event("subscription.paid", f.sub, true, "evt_renewal");
    expect((await renewalEvent()).status).toBe(204);
    expect((await renewalEvent()).status).toBe(204);
    expect((await f.event("refund.created", {
      subscription: firstSubscription, transaction: { ...firstInvoice, status: "refunded" },
    }, true, "evt_old_refund")).status).toBe(204);
    expect(await (await f.request("status")).json()).toMatchObject({ plan: "plus", paidThrough: nextEnd });

    f.tx.status = "partialRefund";
    expect((await f.event("refund.created", { transaction: f.tx }, true, "evt_partial")).status).toBe(204);
    expect(await (await f.request("status")).json()).toMatchObject({ plan: "plus", paidThrough: nextEnd });

    f.tx.status = "chargedBack";
    expect((await f.event("dispute.created", { transaction: f.tx }, true, "evt_chargeback")).status).toBe(204);
    // A replayed paid notification reads the current invoice, even without a subscription timestamp change.
    expect((await renewalEvent()).status).toBe(204);
    expect(await (await f.request("status")).json()).toMatchObject({ plan: "free" });
    expect(await f.usage()).toMatchObject({ limit: free });
  } finally { f.close(); }
});

test.each(["refunded", "chargedBack"] as const)(
  "a stale provider read cannot restore the %s invoice, even after restarting", async reversal => {
    const f = fixture();
    try {
      expect((await f.request("checkout", { period: "month" })).status).toBe(200);
      expect((await f.event("checkout.completed", f.complete())).status).toBe(204);
      const subscription = { ...f.sub };
      const invoice = { ...f.tx };
      const usage = async () => f.usage();
      expect(await usage()).toMatchObject({ limit: plus });

      f.tx.status = reversal;
      if (reversal === "chargedBack") f.sub.updated_at = Date.parse(String(subscription.updated_at)) - 1000;
      const eventType = reversal === "refunded" ? "refund.created" : "dispute.created";
      expect((await f.event(eventType, { transaction: f.tx })).status).toBe(204);
      expect(await usage()).toMatchObject({ limit: free });

      f.restart();
      Object.assign(f.sub, subscription);
      Object.assign(f.tx, invoice);
      expect((await f.event("subscription.paid", subscription)).status).toBe(204);
      expect(await usage()).toMatchObject({ limit: free });
      expect(await (await f.request("status")).json()).toMatchObject({ plan: "free" });

      const nextEnd = f.end + 86400_000;
      f.sub.last_transaction_id = f.tx.id = "tran_new_invoice";
      f.sub.current_period_end_date = new Date(nextEnd).toISOString();
      f.tx.period_start = Date.now() - 30_000;
      f.tx.period_end = nextEnd;
      expect((await f.event("subscription.paid", f.sub)).status).toBe(204);
      expect(await usage()).toMatchObject({ limit: plus });

      Object.assign(f.sub, subscription);
      Object.assign(f.tx, invoice);
      expect((await f.event("subscription.paid", subscription)).status).toBe(204);
      expect(await usage()).toMatchObject({ limit: plus });
      expect(await (await f.request("status")).json()).toMatchObject({ plan: "plus", paidThrough: nextEnd });
    } finally { f.close(); }
  },
);

test("checkout enable switch and provider link allowlist block unsafe browser redirects", async () => {
  const f = fixture({ WEFT_CREEM_CHECKOUT_ENABLED: "0" });
  try {
    expect(await (await f.raw("/api/health")).json()).toMatchObject({ creemBilling: true, creemCheckout: false });
    expect((await f.request("checkout", { period: "month" })).status).toBe(409);
    expect(f.calls).toHaveLength(0);
  } finally { f.close(); }
  const enabled = fixture();
  try {
    enabled.faults.outbound = true;
    expect((await enabled.request("checkout", { period: "month" })).status).toBe(503);
  } finally { enabled.close(); }
});


test("Settings receives current usage when its plan request settles a checkout", async () => {
  const f = fixture();
  try {
    await f.request("checkout", { period: "month" });
    f.complete();
    expect(await f.usage()).toMatchObject({ limit: free });
    expect(await (await f.request("status")).json()).toMatchObject({
      plan: "plus", plusLimit: plus, usage: { bytes: f.store.usageTotal(owner), limit: plus },
    });
  } finally { f.close(); }
});

test("a verified unpaid checkout allows Free rotation and expiry is polled without a Settings visit", async () => {
  const f = fixture();
  try {
    const token = f.store.mintDeviceToken(owner, "Tablet");
    const items = [[libraryId, f.child.id, "cd".repeat(16), Date.now() - 51 * 86400_000, "seen"]];
    const survey = async () => (await f.raw("/api/encrypted/" + f.root + "?window=1", "POST",
      JSON.stringify({ head: f.head.id, items }), { "x-device-token": token })).json();
    await f.request("checkout", { period: "month" });
    f.restart();
    const lookups = () => f.calls.filter(c => c.path.startsWith("checkouts?")).length;
    for (let i = 0; i < 4; i++) {
      const current = await survey();
      expect(current).toMatchObject({ free: true, limit: free });
      expect(current.checks).toHaveLength(1);
    }
    expect(lookups()).toBe(1);
    f.faults.providerDown = true;
    setSystemTime(Date.now() + 61_000);
    expect((await survey()).checks).toHaveLength(0);
    expect(lookups()).toBe(2);
    f.faults.providerDown = false;
    f.checkouts.get("ch_fixture_1")!.status = "expired";
    setSystemTime(Date.now() + 61_000);
    expect((await survey()).checks).toHaveLength(1);
    expect(f.store.creem.pending(owner)).toBe(false);
    expect(lookups()).toBe(3);
    expect(f.calls.filter(c => c.body)).toHaveLength(1);
  } finally { setSystemTime(); f.close(); }
});

test("an unpaid checkout cannot hold old files online, but a payment in flight or an outage keeps them safe", async () => {
  for (const state of ["pending", "processing", "offline", "completed"]) {
    const f = fixture();
    try {
      const token = f.store.mintDeviceToken(owner, "Tablet");
      const send = (data: object) => f.raw("/api/encrypted/" + f.root + "?window=1", "POST",
        JSON.stringify({ head: f.head.id, ...data }), { "x-device-token": token });
      await f.request("checkout", { period: "month" });
      await f.request("checkout", { period: "annual" });
      const items = [[libraryId, f.child.id, "cd".repeat(16), Date.now() - 51 * 86400_000, "seen"]];
      const { checks } = await (await send({ items })).json();
      const nonce = checks[0][1];
      const proof = new Bun.CryptoHasher("sha256").update(nonce).update(Buffer.from(f.child.id, "hex")).update(f.child.bytes);
      if (state === "offline") f.faults.providerDown = true;
      else if (state === "completed") f.complete("ch_fixture_1");
      else f.checkouts.get("ch_fixture_1")!.status = state;
      const response = await send({ confirm: [nonce, proof.digest("hex")] });
      expect(response.status).toBe(state === "pending" ? 200 : 409);
      expect(f.store.encrypted.read(owner, libraryId, f.child.id)).toEqual(state === "pending" ? null : f.child);
      expect(await f.usage()).toMatchObject({ limit: state === "completed" ? plus : free });
    } finally { f.close(); }
  }
});

test("a write can confirm a missed renewal up to the exact paid limit", async () => {
  const f = fixture();
  try {
    await f.request("checkout", { period: "month" });
    await f.event("checkout.completed", f.complete());
    setSystemTime(f.end);
    f.sub.updated_at = f.tx.period_start = f.end;
    f.tx.id = f.sub.last_transaction_id = "tran_renewed";
    f.tx.period_end = f.sub.current_period_end_date = f.end + 30 * 86400_000;
    const write = (row: ReturnType<typeof revision>) => f.raw("/api/encrypted/" + libraryId + "/" + row.id +
      "?branch=" + libraryId, "PUT", row.bytes, { "x-base-revision": row.parent });
    const exact = revision(5, f.child.id, plus - f.store.usageTotal(owner) - REVISION_OVERHEAD);
    f.faults.transactionDown = true;
    expect((await write(exact)).status).toBe(507);
    expect(f.store.creem.plan(owner)).toBe("unknown");
    f.faults.transactionDown = false;
    setSystemTime(f.end + 61_000);
    expect((await write(exact)).status).toBe(200);
    expect(f.store.usageTotal(owner)).toBe(plus);
    const count = f.calls.length;
    expect((await write(revision(6, exact.id))).status).toBe(507);
    expect(f.calls).toHaveLength(count);
  } finally { setSystemTime(); f.close(); }
});

test("an upgrade invalidates a Free challenge and recalls archived history through the same tablet proof", async () => {
  const f = fixture();
  try {
    const token = f.store.mintDeviceToken(owner, "Tablet");
    const items = [[libraryId, f.child.id, "cd".repeat(16), Date.now() - 51 * 86400_000, "seen"]];
    const send = (payload: object) => f.raw("/api/encrypted/" + f.root + "?window=1", "POST",
      JSON.stringify({ head: f.head.id, ...payload }), { "x-device-token": token });
    const survey = async () => (await send({ items })).json();
    const prove = (nonce: string) => {
      const hash = new Bun.CryptoHasher("sha256").update(nonce).update(Buffer.from(f.child.id, "hex")).update(f.child.bytes);
      return send({ confirm: [nonce, hash.digest("hex")] });
    };
    const initial = await survey();
    expect(initial).toMatchObject({ free: true, limit: free });
    const opened = initial.checks[0][1];
    await f.request("checkout", { period: "month" });
    f.faults.providerDown = true;
    expect((await f.request("status")).status).toBe(503);
    expect((await prove(opened)).status).toBe(409);
    expect(await survey()).toMatchObject({ checks: [], limit: free });
    expect(f.store.encrypted.read(owner, libraryId, f.child.id)).toEqual(f.child);
    f.faults.providerDown = false;
    f.checkouts.get("ch_fixture_1")!.status = "expired";
    await f.request("status");
    expect((await prove((await survey()).checks[0][1])).status).toBe(200);
    expect(f.store.encrypted.read(owner, libraryId, f.child.id)).toBeNull();
    expect(await survey()).toMatchObject({ status: [[libraryId, "tablet"]] });
    await f.request("checkout", { period: "annual" });
    expect((await f.event("checkout.completed", f.complete())).status).toBe(204);
    expect(await survey()).toMatchObject({ free: false, limit: plus, status: [[libraryId, "upload"]] });
    expect((await prove((await survey()).checks[0][1])).status).toBe(200);
    expect(await survey()).toMatchObject({ checks: [], status: [] });
    expect(f.store.encrypted.read(owner, libraryId, f.child.id)).toEqual(f.child);
  } finally { f.close(); }
});

test("downgrading starts a fresh 50-day age window without blocking quota relief", async () => {
  const f = fixture();
  try {
    const day = 86_400_000;
    const token = f.store.mintDeviceToken(owner, "Tablet");
    const items = [[libraryId, f.child.id, "cd".repeat(16), Date.now() - 51 * day, "seen"]];
    const send = (payload: object) => f.raw("/api/encrypted/" + f.root + "?window=1", "POST",
      JSON.stringify({ head: f.head.id, ...payload }), { "x-device-token": token });
    const survey = async () => (await (await send({ items })).json()).checks;
    const nonce = (await survey())[0][1];
    await f.request("checkout", { period: "annual" });
    expect((await f.event("checkout.completed", f.complete())).status).toBe(204);
    f.sub.status = "canceled";
    f.sub.updated_at = Date.now();
    expect((await f.event("subscription.canceled", f.sub)).status).toBe(204);
    const hash = new Bun.CryptoHasher("sha256").update(nonce).update(Buffer.from(f.child.id, "hex")).update(f.child.bytes);
    expect((await send({ confirm: [nonce, hash.digest("hex")] })).status).toBe(409);
    expect(await survey()).toEqual([]);
    const next = revision(5, f.head.id, free - 1024);
    expect((await f.raw("/api/encrypted/" + f.root + "/" + next.id + "?branch=" + f.root, "PUT",
      next.bytes, { "x-base-revision": f.head.id })).status).toBe(507);
    expect(await survey()).toHaveLength(1);
    setSystemTime(Number(f.sub.updated_at) + 50 * day - 60_000);
    expect(await survey()).toEqual([]);
    setSystemTime(Number(f.sub.updated_at) + 50 * day);
    expect(await survey()).toHaveLength(1);
  } finally { setSystemTime(); f.close(); }
});

test("Weft+ admits encrypted growth until cancellation and preserves over-limit history", async () => {
  const f = fixture();
  try {
    const large = revision(5, f.child.id, free), next = revision(6, large.id);
    const upload = (row: ReturnType<typeof revision>) => f.raw("/api/encrypted/" + libraryId + "/" + row.id +
      "?branch=" + libraryId, "PUT", row.bytes, { "x-base-revision": row.parent });
    const remove = () => f.raw("/api/account", "DELETE", JSON.stringify({ confirm: "DELETE" }));
    expect((await upload(large)).status).toBe(507);
    await f.request("checkout", { period: "month" });
    expect((await remove()).status).toBe(409);
    await f.event("checkout.completed", f.complete());
    f.sub.status = "scheduled_cancel";
    await f.event("subscription.scheduled_cancel", f.sub);
    expect((await remove()).status).toBe(409);
    expect((await upload(large)).status).toBe(200);
    expect(await f.usage()).toMatchObject({ limit: plus });
    f.store.setUserQuota(owner, 9000);
    expect(await f.usage()).toMatchObject({ limit: 9000 });
    expect(await (await f.request("status")).json()).toMatchObject({
      plan: "plus", plusLimit: 9000, usage: { bytes: f.store.usageTotal(owner), limit: 9000 },
    });
    f.store.setUserQuota(owner, null);
    f.sub.status = "canceled";
    await f.event("subscription.canceled", f.sub);
    expect(await f.usage()).toMatchObject({ limit: free });
    expect((await upload(next)).status).toBe(507);
    const read = await f.raw("/api/encrypted/" + libraryId + "/" + large.id);
    expect(Buffer.from(await read.arrayBuffer())).toEqual(large.bytes);
    expect(f.store.creem.pending(owner)).toBe(false);
  } finally { f.close(); }
});

test("automatic Free enrollment requires verified recovery and a larger paid tier", () => {
  expect(() => fixture({ WEFT_SYNC_WINDOW_RESTORE: undefined })).toThrow("WEFT_SYNC_WINDOW_RESTORE");
  expect(() => fixture({ WEFT_CREEM_PLUS_CREATED_BYTES: String(free) })).toThrow("Weft+ needs more storage");
  expect(() => fixture({ WEFT_CREEM_MODE: "live", CLERK_SECRET_KEY: "sk_live_fixture", WEFT_CAPACITY_BYTES: String(plus) }))
    .toThrow("must fit within hosted capacity");
});


test("a paid webhook renews encrypted capacity without Settings and cancellation honors the paid term", async () => {
  const f = fixture();
  try {
    await f.request("checkout", { period: "annual" });
    expect((await f.event("checkout.completed", f.complete())).status).toBe(204);
    setSystemTime(f.end + 1);
    expect(f.store.creem.plan(owner)).toBe("unknown");
    expect(await f.usage()).toMatchObject({ limit: free });
    const through = f.end + 365 * 86400_000;
    f.tx.id = f.sub.last_transaction_id = "tran_renewal";
    f.tx.period_start = f.end;
    f.tx.period_end = f.sub.current_period_end_date = through;
    f.sub.updated_at = Date.now();
    expect((await f.event("subscription.paid", f.sub)).status).toBe(204);
    expect(await f.usage()).toMatchObject({ limit: plus });
    f.sub.status = "scheduled_cancel";
    expect((await f.event("subscription.scheduled_cancel", f.sub)).status).toBe(204);
    setSystemTime(through - 1);
    expect(await f.usage()).toMatchObject({ limit: plus });
    setSystemTime(through);
    f.faults.providerDown = true;
    expect((await f.request("status")).status).toBe(503);
    expect(f.store.creem.plan(owner)).toBe("unknown");
    f.faults.providerDown = false;
    f.sub.status = "canceled";
    f.sub.updated_at = through;
    expect((await f.event("subscription.canceled", f.sub)).status).toBe(204);
    expect(f.store.creem.plan(owner)).toBe("free");
    f.sub.status = "active"; // A stale read cannot reopen a canceled contract.
    f.tx.period_end = f.sub.current_period_end_date = through + 10000;
    expect((await f.event("subscription.paid", f.sub)).status).toBe(204);
    expect(await f.usage()).toMatchObject({ limit: free });
  } finally { setSystemTime(); f.close(); }
});

test("a restored relay cannot infer Free or offer another checkout before reconciling later purchases", async () => {
  const f = fixture();
  try {
    const archive = f.store.backup(join(f.dir, "before-purchase"));
    await f.request("checkout", { period: "month" });
    const completed = f.complete();
    expect((await f.event("checkout.completed", completed)).status).toBe(204);
    expect(await f.usage()).toMatchObject({ limit: plus });
    const restored = restoreWithLedger({ archive, finalDir: join(f.dir, "restored"),
      ledger: f.ledger, deployment: f.deployment, minimumGeneration: 0 });
    f.restart(restored);
    expect((await f.event("checkout.completed", completed)).status).toBe(503);
    expect((await f.event("subscription.paid", f.sub)).status).toBe(503);
    expect((await f.request("status")).status).toBe(503);
    expect(f.store.creem.plan(owner)).toBe("unknown");
    expect(f.store.creem.pending(owner)).toBe(true);
    const token = f.store.mintDeviceToken(owner, "Tablet");
    const items = [[libraryId, f.child.id, "cd".repeat(16), Date.now() - 51 * 86400_000, "seen"]];
    const result = await f.raw("/api/encrypted/" + f.root + "?window=1", "POST",
      JSON.stringify({ head: f.head.id, items }), { "x-device-token": token });
    expect((await result.json()).checks).toEqual([]);
    expect((await f.request("checkout", { period: "annual" })).status).toBe(409);
    expect(f.requests.size).toBe(1);
    // Restore only a separately verified binding. Payment still comes from Creem.
    const db = new Database(restored);
    try {
      db.run("INSERT INTO creem_checkouts(id,user_id,period,remote_id) VALUES (?, ?, 'month', ?)", [String(completed.request_id), owner, completed.id]);
      db.run("DELETE FROM config WHERE key='creem_restore_pending'");
    } finally { db.close(); }
    f.restart(restored);
    expect(f.store.creem.plan(owner)).toBe("unknown");
    expect(f.store.creem.plan(stranger)).toBe("free");
    expect((await f.event("checkout.completed", completed)).status).toBe(204);
    expect(await (await f.request("status")).json()).toMatchObject({ plan: "plus", manage: true });
    expect(await f.usage()).toMatchObject({ limit: plus });
  } finally { f.close(); }
});

test("restored subscriptions need fresh confirmation before paid writes or Free rotation", async () => {
  const f = fixture();
  try {
    await f.request("checkout", { period: "month" });
    await f.event("checkout.completed", f.complete());
    const archive = f.store.backup(join(f.dir, "paid"));
    const restore = (name: string) => restoreWithLedger({ archive, finalDir: join(f.dir, name),
      ledger: f.ledger, deployment: f.deployment, minimumGeneration: 0 });
    f.restart(restore("clean"));
    f.faults.providerDown = true;
    expect((await f.request("status")).status).toBe(503);
    expect(f.store.creem.plan(owner)).toBe("unknown");
    expect(await f.usage()).toMatchObject({ limit: free });
    f.faults.providerDown = false;
    expect(await (await f.request("status")).json()).toMatchObject({ plan: "plus", plusLimit: plus });
    expect(await f.usage()).toMatchObject({ limit: plus });
    const copy = new Database(join(archive, "weft.db"));
    try { copy.run("DELETE FROM creem_subscriptions"); } finally { copy.close(); }
    expect(() => restore("short")).toThrow("differs from the backup");
  } finally { f.close(); }
});

test("an old manual Free opt-in cannot freeze a subscriber during a billing outage", async () => {
  const f = fixture({ WEFT_FREE_SYNC_WINDOW_ACCOUNTS: owner });
  try {
    await f.request("checkout", { period: "month" });
    await f.event("checkout.completed", f.complete());
    process.env.WEFT_CREEM_ENABLED = "0";
    f.restart();
    const token = f.store.mintDeviceToken(owner, "Tablet");
    const items = [[libraryId, f.child.id, "cd".repeat(16), Date.now() - 51 * 86400_000, "seen"]];
    const result = await f.raw("/api/encrypted/" + f.root + "?window=1", "POST",
      JSON.stringify({ head: f.head.id, items }), { "x-device-token": token });
    expect(await result.json()).toMatchObject({ checks: [] });
  } finally { f.close(); }
});

test("an early paid renewal never removes an active term or requires a Settings visit", async () => {
  const f = fixture();
  try {
    await f.request("checkout", { period: "month" });
    expect((await f.event("checkout.completed", f.complete())).status).toBe(204);
    expect(await f.usage()).toMatchObject({ limit: plus });
    setSystemTime(f.end - 10_000);
    f.tx.id = f.sub.last_transaction_id = "tran_early_renewal";
    f.tx.period_start = f.end;
    f.tx.period_end = f.sub.current_period_end_date = f.end + 30 * 86400_000;
    f.sub.updated_at = Date.now();
    expect((await f.event("subscription.paid", f.sub)).status).toBe(503);
    expect(await f.usage()).toMatchObject({ limit: plus });
    setSystemTime(f.end + 10_000);
    f.restart();
    expect((await f.event("subscription.paid", f.sub)).status).toBe(204);
    expect(await f.usage()).toMatchObject({ limit: plus });
  } finally { setSystemTime(); f.close(); }
});

test("a payment lookup failure leaves only a linked customer's portal available", async () => {
  const f = fixture();
  try {
    await f.request("checkout", { period: "month" });
    const completed = f.complete();
    f.faults.transactionDown = true;
    expect(await (await f.request("status")).json()).toMatchObject({ plan: "unknown", checkout: false, manage: false });
    expect((await f.request("portal")).status).toBe(409);
    f.faults.transactionDown = false;
    expect((await f.event("checkout.completed", completed)).status).toBe(204);
    f.faults.transactionDown = true;
    const status = await f.request("status");
    expect(status.status).toBe(503);
    expect(await (await f.request("portal")).json()).toMatchObject({ url: "https://creem.io/portal/fixture-only" });
    expect(await (await f.request("status", undefined, auth(stranger))).json()).toMatchObject({ manage: false });
    expect(await status.json()).toMatchObject({ plan: "unknown", checkout: false, manage: true });
  } finally { f.close(); }
});

test("recover a lost checkout response while sales stay paused", async () => {
  for (const state of ["expired", "pending", "completed"]) {
    const f = fixture();
    try {
      f.faults.lostCheckout = true;
      expect((await f.request("checkout", { period: "month" })).status).toBe(503);
      process.env.WEFT_CREEM_CHECKOUT_ENABLED = "0";
      f.restart();
      const request = f.store.creem.checkoutFor(owner)!;
      const remote = f.requests.get(request.id)!;
      const checkout = f.checkouts.get(remote)!;
      const billing = createCreemBilling(process.env, f.store.creem, id => !f.store.isAccountFenced(id), true, f.fakeProvider)!;
      expect(billing.checkoutEnabled).toBe(false);
      expect(request.remote_id).toBeNull();
      checkout.request_id = "other";
      await expect(billing.recoverCheckout(request.id, remote)).rejects.toThrow("Invalid Creem checkout binding");
      expect(f.store.creem.checkoutFor(owner)).toEqual(request);
      checkout.request_id = request.id;
      if (state === "completed") f.complete(remote);
      else checkout.status = state;
      expect(await billing.recoverCheckout(request.id, remote)).toBe(state);
      if (state === "pending") {
        expect(f.store.creem.checkoutFor(owner)?.remote_id).toBe(remote);
        expect(f.store.creem.plan(owner)).toBe("unknown");
        checkout.status = "expired";
      }
      await f.request("status");
      expect(f.store.creem.plan(owner)).toBe(state === "completed" ? "plus" : "free");
      expect(f.store.creem.pending(owner)).toBe(state === "completed");
      expect((await f.request("checkout", { period: "month" })).status).toBe(409);
      expect(f.calls.filter(c => c.path === "checkouts")).toHaveLength(1);
    } finally { f.close(); }
  }
}, 20_000);

test("an administrative quota that cannot increase on Plus blocks checkout", async () => {
  const f = fixture();
  try {
    f.store.setUserQuota(owner, free);
    expect(await (await f.request("status")).json()).toMatchObject({ plan: "free", checkout: false });
    expect((await f.request("checkout", { period: "month" })).status).toBe(409);
    expect(f.calls).toHaveLength(0);
    f.store.setUserQuota(owner, null);
    expect((await f.request("checkout", { period: "month" })).status).toBe(200);
  } finally { f.close(); }
});

test("a pending checkout without a usable link stays visible without a resume action", async () => {
  const f = fixture();
  try {
    f.faults.lostCheckout = true;
    expect((await f.request("checkout", { period: "annual" })).status).toBe(503);
    const pending = f.store.creem.checkoutFor(owner)!;
    const id = f.requests.get(pending.id)!;
    f.store.creem.attachCheckout(pending.id, id);
    expect(await (await f.request("status")).json()).toMatchObject({ pendingPeriod: "annual", checkout: false });
    expect((await f.request("checkout", { period: "annual" })).status).toBe(409);
    expect(f.calls.filter(c => c.path === "checkouts")).toHaveLength(1);
    f.checkouts.get(id)!.status = "expired";
    expect(await (await f.request("status")).json()).toMatchObject({ plan: "free", checkout: true });
  } finally { f.close(); }
});

test("a failed renewal offers payment recovery and the next paid invoice restores Plus", async () => {
  const f = fixture();
  try {
    await f.request("checkout", { period: "month" });
    await f.event("checkout.completed", f.complete());
    setSystemTime(f.end + 1);
    for (const status of ["past_due", "unpaid"]) {
      f.sub.updated_at = Date.now();
      f.sub.status = status;
      expect((await f.event("subscription." + status, f.sub)).status).toBe(204);
      expect(await (await f.request("status")).json()).toMatchObject({
        plan: "free", usage: { limit: free }, paymentDue: true, manage: true, checkout: false,
      });
      expect(f.store.creem.plan(owner)).toBe("unknown");
    }
    f.sub.status = "active";
    f.tx.id = f.sub.last_transaction_id = "tran_retry";
    f.tx.period_start = f.end;
    f.tx.period_end = f.sub.current_period_end_date = f.end + 86400_000;
    expect((await f.event("subscription.paid", f.sub)).status).toBe(204);
    expect(await (await f.request("status")).json()).toMatchObject({ plan: "plus", usage: { limit: plus } });
  } finally { setSystemTime(); f.close(); }
});

test("an imported library above the Free cap can claim its password under its own allowance", async () => {
  // Two encrypted revisions exceed the ordinary cap. A claim adds two rotation markers.
  const f = fixture({ WEFT_FREE_SYNC_CAP_BYTES: "1024", WEFT_LIBRARY_UPGRADE_DIR: undefined });
  try {
    const dir = join(f.dir, "upgrades");
    mkdirSync(dir, { mode: 0o700 });
    const file = { version: 2, relay: origin, library: f.root, key: "ff".repeat(32), revision: f.head.id };
    writeFileSync(join(dir, owner + ".json"), JSON.stringify({ user: owner, issuer, file }), { mode: 0o600 });
    const limit = 10240;
    f.store.setUserQuota(owner, limit);
    process.env.WEFT_LIBRARY_UPGRADE_DIR = dir;
    f.restart();
    f.store.setUserQuota(owner, null);
    expect(await (await f.request("status")).json()).toMatchObject({ plan: "free", checkout: false });
    expect((await f.request("checkout", { period: "month" })).status).toBe(409);
    f.store.setUserQuota(owner, limit);
    const { ticket } = await (await f.raw("/api/account/upgrade", "POST", "null")).json();
    const rows = [f.child, { ...f.head, library: f.root }].map((row, i) => {
      const bytes = Buffer.alloc(65, 7 + i);
      bytes[0] = 2;
      return [row.library, row.library, row.id, new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
        bytes.toString("base64"), [row.id]];
    });
    const access = { root: f.root, anchor: rows[1]![3], before: null, ticket,
      envelope: JSON.stringify(["A".repeat(128), { password: "A".repeat(80), salt: "A".repeat(22) + "==" }]) };
    expect(f.store.usageTotal(owner)).toBeGreaterThan(1024);
    expect((await f.raw("/api/encrypted/rotate", "POST", JSON.stringify({ rows, access }))).status).toBe(200);
    f.restart();
    expect((await (await f.raw("/api/account/library", "POST", "null")).json()).envelope).toBe(access.envelope);
    expect(f.store.encrypted.read(owner, libraryId, f.child.id)).toEqual(f.child);
    expect(await (await f.request("status")).json()).toMatchObject({ plan: "free", checkout: false, usage: { limit } });
    expect((await f.request("checkout", { period: "month" })).status).toBe(409);
    expect(f.calls).toHaveLength(0);
    expect(await (await f.request("status", undefined, auth(stranger))).json()).toMatchObject({ usage: { limit: 1024 } });
  } finally { f.close(); }
});

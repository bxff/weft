import { expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import type { BillingProvider } from "../src/billing-preview";
import { startCloud } from "../src/server";

const origin = "https://preview.example";
const issuer = "https://synthetic.clerk.invalid";
const owner = "user_preview_owner";
const peer = "user_preview_peer";
const plusPlan = "cplan_preview_plus";
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const publicPem = publicKey.export({ type: "spki", format: "pem" }).toString();

function bearer(sub: string, claims: { iss?: string; azp?: string } = {}) {
  const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const iat = Math.floor(Date.now() / 1000);
  const body = b64({ alg: "RS256", typ: "JWT", kid: "billing-preview-fixture" }) + "." +
    b64({ sub, sid: "sess_preview", iat, nbf: iat - 10, exp: iat + 60, iss: issuer, azp: origin, ...claims });
  return "Bearer " + body + "." + sign("RSA-SHA256", Buffer.from(body), privateKey).toString("base64url");
}

const money = (amount: number) => ({ amount, amountFormatted: (amount / 100).toFixed(2), currency: "USD", currencySymbol: "$" });
const paidPlan = {
  id: plusPlan, publiclyVisible: true, isDefault: false, isRecurring: true,
  forPayerType: "user" as const, freeTrialEnabled: false,
  fee: money(399), annualFee: money(3999),
};
type Item = Awaited<ReturnType<BillingProvider["cancelSubscriptionItem"]>>;

function startFixture(enabled = "1", secret = "sk_test_billing_fixture") {
  const env = {
    HOST: "127.0.0.1",
    WEFT_PASSWORD: undefined,
    CLERK_SECRET_KEY: secret,
    WEFT_ACCOUNT_AUTHORIZED_ORIGIN: origin,
    WEFT_ACCOUNT_PROVIDER_ISSUER: issuer,
    WEFT_BILLING_PREVIEW: enabled,
    WEFT_BILLING_PLUS_PLAN_ID: plusPlan,
  };
  const previous = { ...process.env };
  function set(name: string, value: string | undefined) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  for (const [name, value] of Object.entries(env)) set(name, value);

  const item: Item = {
    id: "subi_preview_owner", planId: plusPlan, planPeriod: "annual",
    periodStart: Date.now() - 86400_000, periodEnd: Date.now() + 86400_000,
    status: "active", canceledAt: null, endedAt: null, isFreeTrial: false,
  };
  const accounts = new Map<string, Item[]>();
  const reads: string[] = [];
  const cancels: [string, { endNow: false }][] = [];
  const catalog = { data: [paidPlan], totalCount: 1 };
  const faults = { lookup: false, cancel: false };
  const provider: BillingProvider = {
    async getPlanList() { return catalog; },
    async getUserBillingSubscription(userId) {
      reads.push(userId);
      if (faults.lookup) throw new Error("synthetic Clerk outage");
      return { subscriptionItems: accounts.get(userId) ?? [] };
    },
    async cancelSubscriptionItem(id, params) {
      cancels.push([id, params]);
      const current = accounts.get(owner)?.find(item => item.id === id);
      if (!current) throw new Error("unknown synthetic subscription item");
      const updated = { ...current, status: "canceled" as const, canceledAt: Date.now() };
      accounts.set(owner, [updated]);
      if (faults.cancel) throw new Error("synthetic lost cancellation response");
      return updated;
    },
  };
  const cloud = startCloud({ port: 0, testLocal: true, testClerkJwtKey: publicPem, testBillingProvider: provider });
  return {
    accounts, reads, cancels, catalog, item, faults,
    request(operation: "status" | "cancel", authorization = bearer(owner), from = origin, body?: string) {
      return fetch("http://127.0.0.1:" + cloud.port + "/api/account/billing/" + operation, {
        method: "POST", headers: { origin: from, authorization }, body: body ?? null,
      });
    },
    close() {
      cloud.stop();
      cloud.store.close();
      for (const name of Object.keys(env)) set(name, previous[name]);
    },
  };
}

test.each([["0", "sk_test_fixture"], ["1", "sk_live_fixture"]])(
  "billing preview is disabled with a missing flag or production credential (%s, %s)", async (flag, secret) => {
    const f = startFixture(flag, secret);
    try {
      expect((await f.request("status")).status).toBe(404);
      expect((await f.request("cancel")).status).toBe(404);
      expect(f.reads).toEqual([]);
      expect(f.cancels).toEqual([]);
    } finally { f.close(); }
  },
);

test("billing reads and cancellation bind to the signed Clerk subject, issuer and origin", async () => {
  const f = startFixture();
  try {
    f.accounts.set(owner, [f.item]);
    for (const result of [
      await f.request("status", "Bearer fake"),
      await f.request("status", bearer(owner, { iss: "https://other.example" })),
      await f.request("cancel", bearer(owner, { azp: "https://other.example" })),
      await f.request("cancel", bearer(owner), "https://other.example"),
    ]) expect([401, 404]).toContain(result.status);
    expect(f.reads).toEqual([]);

    const claim = JSON.stringify({ user: owner, id: f.item.id, endNow: true, plan: "plus" });
    const peerStatus = await f.request("cancel", bearer(peer), origin, claim);
    expect(await peerStatus.json()).toEqual({ plan: "free" });
    expect(f.cancels).toEqual([]);
    const ownStatus = await f.request("status");
    expect(ownStatus.headers.get("cache-control")).toBe("private, no-store");
    expect(await ownStatus.json()).toEqual({
      plan: "plus", period: "annual", paidThrough: f.item.periodEnd, ending: false, checkout: false,
    });
    const canceled = await f.request("cancel", bearer(owner), origin, claim);
    expect(await canceled.json()).toEqual({ plan: "plus", period: "annual", paidThrough: f.item.periodEnd, ending: true });
    expect((await f.request("cancel")).status).toBe(200);
    expect(f.cancels).toEqual([[f.item.id, { endNow: false }]]);
    expect(f.reads).toEqual([peer, owner, owner, owner]);
    f.accounts.set(owner, [{ ...f.item, status: "canceled", periodEnd: Date.now() - 1 }]);
    expect(await (await f.request("status")).json()).toEqual({ plan: "free", checkout: true });
  } finally { f.close(); }
});

test("Free needs no payment details and checkout requires the configured monthly and annual catalogue", async () => {
  const f = startFixture();
  try {
    expect(await (await f.request("status")).json()).toEqual({ plan: "free", checkout: true });
    for (const plan of [
      { ...paidPlan, annualFee: money(4000) },
      { ...paidPlan, fee: { ...money(399), currency: "CAD" } },
      { ...paidPlan, freeTrialEnabled: true },
      { ...paidPlan, id: "cplan_wrong_plus" },
    ]) {
      f.catalog.data = [plan];
      expect(await (await f.request("status")).json()).toEqual({ plan: "free", checkout: false });
    }
  } finally { f.close(); }
});

test("provider errors and uncertain lifecycle states never report Free; lost cancellation can be refreshed", async () => {
  const f = startFixture();
  try {
    f.accounts.set(owner, [{ ...f.item, status: "past_due" }]);
    expect((await f.request("status")).status).toBe(503);
    f.faults.lookup = true;
    expect(await (await f.request("status")).json()).toEqual({ plan: "unknown", checkout: false });
    f.faults.lookup = false;
    f.accounts.set(owner, [{ ...f.item, planPeriod: "month" }]);
    expect(await (await f.request("status")).json()).toMatchObject({ plan: "plus", period: "month" });
    f.faults.cancel = true;
    expect((await f.request("cancel")).status).toBe(503);
    expect(await (await f.request("status")).json()).toMatchObject({ plan: "plus", ending: true });
    expect((await f.request("cancel")).status).toBe(200);
    expect(f.cancels).toHaveLength(1);
  } finally { f.close(); }
});

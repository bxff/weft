import { createClerkClient, type BillingPlan, type BillingSubscriptionItem } from "@clerk/backend";

const monthlyCents = 399;
const annualCents = 3999;

type Plan = Pick<BillingPlan, "id" | "publiclyVisible" | "isDefault" | "isRecurring" |
  "forPayerType" | "freeTrialEnabled" | "fee" | "annualFee">;
type Item = Pick<BillingSubscriptionItem, "id" | "planId" | "planPeriod" | "periodStart" | "periodEnd" |
  "status" | "canceledAt" | "endedAt" | "isFreeTrial">;

export interface BillingProvider {
  getPlanList(params: { payerType: "user"; limit: number }): Promise<{ data: Plan[]; totalCount: number }>;
  getUserBillingSubscription(userId: string): Promise<{ subscriptionItems: Item[] }>;
  cancelSubscriptionItem(itemId: string, params: { endNow: false }): Promise<Item>;
}

export type BillingEntitlement = { plan: "free" | "unknown" } | {
  plan: "plus";
  period: "month" | "annual";
  paidThrough: number;
  ending: boolean;
};

function itemEntitlement(item: Item, now: number): BillingEntitlement {
  if (item.status === "ended" || item.status === "expired" || item.status === "abandoned" ||
      (item.endedAt !== null && item.endedAt <= now)) return { plan: "free" };
  if (item.status === "canceled" && item.periodEnd !== null && item.periodEnd <= now) return { plan: "free" };
  if ((item.status !== "active" && item.status !== "canceled") || item.isFreeTrial ||
      (item.planPeriod !== "month" && item.planPeriod !== "annual") ||
      !Number.isSafeInteger(item.periodStart) || item.periodStart > now ||
      item.periodEnd === null || !Number.isSafeInteger(item.periodEnd) || item.periodEnd <= now) {
    return { plan: "unknown" };
  }
  return {
    plan: "plus",
    period: item.planPeriod,
    paidThrough: item.periodEnd,
    ending: item.status === "canceled" || item.canceledAt !== null,
  };
}

function verifiedCatalog(plans: { data: Plan[]; totalCount: number }, plusPlanId: string): boolean {
  if (plans.totalCount !== plans.data.length) return false;
  const visible = plans.data.filter(plan => plan.publiclyVisible);
  const plus = visible.find(plan => plan.id === plusPlanId);
  return !!plus && plus.forPayerType === "user" && plus.isRecurring && !plus.isDefault && !plus.freeTrialEnabled &&
    plus.fee?.currency === "USD" && plus.fee.amount === monthlyCents &&
    plus.annualFee?.currency === "USD" && plus.annualFee.amount === annualCents &&
    visible.every(plan => plan === plus || (plan.isDefault &&
      (plan.fee?.amount ?? 0) === 0 && (plan.annualFee?.amount ?? 0) === 0));
}

export function createBillingPreview(env: NodeJS.ProcessEnv, testProvider?: BillingProvider) {
  const { CLERK_SECRET_KEY: secretKey, WEFT_ACCOUNT_AUTHORIZED_ORIGIN: origin,
    WEFT_ACCOUNT_PROVIDER_ISSUER: issuer, WEFT_BILLING_PLUS_PLAN_ID: plusPlanId } = env;
  // A production Clerk instance cannot enable this preview, even if the
  // application flags are set. Leave the paid plan unpublished there.
  if (env.WEFT_BILLING_PREVIEW !== "1" || !secretKey?.startsWith("sk_test_") ||
      !origin || !issuer || !plusPlanId) return;
  const provider = testProvider ?? createClerkClient({ secretKey }).billing;

  async function current(userId: string): Promise<{ item?: Item; entitlement: BillingEntitlement }> {
    const { subscriptionItems } = await provider.getUserBillingSubscription(userId);
    const now = Date.now();
    const candidates = subscriptionItems.filter(item => item.planId === plusPlanId)
      .map(item => ({ item, entitlement: itemEntitlement(item, now) }))
      .filter(({ entitlement }) => entitlement.plan !== "free");
    if (candidates.length > 1) return { entitlement: { plan: "unknown" } as const };
    return candidates[0] ?? { entitlement: { plan: "free" } as const };
  }

  return {
    origin,
    issuer,
    async status(userId: string) {
      const { entitlement } = await current(userId);
      const checkout = entitlement.plan === "free" && await provider.getPlanList({ payerType: "user", limit: 100 })
        .then(plans => verifiedCatalog(plans, plusPlanId), () => false);
      return { ...entitlement, checkout };
    },
    async cancelAtPeriodEnd(userId: string, canCancel: () => boolean) {
      const { entitlement, item } = await current(userId);
      if (entitlement.plan !== "plus" || entitlement.ending || !item || !canCancel()) return entitlement;
      const canceled = await provider.cancelSubscriptionItem(item.id, { endNow: false });
      if (canceled.id !== item.id || canceled.planId !== plusPlanId) return { plan: "unknown" } as const;
      return itemEntitlement(canceled, Date.now());
    },
  };
}

import { recordDeletion } from "./offline-restore-ledger";
import type { CloudStore } from "./store";

export function accountDeletionConfig(env: NodeJS.ProcessEnv) {
  if (env.WEFT_ACCOUNT_DELETION !== "1") return null;
  const {
    CLERK_SECRET_KEY: secret, WEFT_ACCOUNT_PROVIDER_ISSUER: issuer,
    WEFT_ACCOUNT_AUTHORIZED_ORIGIN: origin, WEFT_DELETION_LEDGER_PATH: ledger,
    WEFT_DELETION_DEPLOYMENT: deployment, WEFT_DELETION_MIN_GENERATION: generation,
  } = env;
  if (!secret || !issuer || !origin || !ledger || !deployment || !generation) {
    throw new Error("Account deletion requires Clerk and a bound, trusted external deletion ledger");
  }
  const providerTag = new Bun.CryptoHasher("sha256")
    .update(JSON.stringify(["weft-clerk-instance-v1", issuer, secret])).digest("hex");
  return { secret, issuer, origin, ledger, deployment, providerTag };
}

async function deleteHostedClerkUser(user: string, secret: string): Promise<void> {
  const response = await fetch(`https://api.clerk.com/v1/users/${encodeURIComponent(user)}`, {
    method: "DELETE", headers: { authorization: "Bearer " + secret },
    redirect: "error", signal: AbortSignal.timeout(10_000),
  });
  if (response.status === 200) {
    const body = await response.json().catch(() => null) as { id?: unknown; deleted?: unknown } | null;
    if (body?.id === user && body.deleted === true) return;
  } else if (response.status === 404) {
    // Clerk's documented UserNotFound response can follow a lost result.
    // A proxy/route 404 alone is not evidence the subject was deleted.
    const body = await response.json().catch(() => null) as { errors?: { code?: unknown }[] } | null;
    if (Array.isArray(body?.errors) && body.errors.length === 1 &&
        body.errors[0]?.code === "resource_not_found") return;
  } else {
    await response.body?.cancel();
  }
  throw new Error("Account provider deletion failed");
}

export function startAccountDeletion(
  store: CloudStore, config: NonNullable<ReturnType<typeof accountDeletionConfig>>, retryMs = 15_000,
) {
  let polling = false;
  const advance = async (user: string) => {
    if (!store.claimManualDeletion(user, config.providerTag, Date.now(), retryMs)) return;
    const work = store.drainAccountPurge(user);
    if (work.remaining > 0) {
      if (work.removed > 0) store.continueManualDeletion(user, config.providerTag);
      return;
    }
    await deleteHostedClerkUser(user, config.secret);
    store.completeManualDeletion(user, config.providerTag);
  };
  const poll = async () => {
    if (polling) return;
    polling = true;
    try {
      await Promise.allSettled(store.dueManualDeletions(config.providerTag, Date.now()).map(advance));
    } finally { polling = false; }
  };
  const timer = setInterval(() => void poll().catch(
    () => console.error("weft-cloud: unable to poll pending manual deletions"),
  ), retryMs);
  timer.unref?.();
  return {
    stage(user: string): void {
      // Keep both operations synchronous. The caller halts this primary on
      // failure, and ledger-checked startup can finish the local fence.
      recordDeletion(config.ledger, config.deployment, user, config.providerTag);
      store.stageAccountPurge(user, config.providerTag);
    },
    stop: () => clearInterval(timer),
  };
}

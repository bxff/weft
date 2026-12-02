import { readDeletionIntents, recordDeletion } from "./offline-restore-ledger";
import type { CloudStore } from "./store";

export function accountDeletionConfig(env: NodeJS.ProcessEnv) {
  if (env.WEFT_ACCOUNT_DELETION !== "1") return null;
  const {
    CLERK_SECRET_KEY: secret, WEFT_ACCOUNT_PROVIDER_ISSUER: issuer,
    WEFT_ACCOUNT_AUTHORIZED_ORIGIN: origin, WEFT_DELETION_LEDGER_PATH: ledger,
    WEFT_DELETION_DEPLOYMENT: deployment, WEFT_DELETION_MIN_GENERATION: generation,
    WEFT_DELETION_PROVIDER_INSTANCE_ID: instanceId,
  } = env;
  if (!secret || !issuer || !origin || !ledger || !deployment || !generation) {
    throw new Error("Account deletion requires Clerk and a bound, trusted external deletion ledger");
  }
  if (instanceId && !/^ins_[A-Za-z0-9]+$/.test(instanceId)) throw new Error("Invalid Clerk instance ID");
  const identity = instanceId
    ? ["weft-clerk-instance-v2", issuer, instanceId]
    : ["weft-clerk-instance-v1", issuer, secret];
  const providerTag = new Bun.CryptoHasher("sha256").update(JSON.stringify(identity)).digest("hex");
  return { secret, issuer, origin, ledger, deployment, generation: Number(generation), providerTag, instanceId };
}

type DeletionConfig = NonNullable<ReturnType<typeof accountDeletionConfig>>;

function ledgerAllowsProvider(config: DeletionConfig): boolean {
  // Existing bindings are never converted in place. Legacy storage-only intents
  // can still coexist with v1, but v2 needs a fresh, exclusively v2 ledger.
  try {
    return readDeletionIntents(config.ledger, config.deployment, config.generation)
      .every(intent => intent.provider_tag === config.providerTag ||
        (!config.instanceId && intent.provider_tag === null));
  } catch {
    return false;
  }
}

async function verifyStableProvider(config: DeletionConfig): Promise<boolean> {
  if (!ledgerAllowsProvider(config)) return false;
  const fetchOptions = {
    headers: { authorization: "Bearer " + config.secret },
    redirect: "error" as const,
    signal: AbortSignal.timeout(10_000),
  };
  const [instance, domains] = await Promise.all([
    fetch("https://api.clerk.com/v1/instance", fetchOptions),
    fetch("https://api.clerk.com/v1/domains", fetchOptions),
  ]);
  if (!instance.ok || !domains.ok) return false;
  const identity = await instance.json() as { id?: unknown } | null;
  const catalog = await domains.json() as { data?: { is_satellite?: unknown; frontend_api_url?: unknown }[] } | null;
  if (identity?.id !== config.instanceId || !Array.isArray(catalog?.data)) return false;
  const primaries = catalog.data.filter(domain => domain?.is_satellite === false);
  const frontend = primaries[0]?.frontend_api_url;
  if (primaries.length !== 1 || typeof frontend !== "string") return false;
  const primaryIssuer = frontend.startsWith("https://") ? frontend : "https://" + frontend;
  return primaryIssuer.replace(/\/$/, "") === config.issuer;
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
  store: CloudStore, config: DeletionConfig, retryMs = 15_000,
) {
  let polling = false;
  let stopped = false;
  let ready = !config.instanceId && ledgerAllowsProvider(config);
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
    if (stopped || polling) return;
    polling = true;
    try {
      if (!ready && config.instanceId) {
        // Restored local fences were applied at startup. Provider unavailability
        // only pauses new requests and outbound cleanup until identity is verified.
        ready = await verifyStableProvider(config).catch(() => false);
      }
      if (stopped || !ready) return;
      await Promise.allSettled(store.dueManualDeletions(config.providerTag, Date.now()).map(advance));
    } finally { polling = false; }
  };
  const pollSoon = () => void poll().catch(
    () => console.error("weft-cloud: unable to poll pending manual deletions"),
  );
  const timer = setInterval(pollSoon, retryMs);
  if (config.instanceId) pollSoon();
  timer.unref?.();
  return {
    get ready() { return ready && !stopped; },
    stage(user: string): void {
      if (!ready || stopped) throw new Error("Deletion provider is not verified");
      // Keep both operations synchronous. The caller halts this primary on
      // failure, and ledger-checked startup can finish the local fence.
      recordDeletion(config.ledger, config.deployment, user, config.providerTag);
      store.stageAccountPurge(user, config.providerTag);
    },
    stop: () => { stopped = true; clearInterval(timer); },
  };
}

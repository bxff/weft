/** PostgreSQL 18 encrypted relay. Configure either WEFT_PASSWORD or CLERK_SECRET_KEY. */
import { mountedSnapshot } from "./snapshot-file";
import Negotiator from "negotiator";
import { CloudStore } from "./store";
import { authenticate, isRecentClerkSession, signSelfHostToken } from "./auth";
import { closed, config, lockAccount } from "./account-purge";
import { streamNotebookExport } from "./account-export";
import { accountDeletionConfig, startAccountDeletion } from "./account-deletion";
import { deletionWitnessConfig, WitnessAppendRejected, type DeletionWitness } from "./deletion-witness";
import { RESTORE_WITNESS_KEY, recordDeletion } from "./offline-restore-ledger";
import { createCreemBilling, type CreemProvider } from "./creem-billing";
import { isStorageCapacityError } from "./storage-headroom";
import { readBytes, readJson } from "./request";
import { Usage, envInt } from "./usage";
import { SyncWindow } from "./sync-window";
import { transfers } from "./transfers";
import { access, enroll, libraryBodyLimit } from "./library-access";
import { encryptedRoute } from "./library-routes";
import { handlePacks, notifyChanges, pruneStaged } from "./packs";
import { authorizeShare, handleShares } from "./shares";

const args = process.argv.slice(2);
const argOf = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

export interface CloudServer {
  port: number;
  /** In-process request dispatch for exercising the same HTTP routes in tests. */
  fetch(request: Request): Response | Promise<Response>;
  store: CloudStore;
  stop(): Promise<void>;
}

function acceptedEncodings(req: Request, available?: string[], preferred?: string[]): string[] {
  const negotiator = new Negotiator({
    headers: { "accept-encoding": (req.headers.get("accept-encoding") ?? "").toLowerCase() },
  });
  // The installed Negotiator supports preferred; its type declarations omit it.
  // @ts-expect-error Negotiator's second encodings argument is missing in @types/negotiator.
  return negotiator.encodings(available, { preferred });
}

const clientPage = /^\/(?:install|library|login|share|settings(?:\/keys)?)\/?$/;
const prerenderedPage = /^\/(?:docs(?:\/[a-zA-Z0-9_-]+)*|privacy|terms)\/?$/;
const acceptsHtml = /^(?:[^,]*,)*\s*text\/html\s*(?=[;,]|$)(?![^,]*;\s*q\s*=\s*0(?:\.0*)?\s*(?:[;,]|$))[^,]*(?:,.*)?$/i;

async function serveStatic(dir: string, pathname: string, req: Request): Promise<Response> {
  const rel = pathname;
  if (rel.includes("..")) return new Response("bad path", { status: 400 });
  let path = dir + rel;
  let file = Bun.file(path);
  const headers: Record<string, string> = { vary: "Accept-Encoding" };
  if (!(await file.exists())) {
    try { decodeURIComponent(rel); }
    catch { return new Response("bad path", { status: 400 }); }
    headers.vary += ", Accept, Sec-Fetch-Dest";
    headers["cache-control"] = "no-store";
    const destination = req.headers.get("sec-fetch-dest");
    if (
      !acceptsHtml.test(req.headers.get("accept") ?? "") ||
      (destination !== null && !["document", "iframe", "frame"].includes(destination))
    ) return new Response(null, { status: 404, headers });

    if (clientPage.test(rel)) {
      const library = dir + (/^\/share\/?$/.test(rel) ? "/share.html" : "/library.html");
      path = /^\/(?:library|share)\/?$/.test(rel) && await Bun.file(library).exists() ? library : dir + "/index.html";
    } else if (prerenderedPage.test(rel)) {
      path = dir + rel.replace(/\/$/, "") + ".html";
    } else {
      return new Response(null, { status: 404, headers });
    }
    file = Bun.file(path);
    if (!(await file.exists())) return new Response(null, { status: 404, headers });
  }

  // The offline worker caches only the shipped library shell. Navigations bypass storage.
  headers["content-type"] = file.type;
  const assetHeaders = rel.startsWith("/_app/immutable/") && !file.type.startsWith("text/html")
    ? { ...headers, "cache-control": "public, max-age=31536000, immutable" }
    : headers;
  if (file.type.startsWith("text/html")) headers["cache-control"] = rel === "/library.html" ? "no-cache" : "no-store";
  const encodings = acceptedEncodings(req, ["br", "gzip", "identity"]);
  if (encodings[0] === "gzip" && encodings[1] === "br") {
    const offered = acceptedEncodings(req);
    // Break an explicit tie without moving either coding past identity.
    if (offered.includes("gzip") && offered.includes("br") &&
      acceptedEncodings(req, ["br", "gzip"], ["br", "gzip"])[0] === "br") {
      encodings[0] = "br";
      encodings[1] = "gzip";
    }
  }
  for (const encoding of encodings) {
    if (encoding === "identity") return new Response(file, { headers: assetHeaders });
    const encoded = Bun.file(path + (encoding === "br" ? ".br" : ".gz"));
    if (await encoded.exists()) {
      return new Response(encoded, { headers: { ...assetHeaders, "content-encoding": encoding } });
    }
  }
  return new Response(null, { status: 406, headers });
}

type CloudOptions = {
  port?: number; db?: string; staticDir?: string;
  /** Constructor-only public key for a signed synthetic Clerk session. */
  testClerkJwtKey?: string;
  testAccountDeletionRetryMs?: number;
  testCreemProvider?: CreemProvider;
  /** In-process SDK tests may use pre-minted credentials on a random loopback port. */
  testLocal?: boolean;
};

export async function startCloud(opts: CloudOptions = {}): Promise<CloudServer> {
  if (deletionWitnessConfig(process.env)) throw Error("Witnessed startup must reconcile before opening the relay");
  return startPreparedCloud(opts);
}

export async function startCloudWithDeletionWitness(opts: CloudOptions = {}): Promise<CloudServer> {
  const witness = deletionWitnessConfig(process.env);
  if (witness && (!process.env.CLERK_SECRET_KEY || process.env.WEFT_PASSWORD)) {
    throw Error("Deletion witness requires hosted Clerk mode");
  }
  return startPreparedCloud(opts, witness ?? undefined);
}

const privateHeaders = { "cache-control": "no-store" };
const sensitiveHeaders = { "cache-control": "private, no-store", "referrer-policy": "no-referrer" };
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization, content-type, x-base-revision, x-weft-directory, x-weft-generation, if-none-match, if-match, x-device-token, x-api-key",
  "access-control-allow-methods": "GET, PUT, POST, DELETE, OPTIONS",
  "access-control-expose-headers": "etag, x-base-revision, x-weft-window, retry-after",
};
const json = (body: unknown, status = 200, headers: Record<string, string> = privateHeaders) =>
  Response.json(body, { status, headers });
const missing = () => json({ error: "not found" }, 404);
const unauthorized = () => json({ error: "unauthorized" }, 401);

async function startPreparedCloud(opts: CloudOptions, witness?: DeletionWitness): Promise<CloudServer> {
  const password = process.env.WEFT_PASSWORD;
  const secretKey = process.env.CLERK_SECRET_KEY;
  if (password && secretKey) throw Error("Set only one of WEFT_PASSWORD (self-host) or CLERK_SECRET_KEY (hosted), not both.");
  if (opts.testLocal && opts.port !== 0) throw Error("Local test relays require a random port");
  if (!opts.testLocal && !password && !secretKey) throw Error("Set WEFT_PASSWORD (self-host) or CLERK_SECRET_KEY (hosted).");
  const address = opts.db ?? process.env.WEFT_DATABASE_URL;
  if (!address || address === ":memory:") throw Error("Encrypted sync requires a persistent database. Set WEFT_DATABASE_URL.");
  if (process.env.CLOUD_DB || process.env.WEFT_LIBRARY_UPGRADE_DIR || process.env.WEFT_SYNC_WINDOW_RESTORE ||
      process.env.WEFT_SYNC_WINDOW_REFRESH || (import.meta.main && args.some(a => /^--db(?:=|$)/.test(a)))) {
    throw Error("Finish the offline cutover and remove retired SQLite upgrade and recovery settings");
  }
  const accountOrigin = process.env.WEFT_ACCOUNT_AUTHORIZED_ORIGIN;
  const providerIssuer = process.env.WEFT_ACCOUNT_PROVIDER_ISSUER;
  const accountExport = process.env.WEFT_ACCOUNT_EXPORT === "1" && !!secretKey && !!providerIssuer && !!accountOrigin;
  const counters = { requests: 0, rate429: 0, quota507: 0, capacity: 0 };
  const deletionConfig = accountDeletionConfig(process.env);
  let stopping: Promise<void> | undefined;
  const previous = mountedSnapshot(process.env.WEFT_PREVIOUS_SQLITE_PATH);
  const store = await CloudStore.open(address, !witness && !process.env.WEFT_DELETION_DEPLOYMENT);
  const serving = await store.sql.reserve();
  const shutdown = async () => {
    // Pool shutdown can return before PostgreSQL observes the disconnect.
    // A failed startup or a stopped listener must finish unlocking before
    // an immediately following offline command checks for a serving relay.
    try { await serving`SELECT pg_advisory_unlock_shared(1877,3)`; }
    catch { /* Disconnected sessions release their locks on backend exit. */ }
    try { await serving.release(); } catch { /* a shutdown backend has already dropped the lock */ }
    await store.close();
  };
  let claims: Awaited<ReturnType<typeof transfers>>;
  let deletion: ReturnType<typeof startAccountDeletion> | null = null;
  let usage: Usage, window: SyncWindow, creem, selfHostSecret;
  try {
    // The offline recovery command refuses to seal while a listener is serving.
    await serving`SELECT pg_advisory_lock_shared(1877,3)`;
    await store.sql.begin(async tx => {
      await tx`SELECT pg_advisory_xact_lock(1877,1)`;
      if (await config(tx,"recovery_boundary")) throw Error("Recovery is sealed. Do not reopen this deployment.");
      if (previous) {
        const receipt = await config(tx,"import_receipt");
        if (!receipt || JSON.parse(receipt)?.source !== previous) {
          throw Error("Complete the offline import of the mounted SQLite primary before accepting any writes.");
        }
      }
      await tx`INSERT INTO config VALUES ('served','1') ON CONFLICT DO NOTHING`;
    });
    if (witness && await config(store.sql, RESTORE_WITNESS_KEY) !== witness.binding) {
      throw Error("Hosted relay requires its enrolled deletion witness");
    }
    const prepared = witness && { binding: witness.binding, rows: await witness.list() };
    await store.guardDeletionLedgerStartup(process.env, prepared);
    // A crash between persisting a hold and receiving the external receipt
    // must neither reopen the account nor lose the already authorized job.
    for (const pending of await store.sql`SELECT user_id,deletion_pending FROM accounts
      WHERE deletion_pending IS NOT NULL ORDER BY user_id`) {
      if (!deletionConfig || deletionConfig.providerTag !== pending.deletion_pending) {
        throw Error("Resume pending deletion with its original provider configuration");
      }
      const receipt = await witness?.append(pending.user_id);
      const seq = recordDeletion(deletionConfig.ledger, deletionConfig.deployment, pending.user_id, pending.deletion_pending);
      if (receipt && prepared) {
        if (receipt.seq !== seq || seq !== prepared.rows.length + 1) throw Error("Unexpected witnessed deletion sequence");
        prepared.rows.push(receipt);
      }
      await store.stageAccountPurge(pending.user_id, pending.deletion_pending);
    }
    claims = await transfers(store.sql,process.env,false,opts.staticDir);
    creem = await createCreemBilling(process.env, store.creem,
      async user => !stopping && !await store.isAccountFenced(user), opts.testCreemProvider);
    usage = await Usage.open(store, creem, counters, !!secretKey);
    window = new SyncWindow(usage);
    await window.ready();
    selfHostSecret = password ? process.env.WEFT_JWT_SECRET || await store.getOrCreateJwtSecret() : undefined;
    await store.pruneStaleDeviceTokens();
    if (deletionConfig) deletion = startAccountDeletion(store, deletionConfig, opts.testAccountDeletionRetryMs,
      witness && prepared ? { witness, generation: prepared.rows.length } : undefined);
  } catch (error) { await shutdown(); throw error; }
  const credentials = { selfHostSecret, secretKey, jwtKey: opts.testClerkJwtKey };
  const activeExports = new Set<string>();
  const accountExports = new Map<string, { userId: string; expires: number }>();
  const bootedAt = Date.now();
  const admins = new Set((process.env.WEFT_ADMIN_USERS ?? "").split(",").map(s => s.trim()).filter(Boolean));
  // Token-bucket rate limiting, in-memory (single-node). Two buckets:
  //  - per authenticated user on every /api route (defaults far above real
  //    client behavior but stop sustained hammering);
  //  - per IP on /api/login (brute-forcing the self-host password).
  // 429 + Retry-After when exhausted. Lazy sweep bounds the map.
  const RATE_RPS = envInt("WEFT_RATE_RPS", 100);
  const RATE_BURST = envInt("WEFT_RATE_BURST", 500);
  const LOGIN_RATE_RPS = 0.5; // sustained: 1 attempt / 2s
  const LOGIN_RATE_BURST = envInt("WEFT_LOGIN_RATE_BURST", 10);
  interface Bucket {
    tokens: number;
    last: number;
  }
  const buckets = new Map<string, Bucket>();
  /** Consume one token from `key`'s bucket; null = allowed, else retry-after ms. */
  const rateLimited = (
    key: string,
    rps: number,
    burst: number,
  ): number | null => {
    if (rps <= 0) return null; // disabled
    const now = Date.now();
    if (buckets.size > 50_000) {
      // lazy sweep: drop fully-refilled (idle) buckets
      for (const [k, b] of buckets) {
        if (now - b.last > (burst / rps) * 1000) buckets.delete(k);
      }
    }
    if (buckets.size >= 60_000 && !buckets.has(key)) return 1000;
    let b = buckets.get(key);
    if (!b) {
      b = { tokens: burst, last: now };
      buckets.set(key, b);
    }
    b.tokens = Math.min(burst, b.tokens + ((now - b.last) / 1000) * rps);
    b.last = now;
    if (b.tokens < 1) return Math.ceil(((1 - b.tokens) / rps) * 1000);
    b.tokens -= 1;
    return null;
  };
  const rateError = (retryMs: number) => {
    counters.rate429++;
    return new Response(
      JSON.stringify({ error: "rate limited", retryAfterMs: retryMs }),
      {
        status: 429,
        headers: {
          "content-type": "application/json",
          "retry-after": String(Math.ceil(retryMs / 1000)),
          ...CORS,
        },
      },
    );
  };
  const handle = async (req: Request, srv: Bun.Server<undefined>) => {
    const url = new URL(req.url);
    const path = url.pathname;
    const post = req.method === "POST";
    if (req.method === "OPTIONS") return new Response(null, { status: 204 });
    if (path === "/api/health") {
      return json({ daemon: "weft-cloud", version: "0.3.0", protocol: 3, firmware: "", model: "cloud",
        authMode: password ? "password" : "clerk", encryptedOnly: true, libraryAccess: true, accountExport,
        creemBilling: !!creem, creemCheckout: !!creem?.checkoutEnabled, accountDeletion: !!deletion?.ready });
    }
    if (path === "/api/creem/webhook" && post) {
      if (!creem) return missing();
      const limited = rateLimited("billing:" + (srv.requestIP(req)?.address ?? "unknown"), 5, 40);
      if (limited !== null) return rateError(limited);
      const bytes = await readBytes(req, 256 << 10);
      try {
        const status = await creem.event(bytes, req.headers.get("creem-signature"));
        return new Response(null, { status, headers: sensitiveHeaders });
      } catch { return new Response(null, { status: 503, headers: sensitiveHeaders }); }
    }
    if (path === "/api/login" && post) {
      if (!password || !selfHostSecret) return missing();
      const limited = rateLimited("login:" + (srv.requestIP(req)?.address ?? "unknown"), LOGIN_RATE_RPS, LOGIN_RATE_BURST);
      if (limited !== null) return rateError(limited);
      const input = await readJson(req, 4096) as {password?:unknown} | null;
      const given = typeof input?.password === "string" ? input.password : "";
      let diff = given.length ^ password.length;
      for (let i = 0; i < given.length; i++) diff |= given.charCodeAt(i) ^ (password.charCodeAt(i) || 0);
      if (diff !== 0) return json({ error: "invalid password" }, 401);
      return json({ token: await signSelfHostToken(selfHostSecret) });
    }
    const folder = path === "/library" && url.searchParams.get("folder");
    if (path === "/" || /^\/join\/?$/.test(path) || path.startsWith("/app/") || folder) {
      const legacy = folder && /^[a-f0-9-]{36}$/i.test(folder) ? "#folder/" + folder
        : /^\/app\/[a-f0-9-]{36}\/[a-f0-9-]{36}\/?$/i.test(path) ? "#" + path.slice(1).replace(/\/$/, "") : "";
      return new Response(null, { status: 302, headers: { location: "/library" + legacy, "referrer-policy": "no-referrer" } });
    }
    if (opts.staticDir && (req.method === "GET" || req.method === "HEAD") &&
        path !== "/api" && !path.startsWith("/api/") && path !== "/ws") {
      return serveStatic(opts.staticDir, path, req);
    }
    const encrypted = path.startsWith("/api/encrypted/v3/");
    if (!encrypted && path.startsWith("/api/encrypted/")) return json({ error: "Update the sync client", protocol: 3 }, 426);
    const shares = path === "/api/shares" || path === "/api/shares/access" || path === "/api/shares/merge";
    const remove = path === "/api/account" && req.method === "DELETE";
    const billingPath = post && /^\/api\/account\/creem\/(status|checkout|portal)$/.exec(path)?.[1];
    const stats = req.method === "GET" && path === "/api/admin/stats";
    const quota = req.method === "PUT" && path === "/api/admin/quota";
    const exportPath = post && (path === "/api/account/export" || path === "/api/account/export/download");
    const library = post && path === "/api/account/library";
    const issueDevice = post && path === "/api/pair/encrypted";
    const issueKey = post && path === "/api/keys/encrypted";
    const revoke = req.method === "DELETE" && /^\/api\/(keys|devices)\/([a-zA-Z0-9-]+)$/.exec(path);
    if (!encrypted && !shares && !remove && !billingPath && !stats && !quota && !library && !issueDevice &&
        !issueKey && !revoke && !exportPath && !(req.method === "GET" && (path === "/api/keys" || path === "/api/devices"))) {
      return missing();
    }
    const origin = req.headers.get("origin");
    if (remove && (!deletionConfig || origin !== deletionConfig.origin) ||
        billingPath && (!creem || origin !== creem.origin) ||
        exportPath && (!accountExport || origin !== accountOrigin)) return missing();

    if (path === "/api/account/export/download") {
      if (req.headers.get("content-type")?.split(";")[0] !== "application/x-www-form-urlencoded") return missing();
      const ticket = new URLSearchParams(new TextDecoder().decode(await readBytes(req, 128))).get("ticket") ?? "";
      const grant = accountExports.get(ticket);
      accountExports.delete(ticket);
      if (!grant || grant.expires <= Date.now() || await store.isAccountFenced(grant.userId)) return missing();
      if (activeExports.has(grant.userId) || activeExports.size >= 2) return json({ error: "export busy; please retry" }, 409);
      activeExports.add(grant.userId);
      try {
        return new Response(await streamNotebookExport(store, grant.userId, () => activeExports.delete(grant.userId)), {
          headers: { ...sensitiveHeaders, "content-type": "application/x-tar",
            "content-disposition": 'attachment; filename="weft-notebooks.tar"', "x-content-type-options": "nosniff" },
        });
      } catch {
        activeExports.delete(grant.userId);
        return json({ error: "export unavailable; please retry" }, 503);
      }
    }

    // A public credential must never fall back to an ambient owner session.
    if (req.headers.get("authorization")?.startsWith("Bearer weft_share_")) {
      if (!encrypted && path !== "/api/shares/access") return unauthorized();
      const guest = await store.sql.begin(tx => authorizeShare(req, tx));
      if (!guest) return unauthorized();
      const limited = rateLimited("guest:" + guest.user, RATE_RPS, RATE_BURST);
      if (limited !== null) return rateError(limited);
      const ctx = usage.context({ userId: guest.user, via: "share" }, false, guest);
      return await (shares ? handleShares(req, ctx) : handlePacks(req, ctx)) ?? missing();
    }
    const auth = await authenticate(req, store, credentials);
    if (!auth) return unauthorized();
    const user = auth.userId;
    const signedIn = auth.via === "selfhost" || auth.via === "clerk" && !!auth.clerkOwner;
    // Same-origin GETs and non-browser sync clients can omit Origin.
    // Only explicit session bearers qualify. A supplied mismatch still fails.
    const bearerSync = origin === null && encrypted && (
      req.method === "GET" && path.endsWith("/status") ||
      post && (path.endsWith("/checkpoints") || path.endsWith("/agreement") || path === "/api/encrypted/v3/commit")
    );
    const owner = auth.via === "selfhost"
      ? bearerSync || (accountOrigin ? origin === accountOrigin : origin === url.origin || origin === "https://" + url.host)
      : !!(auth.via === "clerk" && auth.clerkOwner && accountOrigin && providerIssuer &&
        (bearerSync || origin === accountOrigin) && auth.clerkAuthorizedParty === accountOrigin && auth.clerkIssuer === providerIssuer);
    const canEnroll = signedIn && (!accountOrigin || owner);
    counters.requests++;
    const retry = rateLimited("user:" + user, RATE_RPS, RATE_BURST);
    if (retry !== null) return rateError(retry);
    const ctx = usage.context(auth, owner, undefined, req.headers.get("x-weft-directory"));

    if (remove) {
      if (!deletionConfig || !deletion || auth.via !== "clerk" || auth.clerkIssuer !== deletionConfig.issuer ||
          auth.clerkAuthorizedParty !== deletionConfig.origin) return missing();
      const body = await readJson(req, 128) as {confirm?:unknown} | null;
      if (body?.confirm !== "DELETE") return json({ error: "confirmation-required" }, 400);
      if (!isRecentClerkSession(auth)) return json({ error: "recent-sign-in-required" }, 403);
      if (!deletion.ready) return json({ error: "account-deletion-unavailable" }, 503);
      req.signal.throwIfAborted();
      if (await store.holdAccountDeletion(user, deletionConfig.providerTag)) {
        for (const [ticket, grant] of accountExports) if (grant.userId === user) accountExports.delete(ticket);
        try { await deletion.stage(user); claims?.purge(user); }
        catch (error) {
          if (error instanceof WitnessAppendRejected) await store.releaseAccountDeletion(user);
          else if (!witness) {
            console.error("weft-cloud: halted after an uncertain deletion; restart with the trusted ledger");
            void stop();
          }
          return json({ error: "account-deletion-unavailable" }, 503);
        }
      }
      const job = await store.manualDeletion(user, deletionConfig.providerTag);
      if (!job) return json({ error: "account-deletion-unavailable" }, 503);
      return job.completed ? new Response(null, { status: 204 }) : json({ status: "pending" }, 202);
    }

    if (await store.isAccountFenced(user)) return closed();
    const pending=claims?.pending(user);
    if (pending && (shares || issueKey || issueDevice || encrypted &&
        (!claims?.issued(user) || auth.via!=="clerk" || !auth.clerkOwner || auth.clerkIssuer!==providerIssuer ||
          auth.clerkAuthorizedParty!==accountOrigin || origin!==null && origin!==accountOrigin))) {
      return json({error:"Finish setting up your library"},409,sensitiveHeaders);
    }
    if (shares) return await handleShares(req, ctx) ?? missing();
    if (encrypted) {
      // A tablet can outlive a checkout or a missed renewal webhook. Avoid
      // rotating a paid account on stale information.
      if (creem && (path.endsWith("/window") || path.endsWith("/append") || path.endsWith("/commit") || req.method === "PUT") &&
          await creem.plan(user) === "unknown" && !await store.creem.restoring() &&
          rateLimited("plan:" + user, 1 / 60, 1) === null) await creem.refresh(user).catch(() => {});
      return encryptedRoute(req, ctx, usage, window, async () => {
        if (!creem || !(await store.creem.checkoutFor(user))?.remote_id || await creem.plan(user) !== "free") return;
        const limited = rateLimited("confirm-plan:" + user, 1, 8);
        if (limited !== null) throw rateError(limited);
        try { await creem.refresh(user); }
        catch { throw json({ error: "Could not confirm plan" }, 409); }
      });
    }
    if (library) {
      if (!canEnroll) return json({ error: "Sign in on your own account" }, 403);
      const input = await readJson(req, libraryBodyLimit);
      if ((await authenticate(req, store, credentials))?.userId !== user) return unauthorized();
      if (input && (input as {rotate?:unknown}).rotate && !owner) return json({ error: "Sign in to change keys" }, 403);
      if (input && !usage.hasSpace(JSON.stringify(input).length)) return usage.capacityPause(user);
      if ((input as {requestTransfer?:unknown} | null)?.requestTransfer===true) {
        if (!owner || !isRecentClerkSession(auth)) return json({error:"recent-sign-in-required"},403,sensitiveHeaders);
        if (!claims || !pending) return missing();
        return ctx.transaction(false,async tx=>{
          if (!(await access(tx,user)).transferring) return missing();
          return json({existing:true,...claims.issue(user)},200,sensitiveHeaders);
        });
      }
      let burn: (()=>void) | undefined;
      const response = await ctx.transaction(input !== null, async (tx, admit, generation) => {
        if (input!==null && pending) burn=await claims!.claim(tx,user,input);
        const result = input === null ? await access(tx, user) : await enroll(store, tx, ctx, admit, generation, input, !!burn);
        return json({ ...result, usage: await usage.report(user, tx) }, 200, sensitiveHeaders);
      },undefined,()=>burn?.());
      if (burn) claims!.purge(user);
      if (input !== null) notifyChanges(user);
      return response;
    }
    if (billingPath && creem) {
      if (auth.via !== "clerk" || !owner) return missing();
      const larger = async () => {
        const limit = await store.userQuotaOverride(user) ?? creem.plusLimit;
        return !limit || limit > await usage.limit(user);
      };
      try {
        if (billingPath === "checkout") {
          const body = await readJson(req, 1024) as {period?:unknown;email?:unknown} | null;
          const period = body?.period;
          if (period !== "month" && period !== "annual") return json({ error: "invalid period" }, 400, sensitiveHeaders);
          if (usage.capacity && await store.sql.begin(tx => usage.physical(tx)) >= usage.capacity * 0.8 || !usage.hasSpace()) {
            return json({ error: "capacity" }, 503, sensitiveHeaders);
          }
          if (!await larger()) return json({ error: "plan-unavailable" }, 409, sensitiveHeaders);
          const email = body?.email;
          const prefill = typeof email === "string" && email.length <= 254 && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) ? email : undefined;
          const checkout = await creem.checkout(user, period, prefill);
          if (await store.isAccountFenced(user)) return closed();
          return json(checkout, checkout.url ? 200 : 409, sensitiveHeaders);
        }
        const state = billingPath === "portal" ? await creem.portal(user) : await creem.refresh(user);
        if (await store.isAccountFenced(user)) return closed();
        if ("plan" in state) return json({ ...state, ...state.plan === "free" && !await larger() && { checkout: false },
          plusLimit: await store.userQuotaOverride(user) ?? creem.plusLimit, usage: await usage.report(user) }, 200, sensitiveHeaders);
        return json(state, "url" in state ? 200 : 409, sensitiveHeaders);
      } catch (error) {
        if (error instanceof Response) throw error;
        const manage = billingPath === "status" && !await store.isAccountFenced(user) && (await store.creem.forUser(user)).length > 0;
        return json({ plan: "unknown", checkout: false, manage }, 503, sensitiveHeaders);
      }
    }
    if (exportPath) {
      if (auth.via !== "clerk" || !owner) return missing();
      if (activeExports.has(user) || activeExports.size >= 2) return json({ error: "export busy; please retry" }, 409);
      for (const [ticket, grant] of accountExports) {
        if (grant.userId === user || grant.expires <= Date.now()) accountExports.delete(ticket);
      }
      if (accountExports.size >= 4096) return json({ error: "export busy; please retry" }, 409);
      const ticket = crypto.randomUUID();
      accountExports.set(ticket, { userId: user, expires: Date.now() + 30_000 });
      return json({ ticket }, 200, sensitiveHeaders);
    }
    if ((stats || quota) && (!admins.has(user) || !owner)) return missing();
    if (quota) {
      const { userId: target, class: cls, bytes } = (await readJson(req, 4096) ?? {}) as Record<string, unknown>;
      if (typeof target !== "string" || !target.trim() || target.length > 512 || target.includes("\0") || cls !== "created" ||
          (bytes !== null && (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0))) {
        return json({ error: "Invalid userId, class or byte limit" }, 400);
      }
      if ((await authenticate(req, store, credentials))?.userId !== user) return unauthorized();
      if (await store.isAccountFenced(user)) return closed();
      await store.setUserQuota(target, bytes);
      return json({ userId: target, class: cls, limit: await usage.limit(target), overridden: bytes !== null });
    }
    if (stats) return store.transaction(auth, false, async tx => {
      const [summary] = await tx`SELECT coalesce(sum(greatest(bytes,legacy_bytes)),0)::float8 AS total,count(*)::int AS users
        FROM accounts WHERE bytes>0 OR legacy_bytes>0`;
      const topUsers = await tx`SELECT user_id AS "user",greatest(bytes,legacy_bytes)::float8 AS bytes FROM accounts
        WHERE bytes>0 OR legacy_bytes>0 ORDER BY bytes DESC,user_id LIMIT 20`;
      return json({
        uptimeSec: Math.round((Date.now() - bootedAt) / 1000), totalBytes: summary.total, userCount: summary.users,
        capacity: usage.capacity ? { bytes: usage.capacity, usedFraction: await usage.physical(tx) / usage.capacity,
          newUserStopFraction: 0.8, writeStopFraction: 0.85 } : null,
        topUsers, counters,
      });
    });

    if (!signedIn) return json({ error: "Sign in on your own account" }, 403);
    if (issueDevice || issueKey) {
      const { label, before } = (req.body ? await readJson(req, 4096) ?? {} : {}) as Record<string, unknown>;
      if (label !== undefined && (typeof label !== "string" || label.includes("\0"))) return json({ error: "Invalid label" }, 400);
      return store.transaction(auth, true, async tx => {
        if (issueDevice && before !== undefined) {
          if (typeof before !== "string" || !/^[0-9a-f]{64}$/.test(before)) return json({ error: "Invalid device" }, 400);
          if (await store.hasDeviceGrant(user, before, tx)) return json({ reuse: true });
        }
        if (issueKey && before !== undefined) {
          if (!canEnroll) return json({ error: "Sign in on your own account" }, 403);
          if (before !== ((await access(tx, user)).tag ?? null)) return json({ error: "Library access changed" }, 409);
        }
        const [count] = await tx`SELECT count(*)::int AS n,count(*) FILTER(WHERE kind='device')::int AS devices
          FROM credentials WHERE user_id=${user}`;
        if (count.n >= 4096) return json({ error: "Revoke unused credentials before adding more" }, 429);
        if (issueDevice && usage.capacity && count.devices === 0 && !await store.usageTotal(user, tx)) {
          await usage.admission(tx, user, 0, true);
        }
        return json(issueDevice ? { token: await store.mintDeviceToken(user, label ?? "tablet", tx) }
          : await store.mintApiKey(user, label ?? "api key", tx));
      });
    }
    if (path === "/api/keys") return store.transaction(auth, false, async tx =>
      json({ keys: await store.list(user, "apikey", tx), encryptedSync: true, encryptedOnly: true }));
    if (path === "/api/devices") {
      await store.pruneStaleDeviceTokens();
      return store.transaction(auth, false, async tx => json({ devices: await store.list(user, "device", tx) }));
    }
    if (revoke) return store.transaction(auth, true, async tx => {
      const ok = await store.revoke(user, revoke[1] === "keys" ? "apikey" : "device", revoke[2]!, tx);
      return json({ ok }, ok ? 200 : 404);
    });
    return missing();
  };

  let server: Bun.Server<undefined>;
  try {
    server = Bun.serve({
      port: opts.port ?? 8080, hostname: opts.testLocal ? "127.0.0.1" : process.env.HOST || "0.0.0.0",
      idleTimeout: 120, maxRequestBodySize: 9 << 20,
      async fetch(req, srv) {
        let response;
        try { response = await handle(req, srv); }
        catch (error) {
          if (error instanceof Response) response = error;
          else if (error instanceof Error && "errno" in error && error.errno==="55006") {
            response = json({error:"Recovery in progress"},503);
          } else if (isStorageCapacityError(error)) response = usage.capacityPause("");
          else {
            // SQL and provider exceptions can include request parameters.
            console.error("weft-cloud: request failed");
            response = json({ error: "internal error" }, 500);
          }
        }
        if (new URL(req.url).pathname.startsWith("/api/")) {
          for (const [key,value] of Object.entries(CORS)) response.headers.set(key, value);
          if (!response.headers.has("cache-control")) response.headers.set("cache-control","private, no-store");
        }
        return response;
      },
      error() { return json({ error: "internal error" }, 500); },
    });
  } catch (error) { deletion?.stop(); await shutdown(); throw error; }
  const port = server.port;
  if (port === undefined) throw Error("Cloud relay requires a TCP listener");
  console.log(`weft-cloud listening on :${port}`);
  let cleaning = false;
  const cleanup = setInterval(async () => {
    if (cleaning) return;
    cleaning = true;
    try {
      const owners = await store.sql.begin(async tx => tx`SELECT DISTINCT user_id FROM (
        SELECT user_id FROM pack_objects WHERE expires_at<=now() ORDER BY expires_at LIMIT 512
      ) expired LIMIT 32`);
      for (const { user_id } of owners) {
        if (stopping) break;
        await store.sql.begin(async tx => {
          await lockAccount(tx, user_id);
          await pruneStaged(tx, user_id);
        });
      }
    } catch { if (!stopping) console.error("weft-cloud: staging cleanup failed"); }
    finally { cleaning = false; }
  }, 60_000).unref();
  // An uncertain deletion starts shutdown inside a request. Other callers
  // must wait for the same listener, serving lock and database pool to close.
  const stop = () => stopping ??= (async () => {
    clearInterval(cleanup);
    deletion?.stop();
    await server.stop(true);
    await shutdown();
  })();
  return { port, store, stop, fetch: request => server.fetch(request) };
}

if (import.meta.main) {
  const staticDir = argOf("static-dir") ?? process.env.CLOUD_STATIC_DIR;
  try {
    const relay = await startCloudWithDeletionWitness({
      port: Number(argOf("port") ?? process.env.PORT ?? 8080),
      ...(staticDir ? { staticDir } : {}),
    });
    const stop = async () => { await relay.stop(); process.exit(0); };
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
  } catch (error) {
    // Configuration errors are actionable. Database and third-party errors
    // may include connection strings, values or credentials.
    const message = error instanceof Error && error.constructor === Error && !("code" in error)
      ? error.message : "Check database and service configuration";
    console.error("weft-cloud: " + message);
    process.exitCode = 1;
  }
}

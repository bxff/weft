/** Encrypted notebook relay. Configure either WEFT_PASSWORD or CLERK_SECRET_KEY. */
import { libraryUpgrades } from "./library-upgrades";
import { CloudStore } from "./store";
import {
  apiKeyOf,
  authenticate,
  isRecentClerkSession,
  signSelfHostToken,
} from "./auth";
import { FRONTIER_BYTES, validEnvelope, validTips } from "./encrypted-revisions";
import { streamNotebookExport } from "./account-export";
import { HOSTED_STORAGE_RESERVE, isStorageCapacityError } from "./storage-headroom";
import { accountDeletionConfig, startAccountDeletion } from "./account-deletion";
import { deletionWitnessConfig, WitnessAppendRejected, type DeletionWitness } from "./deletion-witness";
import { requireWitnessEnrollment, type WitnessSnapshot } from "./offline-restore-ledger";
import { createCreemBilling, type CreemProvider } from "./creem-billing";
import Negotiator from "negotiator";

const args = process.argv.slice(2);
const argOf = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

/** Non-negative integer env var, falling back on unset/NaN/negative input
 *  (so a malformed WEFT_* value can't, e.g., busy-loop the backup timer). */
const envInt = (name: string, dflt: number): number => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v >= 0 ? v : dflt;
};

export interface CloudServer {
  port: number;
  /** In-process request dispatch for exercising the same HTTP routes in tests. */
  fetch(request: Request): Response | Promise<Response>;
  store: CloudStore;
  stop(): void;
}

function acceptedEncodings(req: Request, available?: string[], preferred?: string[]): string[] {
  const negotiator = new Negotiator({
    headers: { "accept-encoding": (req.headers.get("accept-encoding") ?? "").toLowerCase() },
  });
  // The installed Negotiator supports preferred; its type declarations omit it.
  // @ts-expect-error Negotiator's second encodings argument is missing in @types/negotiator.
  return negotiator.encodings(available, { preferred });
}

const clientPage = /^\/(?:install|library|login|settings(?:\/keys)?)\/?$/;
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
      const library = dir + "/library.html";
      path = /^\/library\/?$/.test(rel) && await Bun.file(library).exists() ? library : dir + "/index.html";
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

export function startCloud(opts: CloudOptions = {}): CloudServer {
  if (deletionWitnessConfig(process.env)) throw new Error("Witnessed startup must reconcile before opening the relay");
  return startPreparedCloud(opts);
}

export async function startCloudWithDeletionWitness(opts: CloudOptions = {}): Promise<CloudServer> {
  const witness = deletionWitnessConfig(process.env);
  if (!witness) return startPreparedCloud(opts);
  if (!process.env.CLERK_SECRET_KEY || process.env.WEFT_PASSWORD) throw new Error("Deletion witness requires hosted Clerk mode");
  requireWitnessEnrollment(opts.db, witness.binding);
  const snapshot = { binding: witness.binding, rows: await witness.list() };
  return startPreparedCloud(opts, { witness, snapshot });
}

function startPreparedCloud(opts: CloudOptions, prepared?: { witness: DeletionWitness; snapshot: WitnessSnapshot }): CloudServer {
  const staticDir = opts.staticDir;
  // One auth mode only: self-host (WEFT_PASSWORD) or hosted (CLERK_SECRET_KEY),
  // never both, else the self-host branch silently shadows Clerk.
  const password = process.env.WEFT_PASSWORD;
  const secretKey = process.env.CLERK_SECRET_KEY;
  if (password && secretKey) {
    throw new Error(
      "Set only one of WEFT_PASSWORD (self-host) or CLERK_SECRET_KEY (hosted), not both.",
    );
  }
  if (opts.testLocal && opts.port !== 0) throw new Error("Local test relays require a random port");
  if (!opts.testLocal && !password && !secretKey) {
    throw new Error("Set WEFT_PASSWORD (self-host) or CLERK_SECRET_KEY (hosted).");
  }
  if (!opts.testLocal && (!opts.db || opts.db === ":memory:")) {
    throw new Error("Encrypted sync requires a persistent database");
  }
  const accountOrigin = process.env.WEFT_ACCOUNT_AUTHORIZED_ORIGIN;
  const providerIssuer = process.env.WEFT_ACCOUNT_PROVIDER_ISSUER;
  const accountExport = process.env.WEFT_ACCOUNT_EXPORT === "1" &&
    !!secretKey && !!providerIssuer && !!accountOrigin && !!opts.db && opts.db !== ":memory:";
  const billingHeaders = { "cache-control": "private, no-store", "referrer-policy": "no-referrer" };
  // Keep only the latest opaque heartbeat per device. It is never part
  // of a backup, a sync receipt, or the account's storage allowance.
  const tabletReports = new Map<string, { user: string; library: string; at: number; sealed: string }>();
  const activeExports = new Set<string>();
  // One outstanding ticket per account, consumed before its browser download.
  // Standard browser downloads cannot attach an Authorization header.
  const accountExports = new Map<string, { userId: string; expires: number }>();
  const exportHeaders = { "cache-control": "private, no-store", "referrer-policy": "no-referrer" };
  const deletionConfig = accountDeletionConfig(process.env);
  let deletion: ReturnType<typeof startAccountDeletion> | null = null;
  let stopping = false;
  const dbPath = opts.db ?? ":memory:";
  const CAPACITY_BYTES = envInt("WEFT_CAPACITY_BYTES", 0);
  const store = new CloudStore(dbPath);
  store.guardDeletionLedgerStartup(process.env, prepared?.snapshot);
  let syncWindow, creem;
  try {
    store.mount(process.env.WEFT_SYNC_WINDOW_RESTORE);
    store.upgrades = libraryUpgrades(store, process.env, dbPath, staticDir);
    creem = createCreemBilling(process.env, store.creem, user => !stopping && !store.isAccountFenced(user),
      dbPath !== ":memory:", opts.testCreemProvider);
    syncWindow = store.syncWindow(!!secretKey && !password, creem);
  }
  catch (error) { store.close(); throw error; }
  // Keep the selected mode stable for the lifetime of this listener.
  const selfHostSecret = password ? process.env.WEFT_JWT_SECRET || store.getOrCreateJwtSecret() : undefined;
  const credentials = { selfHostSecret, secretKey, jwtKey: opts.testClerkJwtKey };
  if (secretKey || CAPACITY_BYTES > 0) store.setStorageHeadroom(HOSTED_STORAGE_RESERVE);
  store.pruneStaleDeviceTokens();

  // Publish one verified archive at boot and rotate only confirmed archives.
  let backupTimer: ReturnType<typeof setInterval> | null = null;
  // Only the service entry point owns the backup schedule. Embedded
  // previews and tests can inherit the service environment.
  const backupDir = import.meta.main && process.env.WEFT_BACKUP_DIR;
  if (backupDir && dbPath !== ":memory:") {
    const intervalMin = envInt("WEFT_BACKUP_INTERVAL_MIN", 60);
    const keep = envInt("WEFT_BACKUP_KEEP", 24) || 24;
    const run = () => {
      try {
        const published = store.backup(backupDir);
        store.pruneBackups(backupDir, keep, published);
        if (!activeExports.size && process.env.WEFT_SYNC_WINDOW_REFRESH === "1") {
          try { store.refreshRecovery(published); }
          catch (e) { console.error("weft-cloud: could not refresh the Free recovery copy:", e); }
        }
      } catch (e) {
        console.error("weft-cloud: backup failed:", e);
      }
    };
    run(); // one at boot
    backupTimer = setInterval(run, Math.max(1, intervalMin) * 60_000);
    backupTimer.unref?.(); // never keep the process alive just for backups
  }

  const closeAccountAccess = (user: string) => {
    for (const [id, report] of tabletReports) if (report.user === user) tabletReports.delete(id);
    for (const [ticket, grant] of accountExports) if (grant.userId === user) accountExports.delete(ticket);
  };

  const json = (
    body: unknown,
    status = 200,
    headers: Record<string, string> = {},
  ) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json", ...CORS, ...headers },
    });

  const CORS = {
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "authorization, content-type, x-base-revision, x-weft-directory, if-none-match, x-device-token, x-api-key",
    "access-control-allow-methods": "GET, PUT, POST, DELETE, OPTIONS",
    "access-control-expose-headers": "retry-after",
  };
  const MAX_PACKET = 32 * 1024 * 1024;
  const defaultQuota = envInt("WEFT_QUOTA_CREATED_BYTES", 1024 * 1024 * 1024);

  // Global capacity watermark. WEFT_CAPACITY_BYTES = storage provisioned for
  // user data on this box (0 = disabled, self-host default). Thresholds on the
  // total across all users:
  //  - 80%: stop admitting new users (a zero-byte user gets 503 on first write;
  //    existing users unaffected);
  //  - 85%: refuse all storage-growing writes with 507 (reads/deletes/
  //    non-growing sync keep working; nothing existing is lost).
  // Deliberately not per-user: N accounts x quota can exceed a fixed disk, and
  // a runaway storage bug grows the total regardless of account. The watermark
  // bounds both.
  // WEFT_ADMIN_USERS = comma-separated user ids; /api/admin/* answers only for
  // those users (404 for everyone else, indistinguishable from a missing
  // route). Unset/empty = the endpoints don't exist.
  const ADMIN_USERS = new Set(
    (process.env.WEFT_ADMIN_USERS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
  const bootedAt = Date.now();
  // since-boot counters (in-memory, single-node)
  const counters = { requests: 0, rate429: 0, quota507: 0, capacity: 0 };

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
  const quotaFor = (uid: string) => syncWindow.limit(uid, defaultQuota, store.userQuotaOverride(uid));
  /** Watermark check for a storage-growing write; null = allowed. Runs before
   *  the per-user quota so a capacity refusal reports reason:"capacity", never
   *  misread as the user's own quota. */
  const newAccountWatermark = (total?: number): boolean =>
    CAPACITY_BYTES > 0 && (total ?? store.totalUsageBytes()) >= CAPACITY_BYTES * 0.8;
  const newAccountPause = (): Response => {
    counters.capacity++;
    return json({
      error: "the beta is at capacity for new accounts — please try again later",
      reason: "capacity",
    }, 503);
  };
  const physicalCapacityPause = (): Response => {
    counters.capacity++;
    return json({ error: "server storage is full; try again when space is available", reason: "capacity" }, 507);
  };
  const atCapacity = (uid: string, incoming = 0, growth = 0): Response | null => {
    if (!store.hasDatabaseHeadroom(incoming)) return physicalCapacityPause();
    if (CAPACITY_BYTES <= 0) return null;
    const total = store.totalUsageBytes();
    const ceiling = CAPACITY_BYTES * 0.85;
    if (total < ceiling && newAccountWatermark(total) && store.usageTotal(uid) === 0) return newAccountPause();
    if (total >= ceiling || total + growth > ceiling) {
      counters.capacity++;
      return json(
        {
          error:
            "service is at capacity — new uploads are paused while we add storage; existing notes remain readable and synced",
          reason: "capacity",
        },
        507,
      );
    }
    return null;
  };
  const storageGuard = (uid: string, scope: string, incoming: number,
                        options: { accessBytes?: number; useReserve?: boolean } = {}): Response | null => {
    const full = atCapacity(uid, incoming + (options.accessBytes ?? 0), incoming);
    if (full) {
      syncWindow.full(uid);
      return full;
    }
    const limit = quotaFor(uid);
    if (!limit) return null;
    const usage = store.usageTotal(uid);
    // Reserve room for small saves on new bulk writes. A verified archive
    // may already include those saves and must fit at its original charge.
    const reserve = !options.useReserve && incoming > 256 * 1024 ? Math.min(8 << 20, Math.floor(limit / 100)) : 0;
    if (usage + incoming + reserve <= limit) return null;
    syncWindow.refused(uid, scope, incoming + reserve);
    counters.quota507++;
    return json({ error: "storage quota exceeded", reason: "quota", class: "created",
      usage, limit, reserved: reserve }, 507);
  };
  const respondToAdmission = <T>(write: () => T): T | Response => {
    try { return write(); }
    catch (error) {
      if (error instanceof Response) return error;
      throw error;
    }
  };
  const accountClosed = () => json({ error: "account-closed" }, 410, { "cache-control": "no-store" });
  const overHeader = (req: Request, cap: number) =>
    Number(req.headers.get("content-length") ?? 0) > cap;

  const witnessedRequestUsers = new WeakMap<Request, string>();
  const readBytes = async (
    req: Request,
    cap: number,
  ): Promise<{ bytes: Uint8Array } | { error: Response }> => {
    const user = witnessedRequestUsers.get(req);
    const closed = () => user !== undefined && store.isAccountFenced(user);
    const refusal = () => ({ error: accountClosed() });
    if (closed()) return refusal();
    if (overHeader(req, cap))
      return { error: json({ error: "too large" }, 413) };
    if (!req.body) {
      const bytes = new Uint8Array(await req.arrayBuffer());
      if (closed()) return refusal();
      if (bytes.length > cap)
        return { error: json({ error: "too large" }, 413) };
      return { bytes };
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    const reader = req.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (closed()) {
        void reader.cancel().catch(() => {});
        return refusal();
      }
      if (done) break;
      if (!value) continue;
      total += value.length;
      if (total > cap) {
        try {
          await reader.cancel();
        } catch {
          // already errored/closed: the 413 below answers either way
        }
        return { error: json({ error: "too large" }, 413) };
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(total);
    let o = 0;
    for (const c of chunks) {
      bytes.set(c, o);
      o += c.length;
    }
    return { bytes };
  };

  const readJson = async (req: Request, cap: number): Promise<{ value: unknown } | { error: Response }> => {
    const body = await readBytes(req, cap);
    if ("error" in body) return body;
    try { return { value: JSON.parse(new TextDecoder().decode(body.bytes)) }; }
    catch { return { error: json({ error: "invalid json" }, 400) }; }
  };

  const handleRequest = async (req: Request, srv: Bun.Server<undefined>) => {
    const url = new URL(req.url);
    const path = url.pathname;

    if (req.method === "OPTIONS")
      return new Response(null, { status: 204, headers: CORS });
    if (path === "/api/creem/webhook" && req.method === "POST") {
      if (!creem) return json({ error: "not found" }, 404, billingHeaders);
      const ip = srv.requestIP(req)?.address ?? "unknown";
      const limited = rateLimited(`billing:${ip}`, 5, 40);
      if (limited !== null) return rateError(limited);
      const body = await readBytes(req, 256 * 1024);
      if ("error" in body) return body.error;
      try {
        const status = await creem.event(body.bytes, req.headers.get("creem-signature"));
        return new Response(null, { status, headers: billingHeaders });
      } catch {
        // Do not report upstream payloads, customer details or API errors.
        return new Response(null, { status: 503, headers: billingHeaders });
      }
    }
    if (path === "/api/health") {
      // Advertise the login mode so the web app shows the right door:
      // 'password' = self-host (shared password), else Clerk/hosted.
      const authMode = password ? "password" : "clerk";
      return json({
        daemon: "weft-cloud",
        version: "0.1.0",
        firmware: "",
        model: "cloud",
        authMode,
        encryptedOnly: true,
        libraryAccess: true,
        accountExport,
        creemBilling: !!creem,
        creemCheckout: !!creem?.checkoutEnabled,
        accountDeletion: !!deletion?.ready,
      }, 200, { "cache-control": "no-store" });
    }

    // Self-host login: exchange the shared password for a session JWT.
    // Only enabled when WEFT_PASSWORD is set (i.e. self-host mode).
    if (path === "/api/login" && req.method === "POST") {
      if (!password || !selfHostSecret)
        return json({ error: "password login is disabled" }, 404);
      // brute-force guard: per-IP bucket (the shared password is the whole
      // self-host auth surface; 10 tries then 1 per 2s).
      const ip = srv.requestIP(req)?.address ?? "unknown";
      const loginRetry = rateLimited(
        `login:${ip}`,
        LOGIN_RATE_RPS,
        LOGIN_RATE_BURST,
      );
      if (loginRetry !== null) return rateError(loginRetry);
      const input = await readJson(req, 4096);
      if ("error" in input) return input.error;
      const body = input.value as { password?: unknown } | null;
      const expected = password;
      const given = typeof body?.password === "string" ? body.password : "";
      // constant-time-ish compare
      let diff = given.length ^ expected.length;
      for (let i = 0; i < given.length; i++)
        diff |= given.charCodeAt(i) ^ (expected.charCodeAt(i) || 0);
      if (diff !== 0) return json({ error: "invalid password" }, 401);
      // sign with the dedicated JWT secret, never the password
      return json({
        token: await signSelfHostToken(selfHostSecret),
      }, 200, { "cache-control": "no-store" });
    }

    const deleteAccount = path === "/api/account" && req.method === "DELETE";
    const billingPath = req.method === "POST" && /^\/api\/account\/creem\/(status|checkout|portal)$/.exec(path)?.[1];
    const stats = req.method === "GET" && path === "/api/admin/stats";
    const quota = req.method === "PUT" && path === "/api/admin/quota";
    const exportPath = path === "/api/account/export" || path === "/api/account/export/download";
    const folder = path === "/library" && url.searchParams.get("folder");
    if (path === "/" || /^\/join\/?$/.test(path) || path.startsWith("/app/") || folder) {
      const legacy = folder && /^[a-f0-9-]{36}$/i.test(folder) ? "#folder/" + folder
        : /^\/app\/[a-f0-9-]{36}\/[a-f0-9-]{36}\/?$/i.test(path) ? "#" + path.slice(1).replace(/\/$/, "") : "";
      return new Response(null, { status: 302, headers: { location: "/library" + legacy, "referrer-policy": "no-referrer" } });
    }
    const upgrade = store.upgrades && req.method === "POST" && path === "/api/account/upgrade";
    const access = req.method === "POST" && path === "/api/account/library";
    const issueDevice = req.method === "POST" && path === "/api/pair/encrypted";
    const issueKey = req.method === "POST" && path === "/api/keys/encrypted";
    const revoke = req.method === "DELETE" && /^\/api\/(keys|devices)\/([a-zA-Z0-9-]+)$/.exec(path);
    if (path === "/ws" || path.startsWith("/api/") && !path.startsWith("/api/encrypted/") &&
        !deleteAccount && !billingPath && !stats && !quota && !upgrade && !access && !issueDevice && !issueKey && !revoke &&
        !(req.method === "POST" && exportPath) &&
        !(req.method === "GET" && (path === "/api/keys" || path === "/api/devices"))) {
      return json({ error: "not found" }, 404);
    }

    // Static SPA (single-origin / e2e): anything not under /api or /ws,
    // served without auth (the app gates itself client-side).
    if (
      staticDir &&
      (req.method === "GET" || req.method === "HEAD") &&
      path !== "/api" &&
      !path.startsWith("/api/") &&
      path !== "/ws"
    ) {
      return serveStatic(staticDir, path, req);
    }

    const deletionHeaders = { "cache-control": "no-store" };
    if (deleteAccount && (!deletionConfig || req.headers.get("origin") !== deletionConfig.origin)) {
      return json({ error: "not found" }, 404, deletionHeaders);
    }

    if (billingPath && (!creem || req.headers.get("origin") !== creem.origin)) {
      return json({ error: "not found" }, 404, billingHeaders);
    }

    if (exportPath && (!accountExport || req.headers.get("origin") !== accountOrigin)) {
      return json({ error: "not found" }, 404, exportHeaders);
    }

    if (path === "/api/account/export/download" && req.method === "POST") {
      if (req.headers.get("content-type")?.split(";")[0] !==
          "application/x-www-form-urlencoded") return json({ error: "not found" }, 404, exportHeaders);
      const body = await readBytes(req, 128);
      if ("error" in body) return body.error;
      // Put the bearer grant in the form body, never a URL/access-log query.
      const ticket = new URLSearchParams(new TextDecoder().decode(body.bytes)).get("ticket") ?? "";
      const grant = accountExports.get(ticket);
      accountExports.delete(ticket);
      if (!grant || grant.expires <= Date.now() ||
          store.isAccountFenced(grant.userId)) return json({ error: "not found" }, 404, exportHeaders);
      if (activeExports.has(grant.userId) || activeExports.size >= 2) {
        return json({ error: "export busy; please retry" }, 409, exportHeaders);
      }
      activeExports.add(grant.userId);
      try {
        return new Response(streamNotebookExport(store, grant.userId, () => activeExports.delete(grant.userId)), {
          headers: {
            ...exportHeaders, "content-type": "application/x-tar",
            "content-disposition": 'attachment; filename="weft-notebooks.tar"',
            "x-content-type-options": "nosniff",
          },
        });
      } catch {
        activeExports.delete(grant.userId);
        return json({ error: "export unavailable; please retry" }, 503, exportHeaders);
      }
    }

    const auth = await authenticate(req, store, credentials);
    if (!auth) return json({ error: "unauthorized" }, 401);
    const user = auth.userId;
    if (prepared && !deleteAccount) {
      witnessedRequestUsers.set(req, user);
    }
    if (!deleteAccount && !billingPath && path !== "/api/account/export" && store.isAccountFenced(user)) {
      return json({ error: "account-closed" }, 410, deletionHeaders);
    }

    // per-user rate limit on every authenticated /api route (free service —
    // stop sustained hammering; defaults never touch real client behavior).
    counters.requests++;
    const retryMs = rateLimited(`u:${user}`, RATE_RPS, RATE_BURST);
    if (retryMs !== null) return rateError(retryMs);

    const origin = req.headers.get("origin");
    const owner = auth.via === "selfhost"
      ? accountOrigin ? origin === accountOrigin : origin === url.origin || origin === `https://${url.host}`
      : auth.via === "clerk" && auth.clerkOwner && accountOrigin && providerIssuer &&
        origin === accountOrigin && auth.clerkAuthorizedParty === accountOrigin && auth.clerkIssuer === providerIssuer;
    const canEnroll = (auth.via === "selfhost" || auth.via === "clerk" && auth.clerkOwner) && (!accountOrigin || owner);
    const pending = store.upgrades?.pending(user);
    const locked = () => json({ error: "Finish upgrading this library" }, 409, deletionHeaders);
    if (upgrade) {
      const headers = { "cache-control": "private, no-store", "access-control-allow-origin": accountOrigin! };
      if (!owner || auth.via !== "clerk" || !isRecentClerkSession(auth))
        return json({ error: "recent-sign-in-required" }, 403, headers);
      if (!pending) return locked();
      return json(store.upgrades!.transfer(user), 200, headers);
    }
    if (pending && (issueKey || issueDevice || path.startsWith("/api/encrypted/") &&
        (auth.via !== "clerk" || !auth.clerkOwner || auth.clerkIssuer !== providerIssuer ||
         auth.clerkAuthorizedParty !== accountOrigin || req.method === "PUT" || path === "/api/encrypted/commit")))
      return locked();
    if (access) {
      const headers = { "cache-control": "private, no-store" };
      if (!canEnroll) return json({ error: "Sign in on your own account" }, 403, headers);
      const input = await readJson(req, 6 << 20);
      if ("error" in input) return input.error;
      if ((await authenticate(req, store, credentials))?.userId !== user) return json({ error: "unauthorized" }, 401);
      if (store.isAccountFenced(user)) return accountClosed();
      const usage = { bytes: store.usageTotal(user), limit: quotaFor(user) };
      if (input.value === null) return json({ ...store.encrypted.access(user), usage,
        ...store.upgrades?.pending(user) && { upgrade: true } }, 200, headers);
      if (pending) return locked();
      if (!store.hasDatabaseHeadroom(JSON.stringify(input.value).length)) return physicalCapacityPause();
      const result = respondToAdmission(() => store.encrypted.enroll(user, input.value));
      return result instanceof Response ? json({ error: "Could not update access" }, result.status, headers) : json({ ...result, usage }, 200, headers);
    }
    if (path.startsWith("/api/encrypted/")) {
      const revisions = store.encrypted;
      const device = auth.via === "device" ? store.deviceId(req.headers.get("x-device-token")!) : undefined;
      const match = /^\/api\/encrypted\/([a-f0-9]{32})(?:\/([a-f0-9]{64}|cover|status))?$/.exec(path);
      const probe = path === "/api/encrypted/changes" && req.method === "POST";
      const commit = path === "/api/encrypted/commit" && req.method === "POST";
      const rotate = path === "/api/encrypted/rotate" && req.method === "POST";
      if (!match && !probe && !commit && !rotate) return json({ error: "not found" }, 404);
      if (rotate && !owner) return json({ error: "Sign in to change keys" }, 403);
      const library = match?.[1]!, id = match?.[2];
      const directory = req.headers.get("x-weft-directory");
      const headers = { ...CORS, "cache-control": "private, no-store",
        ...(!id && syncWindow.tracks(user) && {
          "x-weft-window": "1", "access-control-expose-headers": "x-weft-window, retry-after",
        }) };
      // Store-level conflicts must be readable by cross-origin clients, too.
      const failure = (response: Response) => {
        for (const [key, value] of Object.entries(headers)) response.headers.set(key, value);
        return response;
      };
      const expired = () => (auth.via === "apikey" && store.userForApiKey(apiKeyOf(req)!) !== user) ||
        (auth.via === "device" && store.userForDeviceToken(req.headers.get("x-device-token")!) !== user);
      if (id === "status") {
        if (req.method === "GET") {
          if (auth.via !== "selfhost" && !(auth.via === "clerk" && auth.clerkOwner))
            return json({ error: "Sign in to see tablets" }, 403, headers);
          const now = performance.now();
          return json(store.listDeviceTokens(user).flatMap<{ device: string; ageMs?: number; sealed?: string }>(({ id }) => {
            const report = tabletReports.get(id);
            if (!report) return [{ device: id }];
            return report.user === user && report.library === library
              ? [{ device: id, ageMs: Math.floor(now - report.at), sealed: report.sealed }] : [];
          }), 200, headers);
        }
        if (req.method !== "PUT") return json({ error: "method not allowed" }, 405, headers);
        if (!device) return json({ error: "Tablet required" }, 403, headers);
        const body = await readBytes(req, 66);
        if ("error" in body) return body.error;
        if (store.isAccountFenced(user)) return accountClosed();
        if (expired()) return json({ error: "unauthorized" }, 401, headers);
        const { bytes } = body;
        if (!validEnvelope(bytes) || bytes.length !== (bytes[0] === 1 ? 50 : 66))
          return json({ error: "Invalid tablet report" }, 400, headers);
        if (!revisions.head(user, library)) return json({ error: "Unknown library" }, 404, headers);
        tabletReports.delete(device);
        if (tabletReports.size >= 16384) tabletReports.delete(tabletReports.keys().next().value!);
        tabletReports.set(device, { user, library, at: performance.now(), sealed: Buffer.from(bytes).toString("hex") });
        return new Response(null, { status: 204, headers });
      }
      if (id === "cover") {
        if (req.method === "GET") {
          const cover = revisions.cover(user, library, req.headers.get("if-none-match"));
          if (cover instanceof Response) return failure(cover);
          if (!cover) return json({ error: "not found" }, 404, headers);
          return new Response(cover.bytes && Buffer.from(cover.bytes), { status: cover.bytes ? 200 : 204, headers: {
            ...headers, "content-type": "application/octet-stream", etag: `"${cover.id}"`, "x-base-revision": cover.tip,
            "access-control-expose-headers": "etag, x-base-revision, retry-after",
          } });
        }
        if (req.method !== "PUT") return json({ error: "method not allowed" }, 405, headers);
        if (!device) return json({ error: "Tablet required" }, 403, headers);
        const tip = req.headers.get("x-base-revision");
        if (!tip || !directory) return json({ error: "Missing notebook or directory revision" }, 409, headers);
        const body = await readBytes(req, (4 << 20) + 57);
        if ("error" in body) return body.error;
        if (store.isAccountFenced(user)) return accountClosed();
        if (expired()) return json({ error: "unauthorized" }, 401);
        const { bytes } = body;
        if (!validEnvelope(bytes) || bytes.length > (4 << 20) + (bytes[0] === 1 ? 41 : 57))
          return json({ error: "Invalid encrypted cover" }, 400, headers);
        const hash = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
        const refusal = revisions.putCover(user, library, directory, { tip, id: hash, bytes }, (own, total) => {
          const limit = quotaFor(user);
          // Keep the next maximum-sized packet free even on a self-host.
          // Never request notebook offload in response to optional traffic.
          if (own > 64 << 20 || total > 512 << 20 || limit && own + store.usageTotal(user) > limit ||
              CAPACITY_BYTES && (total > CAPACITY_BYTES * 0.05 || newAccountWatermark(store.totalUsageBytes() + total)) ||
              !store.hasDatabaseHeadroom(bytes.length * 2, MAX_PACKET))
            return json({ error: "Cover cache full" }, 507, headers);
          return null;
        }, req.headers.get("if-none-match") === "*");
        return refusal ? failure(refusal) : new Response(null, { status: 204, headers });
      }
      // A tablet can outlive a pending checkout or a missed renewal webhook.
      // Keep Free limits and defer offload until the payment is confirmed.
      const windowRequest = match && !id && req.method === "POST" && url.searchParams.has("window");
      if (creem && (windowRequest || commit || rotate || req.method === "PUT") &&
          creem.plan(user) === "unknown" && !store.creem.restoring() &&
          rateLimited(`plan:${user}`, 1 / 60, 1) === null) {
        await creem.refresh(user).catch(() => {});
      }
      if (!id && (req.method === "GET" || req.method === "POST")) {
        if (url.searchParams.has("after")) return json({ error: "Update the sync client" }, 409, headers);
        const body = req.method === "POST" ? await readJson(req, rotate || (commit && device && directory) ? MAX_PACKET : FRONTIER_BYTES) : { value: [] };
        if ("error" in body) return body.error;
        const have = body.value;
        if (windowRequest && device && creem && syncWindow.confirmingOffload(user, device, library, have) &&
            store.creem.checkoutFor(user)?.remote_id &&
            creem.plan(user) === "free") {
          const retry = rateLimited(`confirm-plan:${user}`, 1, 8);
          if (retry !== null) return rateError(retry);
          try { await creem.refresh(user); }
          catch { return json({ error: "Could not confirm plan" }, 409, headers); }
        }
        if (store.isAccountFenced(user)) return accountClosed();
        if (req.method === "POST" && expired()) return json({ error: "unauthorized" }, 401);
        if (windowRequest) {
          if (pending && Object.keys(have ?? {}).some(k => k !== "head" && k !== "scopes")) return locked();
          const result = respondToAdmission(() => syncWindow.handle(user, device, library, have, quotaFor(user),
            (n, scope) => storageGuard(user, scope, n, { useReserve: true })));
          return result instanceof Response ? failure(result) : json(result, 200, headers);
        }
        if (commit || rotate) {
          const batch = have as { access?: unknown; rows?: unknown } | null;
          const enrollment = batch?.access;
          if (enrollment !== undefined && !canEnroll)
            return json({ error: "Sign in to set up your library" }, 403, headers);
          if ((rotate || enrollment !== undefined) && (await authenticate(req, store, credentials))?.userId !== user)
            return json({ error: "unauthorized" }, 401);
          if (store.isAccountFenced(user)) return accountClosed();
          const accessBytes = enrollment === undefined ? 0 : JSON.stringify(enrollment).length;
          if (pending && (!rotate || !store.upgrades?.pending(user))) return locked();
          const result = respondToAdmission(() => revisions.commit(user, enrollment === undefined ? have : batch?.rows,
            (n, scope, smallEdits = false) => storageGuard(user, scope, n, { accessBytes, useReserve: smallEdits }),
            rotate, device, enrollment, directory, pending ? store.upgrades!.commit(user, enrollment) : undefined));
          return result instanceof Response ? failure(result) : json(result, 200, headers);
        }
        if (probe) {
          if (!Array.isArray(have) || !have.length || have.length > 512 ||
              have.some(row => !Array.isArray(row) || row.length !== 2 || typeof row[0] !== "string" ||
                !/^[a-f0-9]{32}$/.test(row[0]) || !validTips(row[1])) ||
              new Set(have.map(row => row[0])).size !== have.length) {
            return json({ error: "Invalid notebook list" }, 400, headers);
          }
          return json(have.filter(([scope, tips]) => !revisions.blocked(user, scope, device) && revisions.since(user, scope, tips, 0, "probe") === null)
            .map(([scope]) => scope), 200, headers);
        }
        if (revisions.blocked(user, library, device)) return failure(revisions.unavailable());
        const covers = device && url.searchParams.has("missing-covers");
        if (req.method === "POST" && (covers || url.searchParams.has("sizes"))) {
          if (!Array.isArray(have) || have.length > (covers ? 48 : 8192) || have.some((scope, i) =>
            typeof scope !== "string" || !/^[a-f0-9]{32}$/.test(scope) || i > 0 && scope <= have[i - 1]))
            return json({ error: "Invalid notebook list" }, 400, headers);
          return json(covers ? revisions.missingCovers(user, have) : revisions.syncedSizes(user, have), 200, headers);
        }
        if (!validTips(have)) {
          return json({ error: "Invalid revision list" }, 400, headers);
        }
        if (url.searchParams.has("verify")) {
          // A browser about to free local space needs the encrypted packets
          // themselves to be readable, including earlier revisions of a PDF.
          if (!have.length || have.length > 128 || new Set(have).size !== have.length)
            return json({ error: "Invalid receipt list" }, 400, headers);
          let read = 0;
          for (const id of have) {
            const row = revisions.read(user, library, id);
            if (!row) return json({ verified: false }, 200, headers);
            if ((read += row.bytes.length) >= 16 << 20) {
              read = 0;
              await Bun.sleep(0);
              if (store.isAccountFenced(user) || expired()) return accountClosed();
            }
          }
          if (revisions.blocked(user, library, device)) return failure(revisions.unavailable());
          return json({ verified: true }, 200, headers);
        }
        const rows = revisions.since(user, library, have, Number(url.searchParams.get("inline")),
          url.searchParams.get("packed") === "1" ? "packed" : url.searchParams.get("batch") === "1" ? "batch" : undefined);
        if (Buffer.isBuffer(rows)) return new Response(rows, { headers: { ...headers, "content-type": "application/octet-stream" } });
        return rows ? json(rows, 200, headers) : json({ error: "Unknown or duplicate branch tip" }, 409, headers);
      }
      if (req.method === "GET" && id) {
        if (revisions.blocked(user, library, device)) return failure(revisions.unavailable());
        const row = revisions.read(user, library, id);
        return row ? new Response(Buffer.from(row.bytes), { headers: { ...headers, "content-type": "application/octet-stream" } })
          : json({ error: "not found" }, 404, headers);
      }
      if (req.method !== "PUT" || !id) return json({ error: "method not allowed" }, 405);
      const staging = url.searchParams.has("stage");
      const branch = staging ? library : url.searchParams.get("branch");
      const parent = req.headers.get("x-base-revision");
      if (!branch || !/^[a-f0-9]{32}$/.test(branch) || !parent ||
          (parent !== "new" && !/^[a-f0-9]{64}$/.test(parent))) {
        return json({ error: "Invalid branch or parent" }, 400);
      }
      const body = await readBytes(req, MAX_PACKET);
      if ("error" in body) return body.error;
      if (store.isAccountFenced(user)) return accountClosed();
      const { bytes } = body;
      if (!validEnvelope(bytes) || new Bun.CryptoHasher("sha256").update(bytes).digest("hex") !== id) {
        return json({ error: "Invalid encrypted revision" }, 400);
      }
      if (expired()) {
        return json({ error: "unauthorized" }, 401);
      }
      const result = staging
        ? revisions.stage(user, library, id, bytes, n => storageGuard(user, library, n), device, directory)
        : revisions.append(user, { library, branch, parent, id, bytes }, n => storageGuard(user, library, n), device, directory);
      if (result instanceof Response) return failure(result);
      return result ? json(result, 200, headers) : json({ error: "Branch changed" }, 409, headers);
    }

    if (deleteAccount) {
      if (!deletionConfig || !deletion || auth.via !== "clerk" ||
          auth.clerkIssuer !== deletionConfig.issuer || auth.clerkAuthorizedParty !== deletionConfig.origin) {
        return json({ error: "not found" }, 404, deletionHeaders);
      }
      const body = await readJson(req, 128);
      if ("error" in body) return body.error;
      const confirmation = (body.value as { confirm?: unknown } | null)?.confirm;
      if (confirmation !== "DELETE") return json({ error: "confirmation-required" }, 400, deletionHeaders);
      if (!isRecentClerkSession(auth)) return json({ error: "recent-sign-in-required" }, 403, deletionHeaders);
      if (!deletion.ready) return json({ error: "account-deletion-unavailable" }, 503, deletionHeaders);
      req.signal.throwIfAborted();
      if (store.creem.pending(user)) return json({ error: "resolve-billing-before-deletion" }, 409, deletionHeaders);
      if (!store.isAccountFenced(user)) {
        if (prepared) {
          store.holdAccountDeletion(user);
          closeAccountAccess(user);
        }
        try { await deletion.stage(user); }
        catch (error) {
          if (prepared) {
            if (error instanceof WitnessAppendRejected) store.releaseAccountDeletion(user);
          } else {
            // Preserve the synchronous legacy ledger's fail-closed behavior.
            console.error("weft-cloud: halted after an uncertain account deletion; restart with the trusted ledger");
            try { stop(); } finally { store.close(); }
          }
          return json({ error: "account-deletion-unavailable" }, 503, deletionHeaders);
        }
        if (!prepared) closeAccountAccess(user);
      }
      const job = store.manualDeletion(user, deletionConfig.providerTag);
      if (!job) return json({ error: "account-deletion-unavailable" }, 503, deletionHeaders);
      if (!job.completed) return json({ status: "pending" }, 202, deletionHeaders);
      return new Response(null, { status: 204, headers: { ...CORS, ...deletionHeaders } });
    }

    if (billingPath && creem) {
      if (auth.via !== "clerk" || !owner) return json({ error: "not found" }, 404, billingHeaders);
      if (store.isAccountFenced(user)) return accountClosed();
      // Explicit administrative limits also apply on Plus. Don't sell a
      // larger allowance when the effective limit would stay the same.
      const larger = () => {
        if (pending) return false;
        const limit = store.userQuotaOverride(user) ?? creem.plusLimit;
        return !limit || limit > quotaFor(user);
      };
      try {
        if (billingPath === "checkout") {
          const body = await readJson(req, 1024);
          if ("error" in body) return body.error;
          const period = (body.value as { period?: unknown } | null)?.period;
          if (period !== "month" && period !== "annual") return json({ error: "invalid period" }, 400, billingHeaders);
          if (store.isAccountFenced(user)) return accountClosed();
          if (newAccountWatermark() || !store.hasDatabaseHeadroom()) return json({ error: "capacity" }, 503, billingHeaders);
          if (!larger()) return json({ error: "plan-unavailable" }, 409, billingHeaders);
          // Optional billing hint only. Ownership always follows the authenticated account.
          const email = (body.value as { email?: unknown }).email;
          const prefill = typeof email === "string" && email.length <= 254 && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) ? email : undefined;
          const checkout = await creem.checkout(user, period, prefill);
          return json(checkout, checkout.url ? 200 : 409, billingHeaders);
        }
        const state = billingPath === "portal" ? await creem.portal(user) : await creem.refresh(user);
        if (store.isAccountFenced(user)) return accountClosed();
        // Status can settle a checkout after Settings loaded its account record.
        if ("plan" in state) return json({ ...state, ...state.plan === "free" && !larger() && { checkout: false },
          plusLimit: store.userQuotaOverride(user) ?? creem.plusLimit,
          usage: { bytes: store.usageTotal(user), limit: quotaFor(user) } }, 200, billingHeaders);
        return json(state, "url" in state ? 200 : 409, billingHeaders);
      } catch {
        // A failed plan lookup does not unlink an existing billing customer.
        const manage = billingPath === "status" && !store.isAccountFenced(user) && store.creem.forUser(user).length > 0;
        return json({ plan: "unknown", checkout: false, manage }, 503, billingHeaders);
      }
    }

    if (path === "/api/account/export" && req.method === "POST") {
      if (auth.via !== "clerk" || auth.clerkAuthorizedParty !== accountOrigin ||
          auth.clerkIssuer !== providerIssuer) return json({ error: "not found" }, 404, exportHeaders);
      if (store.isAccountFenced(user)) return json({ error: "account-closed" }, 410, exportHeaders);
      if (activeExports.has(user) || activeExports.size >= 2) {
        return json({ error: "export busy; please retry" }, 409, exportHeaders);
      }
      for (const [ticket, grant] of accountExports) {
        if (grant.userId === user || grant.expires <= Date.now()) accountExports.delete(ticket);
      }
      const now = Date.now();
      const ticket = crypto.randomUUID();
      accountExports.set(ticket, { userId: user, expires: now + 30_000 });
      return json({ ticket }, 200, exportHeaders);
    }

    const adminHeaders = { "cache-control": "private, no-store" };
    if ((stats || quota) && (!ADMIN_USERS.has(user) || !owner)) {
      return json({ error: "not found" }, 404, adminHeaders);
    }
    if (quota) {
      const input = await readJson(req, 4096);
      if ("error" in input) {
        input.error.headers.set("cache-control", adminHeaders["cache-control"]);
        return input.error;
      }
      const { userId: target, class: cls, bytes } = (input.value ?? {}) as { userId?: unknown; class?: unknown; bytes?: number | null };
      if (typeof target !== "string" || !target.trim() || cls !== "created" ||
          (bytes !== null && (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0))) {
        return json({ error: "Invalid userId, class or byte limit" }, 400, adminHeaders);
      }
      if ((await authenticate(req, store, credentials))?.userId !== user)
        return json({ error: "unauthorized" }, 401, adminHeaders);
      if (store.isAccountFenced(user) || store.isAccountFenced(target)) return accountClosed();
      store.setUserQuota(target, bytes);
      return json({
        userId: target,
        class: cls,
        limit: quotaFor(target),
        overridden: store.userQuotaOverride(target) !== null,
      }, 200, adminHeaders);
    }
    if (stats) {
      const total = store.totalUsageBytes();
      const users = store.usageAllUsers();
      return json({
        uptimeSec: Math.round((Date.now() - bootedAt) / 1000),
        totalBytes: total,
        userCount: users.length,
        capacity:
          CAPACITY_BYTES > 0
            ? {
                bytes: CAPACITY_BYTES,
                usedFraction: total / CAPACITY_BYTES,
                newUserStopFraction: 0.8,
                writeStopFraction: 0.85,
              }
            : null,
        topUsers: users.slice(0, 20),
        counters,
      }, 200, adminHeaders);
    }

    // Device and API credentials only authenticate on /api/encrypted/*.
    const privateHeaders = { "cache-control": "no-store" };
    if (issueDevice || issueKey) {
      const input = req.body ? await readJson(req, 4096) : { value: {} };
      if ("error" in input) return input.error;
      const label = (input.value as { label?: unknown } | null)?.label;
      const before = (input.value as { before?: unknown } | null)?.before;
      if (label !== undefined && typeof label !== "string") return json({ error: "Invalid label" }, 400);
      if (store.isAccountFenced(user)) return accountClosed();
      if (issueDevice) {
        // A pending notebook return belongs to the installed grant. Reuse
        // it while active, without receiving or returning its secret.
        if (before !== undefined) {
          if (typeof before !== "string" || !/^[0-9a-f]{64}$/.test(before)) return json({ error: "Invalid device" }, 400);
          if (store.hasDeviceGrant(user, before)) return json({ reuse: true }, 200, privateHeaders);
        }
        if (CAPACITY_BYTES > 0 && store.usageTotal(user) === 0 && !store.hasPairedDevice(user)) {
          const gate = atCapacity(user);
          if (gate) return gate;
        }
        return json({ token: store.mintDeviceToken(user, label ?? "tablet") }, 200, privateHeaders);
      }
      if (before !== undefined) {
        if (!canEnroll) return json({ error: "Sign in on your own account" }, 403, privateHeaders);
        if (before !== (store.encrypted.access(user).tag ?? null))
          return json({ error: "Library access changed" }, 409, privateHeaders);
      }
      return json(store.mintApiKey(user, label ?? "api key"), 200, privateHeaders);
    }
    if (path === "/api/keys") {
      return json({ keys: store.listApiKeys(user), encryptedSync: true, encryptedOnly: true }, 200, privateHeaders);
    }
    if (path === "/api/devices") {
      store.pruneStaleDeviceTokens();
      return json({ devices: store.listDeviceTokens(user) }, 200, privateHeaders);
    }
    if (revoke) {
      const ok = revoke[1] === "keys" ? store.revokeApiKey(user, revoke[2]!) : store.revokeDeviceToken(user, revoke[2]!);
      if (ok && revoke[1] === "devices") tabletReports.delete(revoke[2]!);
      return json({ ok }, ok ? 200 : 404, privateHeaders);
    }
    return json({ error: "not found" }, 404);
  };
  const server = Bun.serve({
    port: opts.port ?? 8080,
    hostname: opts.testLocal ? "127.0.0.1" : process.env.HOST || "0.0.0.0",
    idleTimeout: 120,
    async fetch(req, srv) {
      const result = await handleRequest(req, srv);
      const owner = witnessedRequestUsers.get(req);
      if (owner && store.isAccountFenced(owner)) {
        void result?.body?.cancel().catch(() => {});
        return accountClosed();
      }
      return result;
    },
    error(err) {
      if (isStorageCapacityError(err)) {
        console.error("weft-cloud: storage exhausted:", err.code);
        return physicalCapacityPause();
      }
      console.error("weft-cloud: route error:", err);
      return new Response(JSON.stringify({ error: "internal error" }), {
        status: 500,
        headers: { "content-type": "application/json" },
      });
    },
  });

  const port = server.port;
  if (port === undefined) throw new Error("Cloud relay requires a TCP listener");
  console.log(`weft-cloud listening on :${port}`);
  if (password) {
    console.log(
      "weft-cloud: self-host mode (shared-password login via WEFT_PASSWORD)",
    );
  }
  const cleanup = setInterval(() => store.encrypted.expireUploads(), 60_000).unref();
  const stop = () => {
    if (stopping) return;
    stopping = true;
    clearInterval(cleanup);
    deletion?.stop();
    if (backupTimer) clearInterval(backupTimer);
    server.stop(true);
  };
  if (deletionConfig) deletion = startAccountDeletion(store, deletionConfig, opts.testAccountDeletionRetryMs, prepared && {
    witness: prepared.witness, generation: prepared.snapshot.rows.length,
  });
  return { port, store, stop, fetch: (request) => server.fetch(request) };
}

if (import.meta.main) {
  const staticDir = argOf("static-dir") ?? process.env.CLOUD_STATIC_DIR;
  await startCloudWithDeletionWitness({
    port: Number(argOf("port") ?? process.env.PORT ?? 8080),
    db: argOf("db") ?? process.env.CLOUD_DB ?? "weft.db",
    ...(staticDir ? { staticDir } : {}),
  });
  process.on("uncaughtException", (err) => console.error("weft-cloud: uncaught exception:", err));
  process.on("unhandledRejection", (err) => console.error("weft-cloud: unhandled rejection:", err));
}

/**
 * Weft cloud: hosted store speaking the same device-protocol API as rmsyncd,
 * so the web app is transport-agnostic (point HttpTransport at this origin).
 * Run: CLERK_SECRET_KEY=... bun src/server.ts [--port 8080] [--db path.db]
 * Dev: CLOUD_DEV_USER=1 accepts `Bearer dev:<user>`.
 */

import {
  BelowFloorError,
  CheckpointUnavailableError,
  UnsupportedEraseFold,
  SharedTabletBaseUnavailable,
  SharedTabletInkConflict,
  CloudStore,
  NativeBranchConflict,
  snapshotRefusalReason,
  saveReceiptBytes,
  SnapshotUnavailable,
  type NativeBranchProof,
  validAssetFilename,
  isRetentionQuotaError,
  type AssetLineageRequest,
  type SnapshotPublication,
  type StorageClass,
  type StoredFailureReport,
} from "./store";
import {
  authenticate,
  isRecentClerkSession,
  selfHostEnabled,
  jwtSigningSecret,
  signSelfHostToken,
} from "./auth";
import { decodeSnapshotBatch, encodeSnapshot, InkIdentityConflict, SceneEraseAuthorConflict, SNAPSHOT_BATCH_CONTENT_TYPE, SnapshotImageConflict } from "@weft/sync-engine";
import { accountExportHasMissingImages, streamNotebookExport } from "./account-export";
import { SourceProofBusy } from "./source-pressure";
import { HOSTED_STORAGE_RESERVE, isStorageCapacityError, StorageHeadroomError } from "./storage-headroom";
import { HostedSyncWindow, isRetentionReceipt } from "./sync-window";
import { accountDeletionConfig, startAccountDeletion } from "./account-deletion";
import { deletionWitnessConfig, WitnessAppendRejected, type DeletionWitness } from "./deletion-witness";
import { requireWitnessEnrollment, type WitnessSnapshot } from "./offline-restore-ledger";
import { createBillingPreview, type BillingProvider } from "./billing-preview";
import { parseDuplicateRecovery, parseRecoveryImport, type RecoveryImport } from "./recovery-import";
import { hash, ImportError, inspectImportPdf, preparePdfRevision, revisionKey, validateImportParent, validateNative, type DocumentImport } from "./document-import";
import { MAX_PDF_BYTES } from "./pdf-pages";
import { builtinTemplate, builtinTemplateList } from "./builtin-templates";
import { MAX_TEXT_UNITS, PageTextError } from "./page-text";
import { RmDocument } from "@weft/rm-format";
import { createReadStream, openSync, readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { createBrotliCompress, createGzip, constants as zlib } from "node:zlib";
import Negotiator from "negotiator";
import type { ServerWebSocket } from "bun";

/** Per-connection WebSocket state: user plus whichever long-lived credential
 *  (if any) authenticated the socket, so a revoke can find and close it and
 *  its last_used stays fresh. Browser (session/ticket) sockets carry neither. */
type WSData = {
  userId: string;
  deviceToken: string | null;
  apiKey: string | null;
};

/**
 * Whitelist and clamp a client-supplied failure report: coerce/bound every
 * field so a hostile client can't store note content or unbounded blobs.
 * Returns null on non-object input.
 */
function sanitizeFailureReport(input: unknown): StoredFailureReport | null {
  if (typeof input !== "object" || input === null) return null;
  const o = input as Record<string, unknown>;
  const str = (v: unknown, max: number, dflt = "") =>
    (typeof v === "string" ? v : dflt).slice(0, max);
  const kinds = ["engine", "codec", "reconcile", "guardrail"];
  const kind =
    typeof o.kind === "string" && kinds.includes(o.kind) ? o.kind : "engine";
  const source = o.source === "daemon" ? "daemon" : "web";
  let context: string | null = null;
  if (o.context && typeof o.context === "object") {
    // keep only primitive values; bound the serialized size
    const flat: Record<string, string | number | boolean> = {};
    for (const [k, v] of Object.entries(o.context as Record<string, unknown>)) {
      if (typeof v === "string") flat[k.slice(0, 40)] = v.slice(0, 200);
      else if (typeof v === "number" || typeof v === "boolean")
        flat[k.slice(0, 40)] = v;
    }
    context = JSON.stringify(flat).slice(0, 2000);
  }
  return {
    id: str(o.id, 100) || crypto.randomUUID(),
    kind,
    tag: str(o.tag, 100, "Unknown"),
    message: str(o.message, 500),
    appVersion: str(o.appVersion, 50, "unknown"),
    source,
    docHash: o.docHash ? str(o.docHash, 128) : null,
    pageHash: o.pageHash ? str(o.pageHash, 128) : null,
    context,
    occurredAt:
      typeof o.occurredAt === "number" && isFinite(o.occurredAt)
        ? o.occurredAt
        : Date.now(),
  };
}

const args = process.argv.slice(2);
const argOf = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

/** RFC 7232 quoted-string ETag from a bare content hash. Quoted on both emit
 *  and compare so a proxy/CDN normalizing the header can't break If-None-Match. */
const quoteEtag = (hash: string) => `"${hash}"`;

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
  /** Backing store, exposed so tests can drive compaction/retention against
   *  the same store the routes read. */
  store: CloudStore;
  stop(): void;
}

// Page routes capture the document and page in their first two groups.
function pageParams(match: RegExpExecArray) {
  const [, doc, page] = match;
  if (!doc || !page) throw new Error("Page route is missing a document or page capture");
  return { doc, page };
}

/**
 * Parse a single `Range: bytes=a-b` request (the only form pdf.js sends) into
 * an inclusive [start, end] clamped to `total`. Returns null when absent or
 * unsatisfiable (caller answers 416). Supports open (`a-`) and suffix (`-N`).
 */
function parseByteRange(
  header: string | null,
  total: number,
): [number, number] | null {
  if (!header) return null;
  const spec = header.startsWith("bytes=") ? header.slice(6) : null;
  if (!spec || spec.includes(",")) return null;
  const dash = spec.indexOf("-");
  if (dash < 0) return null;
  const startStr = spec.slice(0, dash).trim();
  const endStr = spec.slice(dash + 1).trim();
  if (total <= 0) return null;
  if (startStr === "") {
    // suffix: last N bytes
    const n = Number(endStr);
    if (!Number.isInteger(n) || n <= 0) return null;
    return [Math.max(0, total - n), total - 1];
  }
  const start = Number(startStr);
  if (!Number.isInteger(start) || start < 0 || start >= total) return null;
  const end = endStr === "" ? total - 1 : Math.min(Number(endStr), total - 1);
  if (!Number.isInteger(end) || end < start) return null;
  return [start, end];
}

function acceptedEncodings(req: Request, available?: string[], preferred?: string[]): string[] {
  const negotiator = new Negotiator({
    headers: { "accept-encoding": (req.headers.get("accept-encoding") ?? "").toLowerCase() },
  });
  // The installed Negotiator supports preferred; its type declarations omit it.
  // @ts-expect-error Negotiator's second encodings argument is missing in @types/negotiator.
  return negotiator.encodings(available, { preferred });
}

// These are the client-rendered routes and the paths for the two server-built
// shells. Keep request classification in sync with the Vercel routing rules.
const clientPage = /^\/(?:install|join|library|login|settings(?:\/keys)?)\/?$/;
const notebookPage = /^\/app\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+\/?$/;
const prerenderedPage = /^\/(?:docs(?:\/[a-zA-Z0-9_-]+)*|privacy|terms)\/?$/;
const acceptsHtml = /^(?:[^,]*,)*\s*text\/html\s*(?=[;,]|$)(?![^,]*;\s*q\s*=\s*0(?:\.0*)?\s*(?:[;,]|$))[^,]*(?:,.*)?$/i;

async function serveStatic(dir: string, pathname: string, req: Request): Promise<Response> {
  const rel = pathname === "/" ? "/index.html" : pathname;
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

    if (notebookPage.test(rel)) {
      const shell = dir + "/app/shell/shell.html";
      // A self-hosted relay may still be serving a previous web build.
      path = await Bun.file(shell).exists() ? shell : dir + "/index.html";
    } else if (clientPage.test(rel)) {
      path = dir + "/index.html";
    } else if (prerenderedPage.test(rel)) {
      path = dir + rel.replace(/\/$/, "") + ".html";
    } else {
      return new Response(null, { status: 404, headers });
    }
    file = Bun.file(path);
    if (!(await file.exists())) return new Response(null, { status: 404, headers });
  }

  // SvelteKit fingerprints these assets. The shell and runtime environment
  // keep their existing cache policy so each deployment selects its own files.
  headers["content-type"] = file.type;
  const assetHeaders = rel.startsWith("/_app/immutable/")
    ? { ...headers, "cache-control": "public, max-age=31536000, immutable" }
    : headers;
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
  port?: number; db?: string; staticDir?: string; guardedSaveEpoch?: string;
  /** Constructor-only public key for a signed synthetic Clerk session. */
  testClerkJwtKey?: string;
  testAccountDeletionRetryMs?: number;
  testBillingProvider?: BillingProvider;
  experimentalNativeBranch?: boolean;
  pairedSync?: true | { account: string; device: string };
  nativeTextConvergence?: boolean;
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
  const experimentalNativeBranch = opts.experimentalNativeBranch ?? (process.env.WEFT_EXPERIMENTAL_NATIVE_BRANCH === "1");
  const pairedAccount = process.env.WEFT_PAIRED_SYNC_ACCOUNT;
  const pairedDevice = process.env.WEFT_PAIRED_SYNC_DEVICE_SHA256;
  const pairedSync = opts.pairedSync ?? (pairedAccount && pairedDevice && /^[a-f0-9]{64}$/.test(pairedDevice)
    ? { account: pairedAccount, device: pairedDevice }
    : selfHostEnabled() && process.env.WEFT_PAIRED_SYNC === "1");
  const nativeTextConvergence = opts.nativeTextConvergence ?? (process.env.WEFT_EXPERIMENTAL_NATIVE_TEXT_CONVERGENCE === "1");
  // Keep the same live relay authority as specialized placements. A restored
  // database can reuse an old snapshot number, but never this process nonce.
  const snapshotAuthority = opts.guardedSaveEpoch || crypto.randomUUID();
  const guardedSaves = opts.guardedSaveEpoch === undefined
    ? process.env.WEFT_ENABLE_GUARDED_SAVES === "1" : !!opts.guardedSaveEpoch;
  const guardedSavesAccount = process.env.WEFT_GUARDED_SAVES_ACCOUNT;
  // One auth mode only: self-host (WEFT_PASSWORD) or hosted (CLERK_SECRET_KEY),
  // never both, else the self-host branch silently shadows Clerk.
  if (process.env.WEFT_PASSWORD && process.env.CLERK_SECRET_KEY) {
    throw new Error(
      "Set only one of WEFT_PASSWORD (self-host) or CLERK_SECRET_KEY (hosted), not both.",
    );
  }
  const accountOrigin = process.env.WEFT_ACCOUNT_AUTHORIZED_ORIGIN;
  const providerIssuer = process.env.WEFT_ACCOUNT_PROVIDER_ISSUER;
  const accountExport = process.env.WEFT_ACCOUNT_EXPORT === "1" &&
    !!process.env.CLERK_SECRET_KEY && !!providerIssuer && !!accountOrigin && !!opts.db && opts.db !== ":memory:";
  const billingPreview = createBillingPreview(process.env, opts.testBillingProvider);
  const billingHeaders = { "cache-control": "private, no-store" };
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
  const store = new CloudStore(dbPath, { nativeTextConvergence });
  store.guardDeletionLedgerStartup(dbPath, process.env, prepared?.snapshot);
  if (process.env.CLERK_SECRET_KEY || CAPACITY_BYTES > 0 || process.env.WEFT_FREE_SYNC_WINDOW_ACCOUNTS?.trim() ||
      process.env.WEFT_RETENTION_CAPSULE_DIR) {
    store.setStorageHeadroom(HOSTED_STORAGE_RESERVE);
  }
  const syncWindow = new HostedSyncWindow(store, process.env);
  const writes = new Map<string, number>();
  const writingAccount = new WeakMap<Request, string>();
  // Drop pairing tokens unused for 30+ days (also pruned on device-list fetch)
  // so a leaked token can't live forever.
  store.pruneStaleDeviceTokens();

  // Opt-in periodic backups: WEFT_BACKUP_DIR enables a VACUUM-INTO DB snapshot
  // plus blob-tree copy every WEFT_BACKUP_INTERVAL_MIN (60), keeping
  // WEFT_BACKUP_KEEP (24). In-memory DBs are skipped.
  let backupTimer: ReturnType<typeof setInterval> | null = null;
  const backupDir = process.env.WEFT_BACKUP_DIR;
  if (backupDir && (opts.db ?? ":memory:") !== ":memory:") {
    const intervalMin = envInt("WEFT_BACKUP_INTERVAL_MIN", 60);
    const keep = envInt("WEFT_BACKUP_KEEP", 24);
    const run = () => {
      try {
        const published = store.backup(backupDir);
        store.pruneBackups(backupDir, keep, published);
      } catch (e) {
        console.error("weft-cloud: backup failed:", e);
      }
    };
    run(); // one at boot
    backupTimer = setInterval(run, Math.max(1, intervalMin) * 60_000);
    backupTimer.unref?.(); // never keep the process alive just for backups
  }

  // Change-feed retention: the `changes` table only drives daemon cursors, and
  // the revision sweep heals any cursor behind the window, so rows older than
  // WEFT_CHANGES_RETENTION_DAYS (30; 0 = keep-all) drop at boot and daily.
  // Otherwise the table grows forever (one row per edit per page).

  const changesRetentionDays = envInt("WEFT_CHANGES_RETENTION_DAYS", 30);
  let changesPruneTimer: ReturnType<typeof setInterval> | null = null;
  if (changesRetentionDays > 0) {
    const pruneChanges = () => {
      try {
        const n = store.pruneChanges(changesRetentionDays * 24 * 60 * 60_000);
        if (n > 0) console.log(`weft-cloud: pruned ${n} old change rows`);
      } catch (e) {
        console.error("weft-cloud: change prune failed:", e);
      }
    };
    pruneChanges();
    changesPruneTimer = setInterval(pruneChanges, 24 * 60 * 60_000);
    changesPruneTimer.unref?.();
  }
  // Per-user event fanout. Sockets hold their auth identity in `.data` so a
  // revoked credential's live connection can be found and closed.
  const sockets = new Map<string, Set<ServerWebSocket<WSData>>>();
  // Per-connection timers that keep a credential's last_used_at fresh and
  // re-validate it while its WS is open (clients authenticate once at connect).
  // Cleared on close.
  const wsTimers = new Map<object, ReturnType<typeof setInterval>>();
  // Single-use, short-lived WebSocket auth tickets: browsers can't set headers
  // on a WS upgrade, so rather than put the session JWT in ?token= (recoverable
  // from proxy/CDN logs), the browser POSTs /api/ws-ticket for an opaque nonce
  // and connects with ?ticket=. Nonces are consumed on use and expire fast.
  const wsTickets = new Map<string, { userId: string; expires: number }>();
  const WS_TICKET_TTL_MS = 30_000;
  // userId -> device -> last time that device's sync loop fetched exclusions.
  // In-memory: a restart reads as "no heartbeat yet" (web treats as unknown,
  // not offline).
  const syncHeartbeats = new Map<string, Map<string, number>>();

  /** Stable per-device identity for doc manifests: sha256 of the device token
   *  (never stored raw). Null when the header is absent. */
  const deviceKeyOf = (req: Request): string | null => {
    const t = req.headers.get("x-device-token");
    if (!t) return null;
    const h = new Bun.CryptoHasher("sha256");
    h.update(t);
    return h.digest("hex");
  };

  const emit = (userId: string, event: object) => {
    if (prepared && store.isAccountFenced(userId)) return;
    const set = sockets.get(userId);
    if (!set) return;
    const data = JSON.stringify(event);
    for (const ws of set) ws.send(data);
  };

  // Close every live socket of `userId` whose auth identity matches `pred`:
  // drops a revoked device token / API key's stream now, not on the next tick.
  const closeSockets = (userId: string, pred: (d: WSData) => boolean) => {
    const set = sockets.get(userId);
    if (!set) return;
    for (const ws of [...set]) if (pred(ws.data)) ws.close();
  };

  const sourceStreams = new Map<string, Set<ReturnType<typeof createReadStream>>>();
  const closeAccountAccess = (user: string) => {
    closeSockets(user, () => true);
    for (const source of sourceStreams.get(user) ?? []) source.destroy();
    syncHeartbeats.delete(user);
    for (const [ticket, identity] of wsTickets) if (identity.userId === user) wsTickets.delete(ticket);
    for (const [ticket, grant] of accountExports) if (grant.userId === user) accountExports.delete(ticket);
  };

  // The API key on a request, mirroring authenticate(): x-api-key header or a
  // `Bearer chk_...`. Tags an api-key WS so revoke can find it.
  const apiKeyOf = (req: Request): string | null => {
    const headerKey = req.headers.get("x-api-key");
    if (headerKey) return headerKey;
    const authz = req.headers.get("authorization");
    const bearer = authz?.startsWith("Bearer ") ? authz.slice(7) : null;
    return bearer?.startsWith("chk_") ? bearer : null;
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

  const refusedAuthority = () => json({ error: "relay save generation changed", reason: "save-epoch" }, 409);
  const guardedSaveUnavailable = () => json({ error: "guarded saves unavailable" }, 404);
  const isAuthority = (id: string | null): id is string => !!id && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id);

  const nativeSyncProofHeaders = {
    "x-weft-native-sync-proof": "1", "cache-control": "private, no-store",
  };
  const nativeHistoryHeaders = { ...nativeSyncProofHeaders, "x-weft-native-history": "1" };
  const assetLineageHeader = "x-weft-asset-lineage";
  const parseAssetLineage = (req: Request): AssetLineageRequest | null => {
    const predecessor = req.headers.get("x-weft-asset-base");
    const fingerprint = req.headers.get("x-weft-asset-fingerprint");
    const deviceToken = req.headers.get("x-device-token");
    if (!deviceToken || (predecessor !== null && !isAuthority(predecessor)) ||
        (fingerprint !== null && !/^[0-9a-f]{64}$/.test(fingerprint)) ||
        (predecessor !== null && fingerprint !== null)) return null;
    return { predecessor, fingerprint, deviceToken };
  };
  const CORS = {
    "access-control-allow-origin": "*",
    "access-control-allow-headers":
      "authorization, content-type, x-base-revision, x-client-id, x-device-token, x-api-key, range, if-none-match, x-if-snapshot-seq-gt, x-weft-recovery, x-weft-native-sha256, x-snapshot-publication-id, x-snapshot-base-seq, x-op-batch-id, x-weft-save-epoch, x-weft-snapshot-authority, x-weft-publication-id, x-weft-publication-base, x-weft-publication-asset-sha256, x-weft-native-text-convergence, x-weft-inventory-base",
    "access-control-allow-methods": "GET, HEAD, PUT, POST, PATCH, DELETE, OPTIONS",
    // headers pdf.js + client caches read cross-origin (Range, revalidation etags)
    "access-control-expose-headers":
      "x-rm-revision, content-range, accept-ranges, content-length, x-snapshot-seq, x-snapshot-op-seq, x-snapshot-revert, x-snapshot-complete, x-weft-snapshot-authority, x-weft-guarded-save, x-weft-native-text-convergence, x-weft-recoverable-snapshot, x-weft-publication-status, x-weft-snapshot-recovery, x-weft-snapshot-recovery-id, x-op-batch-id, x-snapshot-publication-id, x-weft-inventory-revision, etag",
  };

  // Body caps (DoS guard). Assets keep their own 20MB cap below. Rejected early
  // on Content-Length, then re-checked on the materialized body (the header is
  // advisory: absent or lying on chunked uploads).
  const MAX_RM = 32 * 1024 * 1024;
  const MAX_RECOVERY_JSON = 16 * 1024 * 1024;
  const MAX_JSON = 16 * 1024 * 1024;

  // Per-user storage quotas, one per data class. Enforced as
  // usage + incoming > limit (conservative: an in-place overwrite near the
  // limit may be refused, so keep limits generous vs a single write).
  //  - created (pages/ops/snapshots/overlays/assets/thumbnails/templates): the
  //    user's own irreplaceable output. Default 1 GiB.
  //  - sources (PDF/EPUB): replaceable, the tablet holds the original. Default
  //    3 GiB; over-quota goes tablet-only-coldest-first, not an error (a steady
  //    state for sources).
  // 0 = unlimited (self-host convention). Per-user overrides (PUT
  // /api/admin/quota) take precedence over these defaults.
  const QUOTA_DEFAULTS: Record<StorageClass, number> = {
    created: envInt("WEFT_QUOTA_CREATED_BYTES", 1024 * 1024 * 1024),
    sources: envInt("WEFT_QUOTA_SOURCES_BYTES", 3 * 1024 * 1024 * 1024),
  };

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
  const isAdmin = (uid: string) => ADMIN_USERS.has(uid);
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
  /** Max ops per POST /ops batch: bounds per-request DB work independently of
   *  the byte cap. */
  const MAX_OPS_PER_POST = envInt("WEFT_MAX_OPS_PER_POST", 1000);
  /** Per-user cap on concurrently open WebSockets (tabs + daemon are ~5). */
  const MAX_WS_PER_USER = envInt("WEFT_MAX_WS_PER_USER", 32);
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
  // A small overshoot is possible if two writes race the check (TOCTOU);
  // bounded by the per-route body caps.
  const quotaFor = (uid: string, cls: StorageClass) =>
    store.userQuotaOverride(uid, cls) ?? QUOTA_DEFAULTS[cls];
  const overQuota = (uid: string, cls: StorageClass, incoming: number) => {
    const limit = quotaFor(uid, cls);
    return limit > 0 && store.usageBytes(uid, cls) + incoming > limit;
  };
  /** Class-tagged 507. The daemon reads `class`: sources = stop pushing sources
   *  this tick (tablet-only, not an error); created should never fire in real use. */
  const quotaError = (uid: string, cls: StorageClass, usage = store.usageBytes(uid, cls)) => {
    counters.quota507++;
    return json(
      {
        error: "storage quota exceeded",
        reason: "quota",
        class: cls,
        usage,
        limit: quotaFor(uid, cls),
      },
      507,
    );
  };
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
  const seedSnapshotForRead = (user: string, doc: string, page: string): boolean => {
    if (!store.hasDatabaseHeadroom()) return false;
    try { store.seedSnapshotFromBlob(user, doc, page); }
    catch (error) {
      if (isStorageCapacityError(error)) return false;
      throw error;
    }
    return true;
  };
  const atCapacity = (uid: string, incoming = 0): Response | null => {
    if (!store.hasDatabaseHeadroom(incoming)) return physicalCapacityPause();
    if (CAPACITY_BYTES <= 0) return null;
    const total = store.totalUsageBytes();
    if (total >= CAPACITY_BYTES * 0.85) {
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
    if (newAccountWatermark(total) && store.usageTotal(uid) === 0) return newAccountPause();
    return null;
  };
  /** Guards for every storage-growing write, in order: selective-sync
   *  exclusion (server-side backstop so a stale daemon can't leak an excluded
   *  doc), watermark, then the per-user quota of the write's class (files =
   *  sources, else created). */
  const excludedUpload = (uid: string, doc?: string): Response | null =>
    doc && store.isDocExcluded(uid, doc)
      ? json({ error: "this document is excluded from sync", reason: "excluded" }, 403)
      : null;
  const uploadGuard = (uid: string, doc?: string, incoming = 0): Response | null =>
    excludedUpload(uid, doc) ?? atCapacity(uid, incoming);
  const storageGuard = (
    uid: string,
    incoming: number,
    doc?: string,
    cls: StorageClass = "created",
  ): Response | null =>
    uploadGuard(uid, doc, incoming) ??
    (overQuota(uid, cls, incoming) ? quotaError(uid, cls) : null);
  const respondToAdmission = <T>(write: () => T): T | Response => {
    try { return write(); }
    catch (error) {
      if (error instanceof Response) return error;
      throw error;
    }
  };
  const checkRetainedCheckpointQuota = (user: string) => (before: number, after: number) => {
    const limit = quotaFor(user, "created");
    if (limit > 0 && after > before && after > limit) throw quotaError(user, "created", before);
  };
  const accountClosed = () => json({ error: "account-closed" }, 410, { "cache-control": "no-store" });
  const witnessedAccountClosed = (user: string) => prepared !== undefined && store.isAccountFenced(user);
  const withCheckpointMetadataQuota = <T>(user: string, doc: string, page: string, write: () => T): T | Response =>
    respondToAdmission(() => store.publishWithCheckpointMetadataQuota(user, doc, page, () => {
      const result = write();
      if (nativeTextConvergence && result instanceof Response) throw result;
      return result;
    }, checkRetainedCheckpointQuota(user)));
  const overHeader = (req: Request, cap: number) =>
    Number(req.headers.get("content-length") ?? 0) > cap;

  // Streamed body read with an optional per-chunk callback: a big source push
  // is one request lasting minutes, so the callback keeps the device heartbeat
  // fresh mid-upload (an arrival-only heartbeat went stale during the upload).
  const witnessedRequestUsers = new WeakMap<Request, string>();
  const readBytes = async (
    req: Request,
    cap: number,
    onChunk?: () => void,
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
      onChunk?.();
    }
    const bytes = new Uint8Array(total);
    let o = 0;
    for (const c of chunks) {
      bytes.set(c, o);
      o += c.length;
    }
    return { bytes };
  };

  // Read a JSON body under `cap` and validate it parses (the cloud must not
  // store garbage the device would reject).
  const readJson = async (
    req: Request,
    cap: number,
    onChunk?: () => void,
  ): Promise<{ text: string } | { error: Response }> => {
    const body = await readBytes(req, cap, onChunk);
    if ("error" in body) return body;
    const text = new TextDecoder().decode(body.bytes);
    try {
      JSON.parse(text);
    } catch {
      return { error: json({ error: "invalid json" }, 400) };
    }
    return { text };
  };

  const handleRequest = async (req: Request, srv: Bun.Server<WSData>) => {
      const url = new URL(req.url);
      const path = url.pathname;

      if (req.method === "OPTIONS")
        return new Response(null, { status: 204, headers: CORS });
      if (path === "/api/health") {
        // Advertise the login mode so the web app shows the right door:
        // 'password' = self-host (shared password), else Clerk/hosted.
        const authMode = selfHostEnabled() ? "password" : "clerk";
        return json({
          daemon: "weft-cloud",
          version: "0.1.0",
          firmware: "",
          model: "cloud",
          authMode,
          accountExport,
          accountDeletion: !!deletion?.ready,
          ...(guardedSaves && guardedSavesAccount === undefined ? { guardedSaveEpoch: snapshotAuthority } : {}),
        }, 200, { "cache-control": "no-store" });
      }


      // Self-host login: exchange the shared password for a session JWT.
      // Only enabled when WEFT_PASSWORD is set (i.e. self-host mode).
      if (path === "/api/login" && req.method === "POST") {
        if (!selfHostEnabled())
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
        const body = (await req.json().catch(() => ({}))) as {
          password?: string;
        };
        const expected = process.env.WEFT_PASSWORD ?? "";
        const given = typeof body.password === "string" ? body.password : "";
        // constant-time-ish compare
        let diff = given.length ^ expected.length;
        for (let i = 0; i < given.length; i++)
          diff |= given.charCodeAt(i) ^ (expected.charCodeAt(i) || 0);
        if (diff !== 0) return json({ error: "invalid password" }, 401);
        // sign with the dedicated JWT secret, never the password
        return json({
          token: await signSelfHostToken(jwtSigningSecret(store)),
        });
      }

      // Optional legacy invite-link sign-up. The join page can POST
      // {code, email} from an existing link to have the relay mint a
      // single-use Clerk invitation (notify:false — the visitor is redirected
      // immediately, no email that could land in spam) and return the
      // ticketed portal sign-up URL. WEFT_INVITE_CODE unset = endpoint off.
      // Rotating the code kills the old link. Per-IP rate limited like login
      // (the code is guessable in principle; the bucket makes it not).
      if (path === "/api/invite" && req.method === "POST") {
        const inviteCode = process.env.WEFT_INVITE_CODE ?? "";
        const clerkKey = process.env.CLERK_SECRET_KEY ?? "";
        const appUrl = process.env.WEFT_APP_URL;
        const portalUrl = process.env.WEFT_ACCOUNTS_URL;
        if (!inviteCode || !clerkKey || !appUrl || !portalUrl)
          return json({ error: "invites are disabled" }, 404);
        const ip = srv.requestIP(req)?.address ?? "unknown";
        const retry = rateLimited(
          `invite:${ip}`,
          LOGIN_RATE_RPS,
          LOGIN_RATE_BURST,
        );
        if (retry !== null) return rateError(retry);
        const body = (await req.json().catch(() => ({}))) as {
          code?: string;
          email?: string;
        };
        if ((body.code ?? "") !== inviteCode)
          return json({ error: "invalid invite code" }, 401);
        const email = typeof body.email === "string" ? body.email.trim() : "";
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
          return json({ error: "enter a valid email address" }, 400);
        if (newAccountWatermark()) return newAccountPause();
        // Existing account? Point them at sign-in instead of minting a new
        // invitation — Clerk happily invites already-registered emails, and
        // the stray invitation then sits "pending" in the dashboard forever
        // (first outside user re-ran /join while his initial sync looked
        // stuck, 2026-07-08).
        const existing = await fetch(
          `https://api.clerk.com/v1/users?email_address=${encodeURIComponent(email)}&limit=1`,
          { headers: { authorization: `Bearer ${clerkKey}` } },
        );
        const existingUsers = (await existing.json().catch(() => [])) as unknown[];
        if (existing.ok && Array.isArray(existingUsers) && existingUsers.length > 0) {
          return json(
            { error: "this email already has an account. Sign in instead." },
            409,
          );
        }
        // Usage may have crossed the watermark while the user lookup ran.
        if (newAccountWatermark()) return newAccountPause();
        const r = await fetch("https://api.clerk.com/v1/invitations", {
          method: "POST",
          headers: {
            authorization: `Bearer ${clerkKey}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            email_address: email,
            redirect_url: appUrl,
            notify: false,
          }),
        });
        const inv = (await r.json().catch(() => null)) as {
          url?: string;
          errors?: { code?: string; message?: string }[];
        } | null;
        if (!r.ok || !inv?.url) {
          const errCode = inv?.errors?.[0]?.code ?? "";
          if (
            errCode === "duplicate_record" ||
            errCode === "form_identifier_exists"
          )
            return json(
              {
                error:
                  "this email already has access or a pending invite. Try signing in.",
              },
              409,
            );
          return json({ error: inv?.errors?.[0]?.message ?? "invite failed" }, 502);
        }
        const ticket = new URL(inv.url).searchParams.get("ticket") ?? "";
        return json({
          url: `${portalUrl}/sign-up?__clerk_ticket=${encodeURIComponent(ticket)}`,
        });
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

      const deleteAccount = path === "/api/account" && req.method === "DELETE";
      const deletionHeaders = { "cache-control": "no-store" };
      if (deleteAccount && (!deletionConfig || req.headers.get("origin") !== deletionConfig.origin)) {
        return json({ error: "not found" }, 404, deletionHeaders);
      }

      const billingStatus = path === "/api/account/billing/status";
      const billingPath = req.method === "POST" && (billingStatus || path === "/api/account/billing/cancel");
      if (billingPath && (!billingPreview || req.headers.get("origin") !== billingPreview.origin)) {
        return json({ error: "not found" }, 404, billingHeaders);
      }

      if ((path === "/api/account/export" || path === "/api/account/export/download") &&
          (!accountExport || req.headers.get("origin") !== accountOrigin)) {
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

      const nativeInkOrigin = /^\/api\/documents\/([^/]+)\/pages\/([^/]+)\/native-ink-(origin|continuation)$/.exec(path);
      const nativeContinuation = nativeInkOrigin?.[3] === "continuation";
      const nativeOriginHeaders = { "cache-control": "private, no-store" };
      const pairedTitle = /^\/api\/documents\/([^/]+)\/stock-title$/.exec(path);
      const stockNew = /^\/api\/documents\/([^/]+)\/pages\/([^/]+)\/stock-new$/.exec(path);
      const stockNative = /^\/api\/documents\/([^/]+)\/pages\/([^/]+)\/stock-native$/.exec(path);
      const stockReceiptHeaders = { "cache-control": "private, no-store" };
      const pageMatch =
        /^\/api\/documents\/([^/]+)\/pages\/([^/]+)\/(rm|rm-with-history|overlay|native-branch|native-branch-v2|native-branch-v3)$/.exec(path);
      const nativeParentsRequired = pageMatch?.[3] === "native-branch-v3";
      const scopedNative = nativeParentsRequired || pageMatch?.[3] === "native-branch-v2";
      const pairedInbox = req.headers.get("x-weft-paired-inbox") === "1";
      // Disabled staged imports must not touch tablet authentication timestamps.
      if ((pageMatch?.[3] === "native-branch-v2" || pageMatch?.[3] === "native-branch") && !experimentalNativeBranch) {
        return json({ error: "native-branch-disabled" }, 403);
      }

      let auth = await authenticate(req, store, opts.testClerkJwtKey);
      // #70: a browser WS connects with a single-use ?ticket= instead of the
      // session JWT in the URL. Resolve it here (authenticate() only knows
      // headers/JWTs). Consume the nonce unconditionally — even an expired one
      // is spent, so a leaked ticket is never reusable.
      if (!auth && path === "/ws") {
        const ticket = url.searchParams.get("ticket");
        if (ticket) {
          const t = wsTickets.get(ticket);
          wsTickets.delete(ticket);
          if (t && t.expires > Date.now()) {
            auth = { userId: t.userId, via: "ticket" };
          }
        }
      }
      if (!auth) return json({ error: "unauthorized" }, 401, stockNative || stockNew ? stockReceiptHeaders : nativeInkOrigin ? nativeOriginHeaders : undefined);
      const user = auth.userId;
      if (prepared && !deleteAccount) {
        witnessedRequestUsers.set(req, user);
      }
      const admitGuardedSaves = guardedSaves && (guardedSavesAccount === undefined ||
        (!!guardedSavesAccount && guardedSavesAccount === user));
      if (!deleteAccount && !billingPath && path !== "/api/account/export" && store.isAccountFenced(user)) {
        return json({ error: "account-closed" }, 410, stockNative || stockNew ? stockReceiptHeaders : deletionHeaders);
      }
      const admitPaired = auth.via === "device" && (pairedSync === true ||
        !!pairedSync && pairedSync.account === user && pairedSync.device === deviceKeyOf(req));
      if (!admitPaired && (path.startsWith("/api/paired/") || pairedTitle || stockNew ||
          stockNative || nativeInkOrigin || nativeParentsRequired || pairedInbox)) {
        return json({ error: nativeInkOrigin ? "native-origin-disabled" : "paired-sync-disabled" }, 403, stockReceiptHeaders);
      }
      // Tablet SYNC-LOOP heartbeat (per device — one live tablet must not
      // mask a dead sibling). Touched on EVERY device-authed request, not
      // just the 15s exclusions tick: during a big initial push the loop is
      // heads-down PUTting pages for minutes and never hits the tick, and
      // the old tick-only heartbeat showed "tablet offline" precisely while
      // the tablet worked hardest (first outside user, 2026-07-08). Stall
      // detection is preserved: only the sync loop makes HTTP requests, so
      // a stalled loop (the 53-min WS-alive-but-dead incident) still goes
      // stale — WS liveness never touches this.
      let touchDevice: (() => void) | undefined;
      if (auth.via === "device") {
        const k = deviceKeyOf(req);
        if (k) {
          let m = syncHeartbeats.get(user);
          if (!m) syncHeartbeats.set(user, (m = new Map()));
          m.set(k, Date.now());
          // handed to streamed body reads: a minutes-long upload keeps the
          // heartbeat fresh per chunk, not just at request arrival
          touchDevice = () => m.set(k, Date.now());
        }
      }

      // per-user rate limit on every authenticated /api route (free service —
      // stop sustained hammering; defaults never touch real client behavior).
      counters.requests++;
      const retryMs = rateLimited(`u:${user}`, RATE_RPS, RATE_BURST);
      if (retryMs !== null) return rateError(retryMs);

      const freeWindow = syncWindow.free(user);
      const retentionHeaders = { "cache-control": "private, no-store", vary: "Authorization, X-Device-Token" };
      const docPath = /^\/api\/documents\/([^/]+)\/(.+)$/.exec(path);
      const managedDoc = docPath && store.retentionState(user, docPath[1]!);
      if (req.method !== "GET" && (freeWindow || managedDoc)) {
        writes.set(user, (writes.get(user) ?? 0) + 1);
        writingAccount.set(req, user);
      }
      if (path === "/api/sync-window" && req.method === "GET") {
        const states = store.retentionStates(user);
        if (!freeWindow && !Object.keys(states).length &&
            (auth.via !== "device" || !store.retentionSourceRequests(user).length)) {
          return json({ enabled: false, documents: {}, verify: [], sources: [] }, 200, retentionHeaders);
        }
        const docs = JSON.parse(store.visibleDocuments(user)).documents as { id: string; deleted?: boolean }[];
        const docsHere = new Set(docs.filter(d => !d.deleted).map(d => d.id));
        const device = deviceKeyOf(req);
        const manifest = auth.via === "device" && device ? store.deviceManifest(user, device) : null;
        const documents = Object.fromEntries(Object.entries(states).filter(([id]) =>
          docsHere.has(id) && (!manifest || manifest.has(id))));
        const sources = manifest ? store.retentionSourceRequests(user, manifest).filter(id => docsHere.has(id)) : [];
        const enabled = freeWindow || Object.keys(documents).length > 0 || sources.length > 0;
        const verify = freeWindow && manifest ? store.retentionNeedsProof(user, Date.now(), 10,
          new Set([...manifest].filter(id => docsHere.has(id)))) : [];
        return json({ enabled, documents, verify, sources, ...(freeWindow && {
          capBytes: syncWindow.capBytes, usedBytes: store.usageTotal(user),
        }) }, 200, retentionHeaders);
      }
      if (docPath) {
        const doc = docPath[1]!;
        const operation = docPath[2]!;
        if (operation === "fetch" || operation === "sync-complete") {
          if (req.method !== "POST" || (!freeWindow && !managedDoc) || store.isDocExcluded(user, doc)) {
            return json({ error: "not found" }, 404, retentionHeaders);
          }
          const key = deviceKeyOf(req);
          if (auth.via === "device" && (!key || !store.deviceManifest(user, key).has(doc))) {
            return json({ error: "not found" }, 404, retentionHeaders);
          }
          if (operation === "fetch") {
            if (!managedDoc) return json({ error: "not found" }, 404, retentionHeaders);
            if (managedDoc === "ready" && store.requestRetentionSource(user, doc)) {
              emit(user, { type: "doc.list.changed" });
              return json({ availability: "ready", source: "requested" }, 202, retentionHeaders);
            }
            if (managedDoc === "on-tablet") {
              const capacity = atCapacity(user);
              if (capacity) return capacity;
            }
            const state = syncWindow.fetch(user, doc, { created: quotaFor(user, "created"), sources: quotaFor(user, "sources") });
            if (state === "on-tablet") return json({ error: "restored copy or storage capacity unavailable", availability: state }, 409, retentionHeaders);
            if (!state) return json({ error: "not found" }, 404, retentionHeaders);
            if (state !== managedDoc) emit(user, { type: "doc.list.changed" });
            return json({ availability: state }, state === "ready" ? 200 : 202, retentionHeaders);
          }
          if (auth.via !== "device") return json({ error: "tablet receipt required" }, 403, retentionHeaders);
          const body = await readJson(req, MAX_JSON, touchDevice);
          if ("error" in body) return body.error;
          const proof: unknown = JSON.parse(body.text);
          if (!isRetentionReceipt(proof)) return json({ error: "invalid sync receipt" }, 400, retentionHeaders);
          const now = Date.now();
          if (!store.recordRetentionSync(user, doc, proof, now)) {
            return json({ error: "notebook has not finished syncing" }, 409, retentionHeaders);
          }
          const expired = writes.get(user) === 1 && syncWindow.expire(user, doc, now);
          if (managedDoc !== "ready" || expired) emit(user, { type: "doc.list.changed" });
          return json({ availability: expired ? "on-tablet" : "ready" }, 200, retentionHeaders);
        }
        if (managedDoc && managedDoc !== "ready" && !(managedDoc === "fetching" && auth.via === "device")) {
          return json({ error: "Reconnect the tablet to fetch this notebook", availability: managedDoc }, 409, retentionHeaders);
        }
      }

      if (deleteAccount) {
        if (!deletionConfig || !deletion || auth.via !== "clerk" ||
            auth.clerkIssuer !== deletionConfig.issuer || auth.clerkAuthorizedParty !== deletionConfig.origin) {
          return json({ error: "not found" }, 404, deletionHeaders);
        }
        const body = await readJson(req, 128);
        if ("error" in body) return body.error;
        let confirmation: unknown;
        try { confirmation = (JSON.parse(body.text) as { confirm?: unknown } | null)?.confirm; }
        catch { return json({ error: "invalid confirmation" }, 400, deletionHeaders); }
        if (confirmation !== "DELETE") return json({ error: "confirmation-required" }, 400, deletionHeaders);
        if (!isRecentClerkSession(auth)) return json({ error: "recent-sign-in-required" }, 403, deletionHeaders);
        if (!deletion.ready) return json({ error: "account-deletion-unavailable" }, 503, deletionHeaders);
        req.signal.throwIfAborted();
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

      if (billingPath && billingPreview) {
        if (auth.via !== "clerk" || auth.clerkAuthorizedParty !== billingPreview.origin ||
            auth.clerkIssuer !== billingPreview.issuer) return json({ error: "not found" }, 404, billingHeaders);
        if (store.isAccountFenced(user)) return json({ error: "account-closed" }, 410, billingHeaders);
        try {
          const state = billingStatus
            ? await billingPreview.status(user)
            : await billingPreview.cancelAtPeriodEnd(user, () => !req.signal.aborted && !store.isAccountFenced(user));
          if (store.isAccountFenced(user)) return json({ error: "account-closed" }, 410, billingHeaders);
          return json(state, state.plan === "unknown" ? 503 : 200, billingHeaders);
        } catch {
          return json({ plan: "unknown", checkout: false }, 503, billingHeaders);
        }
      }

      if (path === "/api/account/export" && req.method === "POST") {
        if (auth.via !== "clerk" || auth.clerkAuthorizedParty !== accountOrigin ||
            auth.clerkIssuer !== providerIssuer) return json({ error: "not found" }, 404, exportHeaders);
        if (store.isAccountFenced(user)) return json({ error: "account-closed" }, 410, exportHeaders);
        if (activeExports.has(user) || activeExports.size >= 2) {
          return json({ error: "export busy; please retry" }, 409, exportHeaders);
        }
        activeExports.add(user);
        try {
          for (const [ticket, grant] of accountExports) {
            if (grant.userId === user || grant.expires <= Date.now()) accountExports.delete(ticket);
          }
          if (await accountExportHasMissingImages(store, user, req.signal)) {
            return json({ error: "export-missing-images" }, 409, exportHeaders);
          }
          req.signal.throwIfAborted();
          if (store.isAccountFenced(user)) return json({ error: "account-closed" }, 410, exportHeaders);
        } finally {
          activeExports.delete(user);
        }
        const now = Date.now();
        const ticket = crypto.randomUUID();
        accountExports.set(ticket, { userId: user, expires: now + 30_000 });
        return json({ ticket }, 200, exportHeaders);
      }

      // Admin quota control (STORAGE-PLAN §1): set/clear one user's per-class
      // override without ssh+sqlite. Body: { userId, class, bytes } — bytes
      // null clears back to the deployment default, 0 = unlimited. Same
      // gating as stats: non-admins see a 404 identical to a missing route.
      if (path === "/api/admin/quota" && req.method === "PUT") {
        if (!isAdmin(user)) return json({ error: "not found" }, 404);
        const body = (await req.json().catch(() => ({}))) as {
          userId?: unknown;
          class?: unknown;
          bytes?: unknown;
        };
        const target = typeof body.userId === "string" ? body.userId : "";
        if (witnessedAccountClosed(user)) return accountClosed();
        const cls = body.class;
        if (!target || (cls !== "created" && cls !== "sources")) {
          return json(
            { error: "userId and class ('created' | 'sources') required" },
            400,
          );
        }
        let bytes: number | null;
        if (body.bytes === null || body.bytes === undefined) bytes = null;
        else if (
          typeof body.bytes === "number" &&
          Number.isInteger(body.bytes) &&
          body.bytes >= 0
        )
          bytes = body.bytes;
        else return json({ error: "bytes must be a non-negative integer or null" }, 400);
        store.setUserQuota(target, cls, bytes);
        return json({
          userId: target,
          class: cls,
          limit: quotaFor(target, cls),
          overridden: store.userQuotaOverride(target, cls) !== null,
        });
      }

      // #59: owner-only ops stats. Requires WEFT_ADMIN_USERS to include the
      // caller — everyone else sees a 404 identical to a route that doesn't
      // exist.
      if (path === "/api/admin/stats" && req.method === "GET") {
        if (!isAdmin(user)) {
          return json({ error: "not found" }, 404);
        }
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
        });
      }

      // #70: mint a single-use WS auth ticket. Any authenticated caller can mint
      // one for THEMSELVES; the browser uses it to open /ws?ticket= without ever
      // putting its session JWT in a URL. Lazy-sweep expired nonces on mint.
      if (path === "/api/ws-ticket" && req.method === "POST") {
        if (wsTickets.size > 10_000) {
          const now = Date.now();
          for (const [k, v] of wsTickets) if (v.expires <= now) wsTickets.delete(k);
        }
        const ticket = crypto.randomUUID();
        wsTickets.set(ticket, {
          userId: user,
          expires: Date.now() + WS_TICKET_TTL_MS,
        });
        return json({ ticket });
      }

      if (path === "/ws") {
        // Tag the socket with whichever long-lived credential authenticated it
        // (if any) so its last_used stays fresh while held open (#52/#66) and a
        // revoke can find + close it (#65). Browser (session/ticket) sockets
        // carry neither.
        const deviceToken =
          auth.via === "device" ? req.headers.get("x-device-token") : null;
        const apiKey = auth.via === "apikey" ? apiKeyOf(req) : null;
        if (srv.upgrade(req, { data: { userId: user, deviceToken, apiKey } }))
          return undefined as never;
        return new Response("upgrade failed", { status: 400 });
      }

      // pairing: browser (Clerk/session) mints a token the tablet daemon uses.
      // Minting a device credential requires a SESSION login — an api-key or
      // device-token caller must NOT mint (durable, revocation-proof) device
      // tokens. Same containment as /api/keys and /api/devices; without this an
      // api key silently upgrades to a device token that outlives its revocation.
      if (path === "/api/pair" && req.method === "POST") {
        if (auth.via === "apikey" || auth.via === "device") {
          return json({ error: "pairing requires sign-in" }, 403);
        }
        const body = (await req.json().catch(() => ({}))) as { label?: string };
        if (witnessedAccountClosed(user)) return accountClosed();
        // Existing device enrollment can predate the account's first
        // counted content, or outlive an empty/rotated notebook library.
        if (CAPACITY_BYTES > 0 && store.usageTotal(user) === 0 && !store.hasPairedDevice(user)) {
          const gate = atCapacity(user);
          if (gate) return gate;
        }
        const token = store.mintDeviceToken(user, body.label ?? "tablet");
        return json({ token });
      }

      // API keys: third-party clients act on THIS user's notes. Key
      // management requires a session/SSO login — an API key cannot
      // mint or list keys (containment).
      if (path === "/api/keys") {
        if (auth.via === "apikey" || auth.via === "device") {
          return json({ error: "key management requires sign-in" }, 403);
        }
        if (req.method === "GET")
          return json({ keys: store.listApiKeys(user) });
        if (req.method === "POST") {
          const body = (await req.json().catch(() => ({}))) as {
            label?: string;
          };
          if (witnessedAccountClosed(user)) return accountClosed();
          const { id, key } = store.mintApiKey(user, body.label ?? "api key");
          // the secret is returned ONCE, on creation
          return json({ id, key });
        }
      }
      const keyMatch = /^\/api\/keys\/([A-Za-z0-9-]+)$/.exec(path);
      if (keyMatch && req.method === "DELETE") {
        if (auth.via === "apikey" || auth.via === "device") {
          return json({ error: "key management requires sign-in" }, 403);
        }
        const revoked = store.revokeApiKey(user, keyMatch[1]!);
        // #65: drop any live event-stream socket still holding this key NOW,
        // not just on its next re-validation tick.
        if (revoked) closeSockets(user, (d) => d.apiKey === revoked);
        return json({ ok: revoked !== null }, revoked !== null ? 200 : 404);
      }

      // Read-only account-level hint for an empty library. Neither a minted
      // credential nor recent requests prove that any files have uploaded.
      if (path === "/api/tablet-setup" && req.method === "GET") {
        if (auth.via === "apikey" || auth.via === "device") {
          return json({ error: "tablet setup requires sign-in" }, 403);
        }
        const state = store.tabletSetupState(user);
        const active = state === "contacted" && [...(syncHeartbeats.get(user)?.values() ?? [])]
          .some((last) => Date.now() - last < 60_000);
        return json({ state, active }, 200, { "cache-control": "no-store" });
      }

      // Paired devices (tablet pairing tokens): list + revoke. Like key
      // management, this requires a session — a device/api-key caller
      // cannot enumerate or revoke devices (containment). Lets a user
      // kill a lost or leaked pairing token and see when it was last used.
      if (path === "/api/devices") {
        if (auth.via === "apikey" || auth.via === "device") {
          return json({ error: "device management requires sign-in" }, 403);
        }
        if (req.method === "GET") {
          store.pruneStaleDeviceTokens();
          return json({ devices: store.listDeviceTokens(user) });
        }
      }
      const deviceMatch = /^\/api\/devices\/([A-Za-z0-9-]+)$/.exec(path);
      if (deviceMatch && req.method === "DELETE") {
        if (auth.via === "apikey" || auth.via === "device") {
          return json({ error: "device management requires sign-in" }, 403);
        }
        const revoked = store.revokeDeviceToken(user, deviceMatch[1]!);
        // #65: drop the tablet's live event-stream socket NOW on revoke.
        if (revoked) {
          closeSockets(user, (d) => d.deviceToken === revoked);
          // an unpaired device must not pin state forever: its doc manifest
          // (deletion authority), excluded-present rows (ghost-exclusion
          // pruning) and heartbeat all die with the token
          const h = new Bun.CryptoHasher("sha256");
          h.update(revoked);
          const key = h.digest("hex");
          store.dropDeviceState(user, key);
          syncHeartbeats.get(user)?.delete(key);
        }
        return json({ ok: revoked !== null }, revoked !== null ? 200 : 404);
      }

      // opt-in failure reports (telemetry). Bound to the caller's user,
      // so per-user isolation holds: one user can never read another's.
      if (path === "/api/telemetry/failures") {
        if (req.method === "POST") {
          const body = await readJson(req, 256 * 1024);
          if ("error" in body) return body.error;
          const report = sanitizeFailureReport(JSON.parse(body.text));
          if (!report) return json({ error: "bad report" }, 400);
          if (!store.hasDatabaseHeadroom(Buffer.byteLength(body.text))) return physicalCapacityPause();
          store.putFailureReport(user, report);
          return json({ ok: true });
        }
        if (req.method === "GET")
          return json({ reports: store.listFailureReports(user) });
        if (req.method === "DELETE")
          return json({ cleared: store.clearFailureReports(user) });
      }

      if (path === "/api/library/move" && req.method === "POST") {
        if (auth.via !== "clerk" && auth.via !== "selfhost" && auth.via !== "dev") {
          return json({ error: "Account credential required" }, 403, retentionHeaders);
        }
        const payload = await readJson(req, 48 * 1024);
        if ("error" in payload) return payload.error;
        const body = JSON.parse(payload.text);
        const isFolderId = (id: unknown): id is string =>
          typeof id === "string" && (id === "" || isAuthority(id));
        if (!body || Object.keys(body).some(key => key !== "ids" && key !== "source" && key !== "destination") ||
            !Array.isArray(body.ids) || !body.ids.length || body.ids.length > 1000 ||
            !body.ids.every((id: unknown) => typeof id === "string" && isAuthority(id)) ||
            new Set(body.ids).size !== body.ids.length ||
            !isFolderId(body.source) || !isFolderId(body.destination)) {
          return json({ error: "Choose up to 1,000 distinct Library items and a valid folder." }, 400, retentionHeaders);
        }
        const result = store.moveLibraryItems(user, body.ids, body.source, body.destination);
        if (result === "closed") return json({ error: "account-closed" }, 410, retentionHeaders);
        if (result === "stale") {
          return json({ error: "Some selected items are no longer in this folder. Close this dialog and select them again." }, 409, retentionHeaders);
        }
        if (result === "invalid-destination") {
          return json({ error: "Choose a different folder. The selected items cannot be moved here." }, 409, retentionHeaders);
        }
        if (result === "moved") emit(user, { type: "doc.list.changed" });
        return json({ ok: true }, 200, retentionHeaders);
      }

      if (path === "/api/paired/parents" && (req.method === "GET" || req.method === "POST")) {
        const token = auth.via === "device" ? req.headers.get("x-device-token") : null;
        if (!token) return json({ error: "requires device" }, 403, retentionHeaders);
        const revision = req.headers.get("x-weft-inventory-base");
        const scope = req.headers.get("x-weft-catalogue-exclusions");
        if (req.method === "GET") {
          const parents = store.pairedLibraryParents(user, token, revision, scope);
          return parents ? json({ parents }, 200, retentionHeaders) : json({ error: "stale-inventory" }, 409, retentionHeaders);
        }
        const payload = await readJson(req, 16 * 1024, touchDevice);
        if ("error" in payload) return payload.error;
        const body = JSON.parse(payload.text);
        const folder = (id: unknown): id is string => id === "" || (typeof id === "string" && isAuthority(id));
        const validChain = (value: unknown): value is string[] => Array.isArray(value) &&
          value.every(id => typeof id === "string" && isAuthority(id));
        if (typeof body?.id !== "string" || !isAuthority(body.id) || !folder(body.source?.parent) ||
            !Number.isSafeInteger(body.source.stamp) || body.source.stamp < 0 || !folder(body.destination) ||
            typeof body.requestId !== "string" || !/^[a-f0-9]{64}$/.test(body.requestId) ||
            !validChain(body.source.ancestors) || !validChain(body.ancestors) ||
            (body.expectedScope !== undefined && (typeof body.expectedScope !== "string" || !/^[a-f0-9]{64}$/.test(body.expectedScope)))) {
          return json({ error: "invalid parent change" }, 400, retentionHeaders);
        }
        const result = store.movePairedLibraryItem(user, token, revision, scope, body.id, body.source, body.destination,
          body.ancestors, body.requestId, body.expectedScope ?? scope, body.receiptOnly === true);
        if (result === "closed") return json({ error: "account-closed" }, 410, retentionHeaders);
        if (result === "stale" || result === "invalid-destination" || result === "stale-inventory" || result === "unknown-request") {
          return json({ error: result }, 409, retentionHeaders);
        }
        if (typeof result === "object") {
          if (result.changed) emit(user, { type: "doc.list.changed" });
          return json({ parent: result.parent, stamp: result.stamp }, 200, retentionHeaders);
        }
        return json({ ok: true }, 200, retentionHeaders);
      }

      // An older relay must reject paired reports rather than infer deletions.
      const pairedCatalogue = path === "/api/paired/catalogue";
      const firstCatalogue = path === "/api/paired/first-catalogue";
      const inventoryRoute = path === "/api/documents" || pairedCatalogue || firstCatalogue;
      const pairedPageList = /^\/api\/paired\/page-lists(?:\/([^/]+))?$/.exec(path);
      if (pairedPageList && req.method === "GET") {
        const headers = { "cache-control": "private, no-store" };
        const token = auth.via === "device" ? req.headers.get("x-device-token") : null;
        const device = token ? deviceKeyOf(req) : null;
        if (!token || !device) return json({ error: "requires device" }, 403, headers);
        const id = pairedPageList[1];
        if (id !== undefined && !isAuthority(id)) return json({ error: "invalid document" }, 400, headers);
        const expected = id === undefined ? null : req.headers.get("if-match");
        const result = store.readPairedPageLists(user, token, device, req.headers.get("x-weft-inventory-base"),
          req.headers.get("x-weft-catalogue-exclusions"), expected, id);
        if (result.status === "stale") return json({ error: "stale-inventory" }, 409, headers);
        if (result.status === "listed") return json({ documents: result.documents }, 200, headers);
        if (result.status !== "ready") {
          if (expected !== null) return json({ error: "page list changed" }, 412, headers);
          return result.status === "absent" ? json({ error: "page list unavailable" }, 404, headers)
            : json({ error: "page list payload unavailable" }, 422, headers);
        }
        return new Response(result.body, {
          headers: { ...CORS, ...headers, "content-type": "application/json", etag: result.etag },
        });
      }
      const pairedCreation = /^\/api\/paired\/creations(?:\/([^/]+))?$/.exec(path);
      if (pairedCreation && req.method === "GET") {
        const mode = req.headers.get("x-weft-first-delivery");
        const bootstrap = mode === "bootstrap" && pairedCreation[1] === undefined;
        const firstDelivery = mode === "1" || bootstrap;
        const headers = { "cache-control": "private, no-store", ...(firstDelivery && { "x-weft-first-delivery": "1" }) };
        const token = auth.via === "device" ? req.headers.get("x-device-token") : null;
        const device = token ? deviceKeyOf(req) : null;
        if (!token || !device) return json({ error: "requires device" }, 403, headers);
        const id = pairedCreation[1];
        if (id !== undefined && !isAuthority(id)) return json({ error: "invalid document" }, 400, headers);
        const expected = id === undefined ? null : req.headers.get("if-match");
        const result = store.readPairedCreations(user, token, device, req.headers.get("x-weft-inventory-base"),
          req.headers.get("x-weft-catalogue-exclusions"), id, firstDelivery, bootstrap);
        if (result.status === "stale") return json({ error: "stale-inventory" }, 409, headers);
        if (result.status === "listed") return json({ documents: result.documents, ...(result.knownDigests && { knownDigests: result.knownDigests }) }, 200, headers);
        if (result.status !== "ready") {
          if (expected !== null) return json({ error: "creation changed" }, 412, headers);
          return result.status === "absent" ? json({ error: "creation unavailable" }, 404, headers)
            : json({ error: "creation payload unavailable" }, 422, headers);
        }
        const body = JSON.stringify(result.manifest);
        const etag = quoteEtag(new Bun.CryptoHasher("sha256").update(body).digest("hex"));
        if (expected !== null && expected !== etag) return json({ error: "creation changed" }, 412, headers);
        return new Response(body, { headers: { ...CORS, ...headers, "content-type": "application/json", etag } });
      }
      if (pairedCatalogue && req.method === "GET") {
        const headers = { "cache-control": "private, no-store" };
        const token = auth.via === "device" ? req.headers.get("x-device-token") : null;
        const device = token ? deviceKeyOf(req) : null;
        if (!token || !device) return json({ error: "requires device" }, 403, headers);
        const moves = store.pairedCatalogueMoves(user, token, device, req.headers.get("x-weft-inventory-base"),
          req.headers.get("x-weft-catalogue-exclusions"));
        return moves ? json({ moves }, 200, headers) : json({ error: "stale-inventory" }, 409, headers);
      }
      if (inventoryRoute && req.method === "HEAD") {
        const token = auth.via === "device" ? req.headers.get("x-device-token") : null;
        const headers = { ...CORS, "cache-control": "no-store" };
        if (!token) return new Response(null, { status: 403, headers });
        const inventory = store.deviceInventoryState(user, token);
        if (!inventory) return new Response(null, { status: 401, headers });
        return new Response(null, { status: 204, headers: { ...headers,
          "x-weft-inventory-revision": inventory.revision,
        } });
      }
      if (path === "/api/documents" && req.method === "GET") {
        // The DAEMON (device) needs the full authoritative tree (it manages it);
        // every other caller (the web app) gets the excluded docs filtered OUT
        // server-side, so an excluded doc is hidden IMMEDIATELY and stays hidden
        // even while the tablet is offline — not dependent on the daemon pushing
        // a filtered list (which never happens if it's off).
        if (auth.via === "device") {
          // MULTI-TABLET: annotate docs THIS device has never reported with
          // create:true so its daemon materializes sibling-tablet notebooks
          // and folders (same flag the web-create path uses; the daemon's
          // create is idempotent). Tombstoned (deleted) docs are served so
          // the daemon can move its local copy to trash; excluded docs are
          // never marked for creation. pdf/epub docs are NOT annotated - a
          // shell without its source would break; they stay cloud-visible
          // until source transfer exists for the device-ward direction.
          const availability = store.retentionStates(user);
          const key = deviceKeyOf(req);
          const manifest = key ? store.deviceManifest(user, key) : new Set();
          const parsed = JSON.parse(store.getDocuments(user)) as {
            documents?: Record<string, unknown>[];
          };
          const docs = Array.isArray(parsed.documents) ? parsed.documents : [];
          const excluded = store.catalogueExclusions(docs, new Set(store.getSyncExclusions(user)));
          for (const d of docs) {
            const id = typeof d.id === "string" ? d.id : "";
            const kind = d.type;
            if (Object.hasOwn(availability, id) || excluded.has(id)) {
              delete d.create;
              continue;
            }
            if (kind === "pdf" && d.create === true && (d.deleted === true || manifest.has(id) ||
                d.pdfPageMapVerified !== true)) {
              delete d.create;
            }
            if (
              id &&
              !manifest.has(id) &&
              d.deleted !== true &&
              d.create !== true &&
              (kind === "notebook" || kind === "folder") &&
              // only DEVICE-BACKED docs materialize on siblings: a legacy
              // pre-manifest doc (backed by nothing) must never re-appear
              // on a tablet that deleted it during the upgrade window
              store.docKnownToSomeDevice(user, id)
            ) {
              d.create = true;
            }
          }
          return json({ documents: docs });
        }
        const parsed = JSON.parse(store.visibleDocuments(user)) as {
          documents?: { id: string; deleted?: unknown; availability?: string }[];
        };
        const docs = Array.isArray(parsed.documents) ? parsed.documents : [];
        const availability = store.retentionStates(user);
        for (const doc of docs) {
          if (Object.hasOwn(availability, doc.id)) doc.availability = availability[doc.id]!;
          else delete doc.availability;
        }
        const body = JSON.stringify({ documents: docs.filter((d) => d.deleted !== true) });
        const etag = `W/"${new Bun.CryptoHasher("sha256").update(body).digest("hex")}"`;
        const headers = { ...CORS, etag, vary: "Accept-Encoding, Authorization",
          "cache-control": "private, no-store", "content-type": "application/json" };
        if (req.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers });
        const [encoding] = acceptedEncodings(req, ["br", "gzip", "identity"], ["br", "gzip"]);
        if (!encoding) return new Response(null, { status: 406, headers });
        if (encoding === "identity") return new Response(body, { headers });
        const compressor = encoding === "br"
          ? createBrotliCompress({ params: { [zlib.BROTLI_PARAM_QUALITY]: 3 } })
          : createGzip({ level: zlib.Z_BEST_SPEED });
        const stream = Readable.from([body]).pipe(compressor);
        return new Response(Readable.toWeb(stream) as unknown as BodyInit, {
          headers: { ...headers, "content-encoding": encoding },
        });
      }
      if (inventoryRoute && req.method === "PUT") {
        const pairedInventory = pairedCatalogue || firstCatalogue;
        const token = auth.via === "device" ? req.headers.get("x-device-token") : null;
        if (pairedInventory && !token) return json({ error: "requires device" }, 403);
        const deviceKey = token ? deviceKeyOf(req) : null;
        // Legacy clients omit the base. Bind their authority to the revision
        // present before the body streams so an older inventory cannot use
        // the manifest established by a newer concurrent request.
        const inventory = token ? store.deviceInventoryState(user, token) : null;
        if (auth.via === "device" && (!inventory || !token || !deviceKey)) {
          return json({ error: "unauthorized" }, 401);
        }
        const offeredBase = token ? req.headers.get("x-weft-inventory-base") : null;
        const inventoryHeaders = (revision: string) => ({
          "cache-control": "no-store", "x-weft-inventory-revision": revision,
        });
        const pairedScope = pairedInventory ? (req.headers.get("x-weft-catalogue-exclusions") ?? "") : undefined;
        if (inventory && (offeredBase === null ? inventory.requiresBase || pairedInventory : offeredBase !== inventory.revision)) {
          return json({ error: "stale-inventory" }, 409, inventoryHeaders(inventory.revision));
        }
        if (inventory && pairedScope !== undefined && pairedScope !== store.syncExclusionsRevision(user)) {
          return json({ error: "catalogue-scope-changed" }, 409, inventoryHeaders(inventory.revision));
        }
        const body = await readJson(req, MAX_JSON, touchDevice);
        if ("error" in body) return body.error;
        let headers: Record<string, string> = {};
        if (token && deviceKey && inventory) {
          const result = store.commitDeviceInventory(
            user, token, deviceKey, inventory.revision, offeredBase, body.text,
            freeWindow && req.headers.get("x-weft-sync-window") === "1",
            pairedScope,
            firstCatalogue,
          );
          if (result.status === "closed") return json({ error: "account-closed" }, 410, deletionHeaders);
          if (result.status === "revoked") return json({ error: "unauthorized" }, 401);
          if ("revision" in result) {
            headers = inventoryHeaders(result.revision);
          }
          if (result.status === "stale") return json({ error: "stale-inventory" }, 409, headers);
          if (result.status === "scope-changed") return json({ error: "catalogue-scope-changed" }, 409, headers);
          if (result.status === "committed" && result.deferred) {
            emit(user, { type: "doc.list.changed" });
            return json({ ok: true }, 202, headers);
          }
        } else {
          store.mergeDocuments(user, body.text, null);
        }
        emit(user, { type: "doc.list.changed" });
        return json({ ok: true }, 200, headers);
      }

      if (path === "/api/recovery/duplicate" && req.method === "POST") {
        if (auth.via === "device" || auth.via === "ticket") return json({ error: "Duplicate recovery requires an account credential" }, 403);
        const body = await readJson(req, 1024);
        if ("error" in body) return body.error;
        let data: ReturnType<typeof parseDuplicateRecovery>;
        try {
          data = parseDuplicateRecovery(JSON.parse(body.text));
        } catch (error) {
          return json({ error: error instanceof Error ? error.message : "Invalid duplicate recovery request" }, 400);
        }
        if ([data.source, data.target].some(doc => {
          const state = store.retentionState(user, doc);
          return state && state !== "ready";
        })) return json({ error: "Fetch the notebook from the tablet first" }, 409);
        let result: ReturnType<typeof store.recoverDuplicate>;
        try {
          result = store.recoverDuplicate(user, data, stage => {
            if (stage === "before") {
              const guard = uploadGuard(user, data.target);
              if (guard) throw guard;
              return;
            }
            const limit = quotaFor(user, "created");
            if (limit > 0 && store.usageBytes(user, "created") > limit) throw quotaError(user, "created");
            const capacity = atCapacity(user);
            if (capacity) throw capacity;
          });
        } catch (error) {
          if (error instanceof Response) return error;
          throw error;
        }
        if ("error" in result) return json(result, 409);
        if (result.status === "applied") {
          for (const { targetPage } of result.pages) {
            emit(user, {
              type: "page.changed", doc: data.target, page: targetPage,
              revision: store.deviceRevision(user, data.target, targetPage), origin: "client", originClientId: null,
            });
          }
        }
        return json(result, result.status === "applied" && result.pages.length > 0 ? 201 : 200);
      }

      if (path === "/api/recovery/notebook" && req.method === "POST") {
        if (auth.via === "device") return json({ error: "restore requires an account credential" }, 403);
        const body = await readJson(req, MAX_JSON);
        if ("error" in body) return body.error;
        let data: RecoveryImport;
        try {
          data = parseRecoveryImport(JSON.parse(body.text));
        } catch (e) {
          return json({ error: e instanceof Error ? e.message : "invalid recovery bundle" }, 400);
        }
        const digest = new Bun.CryptoHasher("sha256").update(body.text).digest("hex");
        let result: ReturnType<typeof store.restoreRecoveryNotebook>;
        try {
          result = store.restoreRecoveryNotebook(user, data, digest, (stage) => {
            if (stage === "before") {
              const guard = uploadGuard(user, data.notebook.id);
              if (guard) throw guard;
              return;
            }
            // Check the actual amount committed, including any additional
            // snapshot generated by reconciliation, before releasing the lock.
            const limit = quotaFor(user, "created");
            if (limit > 0 && store.usageBytes(user, "created") > limit) {
              throw quotaError(user, "created");
            }
            const capacity = atCapacity(user);
            if (capacity) throw capacity;
          });
        } catch (error) {
          if (error instanceof Response) return error;
          throw error;
        }
        if (result === "unverified") {
          return json({ error: "existing recovery cannot be verified; no data was changed" }, 503);
        }
        if (result === "not-empty") {
          return json({ error: "restore requires an empty account without paired devices" }, 409);
        }
        if (result === "created") emit(user, { type: "doc.list.changed" });
        return json({ ok: true, notebookId: data.notebook.id }, result === "created" ? 201 : 200);
      }

      // The daemon materializes create-marked entries on the tablet.
      if (path === "/api/documents/new" && req.method === "POST") {
        if (auth.via === "device") return json({ error: "Account credential required" }, 403);
        const payload = req.body ? await readJson(req, 16 * 1024) : { text: "{}" };
        if ("error" in payload) return payload.error;
        const body = JSON.parse(payload.text);
        if (!body || typeof body !== "object" || Array.isArray(body) ||
            (body.kind !== undefined && body.kind !== "folder" && body.kind !== "notebook") ||
            (body.name !== undefined && typeof body.name !== "string") ||
            (body.parent !== undefined && typeof body.parent !== "string") ||
            (body.id !== undefined && (typeof body.id !== "string" || !isAuthority(body.id)))) {
          return json({ error: "Invalid document details" }, 400);
        }
        if (auth.via === "apikey" && store.userForApiKey(apiKeyOf(req)!) !== user) return json({ error: "Unauthorized" }, 401);
        const kind = body.kind ?? "notebook";
        const name = body.name?.trim().slice(0, 256) || (kind === "folder" ? "New folder" : "Untitled");
        const docId: string = body.id ?? crypto.randomUUID();
        const pageId = crypto.randomUUID();
        const now = Date.now();
        const doc = { id: docId, type: kind, name, parent: body.parent ?? "",
          lastModified: now, createdTime: now, lastOpened: now, create: true,
          pages: kind === "notebook" ? [{ id: pageId, template: "Blank" }] : [] };
        const saved = store.publishPage(user, docId, pageId, () => {
          if (store.isAccountFenced(user)) return json({ error: "account-closed" }, 410);
          if (body.id && JSON.parse(store.getDocuments(user)).documents.some((d: { id: string }) => d.id === docId)) {
            return json({ error: "Document ID already exists", id: docId }, 409);
          }
          try { validateImportParent(store, user, doc.parent); }
          catch (error) {
            if (error instanceof ImportError) return json({ error: error.message }, error.status);
            throw error;
          }
          const seed = kind === "notebook" ? RmDocument.empty(crypto.randomUUID()).serialize() : null;
          const gate = storageGuard(user, seed?.length ?? 0, docId);
          if (gate) return gate;
          if (seed) store.putPage(user, docId, pageId, "", seed, "web-new");
          store.mergeDocuments(user, JSON.stringify({ documents: [doc] }), null);
          return json({ id: docId, doc });
        });
        if (saved.ok) emit(user, { type: "doc.list.changed" });
        return saved;
      }

      const revision = /^\/api\/documents\/([^/]+)\/revision(\/preview)?$/.exec(path);
      if ((path === "/api/documents/import" || revision) && req.method === "POST") {
        if (auth.via === "device" || (auth.via === "apikey" && !revision)) {
          return json({ error: "importing documents requires sign-in" }, 403);
        }
        const name = url.searchParams.get("name")?.trim().slice(0, 256) || "Imported";
        try {
          const apply = !!revision && !revision[2];
          const cap = revision || url.searchParams.get("format") === "pdf" ? MAX_PDF_BYTES : MAX_RM;
          const body = await readBytes(req, cap + (apply ? 64 * 1024 : 0));
          if ("error" in body) return body.error;
          let data: DocumentImport;
          if (revision) {
            let pdf = body.bytes;
            let choices: unknown;
            const token = url.searchParams.get("token") ?? "";
            if (apply) {
              if (!/^[a-f0-9]{64}$/.test(token)) throw new ImportError("Preview the revision before saving.", 400);
              try {
                const form = await new Response(body.bytes as BodyInit, { headers: req.headers }).formData();
                const file = form.get("pdf"), selection = form.get("choices");
                if (!(file instanceof Blob) || typeof selection !== "string" || selection.length > 16384 ||
                    form.getAll("pdf").length !== 1 || form.getAll("choices").length !== 1) throw Error();
                if (file.size > cap) throw new ImportError("PDF exceeds the import limit.", 413);
                pdf = new Uint8Array(await file.arrayBuffer());
                choices = JSON.parse(selection);
              } catch (error) {
                if (error instanceof ImportError) throw error;
                throw new ImportError("Send a PDF and its reviewed page choices.", 400);
              }
            }
            const key = auth.via === "apikey" ? apiKeyOf(req) : null;
            const keyRevoked = () => key !== null && store.userForApiKey(key) !== user;
            // Reading the body and inspecting a PDF both yield to key revocation.
            if (keyRevoked()) return json({ error: "unauthorized" }, 401);
            // A lost acknowledgement can be recovered even if the original
            // was moved, excluded or evicted after the committed revision.
            if (apply) {
              const prior = store.importedDocument(user, revisionKey(revision[1]!, token, choices, name), hash(pdf));
              if (prior) return json({ id: prior });
            }
            const plan = await preparePdfRevision(store, user, revision[1]!, pdf);
            if (keyRevoked()) return json({ error: "unauthorized" }, 401);
            if (!apply) return json(plan.preview());
            data = plan.apply(token, choices, name);
          } else {
            const format = url.searchParams.get("format") ?? "rm";
            const parent = url.searchParams.get("parent") ?? "";
            const requestId = url.searchParams.get("requestId") ?? crypto.randomUUID();
            if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(requestId)) {
              throw new ImportError("Invalid import request ID.", 400);
            }
            const contentHash = hash(body.bytes);
            const identity = { name, parent, key: requestId, digest: hash(JSON.stringify([format, contentHash, name, parent])) };
            if (format === "pdf") {
              const pages = await inspectImportPdf(body.bytes);
              data = { ...identity, pageCount: pages.length, pdf: { bytes: body.bytes, sha256: contentHash },
                prepare: () => () => undefined };
            } else if (format === "rm") {
              validateNative(body.bytes, true);
              data = { ...identity, pageCount: 1, prepare: () => () => ({ native: body.bytes }) };
            } else throw new ImportError("Unsupported document format.");
          }
          if (witnessedAccountClosed(user)) return accountClosed();
          const result = store.importDocument(user, data, (parent, created, sources) => {
            const guard = storageGuard(user, created, parent) ??
              (sources && overQuota(user, "sources", sources) ? quotaError(user, "sources") : null);
            if (guard) throw guard;
          });
          if (result.created) emit(user, { type: "doc.list.changed" });
          return json({ id: result.id });
        } catch (error) {
          if (error instanceof Response) return error;
          if (error instanceof ImportError) return json({ error: error.message }, error.status);
          throw error;
        }
      }

      // Which source files are RESIDENT on the cloud right now. The daemon
      // diffs this against its own push-dedup cache to detect server-side LRU
      // eviction (#81): a source it pushed but the cloud has since evicted must
      // be re-pushed once it's hot again (re-opened). Device-facing.
      if (path === "/api/sources" && req.method === "GET") {
        return json({ docs: store.residentSources(user) });
      }

      if (path === "/api/changes" && req.method === "GET") {
        const since = Number(url.searchParams.get("since") ?? 0);
        return json({ changes: store.changesSince(user, since) });
      }

      // Daemon auto-update (#82). Ops opt in by pointing WEFT_DAEMON_RELEASE
      // at the release binary; the daemon polls with If-None-Match set to the
      // sha256 of its OWN running binary. 304 = already current (header-only,
      // the steady state); 200 = the new binary, ETag = its sha256 so the
      // daemon can verify the download before swapping itself.
      if (path === "/api/daemon/release" && req.method === "GET") {
        // Per-arch releases: ?arch=armv7 (rM1/rM2) vs default aarch64 (Paper
        // Pro; also what pre-arch daemons request). Serving the wrong ELF
        // would crash-loop a tablet, so an arch with no configured release is
        // a 404, never a fallback to the other file.
        const arch = url.searchParams.get("arch") ?? "aarch64";
        const releasePath =
          arch === "armv7"
            ? process.env.WEFT_DAEMON_RELEASE_ARMV7
            : process.env.WEFT_DAEMON_RELEASE;
        if (!releasePath) return json({ error: "no release configured" }, 404);
        let bytes: Uint8Array;
        try {
          bytes = new Uint8Array(readFileSync(releasePath));
        } catch {
          return json({ error: "release unreadable" }, 404);
        }
        const hasher = new Bun.CryptoHasher("sha256");
        hasher.update(bytes);
        const etag = `"${hasher.digest("hex")}"`;
        if (req.headers.get("if-none-match") === etag) {
          return new Response(null, { status: 304, headers: { etag, ...CORS } });
        }
        return new Response(bytes as unknown as BodyInit, {
          headers: {
            "content-type": "application/octet-stream",
            etag,
            ...CORS,
          },
        });
      }

      // Every page's current device-facing revision in one call — the
      // daemon's reconcile sweep compares these against its remembered
      // revisions and re-pulls any mismatch, so a change row that was
      // missed or wrongly skipped self-heals instead of diverging forever
      // (the weft-cal15 class: text-edit snapshots skipped by the old
      // op-head-only marker were unrecoverable — nothing ever re-pulled).
      //
      // ETag = the user's newest change seq: every content mutation writes a
      // change row, so an unchanged seq proves the whole map is unchanged.
      // The steady-state sweep is then one conditional GET answered 304 with
      // ZERO body — the tablet never re-downloads markers it already acted
      // on (owner requirement: the sweep must not weigh on the device).
      if (path === "/api/revisions" && req.method === "GET") {
        const ifNoneMatch = req.headers.get("if-none-match");
        if (auth.via === "device" && req.headers.get("x-weft-recovery") === "1") {
          const recovery = store.readRecoveryRevisions(user, ifNoneMatch);
          const headers = {
            etag: recovery.etag, "cache-control": "private, no-store", vary: "X-Weft-Recovery",
          };
          if (!recovery.body) return new Response(null, {
            status: 304, headers: { ...CORS, ...headers },
          });
          const body = JSON.stringify(recovery.body);
          if (Buffer.byteLength(body) > MAX_RECOVERY_JSON) {
            return json({ error: "Recovery inventory exceeds size limit" }, 413, headers);
          }
          return new Response(body, {
            headers: { ...CORS, ...headers, "content-type": "application/json" },
          });
        }
        const etag = store.revisionInventoryEtag(user);
        if (ifNoneMatch === etag) return new Response(null, {
          status: 304, headers: { etag, ...CORS },
        });
        return json({ pages: store.pageRevisions(user) }, 200, { etag });
      }

      // Current storage usage + quota per class (limit 0 = unlimited).
      if (path === "/api/usage" && req.method === "GET") {
        return json({
          created: {
            bytes: store.usageBytes(user, "created"),
            limit: quotaFor(user, "created"),
          },
          sources: {
            bytes: store.usageBytes(user, "sources"),
            limit: quotaFor(user, "sources"),
          },
        });
      }

      // The web-open map for the daemon's lastOpened backflow (STORAGE-PLAN
      // §3): docId -> { page, at }. The daemon max-register-merges `at` into
      // each doc's .metadata lastOpened so the tablet's library reflects web
      // reading too.
      if (path === "/api/last-opened" && req.method === "GET") {
        const docs: Record<string, { page: string; at: number }> = {};
        for (const o of store.webOpens(user)) {
          docs[o.doc] = { page: o.page, at: o.at };
        }
        return json({ docs });
      }

      // Selective sync (#54 phase 1): doc/folder ids the user keeps OFF the
      // cloud. The daemon reads this each tick and skips them (+descendants);
      // the storageGuard 403 is the server-side backstop. Phase 1 covers
      // not-yet-pushed content; purging ALREADY-synced bytes is #50-full.
      // The tablet's SYNC-LOOP heartbeat (not WS liveness): ms since the
      // daemon's tick last fetched exclusions, or null before the first tick
      // this server lifetime. The web shows "tablet offline" from this.
      if (path === "/api/sync-heartbeat" && req.method === "GET") {
        // PER DEVICE (multi-tablet): one live tablet must not mask a dead
        // sibling. msAgo = freshest (back-compat); devices = every age.
        const m = syncHeartbeats.get(user);
        const ages = m ? [...m.values()].map((t) => Date.now() - t) : [];
        return json({
          msAgo: ages.length ? Math.min(...ages) : null,
          devices: ages,
        });
      }

      if (path === "/api/sync-exclusions") {
        if (req.method === "GET") {
          // (The sync-loop heartbeat is touched centrally in the auth layer
          // for every device request — this tick is just one of them.)
          // `docs` (ids) is what the daemon reads; `info` carries the remembered
          // name/type/parent so the settings UI can re-include a doc even after
          // it's been dropped from the cloud list (#54-exclusion re-tick fix).
          return json({
            docs: store.getSyncExclusions(user),
            info: store.getExcludedDocInfo(user),
          });
        }
        if (req.method === "PUT") {
          const body = await readJson(req, MAX_JSON, touchDevice);
          if ("error" in body) return body.error;
          let docs: unknown;
          try {
            docs = (JSON.parse(body.text) as { docs?: unknown }).docs;
          } catch {
            return json({ error: "bad json" }, 400);
          }
          if (
            !Array.isArray(docs) ||
            docs.length > 10_000 ||
            docs.some(
              (d) =>
                typeof d !== "string" ||
                d.length === 0 ||
                d.length > 128 ||
                d.includes("/"),
            )
          ) {
            return json({ error: "docs must be an array of ids" }, 400);
          }
          store.setSyncExclusions(user, docs as string[]);
          // Wake the daemon NOW so it re-fetches exclusions and pushes the
          // filtered list this WS tick, instead of waiting for its ~15s poll —
          // the exclusion (or re-inclusion) reflects on the web in ~1s not ~15s.
          emit(user, { type: "doc.list.changed" });
          return json({ ok: true });
        }
      }

      // Per-doc storage breakdown (#55): which documents the bytes belong
      // to (blob/ops/snapshots/source) and which sources have backing files
      // now. Neither reports whether a tablet has finished syncing.
      if (path === "/api/usage/breakdown" && req.method === "GET") {
        return json({
          docs: store.usageByDoc(user),
          ...(url.searchParams.get("include") === "source-availability"
            ? { availableSources: store.availableSources(user) }
            : {}),
          created: {
            bytes: store.usageBytes(user, "created"),
            limit: quotaFor(user, "created"),
          },
          sources: {
            bytes: store.usageBytes(user, "sources"),
            limit: quotaFor(user, "sources"),
          },
        });
      }

      // Template LIST with display metadata (name/orientation/categories
      // read from inside each JSON template) — feeds the web picker (#60).
      if (path === "/api/templates" && req.method === "GET") {
        // built-ins (procedural xochitl templates, no device file) appear in
        // the picker too; user-synced templates of the same name win
        const synced = store.listTemplates(user);
        const have = new Set(synced.map((t) => t.name));
        return json({
          templates: [
            ...synced,
            ...builtinTemplateList().filter((t) => !have.has(t.name)),
          ],
        });
      }

      // Page templates (line/grid backgrounds). Per-user; daemon PUTs the
      // ones its notebooks reference, clients GET them for the underlay.
      const templateMatch = /^\/api\/templates\/([^/]+)$/.exec(path);
      if (templateMatch) {
        let name: string;
        try {
          name = decodeURIComponent(templateMatch[1]!);
        } catch {
          return json({ error: "bad template name" }, 400);
        }
        if (name.includes("/") || name.includes("..") || name.length > 128) {
          return json({ error: "bad template name" }, 400);
        }
        if (req.method === "PUT") {
          const mime =
            req.headers.get("content-type") ?? "application/octet-stream";
          const body = await readBytes(req, 4 * 1024 * 1024, touchDevice);
          if ("error" in body) return body.error;
          // templates are per-user (no doc scope for the exclusion guard)
          { const g = storageGuard(user, body.bytes.length); if (g) return g; }
          store.putTemplate(user, name, mime, body.bytes);
          return json({ ok: true });
        }
        if (req.method === "GET") {
          const tpl = store.getTemplate(user, name);
          if (!tpl) {
            // xochitl draws some templates PROCEDURALLY (Hexagon,
            // Calligraphy): the device has no file to push, so a page using
            // one showed a blank underlay. Serve the weft-authored DSL.
            const builtin = builtinTemplate(name);
            if (builtin) return json(builtin);
            return new Response(null, { status: 404, headers: CORS });
          }
          return new Response(tpl.bytes as unknown as BodyInit, {
            headers: { "content-type": tpl.mime, ...CORS },
          });
        }
      }

      const assetListMatch =
        /^\/api\/documents\/([^/]+)\/pages\/([^/]+)\/assets$/.exec(path);
      if (assetListMatch && req.method === "GET") {
        const [, doc, page] = assetListMatch as unknown as [
          string,
          string,
          string,
        ];
        const revision = url.searchParams.get("for-rm-revision");
        const liveProof = url.searchParams.get("live-rm-proof") === "1";
        if (auth.via === "device" && (revision || liveProof)) {
          const excluded = excludedUpload(user, doc);
          if (excluded) return excluded;
        }
        const wantsLineage = auth.via === "device" && req.headers.get(assetLineageHeader) === "1";
        const lineage = wantsLineage ? parseAssetLineage(req) : undefined;
        const lineageHeaders = wantsLineage ? { [assetLineageHeader]: "1" } : {};
        if (lineage === null) return json({ reason: "invalid-asset-lineage" }, 400, lineageHeaders);
        if (revision && auth.via === "device") {
          const headers = { "x-weft-initial-assets": "1", "cache-control": "private, no-store", ...lineageHeaders };
          const manifest = store.readInitialAssetManifest(user, doc, page, revision, lineage);
          return manifest ? json(manifest, 200, headers)
            : json({ reason: "initial-page-revision-changed" }, 412, headers);
        }
        if (liveProof && auth.via === "device") {
          const headers = { ...nativeSyncProofHeaders, ...lineageHeaders };
          const baseRevision = req.headers.get("x-base-revision");
          const baseSha256 = req.headers.get("x-weft-native-base-sha256");
          if (!baseRevision || !baseSha256 || !/^[0-9a-f]{64}$/.test(baseSha256)) {
            return json({ reason: "missing-native-asset-basis" }, 428, headers);
          }
          const catalogue = store.readNativeAssetCatalogue(user, doc, page, baseRevision, baseSha256, lineage);
          return catalogue ? json(catalogue, 200, headers)
            : json({ reason: "native-asset-basis-changed" }, 412, headers);
        }
        return json(store.assetCatalogue(user, doc, page));
      }

      // New browsers never upload to the legacy writable route. An old
      // relay cannot turn an unrecognized authority header into an upload.
      const placementAsset = /^\/api\/documents\/([^/]+)\/pages\/([^/]+)\/placement-assets\/([a-f0-9-]{36}\.(?:png|jpg))$/.exec(path);
      if (placementAsset && req.method === "PUT") {
        const { doc, page } = pageParams(placementAsset);
        const file = placementAsset[3]!;
        if (auth.via === "device" || auth.via === "apikey") return json({ error: "Account session required" }, 403);
        if (req.headers.get("x-weft-snapshot-authority") !== snapshotAuthority) return json({ error: "Image placement authority changed" }, 409);
        const excluded = excludedUpload(user, doc);
        if (excluded) return excluded;
        const body = await readBytes(req, 20 * 1024 * 1024);
        if ("error" in body) return body.error;
        if (!store.hasVisiblePage(user, doc, page)) return json({ error: "Image placement page unavailable" }, 409);
        const digest = new Bun.CryptoHasher("sha256").update(body.bytes).digest("hex");
        if (digest !== req.headers.get("x-weft-publication-asset-sha256")) return json({ error: "Image bytes do not match" }, 409);
        const saved = store.putAssetConditionally(user, doc, page, file, body.bytes, null,
          growth => storageGuard(user, growth, doc));
        if (saved.kind === "blocked") return saved.response;
        if (saved.kind === "stale") return json({ error: "Image bytes do not match existing placement" }, 409);
        if (saved.changed) emit(user, { type: "page.asset.changed", doc, page, file });
        return json({ ok: true }, 200, { etag: quoteEtag(saved.digest) });
      }

      const conditionalAsset = /^\/api\/documents\/([^/]+)\/pages\/([^/]+)\/assets\/([^/]+)\/(replace|replace-with-lineage)$/.exec(path);
      if (conditionalAsset && req.method === "PUT") {
        const { doc, page } = pageParams(conditionalAsset);
        const file = conditionalAsset[3]!;
        if (!validAssetFilename(file)) {
          return json({ error: "bad asset filename" }, 400);
        }
        if (auth.via !== "device") return json({ error: "Device session required" }, 403);
        const wantsLineage = conditionalAsset[4] === "replace-with-lineage" || req.headers.get(assetLineageHeader) === "1";
        const lineage = wantsLineage ? parseAssetLineage(req) : undefined;
        const lineageHeaders = wantsLineage ? { [assetLineageHeader]: "1" } : {};
        if (lineage === null) return json({ reason: "invalid-asset-lineage" }, 400, lineageHeaders);
        const ifMatch = req.headers.get("if-match");
        const ifNoneMatch = req.headers.get("if-none-match");
        const predecessor = ifMatch === null ? undefined : /^"([a-f0-9]{64})"$/.exec(ifMatch)?.[1];
        if (!(predecessor && ifNoneMatch === null) && !(ifMatch === null && ifNoneMatch === "*")) {
          return json({ error: "invalid asset predecessor condition" }, 400);
        }
        const denied = excludedUpload(user, doc);
        if (denied) return denied;
        const body = await readBytes(req, 20 * 1024 * 1024, touchDevice);
        if ("error" in body) return body.error;
        if (lineage && predecessor && !lineage.predecessor && !lineage.fingerprint) {
          return json({ reason: "missing-asset-lineage" }, 428, lineageHeaders);
        }
        const saved = store.putAssetConditionally(user, doc, page, file, body.bytes, predecessor ?? null,
          growth => storageGuard(user, growth, doc), lineage);
        if (saved.kind === "blocked") return saved.response;
        if (saved.kind === "stale") {
          return json({ error: "asset predecessor changed", reason: "asset-predecessor" }, 412, lineageHeaders);
        }
        if (saved.changed) emit(user, { type: "page.asset.changed", doc, page, file });
        return json({ ok: true, ...(lineage && { assetHead: saved.assetHead }) }, 200,
          { etag: quoteEtag(saved.digest), ...lineageHeaders });
      }

      const assetMatch =
        /^\/api\/documents\/([^/]+)\/pages\/([^/]+)\/assets\/([^/]+)$/.exec(
          path,
        );
      if (assetMatch?.[3]) {
        const { doc, page } = pageParams(assetMatch);
        const file = assetMatch[3];
        if (!validAssetFilename(file)) {
          return json({ error: "bad asset filename" }, 400);
        }
        if (req.method === "PUT") {
          const body = await readBytes(req, 20 * 1024 * 1024, touchDevice);
          if ("error" in body) return body.error;
          const excluded = excludedUpload(user, doc);
          if (excluded) return excluded;
          // Legacy writers can replace their assets until a guarded writer claims the name.
          const saved = store.putAssetConditionally(user, doc, page, file, body.bytes, undefined,
            growth => storageGuard(user, growth, doc));
          if (saved.kind === "blocked") return saved.response;
          if (saved.kind === "stale") return json({ error: "asset already exists", reason: "asset-exists" }, 409);
          emit(user, { type: "page.asset.changed", doc, page, file });
          return json({ ok: true });
        }
        if (req.method === "GET") {
          const cache = {
            "cache-control": "private, no-store",
            vary: "Authorization, X-Weft-Paired-Inbox",
            ...(pairedInbox && { "x-weft-paired-inbox": "1" }),
          };
          if (pairedInbox) {
            if (auth.via !== "device") return json({ error: "Device credential required" }, 403);
            const excluded = excludedUpload(user, doc);
            if (excluded) return excluded;
          }
          const bytes = store.getAsset(user, doc, page, file);
          if (!bytes) return new Response(null, { status: 404, headers: { ...cache, ...CORS } });
          // Tablet updates and history restores can replace bytes under the
          // same filename. The validator identifies the bytes we return.
          const assetEtag = quoteEtag(new Bun.CryptoHasher("sha256").update(bytes).digest("hex"));
          if (req.headers.get("if-none-match") === assetEtag) {
            return new Response(null, { status: 304, headers: { etag: assetEtag, ...cache, ...CORS } });
          }
          const mime = file.endsWith(".png") ? "image/png" : "image/jpeg";
          return new Response(bytes as unknown as BodyInit, {
            headers: { "content-type": mime, etag: assetEtag, ...cache, ...CORS },
          });
        }
      }

      // Page thumbnail (xochitl's rendered PNG). The daemon PUTs it; the
      // hosted library GETs it to show the same preview as the tablet.
      const thumbMatch =
        /^\/api\/documents\/([^/]+)\/pages\/([^/]+)\/thumbnail$/.exec(path);
      if (thumbMatch) {
        const { doc, page } = pageParams(thumbMatch);
        if (req.method === "PUT") {
          const body = await readBytes(req, 5 * 1024 * 1024, touchDevice);
          if ("error" in body) return body.error;
          { const g = storageGuard(user, body.bytes.length, doc); if (g) return g; }
          if (store.putThumbnail(user, doc, page, body.bytes)) {
            emit(user, { type: "page.thumbnail.changed", doc, page });
          }
          return json({ ok: true });
        }
        if (req.method === "GET") {
          const thumb = store.getThumbnail(user, doc, page);
          // 204, not 404: "no thumbnail yet" is normal (daemon hasn't pushed
          // one) and the browser logs every 404 as a console error — a
          // library full of fresh docs spammed the console (owner report)
          if (!thumb) return new Response(null, { status: 204, headers: CORS });
          // ETag + 304 back the client's stale-while-revalidate cache: the
          // library renders from its own store instantly and revalidates for
          // free instead of re-downloading every PNG on every visit.
          const thumbEtag = quoteEtag(thumb.etag);
          if (req.headers.get("if-none-match") === thumbEtag) {
            return new Response(null, {
              status: 304,
              headers: { etag: thumbEtag, ...CORS },
            });
          }
          return new Response(thumb.bytes as unknown as BodyInit, {
            headers: {
              "content-type": "image/png",
              etag: thumbEtag,
              "cache-control": "private, no-cache",
              ...CORS,
            },
          });
        }
      }

      // Document source file (PDF / converted EPUB): the underlay the
      // editor renders behind the ink. Daemon PUTs it; clients GET it.
      const fileMatch = /^\/api\/documents\/([^/]+)\/file$/.exec(path);
      if (fileMatch?.[1]) {
        const doc = fileMatch[1];
        if (req.method === "PUT") {
          const body = await readBytes(req, 128 * 1024 * 1024, touchDevice);
          if ("error" in body) return body.error;
          const mime = req.headers.get("content-type") ?? "application/pdf";
          const sourceLimit = () => {
            // Recheck the mutable gates after off-thread proof, just before
            // the synchronous source transaction stages or retires any file.
            if (store.isDocExcluded(user, doc)) {
              throw json({ error: "this document is excluded from sync", reason: "excluded" }, 403);
            }
            const capacity = atCapacity(user);
            if (capacity) throw capacity;
            return quotaFor(user, "sources");
          };
          try {
            if (!await store.putHostedFile(user, doc, body.bytes, mime, sourceLimit, syncWindow.sourceArchives(user), req.signal)) {
              return quotaError(user, "sources");
            }
          } catch (error) {
            if (error instanceof Response) return error;
            if (error instanceof SourceProofBusy) return json({ error: error.message }, 503, { "retry-after": "1" });
            if (error instanceof ImportError) return json({ error: error.message }, error.status);
            throw error;
          }
          return json({ ok: true });
        }
        if (req.method === "GET") {
          if (pairedInbox) {
            if (auth.via !== "device") return json({ error: "Device credential required" }, 403);
            const excluded = excludedUpload(user, doc);
            if (excluded) return excluded;
          }
          const privateHeaders = { ...CORS, "cache-control": "private, no-store", vary: "Authorization, X-Weft-Paired-Inbox",
            ...(pairedInbox && { "x-weft-paired-inbox": "1" }),
          };
          const noSource = () => new Response(null, { status: 204, headers: privateHeaders });
          for (let attempt = 0; attempt < 2; attempt++) {
            const ref = store.getFileRef(user, doc);
            if (!ref) {
              if (attempt === 0) continue;
              return noSource();
            }
            const fileEtag = quoteEtag(ref.etag);
            const headers = { "accept-ranges": "bytes", etag: fileEtag, ...privateHeaders };
            if (req.headers.get("if-none-match") === fileEtag) {
              return new Response(null, { status: 304, headers });
            }
            const rangeHeader = req.headers.get("range");
            const range = parseByteRange(rangeHeader, ref.size);
            if (rangeHeader && !range) {
              return new Response(null, {
                status: 416,
                headers: { ...headers, "content-type": ref.mime, "content-range": `bytes */${ref.size}` },
              });
            }
            const start = range?.[0] ?? 0;
            const end = range?.[1] ?? ref.size - 1;
            let stream: BodyInit | null = null;
            if (end >= start) {
              // Pin the exact inode before responding, not a path Bun might open
              // after the next upload has already retired it.
              let fd: number;
              try { fd = openSync(ref.path, "r"); }
              catch (error) {
                if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
                throw error;
              }
              const source = createReadStream(ref.path, { fd, start, end });
              if (prepared) {
                const active = sourceStreams.get(user) ?? new Set();
                active.add(source);
                sourceStreams.set(user, active);
                source.once("close", () => {
                  active.delete(source);
                  if (!active.size) sourceStreams.delete(user);
                });
              }
              stream = Readable.toWeb(source) as unknown as BodyInit;
            }
            return new Response(stream, {
              status: range ? 206 : 200,
              headers: {
                ...headers,
                "content-type": ref.mime,
                "content-length": String(end - start + 1),
                ...(range && { "content-range": `bytes ${start}-${end}/${ref.size}` }),
              },
            });
          }
          return noSource();

        }
      }

      // Op channel (#45): append + stream opaque op blobs for a page. The
      // cloud relays bytes; it never parses them (merge is client-side).
      // Set one page's template (#60: the web picker's write path). Updates
      // the stored doc list (bumps the doc's lastModified so D11 LWW carries
      // it) and notifies clients; the daemon applies it on-device from its
      // doc-list pull.
      // Record a web open (STORAGE-PLAN §3): the app pings this when a page
      // opens; the daemon folds it into the tablet's lastOpened. Body:
      // { page }. Also the recency bump that warms a cold doc (§2).
      const openMatch = /^\/api\/documents\/([^/]+)\/open$/.exec(path);
      if (openMatch && req.method === "POST") {
        const body = (await req.json().catch(() => ({}))) as {
          page?: unknown; current?: unknown;
        };
        if (witnessedAccountClosed(user)) return accountClosed();
        const page = typeof body.page === "string" ? body.page : "";
        if (!page || page.length > 128 || page.includes("/")) {
          return json({ error: "page required" }, 400);
        }
        if (freeWindow && body.current === true && auth.via !== "device") {
          store.requestRetentionOpen(user, openMatch[1]!, page, Date.now());
        }
        if (managedDoc === "ready") store.requestRetentionSource(user, openMatch[1]!);
        store.recordWebOpen(user, openMatch[1]!, page);
        // Poke the daemon over its WebSocket so the tablet's lastOpened
        // reflects this open in ~300ms (its wake_docs handler pulls
        // /api/last-opened) instead of waiting for the fallback poll.
        emit(user, { type: "doc.list.changed" });
        return json({ ok: true });
      }

      const textMatch = /^\/api\/documents\/([^/]+)\/pages\/([^/]+)\/text$/.exec(path);
      if (textMatch && (req.method === "GET" || req.method === "PUT")) {
        if (auth.via === "device") return json({ error: "Account credential required" }, 403);
        const { doc, page } = pageParams(textMatch);
        const headers = { "cache-control": "private, no-store" };
        if (req.method === "GET") return json(store.readPageText(user, doc, page), 200, headers);
        const body = await readJson(req, 256 * 1024);
        if ("error" in body) return body.error;
        const input = JSON.parse(body.text);
        if (typeof input?.revision !== "string" ||
            !/^(?:[a-f0-9]{64}|ops:(?:0|[1-9]\d{0,15})\+(?:0|[1-9]\d{0,15}))\.[a-f0-9]{64}$/.test(input.revision) ||
            typeof input.text !== "string" || !input.text.isWellFormed()) {
          return json({ error: "Expected a revision and a Unicode text string" }, 400);
        }
        if (input.text.length > MAX_TEXT_UNITS) return json({ error: "Text too long" }, 413);
        if (auth.via === "apikey" && store.userForApiKey(apiKeyOf(req)!) !== user) return json({ error: "Unauthorized" }, 401);
        const saved = respondToAdmission(() => store.writePageText(user, doc, page, input.revision, input.text,
          bytes => { const gate = storageGuard(user, bytes, doc); if (gate) throw gate; },
          checkRetainedCheckpointQuota(user)));
        if (saved instanceof Response) return saved;
        if (saved.changed) emit(user, { type: "page.changed", doc, page,
          revision: saved.state.revision.split(".")[0], origin: "client", originClientId: "api-text" });
        return json(saved.state, 200, headers);
      }

      if (pairedTitle && (req.method === "GET" || req.method === "PATCH")) {
        const headers = { "cache-control": "private, no-store" };
        const token = auth.via === "device" ? req.headers.get("x-device-token") : null;
        const id = pairedTitle[1]!;
        if (!token) return json({ error: "Device credential required" }, 403, headers);
        if (!isAuthority(id)) return json({ error: "Invalid notebook ID" }, 400, headers);
        const refusal = (status: string) => {
          if (status === "closed") return json({ error: "account-closed" }, 410, headers);
          if (status === "unauthorized") return json({ error: "Unauthorized" }, 401, headers);
          if (status === "excluded") return json({ error: "Document excluded from sync" }, 403, headers);
          if (status === "retention" || status === "changed" || status === "reused-request") {
            return json({ error: status }, 409, headers);
          }
          return json({ error: "Notebook unavailable" }, 404, headers);
        };
        if (req.method === "GET") {
          const title = store.readPairedNotebookTitle(user, id, token);
          return title.status === "ready"
            ? json({ name: title.name, stamp: title.stamp, generation: title.generation, authority: snapshotAuthority }, 200, headers)
            : refusal(title.status);
        }
        const payload = await readJson(req, 16 * 1024, touchDevice);
        if ("error" in payload) return payload.error;
        let body: Record<string, unknown> | undefined;
        try { body = JSON.parse(payload.text) ?? undefined; } catch { /* invalid request */ }
        const name = typeof body?.name === "string" ? body.name.trim() : "";
        if (!name || name.length > 256 || !name.isWellFormed() || !body || typeof body.requestId !== "string" || !isAuthority(body.requestId)
            || typeof body.expectedName !== "string" || !body.expectedName.isWellFormed()
            || typeof body.expectedStamp !== "number" || !Number.isSafeInteger(body.expectedStamp) || body.expectedStamp < 0
            || typeof body.expectedGeneration !== "string" || !/^[0-9a-f]{32}$/.test(body.expectedGeneration)
            || typeof body.authority !== "string" || !isAuthority(body.authority)) {
          return json({ error: "Invalid title precondition" }, 400, headers);
        }
        const result = store.renamePairedNotebook(user, id, token, {
          requestId: body.requestId, name, expectedName: body.expectedName, expectedStamp: body.expectedStamp,
          expectedGeneration: body.expectedGeneration, authority: body.authority,
        }, snapshotAuthority);
        if (result.status !== "renamed") return refusal(result.status);
        if (result.changed) emit(user, { type: "doc.list.changed" });
        return json({ name: result.name, stamp: result.stamp, generation: result.generation,
          replayed: result.replayed }, 200, headers);
      }

      const notebookTitle = /^\/api\/documents\/([^/]+)$/.exec(path);
      const notebookPages = /^\/api\/documents\/([^/]+)\/pages$/.exec(path);
      const pageTitle = /^\/api\/documents\/([^/]+)\/pages\/([^/]+)\/name$/.exec(path);
      if ((notebookTitle && req.method === "PATCH") || (pageTitle && req.method === "PATCH") ||
          (notebookPages && req.method === "POST")) {
        if (auth.via === "device") return json({ error: "Account credential required" }, 403);
        const payload = await readJson(req, 16 * 1024);
        if ("error" in payload) return payload.error;
        const body = JSON.parse(payload.text);
        if (auth.via === "apikey" && store.userForApiKey(apiKeyOf(req)!) !== user) return json({ error: "Unauthorized" }, 401);
        const excluded = excludedUpload(user, (notebookPages ?? notebookTitle ?? pageTitle)?.[1]);
        if (excluded) return excluded;
        if (notebookPages) {
          const id = notebookPages[1]!;
          if (typeof body?.id !== "string" || !isAuthority(body.id)) return json({ error: "Invalid page ID" }, 400);
          const result = store.appendNotebookPage(user, id, body.id, bytes => storageGuard(user, bytes, id));
          if (result instanceof Response) return result;
          if (result === 404) return json({ error: "Notebook unavailable" }, 404);
          if (result === 409) return json({ error: "This page could not be added to the notebook" }, 409);
          if (result === 410) return json({ error: "account-closed" }, 410);
          if (result === 201) emit(user, { type: "doc.list.changed" });
          return json({ pageId: body.id }, result);
        }
        const name = typeof body?.name === "string" ? body.name.trim() : "";
        if (!name || name.length > 256 || !name.isWellFormed()) return json({ error: "Enter a name up to 256 characters" }, 400);
        if (store.isAccountFenced(user)) return json({ error: "account-closed" }, 410);
        const updated = notebookTitle
          ? store.renameNotebook(user, notebookTitle[1]!, name)
          : store.renameNotebookPage(user, pageTitle![1]!, pageTitle![2]!, name);
        if (!updated) return json({ error: "Notebook or page unavailable" }, 404);
        emit(user, { type: "doc.list.changed" });
        return json({ ok: true });
      }

      const pageMetaMatch = /^\/api\/documents\/([^/]+)\/pages\/([^/]+)$/.exec(
        path,
      );
      if (pageMetaMatch && req.method === "PATCH") {
        const body = await readJson(req, MAX_JSON, touchDevice);
        if ("error" in body) return body.error;
        let template: unknown;
        try {
          template = (JSON.parse(body.text) as { template?: unknown })
            .template;
        } catch {
          return json({ error: "bad json" }, 400);
        }
        if (
          typeof template !== "string" ||
          template.length === 0 ||
          template.length > 128 ||
          template.includes("/") ||
          template.includes("..")
        ) {
          return json({ error: "bad template name" }, 400);
        }
        const ok = store.setPageTemplate(
          user,
          pageMetaMatch[1]!,
          pageMetaMatch[2]!,
          template,
        );
        if (!ok) return json({ error: "unknown doc/page" }, 404);
        emit(user, { type: "doc.list.changed" });
        return json({ ok: true });
      }

      const opsMatch = /^\/api\/documents\/([^/]+)\/pages\/([^/]+)\/(ops|ops-batch)$/.exec(
        path,
      );
      if (opsMatch) {
        const { doc, page } = pageParams(opsMatch);
        const endpoint = opsMatch[3];
        if (req.method === "POST") {
          const id = req.headers.get("x-op-batch-id");
          const guarded = endpoint === "ops-batch";
          const authority = guarded ? req.headers.get("x-weft-save-epoch") : null;
          if (guarded && !isAuthority(authority)) return refusedAuthority();
          if (guarded && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id ?? "")) {
            return json({ error: "invalid op batch ID" }, 400);
          }
          const body = await readBytes(req, MAX_RM, touchDevice);
          if ("error" in body) return body.error;
          type OpBody = { ops?: unknown; author?: unknown };
          let parsed: (OpBody & { baseSeq?: unknown; batch?: OpBody }) | null = null;
          let invalidJson = false;
          try {
            parsed = JSON.parse(new TextDecoder().decode(body.bytes));
          } catch {
            invalidJson = true;
          }
          const baseSeq = guarded ? parsed?.baseSeq : undefined;
          const validBase = typeof baseSeq === "number" && Number.isSafeInteger(baseSeq) && baseSeq >= 0;
          const append = () => {
            if (invalidJson) return json({ error: "invalid json" }, 400);
            if (guarded && !validBase) return json({ error: "invalid op batch base" }, 400);
            const payload = guarded ? parsed?.batch : parsed;
            if (guarded && (!payload || (payload.author !== null && typeof payload.author !== "string"))) {
              return json({ error: "invalid op batch author" }, 400);
            }
            if (!Array.isArray(payload!.ops))
              return json({ error: "ops must be an array" }, 400);
            if (guarded && payload!.ops.length === 0)
              return json({ error: "empty op batch" }, 400);
            if (payload!.ops.length > MAX_OPS_PER_POST)
              return json(
                {
                  error: `too many ops in one batch (max ${MAX_OPS_PER_POST})`,
                },
                400,
              );
            const ops: Uint8Array[] = [];
            for (const b of payload!.ops) {
              if (typeof b !== "string")
                return json({ error: "op must be base64" }, 400);
              const bytes = Buffer.from(b, "base64");
              if (guarded && (bytes.length === 0 || bytes.toString("base64") !== b))
                return json({ error: "invalid base64 op" }, 400);
              ops.push(new Uint8Array(bytes));
            }
            const author = typeof payload!.author === "string" ? payload!.author : null;
            const receiptStorage = guarded ? saveReceiptBytes(user, doc, page) : 0;
            store.seedSnapshotFromBlob(user, doc, page);
            {
              const g = storageGuard(
                user,
                ops.reduce((n, o) => n + o.length, receiptStorage),
                doc,
              );
              if (g) return g;
            }
            const range = store.appendBrowserOps(user, doc, page, ops, author, () => {
              const guard = storageGuard(user, receiptStorage, doc);
              if (guard) throw guard;
            });
            if (ops.length > 0) {
              // record a change row so the codec-dumb daemon pulls these
              // ops down to the tablet (it GETs /rm = reconstructed).
              // origin 'web' (never 'rmsyncd') so the daemon doesn't skip.
              store.recordOpChange(user, doc, page, "web");
            }
            return range;
          };
          let range;
          const receiptHeaders = guarded ? { "x-op-batch-id": id!, "x-weft-snapshot-authority": snapshotAuthority } : {};
          if (guarded) {
            try {
              const result = store.publishOpsOnce(user, doc, page, `${authority}:${id!.toLowerCase()}`, body.bytes, () => {
                const outcome = append();
                // Roll back a lazy base seed if its append fails the quota check.
                if (outcome instanceof Response) throw outcome;
                return outcome;
              }, validBase ? baseSeq : undefined, admitGuardedSaves && authority === snapshotAuthority);
              if (!admitGuardedSaves && result.kind !== "accepted") return guardedSaveUnavailable();
              if (result.kind === "wrong-epoch") return refusedAuthority();
              if (result.kind === "stale") return json({
                error: "snapshot base advanced", reason: "snapshot-base", currentSeq: result.currentSeq,
              }, 409, receiptHeaders);
              if (result.kind === "reused") return json({ error: "op batch ID already used", reason: "batch-id-reused" }, 409);
              if (result.duplicate) return json(result.range, 200, receiptHeaders);
              range = result.range;
            } catch (error) {
              if (error instanceof Response) return error;
              throw error;
            }
          } else {
            const result = nativeTextConvergence ? withCheckpointMetadataQuota(user, doc, page, append)
              : respondToAdmission(() => store.publishPage(user, doc, page, append));
            if (result instanceof Response) return result;
            range = result;
          }
          emit(user, {
            type: "ops.appended",
            doc,
            page,
            lastSeq: range.lastSeq,
          });
          return json(range, 200, receiptHeaders);
        }
        if (endpoint === "ops" && req.method === "GET") {
          seedSnapshotForRead(user, doc, page);
          const since = Number(url.searchParams.get("since") ?? 0);
          // Truncation-gap signal (#52): a cursor below the page's floor (the
          // highest op seq retention deleted) predates the retained log — a
          // normal 200 would hand back a GAPPED log and the client would
          // silently diverge. 410 tells it to re-bootstrap from the latest
          // snapshot instead. Keep-all pages have floor 0 and never hit this.
          const range = store.readOpPage(user, doc, page, since);
          const headers = { "x-weft-snapshot-authority": snapshotAuthority };
          if (range.truncated) {
            return json(
              {
                error:
                  "cursor predates the retained op log (truncated); re-bootstrap from the latest snapshot",
                floorSeq: range.floor,
              },
              410,
              headers,
            );
          }
          return json({
            ops: range.ops.map((r) => ({
              seq: r.seq,
              op: Buffer.from(r.op).toString("base64"),
              author: r.author,
              ts: r.ts,
            })),
            head: range.head,
            snapshotSeq: range.snapshotSeq,
            floor: range.floor,
          }, 200, headers);
        }
      }

      const snapshotRecovery = /^\/api\/snapshot-recovery(?:\/([^/]+))?$/.exec(path);
      if (snapshotRecovery && (req.method === "GET" || (req.method === "DELETE" && snapshotRecovery[1]))) {
        const headers = { "cache-control": "private, no-store" };
        if (auth.via === "device" || auth.via === "apikey") return json({ error: "Account session required" }, 403, headers);
        const id = snapshotRecovery[1];
        if (id !== undefined) {
          if (req.method === "DELETE") {
            if (!isAuthority(id) || !store.deleteLegacySnapshotRecovery(user, id)) {
              return json({ error: "not found" }, 404, headers);
            }
            return new Response(null, { status: 204, headers: { ...CORS, ...headers } });
          }
          const draft = isAuthority(id) ? store.readLegacySnapshotRecovery(user, id) : null;
          if (!draft) return json({ error: "not found" }, 404, headers);
          return new Response(draft.bytes as unknown as BodyInit, { headers: {
            ...CORS, ...headers, "content-type": "application/octet-stream", etag: quoteEtag(draft.sha256),
            "content-disposition": `attachment; filename="${id}.weft-snapshot"`,
          } });
        }
        const cursor = url.searchParams.get("before");
        const before = cursor === null ? Number.MAX_SAFE_INTEGER : Number(cursor);
        const doc = url.searchParams.get("doc"), page = url.searchParams.get("page");
        if ((cursor !== null && (!/^[1-9]\d*$/.test(cursor) || !Number.isSafeInteger(before))) ||
            (doc === null) !== (page === null) || doc === "" || page === "") {
          return json({ error: "invalid snapshot recovery query" }, 400, headers);
        }
        return json(store.listLegacySnapshotRecovery(user, before, doc, page), 200, headers);
      }

      // Snapshot channel (#45): whole-page compacted .rm at a version.
      const snapMatch =
        /^\/api\/documents\/([^/]+)\/pages\/([^/]+)\/(snapshot|snapshot-batch|snapshot-once)$/.exec(path);
      if (snapMatch) {
        const { doc, page } = pageParams(snapMatch);
        const endpoint = snapMatch[3];
        const isBatch = endpoint === "snapshot-batch";
        const isPlacement = endpoint === "snapshot-once";
        const accountSession = auth.via !== "device" && auth.via !== "apikey";
        if (isPlacement) {
          if (req.method !== "PUT") return json({ error: "not found" }, 404);
          const publication = req.headers.get("x-weft-publication-id");
          const expectedAuthority = req.headers.get("x-weft-snapshot-authority");
          const predecessor = req.headers.get("x-weft-publication-base");
          const assetHash = req.headers.get("x-weft-publication-asset-sha256");
          const base = Number(predecessor);
          if (auth.via === "device" || auth.via === "apikey") return json({ error: "Account session required" }, 403);
          const excluded = excludedUpload(user, doc);
          if (excluded) return excluded;
          if (!publication || !/^[a-f0-9-]{36}$/.test(publication) || !expectedAuthority || !/^[a-f0-9-]{36}$/.test(expectedAuthority) ||
              !predecessor || !/^\d+$/.test(predecessor) || !Number.isSafeInteger(base) ||
              !assetHash || !/^[a-f0-9]{64}$/.test(assetHash)) {
            return json({ error: "Invalid snapshot publication identity" }, 400);
          }
          const body = await readBytes(req, MAX_RM, touchDevice);
          if ("error" in body) return body.error;
          const saved = withCheckpointMetadataQuota(user, doc, page, () =>
            store.putSnapshotOnce(user, doc, page, body.bytes, publication!, base, assetHash!,
              expectedAuthority === snapshotAuthority, () => storageGuard(user, body.bytes.length)));
          if (saved instanceof Response || "rejected" in saved) {
            // This gate is only reachable after exact receipt lookup and
            // the same-authority, unpruned predecessor checks.
            const rejected = saved instanceof Response ? saved : saved.rejected;
            rejected.headers.set("x-weft-publication-status", "uncommitted-admission");
            return rejected;
          }
          if ("refused" in saved) return json({ code: saved.refused, error: "Cannot confirm this exact snapshot publication" }, 409);
          if (!saved.duplicate) emit(user, { type: "page.changed", doc, page, revision: `snap:${saved.seq}`, origin: "client", originClientId: req.headers.get("x-client-id") });
          return json({ seq: saved.seq, merged: saved.merged, authority: snapshotAuthority });
        }
          if (["x-weft-publication-id", "x-weft-snapshot-authority", "x-weft-publication-base", "x-weft-publication-asset-sha256"]
            .some(header => req.headers.has(header))) return json({ error: "Use the exact-publication route" }, 400);
        if (req.method === "POST" || (!isBatch && req.method === "PUT")) {
          const publicationId = req.headers.get("x-snapshot-publication-id");
          const base = req.headers.get("x-snapshot-base-seq");
          const textRequirement = req.headers.get("x-weft-native-text-convergence");
          const recoverable = textRequirement === "recoverable";
          if (textRequirement !== null && ((!recoverable && textRequirement !== "1") || !isBatch || req.method !== "POST")) {
            return json({ error: "invalid native text publication requirement" }, 400);
          }
          if (recoverable && !accountSession) return json({ error: "Account session required" }, 403);
          const nativeTextRequired = textRequirement !== null;
          const admitPublication = recoverable || (admitGuardedSaves && (!nativeTextRequired || nativeTextConvergence));
          let publication: SnapshotPublication | null = null;
          // A pause blocks new admission but leaves exact receipts readable.
          if (req.method === "POST") {
            const authority = req.headers.get("x-weft-save-epoch");
            if (!isAuthority(authority)) return refusedAuthority();
            const baseSeq = Number(base);
            const ordinaryBase = recoverable ? req.headers.get("x-base-revision") : null;
            if (
              publicationId === null ||
              !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(publicationId) ||
              base === null ||
              !/^\d+$/.test(base) ||
              !Number.isSafeInteger(baseSeq)
            ) {
              return json({ error: "invalid snapshot publication headers" }, 400);
            }
            if (recoverable && !/^ops:(0|[1-9]\d*)\+(0|[1-9]\d*)$/.test(ordinaryBase ?? "")) {
              return json({ error: "invalid recoverable snapshot basis" }, 400);
            }
            publication = { id: `${authority}:${publicationId.toLowerCase()}`, baseSeq, nativeTextRequired,
              ...(ordinaryBase !== null && { ordinaryBase }),
              mayPublish: admitPublication && authority === snapshotAuthority };
          }
          if (isBatch && req.headers.get("content-type") !== SNAPSHOT_BATCH_CONTENT_TYPE) {
            return json({ error: "unsupported snapshot batch format" }, 415);
          }
          const body = await readBytes(req, isBatch ? 2 * MAX_RM : MAX_RM, touchDevice);
          if ("error" in body) return body.error;
          let batch: ReturnType<typeof decodeSnapshotBatch> | undefined;
          if (isBatch) {
            try {
              batch = decodeSnapshotBatch(body.bytes);
            } catch {
              return json({ error: "invalid snapshot batch" }, 400);
            }
            if (
              batch.snapshot.length > MAX_RM ||
              batch.deltas.length > MAX_OPS_PER_POST ||
              body.bytes.length - batch.snapshot.length > MAX_RM
            ) return json({ error: "snapshot batch too large" }, 413);
          }
          const checkStorage = () => storageGuard(user, body.bytes.length + (publication ? saveReceiptBytes(user, doc, page) : 0), doc);
          const checkCheckpointStorage = checkRetainedCheckpointQuota(user);
          const baseRevision = req.method === "PUT" ? req.headers.get("x-base-revision") ?? "" : "";
          const result = respondToAdmission(() => nativeTextConvergence && accountSession && req.method === "PUT"
            ? store.publishLegacySnapshotWithRecovery(user, doc, page, body.bytes, baseRevision, checkStorage, checkCheckpointStorage)
            : store.publishSnapshot(user, doc, page, body.bytes, publication, checkStorage, batch, baseRevision, checkCheckpointStorage));
          const receiptHeaders = {
            "x-weft-snapshot-authority": snapshotAuthority,
            ...(publication && { "x-snapshot-publication-id": publicationId! }),
          };
          if (result instanceof Response) return result;
          if (result.kind === "account-fenced") return json({ error: "account-closed" }, 410, deletionHeaders);
          if (result.kind === "retained-refusal") {
            return json({ error: result.reason, recoveryId: result.id }, 422, {
              "cache-control": "private, no-store", "x-weft-snapshot-recovery-id": result.id,
            });
          }
          if (publication && !admitPublication && result.kind !== "accepted") return guardedSaveUnavailable();
          if (result.kind === "blocked") return result.response;
          if (result.kind === "wrong-epoch") return refusedAuthority();
          if (result.kind === "reused") {
            return json({ error: "snapshot publication ID already used", reason: "publication-id-reused" }, 409);
          }
          if (result.kind === "unproven-basis") {
            return json({ error: "snapshot basis no longer verifiable", reason: "snapshot-basis" }, 409, receiptHeaders);
          }
          if (result.kind === "stale") {
            return json({
              error: "snapshot base advanced", reason: "snapshot-base", currentSeq: result.currentSeq,
            }, 409, receiptHeaders);
          }
          const { seq, merged, duplicate } = result;
          if (!duplicate) emit(user, {
            type: "page.changed",
            doc,
            page,
            revision: `snap:${seq}`,
            origin: "client",
            originClientId: req.headers.get("x-client-id"),
          });
          // A publisher must adopt the merged result even when the relay removed ink.
          return json({ seq, merged }, 200, receiptHeaders);
        }
        if (!isBatch && req.method === "GET") {
          const textAliasSeq = url.searchParams.get("guarded-text-aliases");
          if (nativeTextConvergence && textAliasSeq !== null) {
            const seq = Number(textAliasSeq);
            if (!/^\d+$/.test(textAliasSeq) || !Number.isSafeInteger(seq) || seq <= 0) {
              return json({ error: "Invalid text checkpoint" }, 400);
            }
            const aliases = store.guardedTextAliases(user, doc, page, seq);
            if (!aliases) return json({ error: "Text checkpoint is no longer retained" }, 404);
            return json({ seq, aliases }, 200, {
              "cache-control": "private, no-store", "x-weft-snapshot-authority": snapshotAuthority,
              ...(admitGuardedSaves ? { "x-weft-guarded-save": "1" } : {}),
            });
          }
          // lazy blob->snapshot migration (5d): an op-mode client bootstrapping
          // a legacy blob page must receive its content, not a 404-empty page.
          if (!seedSnapshotForRead(user, doc, page)) {
            const legacy = store.readUnseededLegacyCheckpoint(user, doc, page);
            if (legacy) return new Response(legacy as unknown as BodyInit, { headers: {
              "content-type": "application/octet-stream", "cache-control": "private, no-store",
              "x-weft-snapshot-authority": snapshotAuthority, ...CORS,
            } });
          }
          const snap = store.latestSnapshotReference(user, doc, page, true);
          // 204, not 404: "no snapshot yet" is the NORMAL bootstrap answer
          // for ops-only and empty pages — a 404 makes the browser log a
          // console error on every page open (owner-reported noise)
          const privateHeaders = { ...CORS, "cache-control": "private, no-store", vary: "Accept-Encoding",
            "x-weft-snapshot-authority": snapshotAuthority,
            // Previously retained drafts remain browsable when capture is paused.
            ...(accountSession && { "x-weft-snapshot-recovery": "1" }),
            ...(admitGuardedSaves ? { "x-weft-guarded-save": "1" } : {}) };
          const snapshotCapabilities = {
            ...(admitGuardedSaves && nativeTextConvergence && { "x-weft-native-text-convergence": "1" }),
            ...(accountSession && { "x-weft-recoverable-snapshot": "1" }),
          };
          if (!snap) return new Response(null, { status: 204, headers: { ...privateHeaders, ...snapshotCapabilities } });
          // conditional GET: every client reconcile polls this endpoint, and
          // unconditionally shipping the full bytes re-downloaded megabytes
          // of snapshot the client already held on EVERY tick/echo (a real
          // slow-link saturator). Not newer than the client's seq -> 304.
          const headers = {
            "x-snapshot-seq": String(snap.seq),
            "x-snapshot-op-seq": String(snap.opSeq),
            "x-snapshot-revert": snap.revert ? "1" : "0",
            "x-snapshot-complete": snap.complete ? "1" : "0",
            ...privateHeaders,
          };
          const ifSeqGt = Number(req.headers.get("x-if-snapshot-seq-gt"));
          if (Number.isFinite(ifSeqGt) && snap.seq <= ifSeqGt) {
            return new Response(null, { status: 304, headers: { ...headers, ...snapshotCapabilities } });
          }
          const [encoding] = acceptedEncodings(req, ["br", "gzip", "identity"], ["br", "gzip"]);
          if (!encoding) return new Response(null, { status: 406, headers });
          const bytes = snap.readBytes();
          const responseHeaders = { "content-type": "application/octet-stream", ...headers, ...snapshotCapabilities };
          if (encoding === "identity") return new Response(bytes as unknown as BodyInit, { headers: responseHeaders });
          // Compress off the event loop; avoid buffering a second full snapshot.
          // Keep the faster Brotli setting for larger snapshots to bound compression work.
          const brotliQuality = bytes.byteLength <= 2 * 1024 * 1024 ? 5 : 2;
          const compressor = encoding === "br"
            ? createBrotliCompress({ params: { [zlib.BROTLI_PARAM_QUALITY]: brotliQuality } })
            : createGzip({ level: zlib.Z_BEST_SPEED });
          const stream = Readable.from([bytes]).pipe(compressor);
          return new Response(Readable.toWeb(stream) as unknown as BodyInit, {
            headers: { ...responseHeaders, "content-encoding": encoding },
          });
        }
      }

      // History + time-travel + revert (#51, D3). Built on the same op log
      // + snapshots — no separate history store. Per-user scoped (the `user`
      // from auth), so one user can never read/revert another's timeline.
      const historyMatch =
        /^\/api\/documents\/([^/]+)\/pages\/([^/]+)\/history$/.exec(path);
      if (historyMatch && req.method === "GET") {
        const { doc, page } = pageParams(historyMatch);
        seedSnapshotForRead(user, doc, page); // 5d: legacy blob = base
        // bounded response (keep-all logs grow forever): newest `limit` ops,
        // ascending; ?limit= clamped to [1, 5000], default 1000.
        const rawLimit = Number(url.searchParams.get("limit") ?? 1000);
        const limit = Number.isInteger(rawLimit)
          ? Math.max(1, Math.min(5000, rawLimit))
          : 1000;
        // `floor` (#52): points below it are unreachable (their ops were
        // truncated by retention) — a UI can grey out / hide restore for
        // them. 0 (keep-all, the default) = every point is reachable.
        return json({
          points: store.historyPoints(user, doc, page, limit),
          head: store.latestOpSeq(user, doc, page),
          floor: store.truncationFloor(user, doc, page),
        });
      }

      // State at a past op seq: the reconstructed .rm (+ overlay) at `seq`.
      // DELIBERATE public API surface (documented in docs/api-reference.md)
      // for third-party/api-key tooling — no first-party client calls it.
      const atMatch = /^\/api\/documents\/([^/]+)\/pages\/([^/]+)\/at$/.exec(
        path,
      );
      if (atMatch && req.method === "GET") {
        const { doc, page } = pageParams(atMatch);
        const seqParam = url.searchParams.get("seq");
        const seq = Number(seqParam);
        if (seqParam === null || !Number.isInteger(seq) || seq < 0) {
          return json({ error: "seq must be a non-negative integer" }, 400);
        }
        if (!seedSnapshotForRead(user, doc, page)) {
          const legacy = store.readUnseededLegacyCheckpoint(user, doc, page);
          if (legacy) return new Response(legacy as unknown as BodyInit, { headers: {
            "content-type": "application/octet-stream", "x-snapshot-op-seq": "0", ...CORS,
          } });
        }
        let state: ReturnType<typeof store.stateAt>;
        try {
          state = store.stateAt(user, doc, page, seq);
        } catch (e) {
          // Below the truncation floor (#52): the ops to rebuild this point
          // were deleted by retention — refuse rather than answer with a
          // wrong reconstruct.
          if (e instanceof BelowFloorError) {
            return json(
              {
                error:
                  "seq predates the retained history (ops truncated by retention)",
                floorSeq: e.floorSeq,
              },
              410,
            );
          }
          throw e;
        }
        // Return the framed snapshot container (rm + overlay), matching the
        // /snapshot channel's opaque layout, plus the op seq it reflects.
        // stateAt clamps seq>head to head, so report the EFFECTIVE seq — a
        // header advertising a seq that doesn't exist would mislead a
        // time-travel UI using it as a cursor.
        const effectiveSeq = Math.min(seq, store.latestOpSeq(user, doc, page));
        return new Response(
          encodeSnapshot(state.rm, state.overlay) as unknown as BodyInit,
          {
            headers: {
              "content-type": "application/octet-stream",
              "x-snapshot-op-seq": String(effectiveSeq),
              ...CORS,
            },
          },
        );
      }

      // Clear older history below the page's truncation floor. Live bytes
      // are untouched; lagging clients re-bootstrap via 410. The response
      // reports what was removed and whether older checkpoints remain.
      const clearMatch =
        /^\/api\/documents\/([^/]+)\/pages\/([^/]+)\/clear-history$/.exec(path);
      if (clearMatch && req.method === "POST") {
        const { doc, page } = pageParams(clearMatch);
        const result = store.clearPageHistory(user, doc, page);
        return json(result);
      }

      // Revert the live head to a past op seq (appends a no-op revert marker
      // then pins a checkpoint of that past state at the new head; keeps the
      // full log — the revert is itself revertible). Body: { toSeq }.
      const revertMatch =
        /^\/api\/documents\/([^/]+)\/pages\/([^/]+)\/revert$/.exec(path);
      if (revertMatch && req.method === "POST") {
        const { doc, page } = pageParams(revertMatch);
        const body = (await req.json().catch(() => ({}))) as {
          toSeq?: unknown;
          toSnapshot?: unknown;
        };
        if (witnessedAccountClosed(user)) return accountClosed();
        const result = withCheckpointMetadataQuota(user, doc, page, () => {
          store.seedSnapshotFromBlob(user, doc, page);
          // Restore to a stored CHECKPOINT by its snapshot seq. Op seqs cannot
          // address tablet-authored history (every daemon push folds a snapshot
          // at the same op head, typically 0), so checkpoint rows restore via
          // this branch; { toSeq } below stays for edit-run rows.
          if (body.toSnapshot !== undefined) {
            const snapSeq = Number(body.toSnapshot);
            if (!Number.isInteger(snapSeq) || snapSeq < 0) {
              return json(
                { error: "toSnapshot must be a non-negative integer" },
                400,
              );
            }
            const bytes = store.getSnapshotBytes(user, doc, page, snapSeq, true);
            if (!bytes) {
              return json(
                { error: "snapshot not found (it may have been pruned)" },
                404,
              );
            }
            {
              const g = storageGuard(user, bytes.length);
              if (g) return g;
            }
            const result = store.revertToSnapshot(user, doc, page, snapSeq);
            if (!result) return json({ error: "snapshot not found" }, 404);
            store.recordOpChange(user, doc, page, "web");
            return result;
          }
          const toSeq = Number(body.toSeq);
          if (!Number.isInteger(toSeq) || toSeq < 0) {
            return json({ error: "toSeq must be a non-negative integer" }, 400);
          }
          // A revert republishes the past state as a snapshot (~1 page of
          // .rm + overlay); budget it against quota like other snapshot writes.
          // Below the truncation floor (#52) stateAt refuses — map to 410 (the
          // point is unreachable; reverting to it would restore wrong bytes).
          let past: ReturnType<typeof store.stateAt>;
          try {
            past = store.stateAt(user, doc, page, toSeq);
          } catch (e) {
            if (e instanceof BelowFloorError) {
              return json(
                {
                  error:
                    "toSeq predates the retained history (ops truncated by retention)",
                  floorSeq: e.floorSeq,
                },
                410,
              );
            }
            throw e;
          }
          {
            const g = storageGuard(
              user,
              past.rm.length + JSON.stringify(past.overlay).length,
            );
            if (g) return g;
          }
          const result = store.revertTo(user, doc, page, toSeq);
          store.recordOpChange(user, doc, page, "web");
          return result;
        });
        if (result instanceof Response) return result;
        emit(user, {
          type: "page.changed",
          doc,
          page,
          revision: `ops:${result.newHead}`,
          origin: "client",
          originClientId: null,
        });
        return json({ snapshotSeq: result.snapshotSeq, opHead: result.opHead });
      }

      if (nativeInkOrigin && (nativeContinuation ? req.method === "POST" : ["GET", "POST", "PATCH", "PUT"].includes(req.method))) {
        const token = auth.via === "device" ? req.headers.get("x-device-token") : null;
        const { doc, page } = pageParams(nativeInkOrigin);
        const respond = <T>(data: T, status = 200) => json(data, status, nativeOriginHeaders);
        const refuse = (status: string) => respond({ error: status },
          status === "unauthorized" ? 401 : status === "excluded" ? 403 :
          status === "unknown-page" ? 404 : status === "closed" ? 410 : status === "unsupported-page" ? 422 : 409);
        const digest = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
        const uuid = (value: unknown): value is string => typeof value === "string" && isAuthority(value);
        const admit = (size: number) => {
          const blocked = storageGuard(user, size, doc);
          if (blocked) throw blocked;
        };
        if (!token) return refuse("excluded");
        if (!uuid(doc) || !uuid(page)) return respond({ error: "Invalid native origin path" }, 400);
        const ancestry = req.headers.get("x-weft-native-ancestry") ?? undefined;

        if (req.method === "GET" || req.method === "PUT") {
          const enrollment = req.headers.get("x-weft-native-enrollment");
          const capture = req.headers.get("x-weft-stock-capture");
          const sha256 = req.headers.get("x-weft-stock-sha256");
          if (!uuid(enrollment) || !uuid(capture) || !digest(sha256)) {
            return respond({ error: "Invalid native origin capture" }, 400);
          }
          // A committed receipt is a historical acknowledgement. It can be
          // looked up after restart without asserting a fresh editor save.
          if (req.method === "GET") {
            const receipt = store.readNativeInkOriginReceipt(user, doc, page, token, enrollment, capture, sha256);
            if (!receipt) return new Response(null, { status: 204, headers: nativeOriginHeaders });
            return receipt.status === "merged" ? respond(receipt) : refuse(receipt.status);
          }
          const grant = req.headers.get("x-weft-native-grant");
          if (!uuid(grant)) return respond({ error: "Native editor witness required" }, 400);
          const captureRequest = { enrollment, grant, capture, sha256, ...(ancestry !== undefined && { ancestry }) };
          const blocked = store.preflightWitnessedNativeInk(user, doc, page, token, captureRequest, snapshotAuthority);
          if (blocked) return refuse(blocked);
          const body = await readBytes(req, MAX_RM, touchDevice);
          if ("error" in body) return body.error;
          if (!body.bytes.length) return respond({ error: "Empty native origin capture" }, 400);
          const result = respondToAdmission(() => store.publishWitnessedNativeInk(
            user, doc, page, token, captureRequest, body.bytes, snapshotAuthority,
            admit, checkRetainedCheckpointQuota(user)));
          if (result instanceof Response) return result;
          if (result.status !== "merged") return refuse(result.status);
          const { changed, ...receipt } = result;
          if (changed) emit(user, { type: "page.changed", doc, page, revision: receipt.revision,
            origin: "xochitl", originClientId: null });
          return respond(receipt);
        }

        const body = await readJson(req, 4096, touchDevice);
        if ("error" in body) return body.error;
        let data: Record<string, unknown>;
        try {
          data = JSON.parse(body.text);
          if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error();
        } catch { return respond({ error: "Invalid native origin request" }, 400); }
        if (!uuid(data.authority) || !uuid(data.journalAnchor)) {
          return respond({ error: "Invalid native origin authority" }, 400);
        }
        const { authority, journalAnchor } = data;
        if (req.method === "POST") {
          const observed = data.observed === true;
          if (data.observed !== undefined && (!observed || ancestry === undefined || data.continuation !== undefined)) {
            return respond({ error: "Invalid observed native base" }, 400);
          }
          if (!uuid(data.requestId) || typeof data.baseRevision !== "string" ||
              (!/^ops:\d+\+\d+$/.test(data.baseRevision) && !(observed && data.baseRevision === data.baseSha256)) ||
              !digest(data.baseSha256)) {
            return respond({ error: "Invalid native origin enrollment" }, 400);
          }
          let continuation;
          if (nativeContinuation !== (observed || data.continuation !== undefined)) {
            return respond({ error: "Invalid native continuation route" }, 400);
          }
          if (data.continuation !== undefined) {
            const candidate = data.continuation as Record<string, unknown> | null;
            if (!candidate || !uuid(candidate.enrollmentId) || !uuid(candidate.captureId) || !digest(candidate.captureSha256)) {
              return respond({ error: "Invalid native continuation receipt" }, 400);
            }
            continuation = { enrollmentId: candidate.enrollmentId, captureId: candidate.captureId, captureSha256: candidate.captureSha256 };
          }
          const request = { requestId: data.requestId, journalAnchor,
            baseRevision: data.baseRevision, baseSha256: data.baseSha256, authority, ...(continuation && { continuation }),
            ...(observed && { observed: true as const }) };
          const result = respondToAdmission(() => store.enrollNativeInkOrigin(
            user, doc, page, token, request, snapshotAuthority, admit, ancestry));
          if (result instanceof Response) return result;
          if (result.status !== "enrolled") return refuse(result.status);
          return new Response(result.bytes as unknown as BodyInit, { headers: {
            ...nativeOriginHeaders, "content-type": "application/octet-stream",
            "x-weft-native-enrollment": request.requestId, "x-weft-native-marked-sha256": result.sha256,
            "x-weft-snapshot-authority": authority, "x-rm-revision": request.baseRevision,
            ...((continuation || observed) && { "x-weft-native-continuation": "1" }),
            ...(observed && { "x-weft-native-observed": "1" }),
            ...(ancestry !== undefined && { "x-weft-native-ancestry": ancestry }),
          } });
        }

        // The companion attests a currently observed, editor-attributed save
        // and an uninterrupted journal. Relay sequencing cannot verify disk
        // freshness; a stock arrival or unknown gap must use held intake.
        if (!uuid(data.enrollmentId) || !uuid(data.captureId) || !digest(data.captureSha256) ||
            typeof data.generation !== "number" || !Number.isSafeInteger(data.generation) || data.generation < 1 ||
            data.witness !== "editor-current-v1") {
          return respond({ error: "Invalid native editor witness" }, 400);
        }
        const result = store.grantNativeInkWitness(user, doc, page, token, {
          enrollmentId: data.enrollmentId, journalAnchor, captureId: data.captureId,
          captureSha256: data.captureSha256, generation: data.generation, authority, witness: data.witness,
          ...(ancestry !== undefined && { ancestry }),
        }, snapshotAuthority);
        return result.status === "granted" ? respond({ grantId: result.grantId, expiresAt: result.expiresAt, ancestry })
          : refuse(result.status);
      }

      if (stockNew && (req.method === "GET" || req.method === "PUT")) {
        const { doc, page } = pageParams(stockNew);
        const headers = { ...stockReceiptHeaders, "x-weft-stock-scope": "parents-v2" };
        const token = auth.via === "device" ? req.headers.get("x-device-token") : null;
        if (!token) return json({ error: "Device credential required" }, 403, headers);
        const digest = req.headers.get("x-weft-stock-sha256");
        const capture = req.headers.get("x-weft-stock-capture");
        if (!isAuthority(doc) || !isAuthority(page) || doc === page || !isAuthority(capture) ||
            !digest || !/^[0-9a-f]{64}$/.test(digest) || req.headers.get("x-weft-stock-parents") !== "root" ||
            req.headers.get("x-weft-stock-template") !== "Blank") return json({ error: "Invalid native notebook" }, 400, headers);
        const refusal = (status: ReturnType<typeof store.stockNotebookAdmission>) => {
          if (status === "unauthorized") return json({ error: status }, 401, headers);
          if (status === "closed" || status === "excluded") return json({ error: status }, 403, headers);
          if (status === "known") return json({ error: "Notebook already known" }, 409, headers);
          return null;
        };
        const blocked = refusal(store.stockNotebookAdmission(user, doc, token));
        if (blocked) return blocked;
        const capacity = storageGuard(user, 0, doc);
        if (capacity) return capacity;
        if (req.method === "GET") return new Response(null, { status: 204, headers });
        let title: string;
        try { title = decodeURIComponent(req.headers.get("x-weft-stock-title") ?? ""); }
        catch { return json({ error: "Invalid notebook name" }, 400, headers); }
        if (!title.trim() || title.length > 256 || /[\x00-\x1f\x7f]/u.test(title)) return json({ error: "Invalid notebook name" }, 400, headers);
        const times: { createdTime?: number; lastModified?: number; lastOpened?: number } = {};
        const rawTimes = req.headers.get("x-weft-stock-times");
        if (rawTimes !== null) {
          try {
            const values: unknown = JSON.parse(rawTimes);
            if (!Array.isArray(values) || values.length !== 3) throw Error();
            for (const [index, key] of (["createdTime", "lastModified", "lastOpened"] as const).entries()) {
              const value = values[index];
              if (value === null) continue;
              if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw Error();
              times[key] = value;
            }
          } catch { return json({ error: "Invalid notebook dates" }, 400, headers); }
        }
        const body = await readBytes(req, MAX_RM, touchDevice);
        if ("error" in body) return body.error;
        if (hash(body.bytes) !== digest) return json({ error: "Native page checksum mismatch" }, 400, headers);
        try { validateNative(body.bytes, "ordinary-ink"); }
        catch { return json({ error: "Unsupported native page" }, 422, headers); }
        const result = respondToAdmission(() => store.discoverStockNotebook(user, doc, page, token, title,
          times, capture, body.bytes, size => { const gate = storageGuard(user, size, doc); if (gate) throw gate; },
          checkRetainedCheckpointQuota(user)));
        if (result instanceof Response) return result;
        if (result !== "created") return refusal(result)!;
        emit(user, { type: "doc.list.changed" });
        return json({ id: doc, page, sha256: digest }, 201, headers);
      }

      if (stockNative && (req.method === "GET" || req.method === "PUT")) {
        const token = auth.via === "device" ? req.headers.get("x-device-token") : null;
        if (!token) return json({ error: "Device credential required" }, 403, stockReceiptHeaders);
        const { doc, page } = pageParams(stockNative);
        const captureId = req.headers.get("x-weft-stock-capture");
        if (!isAuthority(doc) || !isAuthority(page) || (req.method === "PUT" && !isAuthority(captureId))) {
          return json({ error: "Invalid stock capture identity" }, 400, stockReceiptHeaders);
        }
        const scope = req.headers.get("x-weft-stock-parents");
        const parents = scope === null ? null : scope === "root" ? [] : scope.split(",");
        if (parents && (parents.length > 128 || parents.includes(doc) || !parents.every(isAuthority) || new Set(parents).size !== parents.length)) {
          return json({ error: "Invalid stock folder scope" }, 400, stockReceiptHeaders);
        }
        const receiptHeaders = parents === null ? stockReceiptHeaders
          : { ...stockReceiptHeaders, "x-weft-stock-scope": "parents-v2" };
        const rejectedStockCapture = (reason: ReturnType<typeof store.stockNativeAdmission> | "reused-capture") => {
          if (reason === "unauthorized") return json({ error: "Unauthorized" }, 401, receiptHeaders);
          if (reason === "excluded") return json({ error: "Document excluded from sync" }, 403, receiptHeaders);
          if (reason === "unknown-page") return json({ error: "Unknown stock capture page", reason: "unknown-page" }, 404, receiptHeaders);
          if (reason === "retention") return json({ error: "Stock capture page is not resident" }, 409, receiptHeaders);
          if (reason === "reused-capture") return json({ error: "Stock capture identity reused" }, 409, receiptHeaders);
          return null;
        };
        if (req.method === "GET") {
          const sha256 = req.headers.get("x-weft-stock-sha256");
          let capture: { id: string; sha256: string } | undefined;
          if (captureId !== null || sha256 !== null) {
            if (!isAuthority(captureId) || !sha256 || !/^[0-9a-f]{64}$/.test(sha256)) {
              return json({ error: "Invalid stock capture identity or digest" }, 400, receiptHeaders);
            }
            capture = { id: captureId, sha256 };
          }
          const result = store.preflightStockNativePage(user, doc, page, token, parents, capture);
          if (!result) return new Response(null, { status: 204, headers: receiptHeaders });
          if ("sha256" in result) {
            return json({ status: result.status, captureId, sha256: result.sha256 }, 200, receiptHeaders);
          }
          return rejectedStockCapture(result.status)!;
        }
        const refusal = rejectedStockCapture(store.stockNativeAdmission(user, doc, page, token, parents));
        if (refusal) return refusal;
        if (!captureId) return json({ error: "Invalid stock capture identity" }, 400, receiptHeaders);
        const historical = req.headers.get("x-weft-stock-historical");
        if (historical !== null && historical !== "1") return json({ error: "Invalid stock capture mode" }, 400, receiptHeaders);
        const body = await readBytes(req, MAX_RM, touchDevice);
        if ("error" in body) return body.error;
        if (body.bytes.length === 0) return json({ error: "Empty stock capture" }, 400, receiptHeaders);
        const archiveOnly = parents !== null || historical === "1";
        const result = respondToAdmission(() => store.ingestStockNativePage(user, doc, page, token, captureId, body.bytes, archiveOnly, parents, size => {
          const blocked = storageGuard(user, size, doc);
          if (blocked) throw blocked;
        }, checkRetainedCheckpointQuota(user)));
        if (result instanceof Response) return result;
        if (result.status === "unauthorized" || result.status === "excluded" ||
            result.status === "unknown-page" || result.status === "retention" || result.status === "reused-capture") {
          return rejectedStockCapture(result.status)!;
        }
        if (result.status === "unsupported-page") return json({ error: "Stock capture cannot be archived" }, 422, receiptHeaders);
        if (result.changed) {
          emit(user, { type: "page.changed", doc, page, revision: store.deviceRevision(user, doc, page),
            origin: "xochitl", originClientId: null });
        }
        return json({ status: result.status, captureId, sha256: result.sha256 }, 200, receiptHeaders);
      }

      if (pageMatch?.[3]) {
        const { doc, page } = pageParams(pageMatch);
        const kind = pageMatch[3];
        const uploadBranch = kind === "native-branch" || scopedNative;
        const historyUpload = kind === "rm-with-history";
        if (kind === "rm" || uploadBranch || historyUpload) {
          if (req.method === "GET" && (kind === "rm" || scopedNative)) {
            if (scopedNative || pairedInbox) {
              if (auth.via !== "device") return json({ error: "Device credential required" }, 403);
              const excluded = excludedUpload(user, doc);
              if (excluded) return excluded;
            }
            if (!scopedNative && req.headers.get("x-weft-recovery") === "1" && auth.via === "device") {
              const basisRevision = pairedInbox ? req.headers.get("x-base-revision") : null;
              const basisSha = pairedInbox ? req.headers.get("x-weft-native-base-sha256") : null;
              const ancestry = pairedInbox ? req.headers.get("x-weft-native-ancestry") : null;
              let confirmed: { revision: string; sha256: string } | undefined;
              if (basisRevision !== null || basisSha !== null || ancestry !== null) {
                const token = req.headers.get("x-device-token");
                if (!token || !basisRevision || !basisSha || !/^[a-f0-9]{64}$/.test(basisSha)) {
                  return json({ reason: "missing-native-page-basis" }, 428);
                }
                const result = store.readNativeHistory(user, doc, page, token,
                  { revision: basisRevision, sha256: basisSha }, ancestry ?? undefined);
                if (result.status === "unauthorized") return json({ error: "unauthorized" }, 401);
                if (result.status === "ancestry-changed") return json({ reason: "native-ancestry-changed" }, 409);
                if (result.status === "basis-changed" || !result.page) return json({ reason: "missing-tablet-base" }, 412);
                confirmed = {
                  revision: result.page.revision,
                  sha256: new Bun.CryptoHasher("sha256").update(result.page.bytes).digest("hex"),
                };
              }
              const recovery = store.readRecoveryPage(user, doc, page,
                req.headers.get("x-weft-native-sha256"), confirmed ? null : req.headers.get("if-none-match"),
                { checkOverlayInk: pairedInbox });
              if (!recovery) return json({ error: "page not found" }, 404);
              if (confirmed && (recovery.body?.revision !== confirmed.revision || recovery.body.nativeSha256 !== confirmed.sha256)) {
                return json({ reason: "native-head-changed" }, 409);
              }
              const headers = {
                etag: recovery.etag, "cache-control": "private, no-store",
                vary: "X-Weft-Recovery, X-Weft-Native-Sha256, X-Weft-Paired-Inbox, Accept-Encoding",
                ...(pairedInbox && { "x-weft-paired-inbox": "1" }),
                ...(confirmed && { "x-weft-native-base-verified": "1" }),
                ...(confirmed && ancestry !== null && { "x-weft-native-ancestry": ancestry }),
                ...(confirmed && admitPaired && {
                  "x-weft-snapshot-authority": snapshotAuthority, "x-weft-native-continuation": "1",
                }),
              };
              if (!recovery.body) return new Response(null, {
                status: 304, headers: { ...CORS, ...headers },
              });
              const body = JSON.stringify(recovery.body);
              if (Buffer.byteLength(body) > MAX_RECOVERY_JSON) {
                return json({ error: "Recovery page exceeds size limit" }, 413, headers);
              }
              const [encoding] = acceptedEncodings(req, ["gzip", "identity"], ["gzip"]);
              if (!encoding) return new Response(null, { status: 406, headers });
              if (encoding === "gzip") {
                const compressed = Readable.from([body])
                  .pipe(createGzip({ level: zlib.Z_BEST_SPEED }));
                return new Response(Readable.toWeb(compressed) as unknown as ConstructorParameters<typeof Response>[0], {
                  headers: { ...CORS, ...headers, "content-type": "application/json", "content-encoding": "gzip" },
                });
              }
              return new Response(body, {
                headers: { ...CORS, ...headers, "content-type": "application/json" },
              });
            }
            // op-mode page (#45): materialize .rm from the op log for
            // the codec-dumb daemon; legacy pages serve the blob.
            const observation = scopedNative ? {
              "x-weft-snapshot-authority": snapshotAuthority, "cache-control": "private, no-store",
            } : auth.via === "device" ? { ...nativeSyncProofHeaders, ...(pairedInbox && {
              "x-weft-paired-inbox": "1", "cache-control": "private, no-store", vary: "Authorization, X-Weft-Paired-Inbox",
            }) } : {};
            const historyToken = !scopedNative && auth.via === "device" &&
              req.headers.get("x-weft-native-history") === "1" ? req.headers.get("x-device-token") : null;
            const basisRevision = historyToken ? req.headers.get("x-base-revision") : null;
            const basisSha = basisRevision ? req.headers.get("x-weft-native-base-sha256") : null;
            if (basisRevision && (!basisSha || !/^[a-f0-9]{64}$/.test(basisSha))) {
              return json({ reason: "missing-native-page-basis" }, 428, nativeHistoryHeaders);
            }
            if (historyToken) {
              const basis = basisRevision && basisSha ? { revision: basisRevision, sha256: basisSha } : undefined;
              const result = store.readNativeHistory(user, doc, page, historyToken, basis);
              if (result.status === "unauthorized") return json({ error: "unauthorized" }, 401);
              if (result.status === "basis-changed") return json({ reason: "missing-tablet-base" }, 412, nativeHistoryHeaders);
              if (!result.page) return new Response(null, { status: 404, headers: CORS });
              return new Response(result.page.bytes as unknown as BodyInit, {
                headers: {
                  "content-type": "application/octet-stream",
                  "x-rm-revision": result.page.revision,
                  ...nativeHistoryHeaders,
                  ...(basis && { "x-weft-native-base-verified": "1" }),
                  ...CORS,
                },
              });
            }
            if (store.isOpModePage(user, doc, page)) {
              const recon = store.reconstructDevicePage(user, doc, page);
              return new Response(recon.bytes as unknown as BodyInit, {
                headers: {
                  "content-type": "application/octet-stream",
                  "x-rm-revision": recon.revision,
                  ...observation,
                  ...CORS,
                },
              });
            }
            const stored = store.getPage(user, doc, page);
            if (!stored)
              return new Response(null, { status: 404, headers: CORS });
            return new Response(stored.bytes as unknown as BodyInit, {
              headers: {
                "content-type": "application/octet-stream",
                "x-rm-revision": stored.revision,
                ...observation,
                ...CORS,
              },
            });
          }
          if (req.method === "PUT") {
            const base = req.headers.get("x-base-revision") ?? "";
            const client = req.headers.get("x-client-id") ?? "unknown";
            const branchToken = uploadBranch ? req.headers.get("x-device-token") : null;
            const historyToken = !uploadBranch && auth.via === "device" &&
              (historyUpload || req.headers.get("x-weft-native-history") === "1")
              ? req.headers.get("x-device-token") : null;
            if (historyUpload && !historyToken) return json({ error: "Device credential required" }, 403);
            if (historyUpload && !req.headers.has("x-base-revision")) {
              return json({ reason: "missing-native-page-basis" }, 428, nativeHistoryHeaders);
            }
            const nativeProof = !uploadBranch && auth.via === "device" &&
                (historyUpload || req.headers.get("x-weft-native-sync-proof") === "1")
              ? {
                baseSha256: req.headers.get("x-weft-native-base-sha256"),
                ...(historyToken && { historyToken }),
              }
              : undefined;
            const proofHeaders = nativeProof?.historyToken ? nativeHistoryHeaders
              : nativeProof ? nativeSyncProofHeaders : undefined;
            let proof: NativeBranchProof | undefined;
            let nativeParents: string[] | undefined;
            if (uploadBranch) {
              if (auth.via !== "device" || !branchToken) return json({ error: "Device credential required" }, 403);
              const head = /^"(ops:\d+\+\d+)"$/.exec(req.headers.get("if-match") ?? "")?.[1];
              const baseSha256 = req.headers.get("x-weft-native-base-sha256") ?? "";
              if (!head || !/^[0-9a-f]{64}$/.test(baseSha256) ||
                  !/^(ops:\d+\+\d+|[0-9a-f]{64})$/.test(base)) {
                return json({ error: "Invalid native branch proof" }, 400);
              }
              proof = { head, baseSha256, deviceDigest: new Bun.CryptoHasher("sha256").update(branchToken).digest("hex") };
              if (scopedNative) {
                const expected = req.headers.get("x-weft-snapshot-authority");
                if (!isAuthority(expected)) return json({ error: "Invalid native branch authority" }, 400);
                proof.authority = { expected, current: snapshotAuthority };
                if (nativeParentsRequired) {
                  const scope = req.headers.get("x-weft-native-parents");
                  if (scope === null) return json({ error: "Missing native folder scope" }, 400);
                  nativeParents = scope === "root" ? [] : scope.split(",");
                  if (nativeParents.length > 128 || nativeParents.includes(doc) ||
                      !nativeParents.every(isAuthority) || new Set(nativeParents).size !== nativeParents.length) {
                    return json({ error: "Invalid native folder scope" }, 400);
                  }
                  proof.parents = nativeParents;
                }
              }
            }
            const body = await readBytes(req, MAX_RM, touchDevice);
            if ("error" in body) return body.error;
            // A tablet upload can spend time reading its body after authentication.
            const writeToken = branchToken ?? historyToken;
            if (writeToken && store.userForDeviceToken(writeToken) !== user) {
              return json({ error: "unauthorized" }, 401);
            }
            const sharedTablet = auth.via === "device" &&
              (store.hasMultipleDeviceClients(user) || store.requiresSharedTabletMerge(user, doc, page));
            // First upload (nothing to merge) is still a blob. The first
            // shared, changed write pins that exact common base before it
            // can be replaced. Single-tablet and opaque client paths stay as
            // they were.
            if (store.isOpModePage(user, doc, page) ||
                (sharedTablet && store.hasLegacyPage(user, doc, page))) {
              const guard = proof ? excludedUpload(user, doc) : uploadGuard(user, doc);
              if (guard) return guard;
              let result;
              try {
                const checkStorage = checkRetainedCheckpointQuota(user);
                result = proof
                  ? store.applyNativeBranch(user, doc, page, body.bytes, base, client, proof, () => {
                      if (nativeParents && branchToken) {
                        const reason = store.stockNativeAdmission(user, doc, page, branchToken, nativeParents);
                        if (reason) throw json({ error: reason }, reason === "excluded" ? 403 : 409);
                      }
                      const capacity = atCapacity(user);
                      if (capacity) throw capacity;
                    }, checkStorage)
                  : store.applyDevicePut(user, doc, page, body.bytes, base, client, checkStorage, sharedTablet, nativeProof);
              } catch (error) {
                if (error instanceof Response) return error;
                const textRefusal = nativeTextConvergence ? snapshotRefusalReason(error) : undefined;
                if (textRefusal || error instanceof SharedTabletBaseUnavailable || error instanceof SharedTabletInkConflict) {
                  // Older daemons treat 409 as permission to fetch a different
                  // page. A 422 keeps the tablet edit; the current revision
                  // binds a new daemon's deferred pull to this exact relay head.
                  const currentRevision = store.isOpModePage(user, doc, page)
                    ? store.deviceRevision(user, doc, page) : store.getPage(user, doc, page)?.revision;
                  if (textRefusal) return json({ error: textRefusal, reason: textRefusal, currentRevision }, 422);
                  const missing = error instanceof SharedTabletBaseUnavailable;
                  return json({
                    error: missing ? "Tablet edit needs its original revision"
                      : "A tablet reused an ink ID for a different stroke",
                    reason: missing ? "missing-tablet-base" : "ambiguous-tablet-ink",
                    currentRevision,
                  }, 422, proofHeaders);
                }
                throw error;
              }
              if (result.changed) {
                emit(user, {
                  type: "page.changed",
                  doc,
                  page,
                  revision: result.revision,
                  origin: auth.via === "device" ? "xochitl" : "client",
                  originClientId: auth.via === "device" ? null : client,
                });
                emit(user, {
                  type: "ops.appended",
                  doc,
                  page,
                  lastSeq: store.latestOpSeq(user, doc, page),
                });
              }
              // merged: the stored state holds content the tablet's bytes
              // lack (server-side union of concurrent web edits) — the
              // daemon pulls right back so the tablet converges now.
              if ("branchSha256" in result) {
                return json({ revision: result.revision, merged: result.merged, branchSha256: result.branchSha256,
                  ...(proof?.authority ? { authority: proof.authority.expected } : {}),
                });
              }
              return json({
                revision: result.revision, merged: result.merged,
                ...("nativeSha256" in result && { nativeSha256: result.nativeSha256 }),
              }, 200, proofHeaders);
            }
            if (uploadBranch) return json({ error: "native-base-unproven" }, 422);
            const guard = storageGuard(user, body.bytes.length, doc);
            if (guard) return guard;
            const result = store.putPage(
              user,
              doc,
              page,
              base,
              body.bytes,
              client,
              nativeProof !== undefined,
              nativeProof?.historyToken,
            );
            if ("conflict" in result) {
              if (result.authorizationChanged) return json({ error: "unauthorized" }, 401);
              if (nativeProof && (result.modeChanged || base.startsWith("ops:"))) {
                return json({
                  reason: "missing-tablet-base", currentRevision: result.conflict,
                }, 422, proofHeaders);
              }
              return json(
                { error: "stale-revision", currentRevision: result.conflict },
                409,
              );
            }
            emit(user, {
              type: "page.changed",
              doc,
              page,
              revision: result.revision,
              origin: auth.via === "device" ? "xochitl" : "client",
              originClientId: auth.via === "device" ? null : client,
            });
            return json({
              revision: result.revision,
              ...(nativeProof && { nativeSha256: result.revision }),
            }, 200, proofHeaders);
          }
        }
        if (kind === "overlay") {
          if (req.method === "GET") {
            // op-mode page (#45): the authoritative overlay lives in the
            // op/snapshot channel, not the legacy sidecar (op clients never
            // call putOverlay). Reconstruct it from the log at the current
            // head — mirroring how GET /rm materializes op-mode .rm. Legacy
            // blob pages still serve the sidecar. (Detach is a client-local
            // reconcile decision that is never shipped, so it is correctly
            // absent here.)
            if (store.isOpModePage(user, doc, page)) {
              return json(store.overlayAtHead(user, doc, page));
            }
            const stored = store.getOverlay(user, doc, page);
            return new Response(stored ?? '{"shapes":[]}', {
              headers: { "content-type": "application/json", ...CORS },
            });
          }
          if (req.method === "PUT") {
            const body = await readJson(req, MAX_JSON, touchDevice);
            if ("error" in body) return body.error;
            { const g = storageGuard(user, body.text.length, doc); if (g) return g; }
            store.putOverlay(user, doc, page, body.text);
            return json({ ok: true });
          }
        }
      }

      return new Response("not found", { status: 404, headers: CORS });
  };
  const server = Bun.serve<WSData>({
    port: opts.port ?? 8080,
    // Bind host. Set HOST=127.0.0.1 when a tunnel/proxy is the only public path
    // so the plaintext port never faces the internet. Default 0.0.0.0.
    ...(process.env.HOST ? { hostname: process.env.HOST } : {}),
    idleTimeout: 120,
    async fetch(req, srv) {
      try {
        const result = await handleRequest(req, srv);
        const owner = witnessedRequestUsers.get(req);
        if (owner && store.isAccountFenced(owner)) {
          void result?.body?.cancel().catch(() => {});
          return accountClosed();
        }
        return result;
      } finally {
        const user = writingAccount.get(req);
        if (user) {
          const remaining = writes.get(user)! - 1;
          if (remaining) writes.set(user, remaining);
          else writes.delete(user);
        }
      }
    },
    // Keep request failures in the relay logs and respond with JSON.
    error(err) {
      if (isRetentionQuotaError(err)) return json({ error: "Account storage is full", reason: "quota", class: "account" }, 507);
      if (err instanceof SnapshotUnavailable) {
        return json({ error: "Current page checkpoint is unavailable" }, 503);
      }
      if (err instanceof CheckpointUnavailableError) {
        console.error("weft-cloud: checkpoint unavailable", err.cause);
        return json({ error: "required checkpoint is unavailable; try again after it is restored" }, 503);
      }
      if (err instanceof UnsupportedEraseFold) {
        return json({ error: "unresolved-checkpoint-fold" }, 422);
      }
      if (err instanceof NativeBranchConflict) {
        if (err.reason === "native-authority-changed") return json({ error: err.reason }, 409);
        return json({ error: err.reason }, err.reason === "native-head-changed" ? 412 : 422);
      }
      if (err instanceof PageTextError) return json({ error: err.message }, err.status);
      const snapshotRefusal = snapshotRefusalReason(err);
      if (snapshotRefusal) return json({ error: snapshotRefusal }, 422);
      if (err instanceof SnapshotImageConflict) {
        return json({ error: "unresolved-image-merge" }, 422);
      }
      if (err instanceof SceneEraseAuthorConflict) {
        return json({ error: "unresolved-scene-erase-author" }, 422);
      }
      if (err instanceof InkIdentityConflict) {
        return json({ error: "ambiguous-tablet-ink" }, 422);
      }
      if (err instanceof StorageHeadroomError) return physicalCapacityPause();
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
    websocket: {
      open(ws) {
        if (stopping || store.isAccountFenced(ws.data.userId)) {
          ws.close(1008, "account closed");
          return;
        }
        const set = sockets.get(ws.data.userId) ?? new Set();
        // Per-user connection cap (abuse guard): sockets hold server memory
        // and fanout work, and nothing else bounded how many one account
        // could open. Real usage is a handful (tabs + the daemon); the
        // default cap is far above that. Newest-in loses: the client sees a
        // policy close code and can back off; existing sessions are never
        // dropped in favor of a flood.
        if (set.size >= MAX_WS_PER_USER) {
          counters.rate429++;
          ws.close(4429, "too many connections for this account");
          return;
        }
        set.add(ws);
        sockets.set(ws.data.userId, set);
        // While the connection is held open, periodically (a) refresh the
        // credential's last_used — the client authenticates ONCE at connect, so
        // an idle-but-connected tablet (#52) or API client (#66) would otherwise
        // read "days ago"; and (b) re-validate it: userForDeviceToken/
        // userForApiKey return null once the row is deleted (revoke or stale
        // prune), so we close the socket — a backstop to the immediate
        // close-on-revoke above (#65). Browser sockets have neither credential.
        const dt = ws.data.deviceToken;
        const ak = ws.data.apiKey;
        const refresh = dt
          ? () => {
              if (!store.userForDeviceToken(dt)) ws.close();
            }
          : ak
            ? () => {
                if (!store.userForApiKey(ak)) ws.close();
              }
            : null;
        if (refresh) {
          refresh();
          wsTimers.set(ws, setInterval(refresh, 60_000));
        }
      },
      message() {},
      close(ws) {
        sockets.get(ws.data.userId)?.delete(ws);
        const t = wsTimers.get(ws);
        if (t) {
          clearInterval(t);
          wsTimers.delete(ws);
        }
      },
    },
  });

  const port = server.port;
  if (port === undefined) throw new Error("Cloud relay requires a TCP listener");
  console.log(`weft-cloud listening on :${port}`);
  if (selfHostEnabled()) {
    console.log(
      "weft-cloud: self-host mode (shared-password login via WEFT_PASSWORD)",
    );
  } else if (!process.env.CLERK_SECRET_KEY && !process.env.CLOUD_DEV_USER) {
    console.warn(
      "weft-cloud: no auth configured. Set WEFT_PASSWORD (self-host) or CLERK_SECRET_KEY (hosted).",
    );
  }
  const stop = () => {
    if (stopping) return;
    stopping = true;
    deletion?.stop();
    syncWindow.close();
    if (backupTimer) clearInterval(backupTimer);
    if (changesPruneTimer) clearInterval(changesPruneTimer);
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

import type { SQL } from "bun";
import { appendPack, inventoryTag, isStream, notifyChanges, type PackContext } from "./packs";
import { readJson } from "./request";

const allowance = 64 << 20;
const maxLinks = 128;
const maxGrants = 4096;
const headers = { "cache-control": "private, no-store", "referrer-policy": "no-referrer" };
const digest = (value: string) => Bun.SHA256.hash(value, "hex");
const hash = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const json = (data: unknown) => Response.json(data, { headers });
function fail(status: number, error: string): never {
  throw Response.json({ error }, { status, headers });
}

function fields(value: unknown, keys: string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

export async function initializeShares(sql: SQL) {
  await sql`CREATE TABLE IF NOT EXISTS share_grants (
    user_id text NOT NULL,
    stream text COLLATE "C" NOT NULL,
    token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[a-f0-9]{64}$'),
    role text NOT NULL CHECK (role IN ('view', 'edit')),
    pending text CHECK (pending ~ '^[a-f0-9]{64}$'),
    bytes bigint NOT NULL DEFAULT 0 CHECK (bytes >= 0),
    PRIMARY KEY (user_id, stream),
    FOREIGN KEY (user_id, stream) REFERENCES pack_streams (user_id, stream) ON DELETE CASCADE
  )`;
  await sql`ALTER TABLE share_grants ADD COLUMN IF NOT EXISTS pending text CHECK (pending ~ '^[a-f0-9]{64}$')`;
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS share_reservations
    ON share_grants (user_id, pending) WHERE pending IS NOT NULL`;
  await sql`CREATE TABLE IF NOT EXISTS reviewed_writes (
    user_id text NOT NULL,
    stream text COLLATE "C" NOT NULL,
    request_id text NOT NULL,
    fingerprint text NOT NULL,
    PRIMARY KEY (user_id, request_id),
    FOREIGN KEY (user_id, stream) REFERENCES pack_streams (user_id, stream) ON DELETE CASCADE
  )`;
}

// The initial lookup identifies the account to lock. It never authorizes a read
// or write by itself. The hosted server invokes revalidate in that transaction.
export async function authorizeShare(req: Request, sql: SQL) {
  const token = /^Bearer (weft_share_[a-f0-9]{64})$/.exec(req.headers.get("authorization") ?? "")?.[1];
  if (!token) return null;
  const fingerprint = digest(token);
  const [grant] = await sql`SELECT user_id, stream FROM share_grants JOIN pack_streams USING (user_id, stream)
    WHERE token_hash = ${fingerprint} AND pending IS NULL AND shared AND NOT shared_closed`;
  if (!grant) return null;
  const user: string = grant.user_id;
  const allowedStream: string = grant.stream;
  return {
    user, allowedStream,
    async revalidate(tx: SQL, write: boolean): Promise<number> {
      const [current] = await tx`SELECT role, share_generation FROM share_grants JOIN pack_streams USING (user_id, stream)
        WHERE user_id = ${user} AND stream = ${allowedStream} AND token_hash = ${fingerprint}
          AND pending IS NULL AND shared AND NOT shared_closed FOR SHARE`;
      if (!current || write && current.role !== "edit") fail(403, "access denied");
      return Number(current.share_generation);
    },
    async charge(tx: SQL, delta: number, staging = false) {
      if (!Number.isSafeInteger(delta) || delta <= 0) fail(400, "invalid charge");
      const [funded] = staging
        ? await tx`SELECT 1 FROM share_grants WHERE user_id = ${user} AND stream = ${allowedStream}
            AND role = 'edit' AND bytes + (SELECT coalesce(sum(octet_length(o.bytes)+64),0)
              FROM pack_objects o WHERE o.user_id = ${user} AND o.stream = ${allowedStream}
                AND o.expires_at > statement_timestamp()) <= ${allowance - delta} FOR SHARE`
        : await tx`UPDATE share_grants SET bytes = bytes + ${delta} WHERE user_id = ${user} AND stream = ${allowedStream}
            AND role = 'edit' AND bytes <= ${allowance - delta} RETURNING 1`;
      if (!funded) fail(507, "shared editing limit reached");
    },
  };
}

async function create(req: Request, ctx: PackContext) {
  const body = await readJson(req, 1024);
  // Same-origin browser GETs can omit Origin. Preserve the owner check
  // for listing by offering an explicit read operation over POST as well.
  if (fields(body, ["list"]) && body.list === true) return list(ctx);
  const grant = ["stream", "role", "tokenHash"];
  if (!fields(body, grant) &&
      !(fields(body, [...grant, "pending"]) && hash(body.pending)) &&
      !(fields(body, [...grant, "pending", "snapshot"]) && hash(body.pending) && body.snapshot === true && body.role === "view"))
    fail(400, "invalid grant");
  const { stream, role, tokenHash, pending = null, snapshot = false } = body;
  if (!isStream(stream) || (role !== "view" && role !== "edit") || !hash(tokenHash)) fail(400, "invalid grant");
  const { user } = ctx;
  return ctx.transaction(true, async tx => {
    const result = { stream, role, generation: 1 };
    const [retry] = await tx`SELECT 1 FROM share_grants JOIN pack_streams USING (user_id, stream)
      WHERE user_id = ${user} AND stream = ${stream} AND token_hash = ${tokenHash} AND role = ${role}
        AND pending IS NOT DISTINCT FROM ${pending} AND shared_snapshot = ${snapshot} AND shared AND NOT shared_closed`;
    if (retry) return json(result);
    const [count] = await tx`SELECT count(*)::int AS total, count(*) FILTER (WHERE pending IS NULL AND NOT shared_closed)::int AS active
      FROM share_grants JOIN pack_streams USING (user_id, stream) WHERE user_id = ${user}`;
    if (count.total >= maxGrants || count.active >= maxLinks) fail(429, "too many links");
    // A grant can only attach to a brand new address. Existing owner streams
    // (including retired links) must never be turned into shared streams.
    const [created] = await tx`INSERT INTO pack_streams (user_id, stream, shared, share_generation, shared_snapshot)
      VALUES (${user}, ${stream}, true, 1, ${snapshot}) ON CONFLICT DO NOTHING RETURNING 1`;
    if (!created) fail(409, "grant unavailable");
    const [added] = await tx`INSERT INTO share_grants (user_id, stream, role, token_hash, pending)
      VALUES (${user}, ${stream}, ${role}, ${tokenHash}, ${pending}) ON CONFLICT DO NOTHING RETURNING 1`;
    if (!added) fail(409, "grant unavailable");
    return json(result);
  });
}

async function close(tx: SQL, user: string, stream: string) {
  const [closed] = await tx`UPDATE pack_streams SET shared_closed = true
    WHERE user_id = ${user} AND stream = ${stream} AND shared AND NOT shared_closed RETURNING 1`;
  return !!closed;
}

async function reviewed(req: Request, ctx: PackContext) {
  const body = await readJson(req, 8 << 20);
  const required = ["target", "saves", "expected", "revoke", "requestId"];
  if (!fields(body, required) && !fields(body, [...required, "finalize"])) fail(400, "invalid publication");
  const { target, saves, expected, revoke, requestId, finalize } = body;
  if (!isStream(target) || !Array.isArray(saves) || saves.length !== 1 || !hash(requestId) ||
      !Array.isArray(expected) || expected.length > 32 || !Array.isArray(revoke) ||
      revoke.length > 16 || new Set(revoke).size !== revoke.length) fail(400, "invalid publication");
  const tags = new Map<string, string>();
  for (const pair of expected) {
    if (!fields(pair, ["stream", "tag"]) || !isStream(pair.stream) || !hash(pair.tag) || tags.has(pair.stream))
      fail(400, "invalid selection");
    tags.set(pair.stream, pair.tag);
  }
  if (!tags.has(target) || revoke.some(s => s === target || !tags.has(s))) fail(400, "invalid selection");
  let catalogue: { target: string; saves: unknown[] } | undefined;
  if (finalize !== undefined) {
    if (!fields(finalize, ["target", "saves"]) || !isStream(finalize.target) || !tags.has(finalize.target) ||
        finalize.target === target || revoke.includes(finalize.target) ||
        !Array.isArray(finalize.saves) || finalize.saves.length !== 1) fail(400, "invalid publication");
    catalogue = { target: finalize.target, saves: finalize.saves };
  }
  const { user } = ctx;
  const fingerprint = digest(JSON.stringify(body));
  const response = await ctx.transaction(true, async (tx, admit, generation) => {
    // The owner write lock covers every affected stream. Check the receipt
    // first so that a lost reply remains retriable after later notebook edits.
    const [prior] = await tx`SELECT fingerprint FROM reviewed_writes
      WHERE user_id = ${user} AND request_id = ${requestId}`;
    if (prior) {
      if (prior.fingerprint !== fingerprint) fail(409, "request changed");
      return json({ ok: true });
    }
    let projection = false, source = false;
    for (const [stream, tag] of tags) {
      if (stream !== target) await admit(0, stream);
      const [address] = await tx`SELECT shared, shared_closed FROM pack_streams
        WHERE user_id = ${user} AND stream = ${stream}`;
      if (stream === catalogue?.target && address?.shared) fail(403, "access denied");
      if (stream === target) projection = !!address?.shared;
      else if (address && !address.shared) source = true;
      if (address?.shared_closed || await inventoryTag(tx, user, stream) !== tag) fail(412, "refresh review");
    }
    // The owner can also publish one audience update against an exact
    // private branch and audience selection. Never mix this with lifecycle
    // changes or a publication to another recipient.
    if (projection && (tags.size !== 2 || !source || revoke.length || catalogue)) fail(403, "access denied");
    // A browser reserves a fresh audience while it builds the projection.
    // Until the guarded encrypted directory save commits, even possession
    // of the new credential confers no access and consumes no active slot.
    const [reserved] = await tx`SELECT stream, shared_snapshot, revision FROM share_grants JOIN pack_streams USING (user_id, stream)
      WHERE user_id = ${user} AND pending = ${requestId}`;
    if (reserved) {
      if (projection || !source || catalogue || revoke.length || !tags.has(reserved.stream) ||
          reserved.shared_snapshot && Number(reserved.revision) !== 1) fail(412, "refresh review");
      const [count] = await tx`SELECT count(*)::int AS active FROM share_grants JOIN pack_streams USING (user_id, stream)
        WHERE user_id = ${user} AND pending IS NULL AND NOT shared_closed`;
      if (count.active >= maxLinks) fail(429, "too many links");
      await tx`UPDATE share_grants SET pending = NULL WHERE user_id = ${user} AND stream = ${reserved.stream}`;
    }
    for (const stream of revoke) {
      if (!await close(tx, user, stream)) fail(412, "refresh review");
    }
    const { inserted } = await appendPack(tx, ctx, admit, generation, target, saves);
    if (inserted !== 1) fail(409, "publication already exists");
    // The auxiliary encrypted save advances the common basis or archives
    // the branch. Both saves and any link closures must commit together.
    if (catalogue) {
      const result = await appendPack(tx, ctx, admit, generation, catalogue.target, catalogue.saves);
      if (result.inserted !== 1) fail(409, "publication already exists");
    }
    await tx`INSERT INTO reviewed_writes (user_id, stream, request_id, fingerprint)
      VALUES (${user}, ${target}, ${requestId}, ${fingerprint})`;
    return json({ ok: true });
  }, target);
  notifyChanges(user, target);
  if (catalogue) notifyChanges(user, catalogue.target);
  for (const stream of revoke) notifyChanges(user, stream);
  return response;
}

export async function handleShares(req: Request, ctx: PackContext): Promise<Response | undefined> {
  const url = new URL(req.url);
  const path = url.pathname;
  if (path !== "/api/shares" && path !== "/api/shares/access" && path !== "/api/shares/merge") return;
  if (url.search) fail(400, "unexpected query");
  const { user } = ctx;
  if (path === "/api/shares/access") {
    const stream = ctx.allowedStream;
    if (ctx.via !== "share" || !stream || req.method !== "GET") fail(403, "access denied");
    return ctx.transaction(false, async (tx, _, generation) => {
      const [grant] = await tx`SELECT role FROM share_grants WHERE user_id = ${user} AND stream = ${stream}`;
      if (!grant) fail(403, "access denied");
      return json({ stream, role: grant.role, generation });
    });
  }
  if (!ctx.owner || (ctx.via !== "clerk" && ctx.via !== "selfhost")) fail(403, "owner required");
  if (path === "/api/shares/merge") {
    if (req.method !== "POST") fail(405, "method not allowed");
    return reviewed(req, ctx);
  }
  if (req.method === "POST") return create(req, ctx);
  if (req.method === "DELETE") {
    const body = await readJson(req, 1024);
    if ((!fields(body, ["stream"]) && !(fields(body, ["stream", "pending"]) && hash(body.pending)))
        || !isStream(body.stream)) fail(400, "invalid grant");
    const { stream, pending } = body;
    const response = await ctx.transaction(true, async (tx, admit) => {
      if (pending) {
        // Only an unactivated reservation can be discarded. Activation clears
        // pending under the same owner lock, including on a lost response.
        // Cascade the staged objects, projection and receipts, then retain
        // the retired address and token hash so late retries stay closed.
        const [abandoned] = await tx`DELETE FROM pack_streams p USING share_grants g
          WHERE p.user_id=${user} AND p.stream=${stream} AND p.shared AND NOT p.shared_closed
            AND g.user_id=p.user_id AND g.stream=p.stream AND g.pending=${pending}
          RETURNING p.bytes, p.share_generation, p.shared_snapshot, g.token_hash, g.role`;
        if (!abandoned) return json({ ok: true });
        await admit(-Number(abandoned.bytes), stream);
        await tx`INSERT INTO pack_streams (user_id,stream,shared,shared_closed,share_generation,shared_snapshot)
          VALUES (${user},${stream},true,true,${abandoned.share_generation},${abandoned.shared_snapshot})`;
        await tx`INSERT INTO share_grants (user_id,stream,role,token_hash,pending)
          VALUES (${user},${stream},${abandoned.role},${abandoned.token_hash},${pending})`;
        return json({ ok: true });
      }
      await close(tx, user, stream);
      return json({ ok: true });
    });
    notifyChanges(user, stream);
    return response;
  }
  if (req.method !== "GET") fail(405, "method not allowed");
  return list(ctx);
}

function list(ctx: PackContext) {
  const { user } = ctx;
  return ctx.transaction(false, async tx => {
    const grants = await tx`SELECT stream, role, share_generation::int AS generation
      FROM share_grants JOIN pack_streams USING (user_id, stream)
      WHERE user_id = ${user} AND pending IS NULL AND shared AND NOT shared_closed ORDER BY stream`;
    return json({ grants });
  });
}

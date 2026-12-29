import type { SQL } from "bun";
import { importPage } from "./legacy-read";
import { handlePacks, inventoryTag, inventoryTags, isStream, type PackContext, subscribeChanges } from "./packs";
import { readBytes, readJson } from "./request";
import type { SyncWindow } from "./sync-window";
import { checkStream, type Usage } from "./usage";

const invalid = () => Response.json({ error: "Invalid library request" }, { status: 400 });
const changed = () => Response.json({ error: "Notebook changed" }, { status: 409 });
const missing = () => Response.json({ error: "not found" }, { status: 404 });
const tabletOnly = () => Response.json({ error: "Tablet required" }, { status: 403 });
const hash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

async function ensurePrivate(tx: SQL, user: string, stream: string) {
  if (!(await tx`SELECT 1 FROM pack_streams WHERE user_id=${user} AND stream=${stream} AND NOT shared AND revision>0`).length) {
    throw missing();
  }
}

// Inventory and the first history read leave 14 attachment requests in
// one browser preview. Count distinct live objects, never staging or old
// rollback pins. Stop at the 15th match in this owner and stream.
function manyObjects(tx: SQL) {
  return tx`EXISTS (SELECT 1 FROM pack_objects o WHERE o.user_id=s.user_id AND o.stream=s.stream
      AND o.active_refs>0 OFFSET 14 LIMIT 1)`;
}

function previewVersion(req: Request) {
  switch (req.headers.get("accept")) {
    case "application/vnd.weft.covers+json": return 0;
    case "application/vnd.weft.covers+json; version=4": return 4;
  }
}

async function changes(req: Request, ctx: PackContext) {
  const have = await readJson(req, 128 << 10);
  if (!Array.isArray(have) || have.length > 512 || !have.length || have.some(row =>
    !Array.isArray(row) || row.length !== 2 || !isStream(row[0]) || row[1] !== null && !hash(row[1]))) throw invalid();
  const streams: string[] = have.map(row => row[0]);
  const unique = new Set(streams);
  if (unique.size !== streams.length) throw invalid();
  const current = () => ctx.transaction(false, async tx => {
    const held = await tx<{library:string}[]>`SELECT library FROM sync_window WHERE user_id=${ctx.user}
      AND library IN (SELECT jsonb_array_elements_text(${streams}::jsonb)) AND state!='online'
      AND (state!='returning' OR device IS DISTINCT FROM ${ctx.device ?? ""})`;
    const blocked = new Set(held.map(row => row.library));
    const tags = await inventoryTags(tx, ctx.user, streams);
    const changed = streams.filter((stream,i) => !blocked.has(stream) && tags[i] !== have[i][1]);
    const version = previewVersion(req);
    if (!ctx.owner || version === undefined) return changed;
    // Only an owner with the current revision can offer a missing preview.
    const same = new Map(streams.flatMap((stream, i) =>
      !blocked.has(stream) && tags[i] === have[i][1] ? [[stream, tags[i]] as const] : []));
    const needed: string[] = [], available: string[] = [];
    if (same.size) {
      const candidates = await tx<{stream: string; tip: string | null}[]>`SELECT s.stream,c.tip FROM pack_streams s
        LEFT JOIN encrypted_covers c ON c.user_id=s.user_id AND c.library=s.stream
          AND (${version === 0} OR c.renderer>=${version} AND c.renderer_id=c.id)
        WHERE s.user_id=${ctx.user} AND NOT s.shared AND s.revision>0
          AND (${version === 4} OR s.bytes>4194304 OR ${manyObjects(tx)})
          AND s.stream IN (SELECT jsonb_array_elements_text(${[...same.keys()]}::jsonb))`;
      for (const row of candidates) (row.tip === same.get(row.stream) ? available : needed).push(row.stream);
    }
    return { changed, needed, available };
  });
  const seconds = 9;
  const preference = `wait=${seconds}`;
  if (ctx.via !== "device" || !ctx.device || req.headers.get("prefer") !== preference)
    return Response.json(await current());

  // Subscribe before reading. A commit racing a query must wake the next
  // iteration even when the query has not yet released its connection.
  let notice = Promise.withResolvers<void>();
  const wake = () => notice.resolve();
  const unsubscribe = subscribeChanges(ctx.user, { streams: unique, wake });
  if (!unsubscribe) return Response.json(await current());
  const headers = { "Preference-Applied": preference };
  let done = req.signal.aborted;
  const stop = () => { done = true; unsubscribe(); wake(); };
  const deadline = setTimeout(stop, seconds * 1000);
  req.signal.addEventListener("abort", stop, { once: true });
  try {
    while (!done) {
      // A hint carries no authority. Check the device, sync window and
      // tags together, then release the transaction before waiting.
      const answer = await current();
      if (!Array.isArray(answer) || answer.length) return Response.json(answer, { headers });
      await notice.promise;
      notice = Promise.withResolvers<void>();
    }
    // Idle clients do one read per poll. The next poll also covers
    // commits made by a different relay process without a local hint.
    return Response.json([], { headers });
  } finally {
    clearTimeout(deadline);
    req.signal.removeEventListener("abort", stop);
    unsubscribe();
  }
}

async function reports(req: Request, ctx: PackContext, root: string) {
  const { user, device } = ctx;
  if (req.method === "GET") {
    if (!ctx.owner) return Response.json({ error: "Sign in to see tablets" }, { status: 403 });
    return ctx.transaction(false, async tx => {
      const rows = await tx`SELECT c.id AS device,r.bytes,r.observed_at::float8 AS at
        FROM credentials c JOIN accounts a USING(user_id) LEFT JOIN tablet_reports r
        ON r.user_id=c.user_id AND r.device=c.id WHERE c.user_id=${user} AND c.kind='device'
        AND c.generation=a.generation AND (r.library IS NULL OR r.library=${root})
        ORDER BY c.created_at DESC,c.id`;
      return Response.json(rows.map((row: { device:string; at:number; bytes:Buffer|null }) => ({
        device: row.device,
        ...(row.bytes && { ageMs: Math.max(0, Date.now() - row.at), sealed: row.bytes.toString("hex") }),
      })));
    }, root);
  }
  if (req.method !== "PUT") throw missing();
  if (!device) throw tabletOnly();
  const bytes = await readBytes(req, 66);
  if (!(bytes[0] === 1 && bytes.length === 50 || bytes[0] === 2 && bytes.length === 66)) throw invalid();
  return ctx.transaction(true, async (tx, _, generation) => {
    if (req.headers.get("x-weft-generation") !== String(generation)) throw changed();
    await ensurePrivate(tx, user, root);
    await tx`INSERT INTO tablet_reports VALUES (${user},${device},${root},${Date.now()},${Buffer.from(bytes)})
      ON CONFLICT(user_id,device) DO UPDATE SET bytes=excluded.bytes,library=excluded.library,observed_at=excluded.observed_at`;
    return new Response(null, { status: 204 });
  }, root);
}

async function covers(req: Request, ctx: PackContext, library: string, usage: Usage, browser = false) {
  const { user } = ctx;
  if (req.method === "GET") {
    return ctx.transaction(false, async tx => {
      await checkStream(tx, user, library);
      const [row] = await tx`SELECT id,tip,bytes FROM encrypted_covers WHERE user_id=${user} AND library=${library}`;
      if (!row) throw missing();
      if (Bun.SHA256.hash(row.bytes, "hex") !== row.id) {
        await tx`DELETE FROM encrypted_covers WHERE user_id=${user} AND library=${library} AND id=${row.id}`;
        return missing();
      }
      const etag = '"' + row.id + '"';
      const hit = req.headers.get("if-none-match") === etag;
      return new Response(hit ? null : row.bytes, { status: hit ? 204 : 200,
        headers: { etag, "x-base-revision": row.tip, "content-type": "application/octet-stream" } });
    }, library);
  }
  if (req.method !== "PUT") throw missing();
  if (browser && !ctx.owner) throw Response.json({ error: "Owner required" }, { status: 403 });
  if (!browser && !ctx.device) throw tabletOnly();
  const tip = req.headers.get("x-base-revision");
  if (!hash(tip) || !req.headers.has("x-weft-directory")) throw changed();
  const cap = browser ? 256 << 10 : 4 << 20;
  const data = await readBytes(req, cap + 57);
  const overhead = data[0] === 1 ? 41 : data[0] === 2 ? 57 : 0;
  if (!overhead || data.length < overhead) throw invalid();
  if (data.length > cap + overhead) throw browser ? Response.json({ error: "too large" }, { status: 413 }) : invalid();
  const id = Bun.SHA256.hash(data, "hex");
  return ctx.transaction(true, async (tx, _, generation) => {
    await checkStream(tx, user, library);
    await ensurePrivate(tx, user, library);
    if (req.headers.get("x-weft-generation") !== String(generation) || tip !== await inventoryTag(tx, user, library)) throw changed();
    const renderer = browser ? previewVersion(req) ?? 0 : 4;
    const [old] = await tx`SELECT tip,id,CASE WHEN renderer_id=id THEN renderer ELSE 0 END AS renderer,
      octet_length(bytes)+512 AS size,sha256(bytes)=decode(id,'hex') AS intact
      FROM encrypted_covers WHERE user_id=${user} AND library=${library}`;
    if (browser && old?.intact && old.tip === tip && old.renderer >= renderer) return new Response(null, { status: 204 });
    if (old?.intact && req.headers.get("if-none-match") === "*") return new Response(null, { status: 412 });
    if (old?.intact && old.id === id && old.tip === tip && old.renderer === renderer) return new Response(null, { status: 204 });
    const { bytes, limit } = await usage.report(user, tx);
    // The transaction already holds this account's exclusive lock. Cache
    // pressure in one tenant must not preclude previews for other owners.
    const [account] = await tx`SELECT cover_bytes::float8 AS used FROM accounts WHERE user_id=${user}`;
    const growth = data.length + 512 - (old?.size ?? 0);
    const own = account.used + growth;
    if (growth > 0 && (own > 64 << 20 || limit && own + bytes > limit ||
        !usage.hasSpace(data.length * 2 + (32 << 20)))) {
      throw Response.json({ error: "Cover cache full" }, { status: 507 });
    }
    await tx`INSERT INTO encrypted_covers(user_id,library,tip,id,bytes,renderer,renderer_id)
      VALUES (${user},${library},${tip},${id},${Buffer.from(data)},${renderer},${id})
      ON CONFLICT(user_id,library) DO UPDATE SET tip=excluded.tip,id=excluded.id,bytes=excluded.bytes,
        renderer=excluded.renderer,renderer_id=excluded.id`;
    if (growth > 0) await usage.admission(tx, user, growth, false, true);
    return new Response(null, { status: 204 });
  }, library);
}

export async function encryptedRoute(req: Request, ctx: PackContext, usage: Usage, window: SyncWindow,
                                     confirmPlan: () => Promise<void>): Promise<Response> {
  const url = new URL(req.url);
  if (url.pathname === "/api/encrypted/v3/import" && req.method === "GET") {
    if (process.env.WEFT_LEGACY_IMPORT === "0") throw missing();
    return ctx.transaction(false, async tx => Response.json(await importPage(tx, ctx.user, url.searchParams.get("after"), url.searchParams.get("library"))));
  }
  if (url.pathname === "/api/encrypted/v3/changes" && req.method === "POST") return changes(req, ctx);
  const match = /^\/api\/encrypted\/v3\/([a-f0-9]{32})\/(window|missing-covers|sizes|cover|browser-cover|status)$/.exec(url.pathname);
  if (!match) {
    const response = await handlePacks(req, ctx);
    if (!response) throw missing();
    if (url.pathname.endsWith("/inventory")) {
      if (await window.tracks(ctx.user)) response.headers.set("x-weft-window","1");
      if (process.env.WEFT_LEGACY_IMPORT === "0") response.headers.set("x-weft-legacy-import","retired");
    }
    return response;
  }
  const root = match[1]!, op = match[2];
  if (op === "status") return reports(req, ctx, root);
  if (op === "browser-cover") {
    if (req.method !== "PUT") throw missing();
    return covers(req, ctx, root, usage, true);
  }
  if (op === "cover") return covers(req, ctx, root, usage);
  if (req.method !== "POST") throw missing();
  const input = await readJson(req, 1 << 20);
  if (op === "window") {
    if (ctx.device && window.confirmingOffload(ctx.user, ctx.device, root, input)) await confirmPlan();
    return Response.json(await window.handle(ctx, root, input));
  }
  const preview = op === "missing-covers";
  if (preview && !ctx.device) throw tabletOnly();
  if (!Array.isArray(input) || input.length > (preview ? 48 : 8192) ||
      input.some((scope, i) => !isStream(scope) || i && input[i-1] >= scope)) throw invalid();
  const version = previewVersion(req);
  const sources = !preview && ctx.owner && input.length <= 256 && version !== undefined;
  return ctx.transaction(false, async tx => {
    const rows = await tx`SELECT q.scope,s.bytes::float8 AS n,c.id,w.state,
      ${sources} AND s.bytes<=4194304 AND ${manyObjects(tx)} AS many,
      c.tip=encode(s.tag,'hex') AS current,
      (${!version} OR c.renderer>=${version ?? 0} AND c.renderer_id=c.id) AS compatible,
      ${sources} AND EXISTS (SELECT 1 FROM pack_checkpoints p
          WHERE p.user_id=s.user_id AND p.stream=s.stream) AS checkpoint FROM
      jsonb_array_elements_text(${input}::jsonb) WITH ORDINALITY q(scope,ord)
      LEFT JOIN pack_streams s ON s.user_id=${ctx.user} AND s.stream=q.scope AND s.revision>0 AND NOT s.shared
      LEFT JOIN encrypted_covers c ON c.user_id=${ctx.user} AND c.library=q.scope
      LEFT JOIN sync_window w ON w.user_id=${ctx.user} AND w.library=q.scope ORDER BY q.ord`;
    return Response.json(rows.flatMap((row: {
      scope:string; n:number|null; id:string|null; state:string|null;
      many:boolean; current:boolean|null; compatible:boolean|null; checkpoint:boolean;
    }): unknown[] => {
      const online = !row.state || row.state === "online";
      if (preview) return online && !row.id ? [row.scope] : [];
      if (!online || row.n === null) return [null];
      // Owners with a matching sheet renderer can use a current preview
      // for any book. Older readers only expect this for many attachments.
      if (sources && version === 4 && !row.many && row.n <= 4194304 && row.current && row.compatible)
        return [{ cover: row.n, renderable: true }];
      // The total includes old saves and off-page objects. A verified
      // checkpoint can leave only a small cover and a few recent saves.
      if (sources && version === 4 && row.n > 4194304 && row.checkpoint && !(row.current && row.compatible))
        return [{ cover: row.n, checkpoint: true, ...(row.current && { prior: row.id }) }];
      if (sources && row.many) {
        // A previous renderer can have a valid PDF or tablet image. Only
        // the reader can tell. Prefer a cheap page over an outdated raster.
        if (row.current) {
          if (row.compatible) return [{ cover: row.n }];
          return [row.checkpoint ? {cover:row.n, checkpoint:true} : {cover:row.n, prior:row.id}];
        }
        // A checkpoint can reconstruct the first sheet without downloading
        // images from later pages. Without one, wait for the owner's preview.
        if (!row.checkpoint) return [null];
      }
      return [row.n];
    }));
  }, root);
}

import type { SQL } from "bun";
import {
  check, checkpoint, CHUNK, fail, fields, isId, isStream, prepare, privateHeaders, requested, sha,
} from "./pack-codec";
import {
  authority, type Charge, commit, commitStreams, getObject, inventory, inventoryTag, type PackContext, publishCheckpoint, read, stage,
} from "./pack-store";
import { readBytes, readJson } from "./request";

export { isStream };
export { type Charge, containsSave, exportPacks, initializePacks, inventoryTag, inventoryTags, type PackContext, pruneStaged, streamProof } from "./pack-store";

const json = (value: unknown) => Response.json(value, { headers: privateHeaders });
const denied = () => fail(403, "Access denied");
const owner = (ctx: PackContext) => ctx.owner && (ctx.via === "clerk" || ctx.via === "selfhost");

export async function appendPack(tx: SQL, ctx: PackContext, admit: Charge,
  generation: number, stream: string, entries: unknown) {
  const batch = prepare(stream, entries);
  return commit(tx, ctx, admit, stream, await authority(tx, ctx, stream, generation, true), batch, false);
}

// For an open notebook the receiver usually lacks only the last few
// saves. Accept a small list of contiguous writer prefixes as a read
// hint. A hole, a long backlog or an older client keeps normal paging.
// Authority, range reads and the encrypted packets are identical.
function recent(prefix: string | null, have: { writer: string; ranges: [number, number][] }[]) {
  if (!prefix || prefix.length > 2048 || have.length > 32) return;
  const seen = new Map<string, number>();
  let entries: unknown;
  try { entries = JSON.parse(prefix); } catch { return; }
  if (!Array.isArray(entries) || !entries.length || entries.length > 32) return;
  for (const row of entries) {
    if (!Array.isArray(row) || row.length !== 2 || !isId(row[0]) || seen.has(row[0]) ||
        !Number.isSafeInteger(row[1]) || row[1] < 1) return;
    seen.set(row[0], row[1]);
  }
  let count = 0;
  const want = [];
  for (const { writer, ranges } of have) {
    if (ranges.length !== 1 || ranges[0]![0] !== 1) return;
    const prior = seen.get(writer) ?? 0, end = ranges[0]![1];
    if (prior >= end) continue;
    count += end - prior;
    if (count > 16) return;
    want.push({ writer, ranges: [[prior + 1, end]] });
  }
  if (count) return requested(want);
}

export async function handlePacks(req: Request, ctx: PackContext): Promise<Response | undefined> {
  const url = new URL(req.url);
  if (url.pathname === "/api/encrypted/v3/commit") {
    if (!owner(ctx) && ctx.via !== "apikey") denied();
    if (req.method !== "POST") fail(405, "Method not allowed");
    check(!url.search && !req.headers.has("x-weft-directory") && !req.headers.has("if-match"),
      "Use per-stream inventory tags");
    const { items } = fields(await readJson(req, 8 << 20), "items");
    check(Array.isArray(items) && items.length && items.length <= 128);
    const seen = new Set<string>();
    const writes = items.map(item => {
      const { stream, save, tag } = fields(item, "stream save tag");
      check(isStream(stream) && !seen.has(stream) && (tag === null || isId(tag)));
      seen.add(stream);
      return { stream, tag, entry: prepare(stream, [save])[0]! };
    });
    await ctx.transaction(true, (tx, admit, generation) => commitStreams(tx, ctx, admit, generation, writes));
    for (const stream of seen) notifyChanges(ctx.user, stream);
    return json({ ok: true });
  }
  const match = /^\/api\/encrypted\/v3\/([^/]+)\/(inventory|events|read|append|replace|checkpoints|agreement|objects\/[^/]+)$/.exec(url.pathname);
  if (!match) return;
  const [, stream, op] = match;
  check(isStream(stream) && op && !url.search, "Invalid encrypted route");
  if (ctx.via === "share" && ctx.allowedStream !== stream) denied();

  const get = req.method === "GET";
  const post = req.method === "POST";
  const view = <T>(fn: (tx: SQL, state: StreamState) => Promise<T>) =>
    ctx.transaction(false, async (tx, _, generation) =>
      fn(tx, await authority(tx, ctx, stream, generation)), stream);
  if (op === "inventory" && get) {
    return view(async (tx, { generation, revision, tag }) => {
      const state = await inventory(tx, ctx.user, stream, tag);
      const want = recent(req.headers.get("x-weft-have"), state.have);
      const page = want && await read(tx, ctx.user, stream, want, false);
      const reply = json({ generation, ...state, ...(page && { page }) });
      reply.headers.set("x-weft-inline", "1");
      reply.headers.set("x-weft-revision", String(revision));
      return reply;
    });
  }
  if (op === "events" && get) {
    return events(req.signal, ctx.user, stream, () => view(async (_, state) => state),
      req.headers.get("accept") === "text/event-stream; weft=revision");
  }
  if (op === "agreement" && post) {
    if (ctx.via === "share" || !owner(ctx) && !["device", "apikey"].includes(ctx.via)) denied();
    const { writer, generation, tag, sealed } = fields(await readJson(req, 2048), "writer generation tag sealed");
    check(isId(writer) && isId(tag) && Number.isSafeInteger(generation) && typeof sealed === "string"
      && /^(?:[0-9a-f]{2}){41,512}$/.test(sealed));
    const user = ctx.user;
    return ctx.transaction(true, async (tx, _, current) => {
      // Never create a stream or advance its revision for a comparison.
      const [row] = await tx`SELECT shared, encode(tag, 'hex') AS tag FROM pack_streams
        WHERE user_id=${user} AND stream=${stream} FOR UPDATE`;
      if (!row || row.shared || !row.tag) denied();
      if (generation !== current || tag !== row.tag) fail(409, "Different selection");
      await tx`DELETE FROM pack_agreements WHERE user_id=${user} AND stream=${stream}
        AND (tag <> ${tag} OR generation <> ${current})`;
      const peers = await tx`SELECT writer, generation::float8 AS generation, tag, encode(sealed,'hex') AS sealed
        FROM pack_agreements WHERE user_id=${user} AND stream=${stream} AND writer <> ${writer}
        ORDER BY seen_at DESC,writer LIMIT 4`;
      if (peers.length === 4) await tx`DELETE FROM pack_agreements WHERE user_id=${user}
        AND stream=${stream} AND writer=${peers[3].writer}`;
      await tx`INSERT INTO pack_agreements(user_id,stream,writer,generation,tag,sealed)
        VALUES(${user},${stream},${writer},${current},${tag},decode(${sealed},'hex'))
        ON CONFLICT(user_id,stream,writer) DO UPDATE SET sealed=excluded.sealed,seen_at=clock_timestamp()`;
      return json({ peers });
    },stream);
  }
  if (op === "read" && post) {
    const { want, headers } = fields(await readJson(req, 1 << 20), "want headers");
    check(headers === undefined || typeof headers === "boolean");
    const ranges = requested(want);
    return view(async tx => json(await read(tx, ctx.user, stream, ranges, !!headers)));
  }
  if (op.startsWith("objects/")) {
    const id = op.slice(8);
    check(isId(id));
    if (get) {
      const bytes = await view(tx => getObject(tx, ctx.user, stream, id));
      return new Response(new Uint8Array(bytes), { headers: { ...privateHeaders, "content-type": "application/octet-stream" } });
    }
    if (req.method === "PUT") {
      const data = await readBytes(req, CHUNK);
      check(data.length && sha(data) === id, "Invalid object digest");
      await ctx.transaction(true, async (tx, admit, current) => {
        const { generation } = await authority(tx, ctx, stream, current, true);
        await stage(tx, ctx.user, stream, generation, admit, id, data);
      }, stream);
      return json({ ok: true });
    }
  }
  if (op === "checkpoints" && post) {
    if (!owner(ctx) && ctx.via !== "device") denied();
    const publication = checkpoint(stream, await readJson(req, 512 << 10));
    await ctx.transaction(true, async (tx, admit, current) => {
      const { generation } = await authority(tx, ctx, stream, current, true);
      await publishCheckpoint(tx, ctx.user, stream, generation, admit, publication, req.headers.get("if-match"));
    }, stream);
    return json({ ok: true });
  }
  if ((op === "append" || op === "replace") && post) {
    const replace = op === "replace";
    if (replace && !owner(ctx)) denied();
    const { saves } = fields(await readJson(req, 8 << 20), "saves");
    const batch = prepare(stream, saves, replace);
    const guard = req.headers.get("if-match");
    await ctx.transaction(true, async (tx, admit, generation) => {
      const state = await authority(tx, ctx, stream, generation, true);
      if (guard !== null && guard !== (state.tag ?? await inventoryTag(tx, ctx.user, stream))) fail(412, "History changed");
      await commit(tx, ctx, admit, stream, state, batch, replace);
    }, stream);
    notifyChanges(ctx.user, stream);
    return json({ ok: true });
  }
  fail(405, "Method not allowed");
}

type Listener = { streams: ReadonlySet<string>; wake: () => void };
const listeners = new Map<string, Set<Listener>>();
let total = 0;

// A single device poll can cover a whole batch. Charge one connection
// against the same account and process limits as an event stream.
export function subscribeChanges(user: string, listener: Listener) {
  const group = listeners.get(user) ?? new Set<Listener>();
  if (total >= 1024 || group.size >= 16) return;
  group.add(listener);
  listeners.set(user, group);
  total++;
  return () => {
    if (!group.delete(listener)) return;
    total--;
    if (!group.size) listeners.delete(user);
  };
}

// Notify only after the enclosing transaction commits. A wake-up is local
// and carries no data. Each connection must recheck its own authority before
// reporting a change. The database revision covers other processes too.
export function notifyChanges(user: string, stream?: string) {
  for (const listener of listeners.get(user) ?? []) {
    if (!stream || listener.streams.has(stream)) listener.wake();
  }
}

type StreamState = Awaited<ReturnType<typeof authority>>;

async function events(signal: AbortSignal, user: string, stream: string, current: () => Promise<StreamState>, tagged: boolean) {
  let { revision } = await current();
  if (signal.aborted) return new Response(null, { status: 204 });
  let stop: () => void, cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      let timer: ReturnType<typeof setTimeout>;
      let done = false, busy = false, dirty = false;
      let last = performance.now(), nextCheck = 0;
      const unsubscribe = subscribeChanges(user, {
        streams: new Set([stream]),
        wake() {
          if (done || dirty) return;
          dirty = true;
          if (!busy) schedule(0);
        },
      });
      if (!unsubscribe) fail(429, "Too many event subscriptions");
      function schedule(ms: number) {
        clearTimeout(timer);
        timer = setTimeout(checkRevision, Math.max(ms, Math.ceil(nextCheck - performance.now())));
      }
      async function checkRevision() {
        if (done) return;
        if (!controller.desiredSize) {
          // Never hold a connection or accumulate events for a slow reader.
          if (performance.now() - last >= 30_000) stop();
          else schedule(1000);
          return;
        }
        // An isolated edit need not wait for a burst. Limit subsequent
        // hints to one authority check per window, including in-flight wakes.
        nextCheck = performance.now() + 25;
        busy = true;
        dirty = false;
        let changed = false;
        try {
          const next = await current();
          if (done) return;
          changed = next.revision !== revision;
          if (changed || performance.now() - last >= 9500) {
            // Identify an already verified inventory without adding a database
            // read. Repackaging changes the revision even if the tag is stable.
            const hint = tagged && isId(next.tag) && Number.isSafeInteger(next.generation) &&
              Number.isSafeInteger(next.revision) ? ` ${next.generation}.${next.revision}.${next.tag}` : "";
            controller.enqueue(Buffer.from(changed ? `data: changed${hint}\n\n` : ": keepalive\n\n"));
            revision = next.revision;
            last = performance.now();
          }
        } catch {
          stop();
        } finally {
          busy = false;
          // Coalesce a burst, then sample once more to close the write race.
          // Idle clients need a heartbeat and a cross-process check only.
          if (!done) schedule(dirty ? 0 : changed ? 1000 : 10_000);
        }
      }
      stop = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", stop);
        unsubscribe();
        if (!cancelled) controller.close();
      };
      signal.addEventListener("abort", stop, { once: true });
      controller.enqueue(Buffer.from(": connected\n\n"));
      schedule(1000);
    },
    cancel() { cancelled = true; stop(); },
  });
  return new Response(body, {
    headers: { ...privateHeaders, "content-type": "text/event-stream", "x-accel-buffering": "no" },
  });
}

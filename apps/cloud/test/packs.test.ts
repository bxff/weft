import { flowSeeds } from "../../../scripts/flow-seeds";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import type { SQL } from "bun";
import {
  appendPack, containsSave, exportPacks, handlePacks, initializePacks, inventoryTag, inventoryTags,
  notifyChanges, type PackContext, pruneStaged, streamProof,
} from "../src/packs";
import { bytes, decrypt, digest, hex, identity, manifest, reseal, type Save, save, sorted, tag } from "./pack-fixture";
import { testDatabase } from "./postgres";

const a = identity(), b = identity();
const stream = "a".repeat(32), other = "b".repeat(32);
const api = (scope: string, path: string) => "http://relay.invalid/api/encrypted/v3/" + (scope ? scope + "/" : "") + path;
const want = (writer: string, ...ranges: [number, number][]) => ({ writer, ranges });
const all = (writer: string) => want(writer, [1, Number.MAX_SAFE_INTEGER]);
let database: Awaited<ReturnType<typeof testDatabase>>;
let sql: SQL;

beforeAll(async () => {
  database = await testDatabase();
  sql = database.sql;
  await sql`CREATE TABLE accounts(user_id text PRIMARY KEY, generation bigint DEFAULT 0,
    bytes bigint DEFAULT 0, quota bigint DEFAULT 999999999, enabled boolean DEFAULT true)`;
  // An account predating v3 has no associated streams or writer rows.
  await sql`INSERT INTO accounts(user_id) VALUES ('old')`;
  await sql.begin(tx => initializePacks(tx));
  await initializePacks(sql);
  expect(await inventoryTag(sql, "old", stream)).toBe(tag(stream, []));
}, 30_000);
afterAll(async () => { await database?.close(); });
beforeEach(async () => {
  await sql`DELETE FROM accounts`;
  await sql`INSERT INTO accounts(user_id) VALUES ('alice'),('bob')`;
});

function context(user = "alice", via: PackContext["via"] = "clerk", allowedStream?: string): PackContext {
  return {
    user, via, owner: via === "clerk" || via === "selfhost",
    ...(allowedStream && { allowedStream }),
    transaction(write, fn, scope) {
      return sql.begin(async tx => {
        const [row] = await tx`SELECT generation,enabled FROM accounts WHERE user_id=${user}
          ${write ? tx`FOR UPDATE` : tx`FOR SHARE`}`;
        if (!row?.enabled) throw Response.json({ error: "Revoked" }, { status: 403 });
        return fn(tx, async (delta, stream, staging) => {
          if (scope) expect(stream).toBe(scope);
          if (staging || !delta) return;
          const charged = await tx`UPDATE accounts SET bytes=bytes+${delta}
            WHERE user_id=${user} AND bytes+${delta}<=quota RETURNING user_id`;
          if (!charged.length) throw Response.json({ error: "Over quota" }, { status: 507 });
        }, via === "share" ? 1 : Number(row.generation));
      });
    },
  };
}

const alice = context(), bob = context("bob");
async function route(req: Request, ctx = alice) {
  try {
    const response = await handlePacks(req, ctx);
    if (!response) throw Error("Unrecognized route");
    return response;
  } catch (error) {
    if (error instanceof Response) return error;
    throw error;
  }
}
async function json(path: string, body?: unknown, status = 200, ctx = alice, scope = stream, guard?: string) {
  const response = await route(new Request(api(scope, path), {
    ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
    ...(guard && { headers: { "if-match": guard } }),
  }), ctx);
  const data = await response.json() as any;
  expect(response.status, JSON.stringify(data).slice(0, 200)).toBe(status);
  if (status === 200) expect(response.headers.get("cache-control")).toBe("private, no-store");
  else expect(data.error).toBeString();
  return data;
}
const append = (saves: Save[], status = 200, ctx = alice, scope = stream, guard?: string) =>
  json("append", { saves }, status, ctx, scope, guard);
const atomic = (items: unknown[], status = 200, ctx = alice) => json("commit", { items }, status, ctx, "");
const read = (writers: string[], ctx = alice) => json("read", { want: writers.map(all) }, 200, ctx);

async function put(data: Buffer, status = 200, ctx = alice, scope = stream, id = digest(data)) {
  const result = await route(new Request(api(scope, "objects/" + id), { method: "PUT", body: new Uint8Array(data) }), ctx);
  expect(result.status, await result.text()).toBe(status);
  return id;
}

async function object(id: string, status = 200, ctx = alice, scope = stream) {
  const result = await route(new Request(api(scope, "objects/" + id)), ctx);
  expect(result.status).toBe(status);
  return Buffer.from(await result.arrayBuffer());
}

async function charge() {
  const [row] = await sql`SELECT bytes,(SELECT sum(bytes) FROM pack_streams s WHERE s.user_id=a.user_id) stored
    FROM accounts a WHERE user_id='alice'`;
  expect(Number(row.bytes)).toBe(Number(row.stored));
  return Number(row.bytes);
}

// Independent sender for the receiver tests. Limit runs to a single
// writer here so the expected sequence is explicit at every call site.
const appendType = "application/vnd.weft.append.v1";
function numberBytes(n: number) {
  const bytes = [];
  while (n >= 128) {
    bytes.push(n % 128 + 128);
    n = Math.floor(n / 128);
  }
  return Buffer.from([...bytes, n]);
}
function run(saves: Save[]) {
  const first = saves[0]!;
  return Buffer.concat([hex(first.writer), numberBytes(first.seq), numberBytes(saves.length),
    ...saves.flatMap(s => [hex(s.commitment), hex(s.signature), hex(s.seal),
      numberBytes(bytes(s.header).length), bytes(s.header), numberBytes(bytes(s.body).length), bytes(s.body),
      numberBytes(s.objects.length), ...s.objects.map(hex)])]);
}
const packet = (...runs: Save[][]) => Buffer.concat([numberBytes(runs[0]![0]!.generation), ...runs.map(run)]);
const packed = (data: Buffer, guard?: string, scope = stream, path = "append") =>
  route(new Request(api(scope, path), {
    method: "POST", headers: { "content-type": appendType, ...(guard && { "if-match": guard }) }, body: data,
  }));

test("ordinary saves use one writer per run, with identical signed history and accounting to JSON", async () => {
  const negotiation = await route(new Request(api(stream, "inventory")));
  expect(negotiation.headers.get("x-weft-append")).toBe("1");
  const old = (await negotiation.json() as { tag: string }).tag;
  const docs = Array.from({ length: 30 }, (_, i) => save(a, stream, i + 1));
  const extra = save(b, stream, 129);
  const body = packet(docs, [extra]);
  expect(body.length).toBeLessThan(JSON.stringify({ saves: [...docs, extra] }).length * .6);
  expect((await packed(body, old)).status).toBe(200);
  expect((await packed(body, old)).status).toBe(412);
  expect((await packed(body)).status).toBe(200);
  expect((await packed(packet([save(a, stream, 1)]))).status).toBe(409);
  await append([...docs, extra], 200, bob);
  expect(await read([a.writer, b.writer])).toEqual(await read([a.writer, b.writer], bob));
  expect(await json("inventory")).toEqual(await json("inventory", undefined, 200, bob));
  const [cost] = await sql`SELECT count(DISTINCT bytes) AS costs, min(bytes) > 0 AS charged FROM accounts`;
  expect([Number(cost.costs), cost.charged]).toEqual([1, true]);
});

test("the old published example works with gaps, mixed writers and out of order runs", async () => {
  const prior = await Bun.file(new URL("./pack-v3.json", import.meta.url)).json();
  const [one, peer, three, two] = prior.saves;
  expect((await packed(packet([three], [peer], [one, two]), undefined, prior.scope)).status).toBe(200);
  const current = await json("inventory", undefined, 200, alice, prior.scope);
  expect(current.tag).toBe(tag(prior.scope, prior.saves));
  const page = await json("read", { want: [all(one.writer), all(peer.writer)] }, 200, alice, prior.scope);
  expect(page.saves).toEqual(sorted(prior.saves));
});

test("an ordinary packet cannot replace another writer or omit a file", async () => {
  const data = randomBytes(130), id = digest(data);
  const first = save(a, stream, 1, 0, [id]);
  expect((await packed(packet([first]))).status).toBe(409);
  expect((await json("inventory")).have).toEqual([]);
  await put(data);
  expect((await packed(packet([first]))).status).toBe(200);
  const replacement = reseal(b, stream, first, 0, [id]);
  expect((await packed(packet([replacement]))).status).toBe(400);
  expect((await packed(packet([replacement]), undefined, stream, "replace")).status).toBe(400);
  await json("replace", { saves: [replacement] });
  expect((await read([a.writer])).saves).toEqual([replacement]);
  expect((await packed(packet([save(a, stream, 2, 1)]))).status).toBe(409);
});

test("the binary media type always selects the append decoder, including parameters", async () => {
  const first = save(a, stream, 1);
  const send = (op: string, body: Buffer | string) => route(new Request(api(stream, op), {
    method: "POST", body, headers: { "content-type": "Application/Vnd.Weft.Append.V1 ; charset=utf-8" },
  }));
  expect((await send("append", JSON.stringify({ saves: [first] }))).status).toBe(400);
  expect((await send("append", packet([first]))).status).toBe(200);
  const otherSigner = reseal(b, stream, first, 0);
  expect((await send("replace", JSON.stringify({ saves: [otherSigner] }))).status).toBe(400);
  expect((await read([a.writer])).saves).toEqual([first]);
});

test("truncated, padded, oversized or inconsistent runs never publish a prefix", async () => {
  const first = save(a, stream, 1), second = save(a, stream, 2);
  const body = packet([first, second]);
  const span = packet([first]).length;
  for (const n of [0, 1, 2, 32, 33, 34, 35, 67, 131, 195, 196, span - 1, span, body.length - 1])
    expect((await packed(body.subarray(0, n))).status).toBe(400);
  for (const offset of [1, 33, 35, 67, 131, 196, span - 2, span - 1, body.length - 2]) {
    const bad = Buffer.from(body);
    bad[offset] = bad[offset]! ^ 1;
    expect((await packed(bad)).status).toBe(400);
  }
  for (const data of [
    Buffer.concat([body, Buffer.of(0)]),
    Buffer.concat([Buffer.of(128, 0), body.subarray(1)]),
    Buffer.concat([numberBytes(2 ** 32), body.subarray(1)]),
    Buffer.concat([body.subarray(0, 33), numberBytes(Number.MAX_SAFE_INTEGER), body.subarray(34)]),
    Buffer.concat([body.subarray(0, 33), Buffer.alloc(24, 255), body.subarray(34)]),
    Buffer.concat([body.subarray(0, 34), numberBytes(501), body.subarray(35)]),
    Buffer.concat([body.subarray(0, 34), Buffer.of(0)]),
    Buffer.concat([body.subarray(0, span - 1), numberBytes(4097)]),
    packet([first, save(a, stream, 3)]),
    packet([first, save(b, stream, 2)]),
  ]) expect((await packed(data)).status).toBe(400);
  expect((await json("inventory")).have).toEqual([]);
});

test("the guide’s worked example reads browser 5 and tablet 8 from two packed histories", async () => {
  const guide = new URL("../../web/src/lib/docs/content/sync.md", import.meta.url);
  const article = await Bun.file(guide).text();
  const request = JSON.parse(article.split("```json\n")[1]!.split("\n```")[0]!);
  const writers = new Map([["B", a.writer], ["T", b.writer]]);
  for (const part of request.want) part.writer = writers.get(part.writer);

  // Each independent fixture body includes a 32-byte salt, a 12-byte IV and a 16-byte tag.
  const browser = [120, 100, 140, 120, 80, 160].map((size, i) =>
    save(a, stream, i + 1, 0, [], Buffer.alloc(size - 60, i + 1)));
  const tablet = Array.from({ length: 8 }, (_, i) => save(b, stream, i + 1));
  await append([...browser.slice(0, 4), browser[5]!, ...tablet.slice(0, 7)]);
  const here = await json("inventory");
  expect(here.have).toContainEqual(want(a.writer, [1, 4], [6, 6]));
  expect(here.have).toContainEqual(want(b.writer, [1, 7]));
  await append([browser[4]!, tablet[7]!]);
  const rows = await sql`SELECT body_offsets, bodies FROM pack_runs
    WHERE user_id='alice' AND stream=${stream} AND writer=${a.writer} AND prior=0`;
  expect(rows).toHaveLength(1);
  const offsets = Array.from(rows[0].body_offsets as Int32Array);
  expect(offsets).toEqual([0, 120, 220, 360, 480, 560, 720]);
  expect(article).toContain("[" + offsets.join(", ") + "]");
  expect(rows[0].bodies.subarray(480, 560)).toEqual(bytes(browser[4]!.body));
  expect(await json("read", request)).toEqual({ saves: sorted([browser[4]!, tablet[7]!]), more: false });
});

test("gaps, repacking and exact signed header slices preserve encrypted edits", async () => {
  expect(await json("inventory")).toEqual({ version: 3, generation: 0, tag: tag(stream, []), have: [], checkpoints: [] });
  expect(await read([a.writer])).toEqual({ saves: [], more: false });
  const edits = Array.from({ length: 6 }, (_, i) => save(a, stream, i + 1));
  const tablet = save(b, stream, 12);
  const batch = [edits[0]!, edits[1]!, edits[4]!, edits[5]!, tablet];
  await append([...batch, tablet].reverse());
  const initial = await json("inventory");
  expect(initial.tag).toBe(tag(stream, batch));
  expect(initial.have).toContainEqual(want(a.writer, [1, 2], [5, 6]));
  expect(initial.have).toContainEqual(want(b.writer, [12, 12]));
  expect(await charge()).toBeGreaterThan(0);
  await append(edits.slice(2, 4), 200, alice, stream, initial.tag);
  const [pack] = await sql`SELECT count(*)::int runs,max(n) size FROM pack_runs
    WHERE user_id='alice' AND stream=${stream} AND writer=${a.writer}`;
  expect(pack).toEqual({ runs: 1, size: 6 });
  const cost = await charge();
  await append(batch);
  expect(await charge()).toBe(cost);
  const desired = [want(a.writer, [5, 5], [2, 3], [3, 3], [100, 100]), all(b.writer), all(identity().writer)];
  const chosen = sorted([edits[1]!, edits[2]!, edits[4]!, tablet]);
  expect(await json("read", { want: desired })).toEqual({ saves: chosen, more: false });
  const headerPage = await json("read", { want: desired, headers: true });
  expect(headerPage.saves).toEqual(chosen.map(e => ({ ...e, body: "", bodyHash: digest(bytes(e.body)) })));
  for (const e of headerPage.saves) {
    const author = e.writer === a.writer ? a : b;
    expect(author.verify(e.signature, "weft/save/3", stream, e.writer, e.seq, e.commitment)).toBe(true);
    expect(author.verify(e.seal, "weft/seal/3", stream, e.writer, e.seq, e.commitment, e.generation,
      e.sealer, digest(bytes(e.header)), e.bodyHash, e.objects.join(","))).toBe(true);
    expect(decrypt(stream, e, "header").toString()).toBe("private timestamp " + e.seq);
  }
  for (const e of (await read([a.writer, b.writer])).saves) {
    const plain = decrypt(stream, e, "body");
    expect(digest(plain)).toBe(e.commitment);
    expect(plain.subarray(32).toString()).toBe("private native ink");
  }
  const final = tag(stream, [...edits, tablet]);
  expect(await inventoryTags(sql, "alice", [stream, other, stream])).toEqual([final, tag(other, []), final]);
  expect(await containsSave(sql, "alice", stream, 0, tablet.commitment)).toBe(true);
  expect(await containsSave(sql, "alice", stream, 1, tablet.commitment)).toBe(false);
  expect(await containsSave(sql, "bob", stream, 0, tablet.commitment)).toBe(false);
  expect(await containsSave(sql, "alice", other, 0, tablet.commitment)).toBe(false);
});

test("signed framing, duplicate IDs, key generation and review guards fail atomically", async () => {
  const first = save(a, stream, 1), second = save(a, stream, 2);
  const forged = "a".repeat(128);
  for (const change of [
    { writer: b.writer }, { sealer: b.writer }, { seq: 0 }, { seq: 1.5 }, { seq: 2 }, { seq: 2 ** 53 },
    { commitment: second.commitment }, { signature: forged }, { seal: forged }, { header: second.header },
    { header: "" }, { body: second.body }, { body: first.body + "\n" }, { objects: [digest("missing")] },
    { generation: 2 }, { objects: ["b".repeat(64), "a".repeat(64)] }, { user: "bob" }, { clock: 1 },
  ]) {
    await append([{ ...first, ...change }], 400);
  }
  await append([first], 400, alice, other);
  await append([save(a, stream, 1, 2)], 409);
  await append([first, save(a, stream, 1)], 409);
  expect((await json("inventory")).have).toEqual([]);
  await append([first]);
  const current = await json("inventory");
  await append([save(a, stream, 1), second], 409);
  await append([second], 412, alice, stream, tag(stream, []));
  expect(await json("inventory")).toEqual(current);
  await append([second], 200, alice, stream, current.tag);
  expect((await read([a.writer])).saves).toEqual([first, second]);
});

test("equal opaque addresses never share staged resources, library entries or grant authority", async () => {
  const data = randomBytes(512);
  const id = await put(data);
  await object(id, 404, bob);
  await object(id, 404, alice, other);
  const first = save(a, stream, 1, 0, [id]);
  await append([first], 409, bob);
  await append([first]);
  expect((await read([a.writer], bob)).saves).toEqual([]);
  const distinct = save(a, stream, 1);
  await append([distinct], 200, bob);
  expect((await read([a.writer], bob)).saves).toEqual([distinct]);
  expect((await read([a.writer])).saves).toEqual([first]);
  const guest = context("alice", "share", other);
  await json("inventory", undefined, 403, guest, stream);
  await json("inventory", undefined, 403, context("alice", "share", stream));
  await object(id, 403, guest);
  await json("inventory", undefined, 403, guest, other);
  await sql`INSERT INTO pack_streams(user_id,stream,shared,share_generation) VALUES ('alice',${other},true,1)`;
  const expired = await put(randomBytes(51));
  await sql`UPDATE pack_objects SET expires_at=now()-interval '1 second' WHERE user_id='alice' AND stream=${stream} AND id=${expired}`;
  await put(randomBytes(52), 200, guest, other);
  expect(await sql`SELECT 1 FROM pack_objects WHERE user_id='alice' AND stream=${stream} AND id=${expired}`).toHaveLength(1);
  const shared = save(b, other, 1, 1);
  await append([shared], 200, guest, other);
  expect((await json("inventory", undefined, 200, alice, other)).generation).toBe(1);
  await json("replace", { saves: [shared] }, 403, guest, other);
  await json("checkpoints", {}, 403, guest, other);
  await sql`UPDATE pack_streams SET shared_closed=true WHERE user_id='alice' AND stream=${other}`;
  await json("inventory", undefined, 403, guest, other);
  await append([save(b, other, 2, 1)], 403, alice, other);
  expect((await json("read", { want: [all(b.writer)] }, 200, alice, other)).saves).toEqual([shared]);
  await sql`DELETE FROM accounts WHERE user_id='alice'`;
  for (const name of ["pack_objects", "pack_streams", "pack_writers", "pack_blocks", "pack_runs"]) {
    expect(await sql`SELECT * FROM ${sql(name)} WHERE user_id='alice'`).toHaveLength(0);
  }
  expect((await read([a.writer], bob)).saves).toEqual([distinct]);
});

test("missing, expired or over-quota objects cannot leave partial ranges, pinned bytes or charges", async () => {
  const left = randomBytes(2048), right = randomBytes(1024);
  await put(left, 400, alice, stream, digest(right));
  const id = await put(left);
  await put(left);
  expect(await charge()).toBe(0);
  const first = save(a, stream, 1, 0, [id]);
  const both = save(a, stream, 2, 0, [id, digest(right)].sort());
  await append([first, both], 409);
  expect((await json("inventory")).have).toEqual([]);
  const [pending] = await sql`SELECT expires_at IS NOT NULL staged,active_refs::int n FROM pack_objects`;
  expect(pending).toEqual({ staged: true, n: 0 });
  await put(right);
  await sql`UPDATE pack_objects SET expires_at=now()-interval '1 second' WHERE id=${id}`;
  await object(id, 404);
  await append([first, both], 409);
  await put(left);
  await sql`UPDATE accounts SET quota=1 WHERE user_id='alice'`;
  await append([first, both], 507);
  expect(await charge()).toBe(0);
  expect(await sql`SELECT * FROM pack_objects WHERE expires_at IS NULL`).toHaveLength(0);
  expect((await json("inventory")).have).toEqual([]);
  await sql`UPDATE accounts SET quota=10000 WHERE user_id='alice'`;
  await append([first, both]);
  expect(await object(id)).toEqual(left);
  const cost = await charge();
  expect(cost).toBeGreaterThan(3072);
  await put(left);
  await append([first, both]);
  expect(await charge()).toBe(cost);
  const [stored] = await sql`SELECT active_refs::int n, expires_at FROM pack_objects WHERE id=${id}`;
  expect(stored).toEqual({ n: 2, expires_at: null });
  await sql`UPDATE accounts SET generation=1 WHERE user_id='alice'`;
  await put(left, 409);
  await append([save(a, stream, 3, 1, [id])], 409);
  expect(await charge()).toBe(cost);
});

test("a delayed import index cannot pass an edit or another checkpoint", async () => {
  await append([save(a, stream, 1)]);
  const initial = (await json("inventory")).tag;
  const first = manifest(a, stream, await put(randomBytes(256)), []);
  const second = manifest(b, stream, await put(randomBytes(256)), []);
  await append([save(a, stream, 2)]);
  const changed = await json("inventory");
  const cost = await charge();
  await json("checkpoints", first, 412, alice, stream, initial);
  expect(await json("inventory")).toEqual(changed);
  expect(await charge()).toBe(cost);
  await json("checkpoints", second, 200, alice, stream, changed.tag);
  const paid = await charge();
  await json("checkpoints", second, 200, alice, stream, changed.tag);
  await json("checkpoints", first, 412, alice, stream, changed.tag);
  expect(await charge()).toBe(paid);
  expect((await json("inventory")).checkpoints).toEqual([second.id]);
  await json("checkpoints", first);
  expect((await json("inventory")).checkpoints).toEqual([first.id, second.id]);
});

test("a rebuilt index can replace only the current checkpoint of the agreed history", async () => {
  await append([save(a, stream, 1)]);
  const first = manifest(a, stream, await put(randomBytes(128)), []);
  await json("checkpoints", first);
  const view = await json("inventory");
  const guard = view.tag + ":" + first.id;
  const indices = [manifest(a, stream, await put(randomBytes(129)), []), manifest(b, stream, await put(randomBytes(130)), [])];
  const submit = (item: typeof first) => route(new Request(api(stream, "checkpoints"), {
    method: "POST", body: JSON.stringify(item), headers: { "if-match": guard },
  }));
  const answers = await Promise.all(indices.map(submit));
  expect(answers.map(r => r.status).sort()).toEqual([200, 412]);
  const winner = answers.findIndex(r => r.ok);
  const latest = await json("inventory");
  expect(latest).toEqual({ ...view, checkpoints: [indices[winner]!.id, first.id] });
  const paid = await charge();
  expect((await submit(indices[winner]!)).status).toBe(200); // lost response
  expect((await submit(indices[1 - winner]!)).status).toBe(412);
  expect(await charge()).toBe(paid);
  await append([save(a, stream, 2)]);
  const current = await json("inventory");
  await json("checkpoints", indices[1 - winner], 412, alice, stream, view.tag + ":" + latest.checkpoints[0]);
  for (const key of [current.tag, current.tag + ":", current.tag + ":" + first.id, latest.checkpoints[0]]) {
    await json("checkpoints", indices[1 - winner], 412, alice, stream, key);
  }
  expect(await json("inventory")).toEqual(current);
  await json("checkpoints", indices[1 - winner], 200, alice, stream, current.tag + ":" + latest.checkpoints[0]);
  expect((await json("inventory")).tag).toBe(current.tag);
});

test("checkpoint signatures, manifest pinning and discoverability stay outside the logical log", async () => {
  const manifestBytes = randomBytes(256), second = randomBytes(256), body = randomBytes(512);
  const root = save(a, stream, 1);
  await append([root]);
  const before = await json("inventory");
  const proof = await streamProof(sql, "alice", stream, "challenge");
  const first = manifest(a, stream, digest(manifestBytes), [digest(body)]);
  const publish = (value: unknown, status = 200, ctx = alice) => json("checkpoints", value, status, ctx);
  await publish(first, 403, context("alice", "apikey"));
  await publish({ ...first, signature: root.signature }, 400);
  await publish({ ...first, objects: [] }, 400);
  await publish(manifest(a, stream, first.id, [first.id]), 400);
  await publish(manifest(a, stream, first.id, [], 1), 409);
  await publish(first, 409);
  await put(manifestBytes);
  await publish(first, 409);
  await put(body);
  await publish(first, 200, context("alice", "device"));
  const cost = await charge();
  await publish(first);
  expect(await charge()).toBe(cost);
  await publish(manifest(a, stream, first.id, []), 409);
  const next = manifest(b, stream, await put(second), [digest(body)]);
  await publish(next);
  expect(await json("inventory")).toEqual({ ...before, checkpoints: [next.id, first.id] });
  expect(await object(first.id)).toEqual(manifestBytes);
  expect(await streamProof(sql, "alice", stream, "challenge")).toBe(proof);
  expect((await read([a.writer])).saves).toEqual([root]);
  const list = await exported();
  expect(list.get("checkpoint/" + hex(first.id).toString("base64url") + ".json")).toEqual(first);
  expect(list.get("checkpoint/" + hex(next.id).toString("base64url") + ".json")).toEqual(next);
});

test("the first 24 checkpoints thin at doubling intervals without changing what a reader can fetch", async () => {
  const data = randomBytes(266), original = randomBytes(79);
  const originalId = await put(original);
  const root = save(a, stream, 1, 0, [originalId]);
  await append([root]);
  const replacement = reseal(b, stream, root, 0);
  await json("replace", { saves: [replacement] });
  const common = await put(data);
  const obsolete = await put(randomBytes(444));
  const before = await json("inventory");
  const proof = await streamProof(sql, "alice", stream, "challenge");
  const ids: string[] = [];
  const initial = await charge();
  let cost = initial + data.length + 64;
  for (let i = 1; i <= 24; i++) {
    const id = await put(randomBytes(100));
    ids.push(id);
    const contents = i === 1 ? [originalId, common, obsolete].sort() : [common];
    const cp = manifest(a, stream, id, contents);
    if (i === 1) {
      await put(data, 200, bob);
      await json("checkpoints", manifest(b, stream, common, []), 200, bob);
    }
    await Promise.all([json("checkpoints", cp), json("checkpoints", cp)]);
    if ([7, 11, 15, 17, 19, 21, 22, 23, 24].includes(i)) cost += 100 + 64 + JSON.stringify(cp).length;
  }
  const kept = [24, 23, 22, 21, 19, 17, 15, 11, 7].map(n => ids[n - 1]!);
  expect(await json("inventory")).toEqual({ ...before, checkpoints: kept });
  expect(await charge()).toBe(cost);
  expect(await object(common)).toEqual(data);
  expect(await object(originalId)).toEqual(original); // exists solely for rollback
  await object(ids[0]!, 404);
  await object(obsolete, 404);
  expect((await read([a.writer])).saves).toEqual([replacement]);
  expect(await streamProof(sql, "alice", stream, "challenge")).toBe(proof);
  expect((await exported()).size).toBeGreaterThan(kept.length);
  expect(await object(common, 200, bob)).toEqual(data);
  expect((await json("inventory", undefined, 200, bob)).checkpoints).toEqual([common]);
});

test("restore verification checks the next retirement before it can lose a rollback resource", async () => {
  const old = await put(randomBytes(90)), live = await put(randomBytes(91));
  const first = save(a, stream, 1, 0, [old]);
  await append([first]);
  await json("replace", { saves: [reseal(b, stream, first, 0, [live])] });
  const cp = async (objects: string[]) => json("checkpoints", manifest(a, stream, await put(randomBytes(100)), objects));
  await cp([old]);
  for (let n = 2; n <= 8; n++) await cp([live]);
  await exported();
  for (const id of [old, live]) {
    await sql`UPDATE pack_objects SET in_history=false WHERE id=${id}`;
    await expect(exported()).rejects.toMatchObject({ status: 500 });
    await sql`UPDATE pack_objects SET in_history=true WHERE id=${id}`;
    await sql`UPDATE pack_objects SET checkpoint_refs=checkpoint_refs-1 WHERE id=${id}`;
    await expect(exported()).rejects.toMatchObject({ status: 500 });
    await sql`UPDATE pack_objects SET checkpoint_refs=checkpoint_refs+1 WHERE id=${id}`;
  }
  await sql`UPDATE pack_checkpoints SET ordinal=11 WHERE ordinal=1`;
  await expect(exported()).rejects.toMatchObject({ status: 500 });
  await sql`UPDATE pack_checkpoints SET ordinal=1 WHERE ordinal=11`;
  await sql`UPDATE pack_checkpoints SET revision=99 WHERE ordinal=1`;
  await expect(exported()).rejects.toMatchObject({ status: 500 });
  await sql`UPDATE pack_checkpoints SET revision=3 WHERE ordinal=1`;
  await cp([]);
  await exported();
  expect((await object(old)).length).toBe(90);
  expect((await object(live)).length).toBe(91);
});

test("checkpoint revision remains exact above the JavaScript integer range", async () => {
  await append([save(a, stream, 1)]);
  await sql`UPDATE pack_streams SET revision=9007199254740991`;
  for (let i = 0; i < 2; i++) await json("checkpoints", manifest(a, stream, await put(randomBytes(50)), []));
  const rows = await sql`SELECT revision::text AS r FROM pack_checkpoints ORDER BY ordinal`;
  expect(rows.map((row: {r: string}) => row.r)).toEqual(["9007199254740992","9007199254740993"]);
  await exported();
});

test("checkpoint retention is atomic on quota failure and overlapping references", async () => {
  const root = save(a, stream, 1);
  await append([root]);
  const ids: string[] = [];
  for (let n = 1; n <= 5; n++) {
    const id = await put(randomBytes(96));
    await json("checkpoints", manifest(a, stream, id, []));
    ids.push(id);
  }
  const before = await json("inventory");
  const baseline = await charge();
  const body = randomBytes(1024);
  const sixth = manifest(a, stream, await put(body), [ids[1]!]);
  await sql`UPDATE accounts SET quota=bytes WHERE user_id='alice'`;
  await json("checkpoints", sixth, 507);
  expect(await charge()).toEqual(baseline);
  expect(await json("inventory")).toEqual(before);
  expect((await object(ids[1]!)).length).toBe(96);
  await sql`UPDATE accounts SET quota=bytes+2048 WHERE user_id='alice'`;
  await json("checkpoints", sixth);
  expect((await json("inventory")).checkpoints).toEqual([sixth.id, ids[4], ids[3], ids[2], ids[0]]);
  // The old manifest itself became a referenced chunk of its successor.
  expect((await object(ids[1]!)).length).toBe(96);
  expect((await exported()).size).toBeGreaterThan(5);
});

async function exported() {
  const files = new Map<string, unknown>();
  for await (const {path, bytes} of exportPacks(sql, "alice")) {
    expect(path.startsWith("packs/" + stream + "/")).toBe(true);
    expect(path.length).toBeLessThanOrEqual(100);
    const relative = path.slice(39);
    expect(files.has(relative)).toBe(false);
    files.set(relative, path.endsWith(".json") ? JSON.parse(Buffer.from(bytes).toString()) : Buffer.from(bytes));
  }
  return files;
}

function proofOf(nonce: string, saves: Save[], objects: Buffer[]) {
  const chunks: Buffer[] = [Buffer.from(nonce)];
  const frame = (data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    chunks.push(len, data);
  };
  for (const e of sorted(saves)) {
    chunks.push(hex(e.commitment));
    frame(bytes(e.header));
    frame(bytes(e.body));
  }
  for (const data of objects.sort((x, y) => Buffer.compare(hex(digest(x)), hex(digest(y))))) {
    chunks.push(hex(digest(data)));
    frame(data);
  }
  return digest(Buffer.concat(chunks));
}

test("owner replacement and simultaneous append retain original evidence, recovery bytes and proof", async () => {
  const previous = randomBytes(255), current = randomBytes(512), resource = randomBytes(333);
  const old = save(a, stream, 2, 0, [await put(previous)]);
  const first = save(a, stream, 1), third = save(a, stream, 3);
  await append([first, old, third]);
  const oldTag = await inventoryTag(sql, "alice", stream);
  const originalCharge = await charge();
  await sql`UPDATE accounts SET generation=1 WHERE user_id='alice'`;
  const replacement = reseal(b, stream, old, 1, [await put(current)]);
  const fourth = save(a, stream, 4, 1, [await put(resource)]);
  await put(randomBytes(99));
  const replace = (saves: Save[], status = 200, ctx = alice) => json("replace", { saves }, status, ctx);
  await append([replacement], 400);
  await replace([replacement], 403, context("alice", "device"));
  await replace([replacement], 403, context("alice", "apikey"));
  await replace([old], 409);
  await replace([replacement, fourth], 409);
  await replace([replacement, save(a, stream, 3, 1)], 409);
  expect((await read([a.writer])).saves).toEqual([first, old, third]);
  expect(await charge()).toBe(originalCharge);
  expect(await inventoryTag(sql, "alice", stream)).toBe(oldTag);
  await Promise.all([replace([replacement]), append([fourth])]);
  const currentCharge = await charge();
  expect(currentCharge).toBeGreaterThan(originalCharge);
  await replace([replacement]);
  expect(await charge()).toBe(currentCharge);
  const live = [first, replacement, third, fourth];
  expect((await read([a.writer])).saves).toEqual(live);
  expect(decrypt(stream, replacement, "body")).toEqual(decrypt(stream, old, "body"));
  expect(await inventoryTag(sql, "alice", stream)).toBe(tag(stream, [first, old, third, fourth]));
  expect(await object(digest(previous))).toEqual(previous);
  expect(await streamProof(sql, "alice", stream, "abc")).toEqual(proofOf("abc", live, [resource, current]));
  const files = await exported();
  expect(Array.from(files).filter(([name]) => name.startsWith("saves/")).flatMap(([, data]) => data)).toEqual(live);
  expect(files.get("prior/0.json")).toEqual([old]);
  expect(Array.from(files.keys()).filter(name => name.startsWith("objects/"))).toHaveLength(3);
  for (const data of [previous, current, resource]) {
    expect(files.get("objects/" + hex(digest(data)).toString("base64url"))).toEqual(data);
  }
  expect(await containsSave(sql, "alice", stream, 1, old.commitment)).toBe(true);
});

test("parallel retries, writer collisions, rollback on disconnect and in-flight revocation", async () => {
  const first = save(a, stream, 1);
  await append([first]);
  const once = await charge();
  const run = Array.from({length: 13}, (_, i) => save(a, stream, i + 2));
  await Promise.all([...run, ...run].reverse().map(e => append([e])));
  expect(await charge()).toBe(once * 9 + (once + 1) * 5);
  expect((await read([a.writer])).saves).toEqual([first, ...run]);
  const race = [save(b, stream, 1), save(b, stream, 1)];
  const result = await Promise.all(race.map(e => route(new Request(api(stream, "append"), {
    method: "POST", body: JSON.stringify({ saves: [e] }),
  }))));
  expect(result.map(r => r.status).sort()).toEqual([200, 409]);
  expect((await read([b.writer])).saves).toEqual([race[result.findIndex(r => r.ok)]]);
  const prior = await json("inventory");
  const pending = save(a, stream, 15);
  const cost = await charge();
  await expect(alice.transaction(true, async (tx, admit, generation) => {
    const saved = await appendPack(tx, alice, admit, generation, stream, [pending]);
    expect(saved.inserted).toEqual(1);
    throw Error("transport interrupted before commit");
  }, stream)).rejects.toThrow("transport interrupted");
  expect(await json("inventory")).toEqual(prior);
  expect(await charge()).toEqual(cost);

  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const revocation = sql.begin(async tx => {
    await tx`UPDATE accounts SET enabled=false WHERE user_id='alice'`;
    entered.resolve();
    await release.promise;
  });
  await entered.promise;
  const blocked = append([pending], 403);
  try {
    await append([first], 200, bob);
    expect((await read([a.writer], bob)).saves).toEqual([first]);
  } finally {
    release.resolve();
  }
  await Promise.all([blocked, revocation]);
  expect(await inventoryTag(sql, "alice", stream)).toBe(prior.tag);
  expect(await charge()).toBe(cost);
});

test("bounded contiguous pages, large payloads and JS-safe counter extremes", async () => {
  const tiny = Array.from({ length: 500 }, (_, i) => save(a, stream, i + 1));
  const more = [501, Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER].map(i => save(a, stream, i));
  await append(tiny);
  await append(more);
  const [info] = await sql`SELECT count(*)::int n,max(n) AS size FROM pack_runs WHERE user_id='alice'`;
  expect(info).toEqual({ n: 3, size: 500 });
  expect((await json("inventory")).tag).toEqual(tag(stream, [...tiny, ...more]));
  const page = await read([a.writer]);
  expect(page.saves).toEqual(tiny);
  expect(page.more).toBe(true);
  const last = await json("read", { want: [want(a.writer, [501, Number.MAX_SAFE_INTEGER])] });
  expect(last).toEqual({ saves: more, more: false });
  const large = save(b, stream, 1, 0, [], randomBytes((4 << 20) - 60));
  const small = save(b, stream, 2);
  await append([large, small]);
  const one = await read([b.writer]);
  expect(one.saves).toEqual([large]);
  expect(one.more).toBe(true);
  const headers = await json("read", { want: [all(b.writer)], headers: true });
  expect(headers.more).toBe(false);
  expect(headers.saves.map((e: Save) => e.body)).toEqual(["", ""]);
  await append([save(b, stream, 3, 0, [], randomBytes(4 << 20))], 413);
  await put(randomBytes((4 << 20) + 1), 413);
}, 15_000);

test("invalid and amplifying requests stop before mutation", async () => {
  const id = a.writer;
  for (const input of [
    { want: [all(id), all(id)] }, { want: [want(id, [0, 2])] }, { want: [want(id, [1, 1.2])] },
    { want: [want(id, [2, 1])] }, { want: [want(id, [2, 2 ** 53])] }, { want: [all(id.toUpperCase())] },
    { want: [all(id)], headers: "true" }, { want: [{ writer: id, ranges: Array(4097).fill([1, 5]) }] },
    { want: Array(1025).fill(all(id)) }, { want: [all(id)], owner: "bob" },
  ]) await json("read", input, 400);
  await json("read", { want: [] });
  await json("append", { saves: [] }, 400);
  await json("append", { saves: Array(501).fill(null) }, 400);
  await json("append", { saves: [{}] }, 400);
  await json("inventory", undefined, 400, alice, "not-a-stream");
  await json("inventory", {}, 405);
  const big = new Request(api(stream, "append"), {
    method: "POST", body: "{}", headers: { "content-length": String((8 << 20) + 1) },
  });
  expect((await route(big)).status).toBe(413);
  const chunks = new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.alloc(1 << 20));
      controller.enqueue(Buffer.alloc(4));
      controller.close();
    },
  });
  expect((await route(new Request(api(stream, "read"), { method: "POST", body: chunks }))).status).toBe(413);
  expect(await sql`SELECT * FROM pack_streams`).toHaveLength(0);
});

test("corrupt ciphertext fails closed and header-only reads never touch bodies", async () => {
  const data = randomBytes(256);
  const e = save(a, stream, 1, 0, [await put(data)]);
  await append([e]);
  const valid = await json("read", { want: [all(a.writer)], headers: true });
  await sql`UPDATE pack_runs SET bodies=set_byte(bodies,0,get_byte(bodies,0)#1)`;
  expect(await json("read", { want: [all(a.writer)], headers: true })).toEqual(valid);
  await json("read", { want: [all(a.writer)] }, 500);
  await append([e], 500);
  await sql`UPDATE pack_runs SET metadata=set_byte(metadata,130,get_byte(metadata,130)#1)`;
  await json("read", { want: [all(a.writer)], headers: true }, 500);
  await sql`UPDATE pack_objects SET bytes=set_byte(bytes,0,get_byte(bytes,0)#1)`;
  await object(digest(data), 500);
  await put(data, 500);
  await sql`DELETE FROM pack_runs`;
  await json("read", { want: [all(a.writer)] }, 500);
});

test("opt-in stream hints identify the exact inventory under the same authority", async () => {
  const abort = new AbortController();
  try {
    const response = await route(new Request(api(stream, "events"), {
      signal: abort.signal, headers: { accept: "text/event-stream; weft=revision" },
    }));
    const reader = response.body!.getReader();
    const frame = async () => new TextDecoder().decode((await reader.read()).value);
    expect(await frame()).toBe(": connected\n\n");
    const saves = [save(a, stream, 1), save(b, stream, 1)];
    for (const [i, edit] of saves.entries()) {
      await append([edit]);
      const inventory = await route(new Request(api(stream, "inventory")));
      const revision = inventory.headers.get("x-weft-revision");
      expect(revision).toBe(String(i + 1));
      const { generation, tag } = await inventory.json() as { generation: number; tag: string };
      expect(await frame()).toBe(`data: changed ${generation}.${revision}.${tag}\n\n`);
    }
    await sql`UPDATE accounts SET enabled=false WHERE user_id='alice'`;
    expect((await reader.read()).done).toBe(true);
  } finally { abort.abort(); }
}, 6_000);

test("stream events observe committed changes only and end on revocation", async () => {
  const abort = new AbortController();
  const listen = (ctx: PackContext) => route(new Request(api(stream, "events"), { signal: abort.signal }), ctx);
  const owner = await listen(alice), peer = await listen(bob);
  expect(owner.headers.get("content-type")).toBe("text/event-stream");
  const reader = owner.body!.getReader(), unrelated = peer.body!.getReader();
  const next = async (r: typeof reader) => {
    const { value, done } = await r.read();
    return done ? "closed" : new TextDecoder().decode(value);
  };
  expect(await next(reader)).toEqual(": connected\n\n");
  expect(await next(unrelated)).toEqual(": connected\n\n");
  await append([save(a, stream, 1)]);
  expect(await next(reader)).toEqual("data: changed\n\n");
  await sql`UPDATE accounts SET enabled=false WHERE user_id='alice'`;
  expect(await next(reader)).toBe("closed");
  abort.abort();
  expect(await next(unrelated)).toBe("closed");
}, 6_000);

test("a burst of local hints triggers a single authorized check, isolated by owner and stream", async () => {
  const abort = new AbortController();
  let checks = 0;
  const viewer: PackContext = {
    ...alice,
    transaction(write, fn, scope) {
      checks++;
      return alice.transaction(write, fn, scope);
    },
  };
  try {
    const response = await route(new Request(api(stream, "events"), { signal: abort.signal }), viewer);
    const reader = response.body!.getReader();
    expect((await reader.read()).done).toBe(false);
    const before = checks;
    await append([save(a, other, 1)], 200, alice, other);
    await append([save(a, stream, 1)], 200, bob);
    await append([save(a, stream, 1, 0, [digest("missing")])], 409);
    await Bun.sleep(70);
    expect(checks).toEqual(before);
    await atomic([{ stream, save: save(a, stream, 1), tag: null }]);
    for (let i = 0; i < 300; i++) notifyChanges("alice", stream);
    const frame = await reader.read();
    expect(new TextDecoder().decode(frame.value)).toBe("data: changed\n\n");
    await Bun.sleep(75);
    expect(checks).toBe(before + 1);
  } finally {
    abort.abort();
  }
}, 8_000);

test("a suspended event stream catches a second server's commit and cancels cleanly", async () => {
  const abort = new AbortController();
  const listen = (ctx = alice) => route(new Request(api(stream, "events"), { signal: abort.signal }), ctx);
  try {
    const readers = [];
    for (let i = 0; i < 16; i++) {
      const response = await listen();
      expect(response.status).toEqual(200);
      readers.push(response.body!.getReader());
    }
    expect((await listen()).status).toBe(429);
    expect((await listen(bob)).status).toBe(200);
    await readers.pop()!.cancel();
    expect((await listen()).status).toBe(200);
    const reader = readers[0]!;
    await reader.read();
    // Direct transaction bypasses the local post-commit hint.
    await alice.transaction(true, (tx, admit, g) =>
      appendPack(tx, alice, admit, g, stream, [save(a, stream, 1)]), stream);
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("data: changed\n\n");
    abort.abort();
    expect((await reader.read()).done).toBe(true);
    expect((await listen()).status).toBe(204);
  } finally {
    abort.abort();
  }
}, 8_000);

// Generated by the Rust client. This vector fixes the exact signature
// framing and logical tag at every prefix, including the late sequence 2.
test("Rust v3 signed transport vector through the PostgreSQL HTTP routes", async () => {
  const fixture = await Bun.file(new URL("./pack-v3.json", import.meta.url)).json() as {
    scope: string; saves: Save[]; tags: string[]; have: ReturnType<typeof want>[];
  };
  const { scope, saves, tags, have } = fixture;
  for (const [index, entry] of saves.entries()) {
    await append([entry], 200, alice, scope);
    const inventory = await json("inventory", undefined, 200, alice, scope);
    expect(inventory.tag).toBe(tags[index]);
    if (index === 2) expect(inventory.have).toContainEqual(want(entry.writer, [1, 1], [3, 3]));
  }
  expect((await json("inventory", undefined, 200, alice, scope)).have).toEqual(have);
  expect((await json("read", { want: have }, 200, alice, scope)).saves).toEqual(sorted(saves));
  await append([...saves].reverse(), 200, bob, scope);
  expect(await inventoryTag(sql, "bob", scope)).toBe(tags.at(-1)!);
});

test("sparse writer bounds are transactional and a filled block becomes a single pack", async () => {
  for (let i = 0; i < 4096; i += 500) {
    const rows = Array.from({ length: Math.min(500, 4096 - i) }, (_, k) => save(a, stream, 2 * (i + k) + 1));
    await append(rows.reverse());
  }
  const before = await json("inventory");
  expect(before.have[0].ranges.length).toBe(4096);
  await append([save(a, stream, 8193)], 413);
  expect(await inventoryTag(sql, "alice", stream)).toBe(before.tag);
  const evens = Array.from({ length: 250 }, (_, k) => save(a, stream, 2 * (k + 1)));
  await append([...evens.reverse(), save(a, stream, 8193)]);
  const [run] = await sql`SELECT n FROM pack_runs WHERE user_id='alice' AND stream=${stream}
    AND writer=${a.writer} AND first_seq=1 AND prior=0`;
  expect(run.n).toBe(500);
  expect((await json("inventory")).have[0].ranges[0]).toEqual([1,501]);
  const look = await json("read", { want: [want(a.writer, [498, 503], [8193, 8193])] });
  expect(look.saves.map((s: Save) => s.seq)).toEqual([498, 499, 500, 501, 503, 8193]);
}, 30_000);

test("maintenance removes only expired unpinned uploads belonging to the locked owner", async () => {
  const left = randomBytes(61), right = randomBytes(62);
  const id = await put(left);
  await put(right, 200, bob);
  await put(randomBytes(63), 200, alice, other);
  await sql`UPDATE pack_objects SET expires_at=now()-interval '1 second' WHERE stream=${stream}`;
  await alice.transaction(true, tx => pruneStaged(tx, "alice"), stream);
  expect(await sql<{user_id:string}[]>`SELECT user_id FROM pack_objects WHERE stream=${stream}`).toEqual([{ user_id: "bob" }]);
  expect(await sql<{stream:string}[]>`SELECT stream FROM pack_streams WHERE user_id='alice'`).toEqual([{ stream: other }]);
  await object(id, 404);
  await put(left);
  await append([save(a, stream, 1, 0, [id])]);
  await alice.transaction(true, tx => pruneStaged(tx, "alice"), stream);
  expect(await object(id)).toEqual(left);
});

test("restore verification detects missing runs, changed tags, object pins and storage totals", async () => {
  const id = await put(randomBytes(500));
  const e = save(a, stream, 1, 0, [id]);
  await append([e, save(a, stream, 2)]);
  expect(await containsSave(sql, "alice", stream, null, e.commitment)).toBe(true);
  const verify = () => streamProof(sql, "alice", stream, "restore");
  const proof = await verify();
  await sql`UPDATE pack_objects SET active_refs=0`;
  await append([e], 500);
  await expect(verify()).rejects.toBeInstanceOf(Response);
  await expect(exported()).rejects.toBeInstanceOf(Response);
  await sql`UPDATE pack_objects SET active_refs=1`;
  await sql`UPDATE pack_blocks SET digest=set_byte(digest,0,get_byte(digest,0)#1)`;
  await expect(verify()).rejects.toBeInstanceOf(Response);
  await expect(exported()).rejects.toBeInstanceOf(Response);
  await sql`UPDATE pack_blocks SET digest=set_byte(digest,0,get_byte(digest,0)#1)`;
  expect(await verify()).toBe(proof);
  await sql`UPDATE pack_streams SET bytes=bytes+1`;
  await expect(exported()).rejects.toBeInstanceOf(Response);
  await sql`UPDATE pack_streams SET bytes=bytes-1`;
  await sql`DELETE FROM pack_runs`;
  await expect(verify()).rejects.toBeInstanceOf(Response);
  await expect(exported()).rejects.toBeInstanceOf(Response);
});

test("real loopback HTTP preserves raw object bytes and ordered signed envelopes", async () => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: req => route(req) });
  try {
    const url = (path: string) => new URL(new URL(api(stream, path)).pathname, server.url);
    const data = randomBytes(131072), id = digest(data), path = "objects/" + id;
    const put = await fetch(url(path), { method: "PUT", body: data });
    expect(await put.json()).toEqual({ ok: true });
    const e = save(a, stream, 1, 0, [id]);
    const response = await fetch(url("append"), { method: "POST", body: JSON.stringify({ saves: [e] }) });
    expect(await response.json()).toEqual({ ok: true });
    const result = await fetch(url("read"), { method: "POST", body: JSON.stringify({ want: [all(a.writer)] }) });
    expect(await result.json()).toEqual({ saves: [e], more: false });
    expect(Buffer.from(await (await fetch(url(path))).arrayBuffer())).toEqual(data);
  } finally {
    await server.stop(true);
  }
});

test("arrival order, batch boundaries and retries cannot change a multi-writer inventory or a sparse selection", async () => {
  const writers = Array.from({length: 8}, () => identity());
  const saves = writers.flatMap(key => Array.from({length: 64}, (_, i) => save(key, stream, 2 * i + 1)));
  const shuffled = saves.map((_, i) => saves[(137 * i + 73) % saves.length]!);
  for (let i = 0; i < saves.length; i += 64) {
    await append(saves.slice(i, i + 64));
    await append(shuffled.slice(i, i + 64), 200, bob);
  }
  await initializePacks(sql);
  await append(shuffled.slice(123, 234));
  expect(await json("inventory")).toEqual(await json("inventory", undefined, 200, bob));
  expect(await inventoryTag(sql, "alice", stream)).toEqual(tag(stream, saves));
  expect(await streamProof(sql, "alice", stream, "ordered")).toBe(await streamProof(sql, "bob", stream, "ordered"));
  for (let i = 0; i < 12; i++) {
    const ranges = writers.map(({ writer }, j) => {
      const start = (i * 11 + j * 7) % 119 + 1;
      return want(writer, [start, start + 7], [start + 5, start + 14], [2, 2], [127, 128]);
    });
    const expected = sorted(saves.filter(e => ranges.some(r => r.writer === e.writer &&
      r.ranges.some(([lo, hi]) => e.seq >= lo && e.seq <= hi))));
    for (const ctx of [alice, bob]) {
      expect(await json("read", { want: ranges }, 200, ctx)).toEqual({ saves: expected, more: false });
    }
  }
});

test("a later writer with the same next sequence cannot hide a missing final pack", async () => {
  const [first, second] = a.writer < b.writer ? [a, b] : [b, a];
  await append([save(first, stream, 500), save(first, stream, 501), save(second, stream, 501)]);
  await sql`DELETE FROM pack_runs WHERE user_id='alice' AND stream=${stream} AND writer=${first.writer} AND first_seq=501`;
  const want = [all(first.writer), all(second.writer)];
  await json("read", { want }, 500);
  await json("read", { want, headers: true }, 500);
});

test("first file and directory publish together and only the complete exact retry is acknowledged", async () => {
  const file = randomBytes(441);
  const id = await put(file, 200, alice, other);
  const root = { stream, save: save(a, stream, 1), tag: null };
  const book = { stream: other, save: save(b, other, 1, 0, [id]), tag: null };
  const both = [root, book];
  await atomic([root, { ...book, tag: "c".repeat(64) }], 412);
  await atomic([root, { ...book, save: save(b, other, 1, 0, [digest("missing")]) }], 409);
  await atomic([root, { ...book, save: save(b, other, 1, 1) }], 409);
  await sql`UPDATE accounts SET quota=500 WHERE user_id='alice'`;
  await atomic(both, 507);
  expect(await charge()).toBe(0);
  expect((await json("inventory")).have).toEqual([]);
  expect((await json("inventory", undefined, 200, alice, other)).have).toEqual([]);
  expect(await sql`SELECT 1 FROM pack_objects WHERE expires_at IS NOT NULL`).toHaveLength(1);
  await sql`UPDATE accounts SET quota=999999 WHERE user_id='alice'`;
  expect(await atomic(both, 200, context("alice", "apikey"))).toEqual({ ok: true });
  expect((await read([a.writer])).saves).toEqual([root.save]);
  expect(await object(id, 200, alice, other)).toEqual(file);
  expect(await sql`SELECT 1 FROM pack_objects WHERE expires_at IS NOT NULL`).toHaveLength(0);
  await append([save(a, stream, 2)]);
  const charged = await charge();
  await atomic([book, root]);
  await atomic([book, { ...root, save: reseal(a, stream, root.save, 0) }], 412);
  await atomic([root, { ...book, save: save(b, other, 2), tag: tag(other, [book.save]) }], 412);
  await atomic([book], 409, bob);
  expect(await charge()).toBe(charged);
  expect(await inventoryTag(sql, "alice", other)).toBe(tag(other, [book.save]));
  expect((await json("inventory", undefined, 200, bob, other)).have).toEqual([]);
});

test("multi-stream writes reject partial authority, public addresses and unsupported guards", async () => {
  const root = { stream, save: save(a, stream, 1), tag: null };
  const book = { stream: other, save: save(b, other, 1), tag: null };
  const both = [root, book];
  for (const ctx of [context("alice", "device"), context("alice", "share", stream), { ...alice, owner: false }]) {
    await atomic(both, 403, ctx);
  }
  const frozen: PackContext = {
    ...alice,
    transaction: (write, fn, scope) => alice.transaction(write, (tx, admit, generation) =>
      fn(tx, async (delta, target, staging) => {
        if (Array.isArray(target) ? target.includes(other) : target === other)
          throw Response.json({ error: "Tablet only" }, { status: 423 });
        return admit(delta, target, staging);
      }, generation), scope),
  };
  await atomic(both, 423, frozen);
  await atomic([], 400);
  await atomic([root, root], 400);
  await atomic([{ stream, save: root.save }], 400);
  await atomic([{ ...root, tag: "bad" }], 400);
  await atomic([{ ...root, owner: "bob" }], 400);
  await atomic([root, { ...book, save: root.save }], 400);
  await json("commit", undefined, 405, alice, "");
  for (const key of ["if-match", "x-weft-directory"]) {
    const req = new Request(api("", "commit"), {
      method: "POST", headers: { [key]: "bad" }, body: JSON.stringify({ items: both }),
    });
    expect((await route(req)).status).toBe(400);
  }
  await sql`INSERT INTO pack_streams(user_id,stream,shared,share_generation) VALUES ('alice',${other},true,1)`;
  await atomic(both, 403);
  expect(await sql`SELECT 1 FROM pack_streams WHERE stream=${stream}`).toHaveLength(0);
  await atomic([root]);
  await atomic(both, 423, frozen);
});

test("concurrent directory moves give the winner both changes and the loser no new entries", async () => {
  const first = save(a, stream, 1), second = save(b, other, 1);
  await atomic([{ stream, save: first, tag: null }, { stream: other, save: second, tag: null }]);
  const moves = [a, b].map(writer => [
    { stream, save: save(writer, stream, 2), tag: tag(stream, [first]) },
    { stream: other, save: save(writer, other, 2), tag: tag(other, [second]) },
  ]);
  const submit = (items: unknown[]) => route(new Request(api("", "commit"), {
    method: "POST", body: JSON.stringify({ items }),
  }));
  const results = await Promise.all(moves.map(submit));
  expect(results.map(r => r.status).sort()).toEqual([200, 412]);
  const winner = moves[results.findIndex(r => r.ok)]!;
  const before = await charge();
  await Promise.all([atomic(winner), atomic(winner)]);
  expect(await charge()).toBe(before);
  expect(await inventoryTags(sql, "alice", [stream, other])).toEqual([
    tag(stream, [first, winner[0]!.save]), tag(other, [second, winner[1]!.save]),
  ]);
});

test("multi-stream commit accepts 128 private streams and rejects oversized requests before writing", async () => {
  const items = Array.from({ length: 128 }, (_, i) => {
    const stream = i.toString(16).padStart(32, "0");
    return { stream, save: save(a, stream, 1), tag: null };
  });
  await atomic([...items, { stream, save: save(a, stream, 1), tag: null }], 400);
  const req = new Request(api("", "commit"), { method: "POST", body: Buffer.alloc((8 << 20) + 1) });
  expect((await route(req)).status).toBe(413);
  expect(await sql`SELECT 1 FROM pack_streams`).toHaveLength(0);
  await atomic(items);
  expect(await sql`SELECT 1 FROM pack_streams WHERE revision=1`).toHaveLength(128);
}, 30_000);

test("result comparisons are private, bounded and scoped to an exact inventory", async () => {
  const entry = save(a, stream, 1);
  await append([entry]);
  await append([entry], 200, bob);
  const first = await json("inventory");
  const report = (i: number) => ({ generation: 0, tag: first.tag, writer: i.toString(16).padStart(64, "0"), sealed: "ab".repeat(311) });
  const before = await charge();
  expect(await json("agreement", report(1))).toEqual({ peers: [] });
  expect(await json("agreement", report(2), 200, context("alice","device"))).toEqual({ peers: [report(1)] });
  expect(await json("agreement", report(1), 200, bob)).toEqual({ peers: [] });
  await json("agreement", report(1), 403, context("alice","share",stream));
  await json("agreement", report(1), 403, alice, other);
  await json("agreement", { ...report(1), generation: 1 }, 409);
  await json("agreement", { ...report(1), sealed: "ab".repeat(513) }, 400);
  for (let i=3; i<=9; ++i) expect((await json("agreement", report(i))).peers.length).toBeLessThanOrEqual(4);
  const rows = await sql`SELECT writer FROM pack_agreements WHERE user_id='alice'`;
  expect(rows).toHaveLength(4);
  expect(await json("inventory")).toEqual(first);
  expect(await charge()).toBe(before);
  await append([save(a,stream,2)]);
  await json("agreement", report(1), 409);
  expect(await json("agreement", { ...report(1), tag: (await json("inventory")).tag })).toEqual({ peers: [] });
  expect(await sql`SELECT * FROM pack_agreements WHERE user_id='alice'`).toHaveLength(1);
  await sql`DELETE FROM accounts WHERE user_id='alice'`;
  expect(await sql`SELECT * FROM pack_agreements`).toHaveLength(1);
});

// The model only knows the individual saves it has seen. It never calls the
// packer's range, byte offset, inventory or compaction implementations.
for (const seed of flowSeeds(4)) {
  test(`relay gaps, lost acknowledgements and quota rollback seed ${seed}`, async () => {
    let state = seed;
    const pick = (n: number) => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return Math.floor((state / 2 ** 32) * n);
    };
    const first = [1, 494, 997, 10_496][seed % 4]!;
    const allSaves = [a, b].flatMap(key => Array.from({ length: 10 + pick(6) }, (_, i) =>
      save(key, stream, first + i, 0, [], Buffer.alloc(1 + pick(512), i))));
    const queue = allSaves.slice();
    const accepted: Save[] = [];
    const here = new Set<string>();
    let cost = 0;
    while (queue.length) {
      const batch: Save[] = [];
      const size = Math.min(2 + pick(5), queue.length);
      while (batch.length < size) batch.push(queue.splice(pick(queue.length), 1)[0]!);
      if (accepted.length) batch.push(accepted[pick(accepted.length)]!);
      if (!accepted.length || pick(3) === 0) {
        // Nothing in a partially duplicated append may escape a failed charge.
        await sql`UPDATE accounts SET quota=bytes WHERE user_id='alice'`;
        await append(batch, 507);
        expect(await inventoryTag(sql, "alice", stream)).toBe(tag(stream, accepted));
        expect((await read([a.writer, b.writer])).saves).toEqual(sorted(accepted));
        await sql`UPDATE accounts SET quota=999999999 WHERE user_id='alice'`;
      }
      await append(batch);
      accepted.push(...batch.slice(0, size));
      for (const row of batch.slice(0, size)) if (pick(2)) here.add(row.commitment);
      cost = await charge();
      // The response was lost. A retry may use different grouping or order.
      await append([...batch].reverse());
      expect(await charge()).toBe(cost);
      expect(await inventoryTag(sql, "alice", stream)).toBe(tag(stream, accepted));
      // The missing counters can be on either side of ones we already hold.
      const missing = sorted(accepted.filter(row => !here.has(row.commitment)));
      const request = [a, b].flatMap(({ writer }) => {
        const gaps = missing.filter(e => e.writer === writer).map(e => [e.seq, e.seq] as [number, number]);
        return gaps.length ? [want(writer, ...gaps)] : [];
      });
      if (request.length) {
        const reply = await json("read", { want: request });
        expect(reply).toEqual({ saves: missing, more: false });
        for (const row of reply.saves) here.add(row.commitment);
      }
      expect(here.size).toBe(accepted.length);
    }
    // A second account receives the same multiset in a single batch.
    // Physical run boundaries and account histories must not affect the bill.
    expect(await inventoryTag(sql, "bob", stream)).toBe(tag(stream, []));
    await append(allSaves, 200, bob);
    const [row] = await sql`SELECT bytes FROM accounts WHERE user_id='bob'`;
    expect(Number(row.bytes)).toBe(cost);
    expect((await read([a.writer, b.writer])).saves).toEqual(sorted(allSaves));
    expect(await inventoryTag(sql, "bob", stream)).toBe(tag(stream, allSaves));
  });
}

test("a warm inventory includes only missing signed saves under the normal read authority", async () => {
  const one = save(a, stream, 1), two = save(a, stream, 2), three = save(b, stream, 1);
  await append([one, two, three]);
  const state = await json("inventory");
  const get = async (prefix: string, ctx = alice, status = 200) => {
    const response = await route(new Request(api(stream, "inventory"), { headers: { "x-weft-have": prefix } }), ctx);
    expect(response.status).toBe(status);
    if (status === 200) expect(response.headers.get("x-weft-inline")).toBe("1");
    return response.json();
  };
  const have = JSON.stringify([[a.writer, 1]]);
  const page = await json("read", { want: [want(a.writer, [2, 2]), want(b.writer, [1, 1])] });
  expect(await get(have)).toEqual({ ...state, page });
  expect(await get(have, context("alice", "device"))).toEqual({ ...state, page });
  expect(await get(JSON.stringify([[a.writer, 2], [b.writer, 1]]))).toEqual(state);
  for (const bad of ["?", "[]", "0".repeat(2049), JSON.stringify([[a.writer, 1], [a.writer, 2]]),
    JSON.stringify([[b.writer, -7]])]) expect(await get(bad)).toEqual(state);
  expect(await get(have, bob)).toEqual(await json("inventory", undefined, 200, bob));
  await get(have, context("alice", "share", other), 403);
  await append([save(a, stream, 4)]);
  expect(await get(have)).toEqual(await json("inventory"));
  await append([save(a, stream, 3), ...Array.from({ length: 18 }, (_, i) => save(a, stream, i + 5))]);
  expect(await get(have)).toEqual(await json("inventory"));
});

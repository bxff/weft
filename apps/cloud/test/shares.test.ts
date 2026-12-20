import { afterAll, beforeAll, expect, test } from "bun:test";
import type { SQL } from "bun";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { handlePacks, initializePacks, inventoryTag, type PackContext } from "../src/packs";
import { authorizeShare, handleShares, initializeShares } from "../src/shares";
import { testDatabase } from "./postgres";

// Reuse one local cluster, keeping the database for each test independent.
let cluster: Awaited<ReturnType<typeof testDatabase>> | undefined;
beforeAll(async () => { cluster = await testDatabase(); }, 60_000);
afterAll(async () => { await cluster?.close(); });

const hex = (bytes = 16) => randomBytes(bytes).toString("hex");
const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const fresh = (role: "edit" | "view", stream = hex()) => {
  const token = "weft_share_" + hex(32);
  return { token, body: { stream, role, tokenHash: hash(token) } };
};

function save(stream: string, generation = 0) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const writer = publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("hex");
  const signed = (...fields: (number | string)[]) =>
    sign(null, Buffer.from(fields.join("\n")), privateKey).toString("hex");
  const commitment = hex(32), header = randomBytes(64), body = randomBytes(96);
  return {
    writer, seq: 1, generation, commitment, sealer: writer, header: header.toString("base64"),
    body: body.toString("base64"), objects: [],
    signature: signed("weft/save/3", stream, writer, 1, commitment),
    seal: signed("weft/seal/3", stream, writer, 1, commitment, generation, writer, hash(header), hash(body), ""),
  };
}

type Grant = NonNullable<Awaited<ReturnType<typeof authorizeShare>>>;

// Reproduce the server boundary with real, independent PostgreSQL connections.
// Retain an authorization result across requests to exercise the revocation gap.
function context(sql: SQL, who: string | Grant): PackContext {
  const guest = typeof who === "string" ? undefined : who;
  const user = typeof who === "string" ? who : who.user;
  return {
    via: guest ? "share" : "selfhost", owner: !guest, user,
    ...(guest && { allowedStream: guest.allowedStream }),
    transaction(write, fn) {
      return sql.begin(async tx => {
        if (write) await tx`SELECT 1 FROM accounts WHERE user_id=${user} FOR UPDATE`;
        else await tx`SELECT 1 FROM accounts WHERE user_id=${user} FOR SHARE`;
        const generation = await guest?.revalidate(tx, write) ?? 0;
        return fn(tx, async (delta, stream, staging) => {
          if (guest) {
            expect(stream).toBe(guest.allowedStream);
            await guest.charge(tx, delta, staging);
          }
          if (!staging) await tx`UPDATE accounts SET bytes=bytes+${delta} WHERE user_id=${user}`;
        }, generation);
      }) as ReturnType<typeof fn>;
    },
  };
}

function access(sql: SQL, token: string) {
  return authorizeShare(new Request("http://localhost/api/shares/access", {
    headers: { authorization: "Bearer " + token },
  }), sql);
}

async function send(ctx: PackContext, path: string, method = "GET", data?: unknown) {
  const request = new Request("http://localhost/api/" + path, {
    method, body: data instanceof Buffer ? data : JSON.stringify(data),
  });
  try {
    const response = await handleShares(request, ctx) ?? await handlePacks(request, ctx);
    if (!response) throw Error("Missing route");
    return response;
  } catch (result) {
    if (result instanceof Response) return result;
    throw result;
  }
}

async function initialize(sql: SQL) {
  await sql`CREATE TABLE accounts (user_id text PRIMARY KEY, bytes bigint NOT NULL DEFAULT 0)`;
  await sql`INSERT INTO accounts (user_id) VALUES ('owner'), ('other')`;
  await initializePacks(sql);
  await initializeShares(sql);
  await initializeShares(sql);
  return { owner: context(sql, "owner"), other: context(sql, "other") };
}

const route = (id: string, operation = "inventory") => "encrypted/v3/" + id + "/" + operation;
const append = (ctx: PackContext, id: string, generation = 0) =>
  send(ctx, route(id, "append"), "POST", { saves: [save(id, generation)] });

test("only account owners reserve fresh, bounded streams and token hashes", async () => {
  await using database = await testDatabase();
  const { sql } = database;
  const { owner, other } = await initialize(sql);
  const { token, body } = fresh("edit");
  const create = (ctx: PackContext, input: unknown) => send(ctx, "shares", "POST", input);
  for (const via of ["device", "apikey", "share"] as const) {
    for (const ownerFlag of [false, true]) expect((await create({ ...owner, via, owner: ownerFlag }, body)).status).toBe(403);
  }
  expect((await create({ ...owner, owner: false }, body)).status).toBe(403);
  for (const invalid of [{ ...body, user: "other" }, { ...body, stream: "a" }, { ...body, role: "owner" },
      { ...body, tokenHash: token }, { ...body, token }, null, []]) {
    expect((await create(owner, invalid)).status).toBe(400);
  }
  expect((await create(owner, "x".repeat(1200))).status).toBe(413);
  expect((await append(owner, body.stream)).status).toBe(200);
  expect((await create(owner, body)).status).toBe(409);
  for (const result of await Promise.all([create(other, body), create(other, body)])) {
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ stream: body.stream, role: "edit", generation: 1 });
  }
  expect((await create(other, { ...body, role: "view" })).status).toBe(409);
  const alternative = hex();
  expect((await create(owner, { ...body, stream: alternative })).status).toBe(409);
  expect(await sql`SELECT 1 FROM pack_streams WHERE stream = ${alternative}`).toHaveLength(0);
  const list = await send(other, "shares");
  expect(list.headers.get("cache-control")).toContain("no-store");
  expect(await list.json()).toEqual({ grants: [{ stream: body.stream, role: "edit", generation: 1 }] });
  expect(await (await send(owner, "shares")).json()).toEqual({ grants: [] });
  const [row] = await sql`SELECT * FROM share_grants`;
  expect(row.token_hash).toBe(hash(token));
  expect(JSON.stringify(row)).not.toContain(token);
  expect(await access(sql, "weft_share_" + row.token_hash)).toBeNull();
  expect(await access(sql, token + "1")).toBeNull();
  const approved = await access(sql, token);
  expect(approved!.user).toBe("other");
  expect(approved!.allowedStream).toBe(body.stream);
  await sql`DELETE FROM accounts WHERE user_id = 'other'`;
  expect(await access(sql, token)).toBeNull();
  expect(await sql`SELECT 1 FROM share_grants`).toHaveLength(0);
  expect((await send(owner, route(body.stream))).status).toBe(200);
});

test("viewer cannot edit, editor cannot grant access or reach another stream", async () => {
  await using database = await testDatabase();
  const { sql } = database;
  const { owner, other } = await initialize(sql);
  const view = fresh("view"), edit = fresh("edit"), main = hex();
  expect((await append(owner, main)).status).toBe(200);
  for (const link of [view, edit]) {
    const { stream, role } = link.body;
    expect((await send(owner, "shares", "POST", link.body)).status).toBe(200);
    const guest = context(sql, (await access(sql, link.token))!);
    expect(await (await send(guest, "shares/access")).json()).toEqual({ stream, role, generation: 1 });
    expect((await send(guest, "shares")).status).toBe(403);
    expect((await send(guest, "shares", "POST", fresh("edit").body)).status).toBe(403);
    expect((await send(guest, "shares", "DELETE", { stream })).status).toBe(403);
    expect((await send(guest, "shares/merge", "POST", {})).status).toBe(403);
    expect((await send(guest, route(main))).status).toBe(403);
    expect((await append(guest, main)).status).toBe(403);
    expect((await send(guest, route(stream))).status).toBe(200);
    expect((await send(guest, route(stream, "replace"), "POST", {})).status).toBe(403);
    expect((await send(guest, route(stream, "checkpoints"), "POST", {})).status).toBe(403);
    const item = save(stream, 1);
    expect((await send(owner, route(stream, "append"), "POST", { saves: [item] })).status).toBe(200);
    const fetched = await send(guest, route(stream, "read"), "POST", { want: [{ writer: item.writer, ranges: [[1, 1]] }] });
    expect(await fetched.json()).toEqual({ saves: [item], more: false });
    expect((await append(guest, stream, 1)).status).toBe(role === "edit" ? 200 : 403);
    const object = randomBytes(90);
    const location = route(stream, "objects/" + hash(object));
    expect((await send(guest, location, "PUT", object)).status).toBe(role === "edit" ? 200 : 403);
    expect((await send(other, "shares", "DELETE", { stream })).status).toBe(200);
    expect((await send(guest, route(stream))).status).toBe(200);
    for (let i = 0; i < 2; i++) expect((await send(owner, "shares", "DELETE", { stream })).status).toBe(200);
    expect(await access(sql, link.token)).toBeNull();
    expect((await send(guest, route(stream))).status).toBe(403);
    expect((await append(guest, stream, 1)).status).toBe(403);
    expect((await append(owner, stream, 1)).status).toBe(403);
    expect((await send(owner, route(stream))).status).toBe(200);
    expect((await send(owner, "shares", "POST", link.body)).status).toBe(409);
  }
});

test("guest staging, acknowledged writes and duplicate retries obey the grant allowance", async () => {
  await using database = await testDatabase();
  const { sql } = database;
  const { owner } = await initialize(sql);
  const { token, body } = fresh("edit");
  const { stream } = body;
  await send(owner, "shares", "POST", body);
  const guest = context(sql, (await access(sql, token))!);
  const post = { saves: [save(stream, 1)] };
  const write = () => send(guest, route(stream, "append"), "POST", post);
  const charges = async () => {
    const [row] = await sql`SELECT bytes FROM share_grants`;
    return Number(row.bytes);
  };
  expect((await write()).status).toBe(200);
  const accepted = await charges();
  expect(accepted).toBeGreaterThan(0);
  expect((await write()).status).toBe(200);
  expect(await charges()).toBe(accepted);
  const remaining = (64 << 20) - 180;
  await sql`UPDATE share_grants SET bytes = ${remaining}`;
  const stage = () => {
    const object = randomBytes(90);
    return send(guest, route(stream, "objects/" + hash(object)), "PUT", object);
  };
  expect((await stage()).status).toBe(200);
  expect((await stage()).status).toBe(507);
  expect(await charges()).toBe(remaining);
  const before = await inventoryTag(sql, owner.user, stream);
  expect((await append(guest, stream, 1)).status).toBe(507);
  expect(await inventoryTag(sql, owner.user, stream)).toBe(before);
  expect(await charges()).toBe(remaining);
  expect(await sql`SELECT 1 FROM pack_objects`).toHaveLength(1);
});

test("a reserved audience stays private until its guarded directory write succeeds", async () => {
  await using database = await testDatabase();
  const { sql } = database;
  const { owner } = await initialize(sql);
  const branch = hex(), directory = hex(), pending = hex(32);
  const { token, body } = fresh("edit");
  for (let attempt = 0; attempt < 2; attempt++)
    expect((await send(owner, "shares", "POST", { ...body, pending })).status).toBe(200);
  expect(await access(sql, token)).toBeNull();
  expect((await (await send(owner, "shares")).json()).grants).toEqual([]);
  await append(owner, branch);
  await append(owner, directory);
  const expected = () => Promise.all([directory, branch, body.stream].map(async stream =>
    ({ stream, tag: await inventoryTag(sql, "owner", stream) })));
  const activate = (tags: Awaited<ReturnType<typeof expected>>) => send(owner, "shares/merge", "POST", {
    target: directory, saves: [save(directory)], expected: tags, revoke: [], requestId: pending,
  });
  const stale = await expected();
  await append(owner, branch);
  expect((await activate(stale)).status).toBe(412);
  expect(await access(sql, token)).toBeNull();
  expect((await activate(await expected())).status).toBe(200);
  expect((await send(owner, "shares", "DELETE", { stream: body.stream, pending })).status).toBe(200);
  expect(await access(sql, token)).not.toBeNull();
  expect((await (await send(owner, "shares")).json()).grants).toHaveLength(1);
});

test("failed publication releases only the matching pending uploads and blocks delayed retries", async () => {
  await using database = await testDatabase();
  const { sql } = database;
  const { owner, other } = await initialize(sql);
  const pending = hex(32), { body } = fresh("view");
  const { stream } = body;
  const reservation = { ...body, pending, snapshot: true };
  const cancel = (ctx = owner, id = pending) => send(ctx, "shares", "DELETE", { stream, pending: id });
  expect((await send(owner, "shares", "POST", reservation)).status).toBe(200);
  const blob = randomBytes(90), path = route(stream, "objects/" + hash(blob));
  expect((await send(owner, path, "PUT", blob)).status).toBe(200);
  expect((await append(owner, stream, 1)).status).toBe(200);
  await cancel(other);
  await cancel(owner, hex(32));
  const charged = async () => Number((await sql`SELECT bytes FROM accounts WHERE user_id='owner'`)[0].bytes);
  expect(await charged()).toBeGreaterThan(0);
  expect(await sql`SELECT 1 FROM pack_objects WHERE stream=${stream}`).toHaveLength(1);
  for (let i = 0; i < 2; i++) expect((await cancel()).status).toBe(200);
  expect(await charged()).toBe(0);
  expect(await sql`SELECT 1 FROM pack_objects WHERE stream=${stream}`).toHaveLength(0);
  expect(await sql`SELECT 1 FROM pack_runs WHERE stream=${stream}`).toHaveLength(0);
  expect((await send(owner, "shares", "POST", reservation)).status).toBe(409);
  expect((await send(owner, path, "PUT", blob)).status).toBe(403);
});

test("a snapshot accepts a single publication even from an older owner client", async () => {
  await using database = await testDatabase();
  const { sql } = database;
  const { owner } = await initialize(sql);
  const { token, body } = fresh("view"), pending = hex(32);
  const reserve = (data: unknown) => send(owner, "shares", "POST", data);
  const request = { ...body, pending, snapshot: true };
  for (const invalid of [{ ...body, snapshot: true }, { ...request, role: "edit" }, { ...request, snapshot: 1 }])
    expect((await reserve(invalid)).status).toBe(400);
  for (let i = 0; i < 2; i++) expect((await reserve(request)).status).toBe(200);
  expect((await reserve({ ...body, pending })).status).toBe(409);
  const directory = hex(), source = hex(), audience = body.stream;
  await append(owner, source);
  const publish = async (target: string, requestId: string) => send(owner, "shares/merge", "POST", {
    target, saves: [save(target, target === audience ? 1 : 0)], revoke: [], requestId,
    expected: await Promise.all([source, audience, ...target === directory ? [directory] : []].map(async stream =>
      ({ stream, tag: await inventoryTag(sql, owner.user, stream) }))),
  });
  expect((await publish(directory, pending)).status).toBe(412);
  expect((await publish(audience, hex(32))).status).toBe(200);
  expect(await access(sql, token)).toBeNull();
  expect((await publish(directory, pending)).status).toBe(200);
  const guest = context(sql, (await access(sql, token))!);
  expect((await send(guest, route(audience))).status).toBe(200);
  const tag = await inventoryTag(sql, owner.user, audience);
  await append(owner, source);
  expect((await publish(audience, hex(32))).status).toBe(403);
  // Older relay binaries also cannot advance this one-shot stream.
  await expect(Promise.resolve(sql`UPDATE pack_streams SET revision=revision+1 WHERE stream=${audience}`))
    .rejects.toThrow("pack_streams_snapshot");
  for (const actor of [guest, owner]) {
    expect((await append(actor, audience, 1)).status).toBe(403);
    const blob = randomBytes(90);
    expect((await send(actor, route(audience, "objects/" + hash(blob)), "PUT", blob)).status).toBe(403);
  }
  expect(await inventoryTag(sql, owner.user, audience)).toBe(tag);
  expect((await send(owner, "shares", "DELETE", { stream: audience })).status).toBe(200);
  expect(await access(sql, token)).toBeNull();
});

test("review checks every input and atomically writes Main, archives the branch and closes links once", async () => {
  await using database = await testDatabase();
  const { sql } = database;
  const { owner } = await initialize(sql);
  const main = hex(), branch = hex(), directory = hex();
  const { token, body } = fresh("edit");
  const shared = body.stream;
  await send(owner, "shares", "POST", body);
  const guest = context(sql, (await access(sql, token))!);
  const tags = () => Promise.all([main, branch, directory, shared].map(async stream =>
    ({ stream, tag: await inventoryTag(sql, "owner", stream) })));
  const request = async () => ({
    requestId: hex(32), target: main, saves: [save(main)], expected: await tags(), revoke: [shared],
    finalize: { target: directory, saves: [save(directory)] },
  });
  const publish = (input: unknown) => send(owner, "shares/merge", "POST", input);
  for (const stream of [main, branch, directory, shared]) {
    const before = await request();
    expect((await append(stream === shared ? guest : owner, stream, stream === shared ? 1 : 0)).status).toBe(200);
    expect((await publish(before)).status).toBe(412);
    expect(await access(sql, token)).not.toBeNull();
    expect(await sql`SELECT 1 FROM reviewed_writes`).toHaveLength(0);
  }
  const input = await request();
  expect((await publish({ ...input, expected: input.expected.slice(1) })).status).toBe(400);
  expect((await publish({ ...input, expected: [...input.expected, input.expected[0]] })).status).toBe(400);
  expect((await publish({ ...input, revoke: [hex()] })).status).toBe(400);
  expect((await publish({ ...input, finalize: { target: main, saves: input.saves } })).status).toBe(400);
  expect((await publish({ ...input, finalize: { target: directory, saves: input.saves } })).status).toBe(400);
  expect(await tags()).toEqual(input.expected);
  expect(await access(sql, token)).not.toBeNull();
  for (const result of await Promise.all([publish(input), publish(input)])) expect(result.status).toBe(200);
  const after = await tags();
  expect(after[0]).not.toEqual(input.expected[0]);
  expect(after[2]).not.toEqual(input.expected[2]);
  expect(after[1]).toEqual(input.expected[1]);
  expect(after[3]).toEqual(input.expected[3]);
  expect(await access(sql, token)).toBeNull();
  expect((await send(guest, route(shared))).status).toBe(403);
  expect((await append(owner, main)).status).toBe(200);
  const beforeRetry = await tags();
  expect((await publish(input)).status).toBe(200);
  expect(await tags()).toEqual(beforeRetry);
  expect((await publish({ ...input, saves: [save(main)] })).status).toBe(409);
  expect(await sql`SELECT 1 FROM reviewed_writes`).toHaveLength(1);
  await sql`DELETE FROM accounts WHERE user_id='owner'`;
  expect(await sql`SELECT 1 FROM reviewed_writes`).toHaveLength(0);
});

test("hosted entrypoint blocks guest fallback to a device credential and redacts quota errors", async () => {
  await using db = await testDatabase();
  const names = ["WEFT_PASSWORD", "CLERK_SECRET_KEY", "WEFT_ACCOUNT_AUTHORIZED_ORIGIN"];
  const before = names.map(name => process.env[name]);
  try {
    const { startCloud } = await import("../src/server");
    for (const name of names) delete process.env[name];
    const password = process.env.WEFT_PASSWORD = hex();
    const cloud = await startCloud({ db: db.url, port: 0, testLocal: true });
    try {
      const origin = "http://127.0.0.1:" + cloud.port;
      const call = (path: string, token: string, body?: unknown, headers?: Record<string, string>, method?: string) =>
        fetch(origin + "/api/" + path, {
          method: method ?? (body === undefined ? "GET" : "POST"),
          headers: { origin, authorization: "Bearer " + token, "content-type": "application/json", ...headers },
          body: JSON.stringify(body),
        });
      const login = await call("login", "", { password });
      expect(login.status).toBe(200);
      const owner = (await login.json()).token;
      const device = (await (await call("pair/encrypted", owner, {})).json()).token;
      const privateId = hex();
      expect((await call(route(privateId, "append"), owner, { saves: [save(privateId)] })).status).toBe(200);
      const { token, body } = fresh("edit");
      expect((await call("shares", owner, body, { origin: "https://other.example.invalid" })).status).toBe(403);
      expect((await call("shares", owner, body)).status).toBe(200);
      expect(await (await call("shares", owner, { list: true })).json()).toEqual({
        grants: [{ stream: body.stream, role: body.role, generation: 1 }],
      });
      expect((await call("shares/access", token)).status).toBe(200);
      for (const path of ["shares", "account/library", "devices", "keys", "pair/encrypted", "shares/merge"]) {
        const post = ["account/library", "pair/encrypted", "shares/merge"].includes(path);
        expect((await call(path, token, post ? {} : undefined)).status).toBe(401);
      }
      const ambient = { "x-device-token": device };
      expect((await call(route(privateId), "", undefined, ambient)).status).toBe(200);
      expect((await call(route(privateId), token, undefined, ambient)).status).toBe(403);
      expect((await call(route(body.stream), token, undefined, ambient)).status).toBe(200);
      const write = () => call(route(body.stream, "append"), token, { saves: [save(body.stream, 1)] });
      expect((await write()).status).toBe(200);
      await cloud.store.setUserQuota("self", 1);
      const full = await write();
      expect(full.status).toBe(507);
      const failure = await full.json();
      for (const field of ["usage", "reserved", "limit", "class"]) expect(failure).not.toHaveProperty(field);
      expect((await call("shares", owner, { stream: body.stream }, undefined, "DELETE")).status).toBe(200);
      expect((await call(route(privateId), token, undefined, ambient)).status).toBe(401);
      expect((await write()).status).toBe(401);
    } finally {
      await cloud.stop();
    }
  } finally {
    for (const [index, name] of names.entries()) {
      if (before[index] === undefined) delete process.env[name];
      else process.env[name] = before[index];
    }
  }
});

test("only the owner can publish a projection, against both private and audience inventories", async () => {
  await using database = await testDatabase();
  const { sql } = database;
  const { owner } = await initialize(sql);
  const draft = hex();
  expect((await append(owner, draft)).status).toBe(200);
  const { token, body } = fresh("edit");
  expect((await send(owner, "shares", "POST", body)).status).toBe(200);
  const guest = context(sql, (await access(sql, token))!);
  const audience = body.stream;
  const request = async () => ({
    requestId: hex(32), target: audience, saves: [save(audience, 1)], revoke: [],
    expected: await Promise.all([draft, audience].map(async stream =>
      ({ stream, tag: await inventoryTag(sql, owner.user, stream) }))),
  });
  const publish = (input: unknown) => send(owner, "shares/merge", "POST", input);
  const first = await request();
  expect((await send(guest, "shares/merge", "POST", first)).status).toBe(403);
  expect((await publish({ ...first, expected: first.expected.slice(1) })).status).toBe(403);
  expect((await publish({ ...first, finalize: { target: draft, saves: [save(draft)] } })).status).toBe(403);
  expect((await append(owner, draft)).status).toBe(200);
  expect((await publish(first)).status).toBe(412);
  const second = await request();
  expect((await publish(second)).status).toBe(200);
  const third = await request();
  expect((await append(guest, audience, 1)).status).toBe(200);
  expect((await publish(third)).status).toBe(412);
  const final = await request();
  expect((await send(owner, "shares", "DELETE", { stream: audience })).status).toBe(200);
  expect((await publish(final)).status).toBe(412);
});

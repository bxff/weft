import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CloudStore } from "../src/store";
import { Usage } from "../src/usage";
import { SyncWindow } from "../src/sync-window";
import { authorizeShare, handleShares } from "../src/shares";
import { inventoryTag, handlePacks, pruneStaged } from "../src/packs";
import { proof, seed, sizedSave, entryBytes, verifiedFixture } from "./relay-fixture";
import { digest, identity, save } from "./pack-fixture";
import { testDatabase } from "./postgres";

const user = "alice", root = "11".repeat(16), first = "22".repeat(16), second = "33".repeat(16);
const replica = "44".repeat(16), day = 86_400_000, old = Date.now() - 65 * day;
const url = "http://fixture.invalid/api/encrypted/v3/";

// Keep one test cluster running. Each fixture still owns its database.
let cluster: Awaited<ReturnType<typeof testDatabase>> | undefined;
beforeAll(async () => { cluster = await testDatabase(); }, 60_000);
afterAll(async () => { await cluster?.close(); });

async function fixture() {
  const db = await testDatabase();
  const store = await CloudStore.open(db.url);
  const dir = mkdtempSync(join(tmpdir(), "weft-free-"));
  const previous = process.env.WEFT_FREE_SYNC_WINDOW_ACCOUNTS;
  process.env.WEFT_FREE_SYNC_WINDOW_ACCOUNTS = user;
  const close = async () => {
    if (previous === undefined) delete process.env.WEFT_FREE_SYNC_WINDOW_ACCOUNTS;
    else process.env.WEFT_FREE_SYNC_WINDOW_ACCOUNTS = previous;
    try { await store.close(); } finally {
      await db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
  try {
    const usage = await Usage.open(store, undefined, { capacity: 0, quota507: 0 }, true);
    const window = new SyncWindow(usage, dir);
    await expect(window.ready()).rejects.toThrow(/backup/);
    await seed(store, user, root);
    const head = await inventoryTag(db.sql, user, root);
    const owner = usage.context({ userId: user, via: "selfhost" }, true);
    const device = async () => usage.context((await store.lookup("device", await store.mintDeviceToken(user, "test tablet")))!, false);
    const tablet = await device();
    const backup = async () => {
      const file = await verifiedFixture(store, db.url, dir);
      await window.ready();
      return join(dir, file.name);
    };
    type Survey = { checks?: [string, string][]; status?: string[][]; holders?: Record<string, string> };
    const run = (input: object, ctx = tablet): Promise<Survey> => window.handle(ctx, root, { head, ...input });
    return { store, db, usage, owner, tablet, run, device, backup, [Symbol.asyncDispose]: close };
  } catch (error) { await close(); throw error; }
}

async function rejected(promise: Promise<unknown>, status: number) {
  const result = await promise.catch(error => error);
  expect(result).toBeInstanceOf(Response);
  expect(result).toHaveProperty("status", status);
}

test("Free requires a fresh independent copy and current tablet proof before withholding a notebook", async () => {
  await using f = await fixture();
  const { store, db, owner, tablet, run, usage } = f;
  const a = await seed(store, user, first);
  const b = await seed(store, user, second, sizedSave(second, 1, 512 << 10));
  const archive = await f.backup();
  const before = await store.usageTotal(user);
  const items = [[first, a.commitment, replica, old, "seen"], [second, b.commitment, replica, old, "seen"]];
  const check = async () => (await run({ items })).checks!;
  const prove = (nonce: string, row: typeof a, ctx = tablet) => run({ confirm: [nonce, proof(nonce, [row])] }, ctx);
  const challenge = async () => (await check()).find(([scope]) => scope === second)![1];

  const checks = await check();
  expect(checks.length).toBe(2);
  await run({ open: [first, a.commitment, await inventoryTag(db.sql, user, first)] }, owner);
  await rejected(prove(checks.find(([id]) => id === first)![1], a), 409);
  const data = Buffer.alloc(177, 4);
  const endpoint = url + second;
  await handlePacks(new Request(endpoint + "/objects/" + digest(data), { method: "PUT", body: data }), owner);
  await rejected(prove(checks.find(([id]) => id === second)![1], b), 409);
  expect(await store.usageTotal(user)).toBe(before);
  expect(await check()).toHaveLength(0);
  await db.sql`UPDATE pack_objects SET expires_at=now()-interval '1 second' WHERE user_id=${user}`;
  await owner.transaction(true, tx => pruneStaged(tx, user));
  await rejected(prove(await challenge(), a), 409);
  const stale = await challenge();
  utimesSync(archive, new Date(0), new Date(0));
  await rejected(prove(stale, b), 409);
  expect(await store.usageTotal(user)).toBe(before);
  await f.backup();
  const valid = await challenge();
  expect((await prove(valid, b)).status).toEqual([[second, "tablet"]]);
  await rejected(prove(valid, b), 409);
  expect(await store.usageTotal(user)).toBe(before - entryBytes(b));
  expect(await usage.physical(db.sql)).toBe(before);
  await rejected(handlePacks(new Request(endpoint + "/inventory"), owner), 423);

  expect(await run({ scopes: [second] }, owner)).toMatchObject({ holders: { [second]: tablet.device } });
  expect(await run({ scopes: [second] })).not.toHaveProperty("holders");
  expect(await run({ request: second }, owner)).toMatchObject({ status: [[second, "requested"]], holders: {} });
  await store.revoke(user, "device", tablet.device!);
  await rejected(run({ items }), 401);
  const replacement = await f.device();
  const resume = () => run({ items: [[second, b.commitment, "55".repeat(16), old, "resume"]] }, replacement);
  await store.setUserQuota(user, before - 1);
  expect(await resume()).toMatchObject({ status: [[second, "requested"]], paused: true });
  await store.setUserQuota(user, before);
  expect((await resume()).status).toEqual([[second, "upload"]]);
  expect(await store.usageTotal(user)).toBe(before);
  const nonce = (await resume()).checks![0]![1];
  expect((await prove(nonce, b, replacement)).status).toEqual([]);
  expect(await store.usageTotal(user)).toBe(before);
  expect((await handlePacks(new Request(endpoint + "/inventory"), owner))?.status).toBe(200);
}, 90_000);

test("an original deferred tablet can resume, other replicas cannot fabricate the missing notebook", async () => {
  await using f = await fixture();
  const { store, tablet, run, owner } = f;
  const b = save(identity(), first, 1);
  const row = [first, b.commitment, replica, old];
  const probe = (action: string) => run({ items: [[...row, action]] });
  expect((await probe("seen")).status).toEqual([]);
  expect((await probe("defer")).status).toEqual([[first, "tablet"]]);
  const other = await f.device();
  const changed = { items: [[first, b.commitment, "33".repeat(16), old, "resume"]] };
  expect((await run(changed, other)).status).toEqual([[first, "tablet"]]);
  const legacy="77".repeat(32);
  await rejected(run({items:[[first, "66".repeat(32), replica, old, "resume", b.commitment]]}),409);
  await rejected(run({items:[[first, b.commitment, "33".repeat(16), old, "resume", legacy]]},other),409);
  expect((await run({items:[[...row,"resume",legacy]]})).status).toEqual([[first,"upload"]]);
  expect((await probe("resume")).status).toEqual([[first, "upload"]]);
  const upload = (ctx: typeof owner) => handlePacks(new Request(url + first + "/append", {
    method: "POST", body: JSON.stringify({ saves: [b] }),
  }), ctx);
  await rejected(upload(other), 423);
  await rejected(upload(owner), 423);
  expect((await upload(tablet))?.status).toBe(200);
  const nonce = (await probe("seen")).checks![0]![1];
  expect((await run({ confirm: [nonce, proof(nonce, [b])] })).status).toEqual([]);
  expect(await store.usageTotal(user)).toBeGreaterThan(entryBytes(b));
});

test("only the owner sees the reporting tablet for deferred uploads, including an imported survey", async () => {
  await using f = await fixture();
  const { db, owner, run, store, tablet, usage } = f;
  const other = await f.device();
  const key = await store.mintApiKey(user, "test");
  const api = usage.context((await store.lookup("apikey", key.key))!, false);
  const anchor = "55".repeat(32), legacy = "66".repeat(32), another = "77".repeat(16);
  const read = (scopes: string[]) => run({ scopes }, owner);
  const survey = (ctx: typeof tablet, id: string, pin: string) =>
    run({ items: [[second, pin, id, old, "seen"]] }, ctx);
  expect(await run({ items: [[first, anchor, replica, old, "defer"]] })).not.toHaveProperty("holders");
  expect(await run({ items: [[second, legacy, another, old, "defer"]] }, other)).not.toHaveProperty("holders");
  expect(await run({ scopes: [first, second] }, api)).not.toHaveProperty("holders");
  expect(await read([])).toHaveProperty("holders", {});
  expect(await read([first])).toHaveProperty("holders", { [first]: tablet.device });
  expect(await read([first, second])).toHaveProperty("holders", { [first]: tablet.device, [second]: other.device });

  // Older deferred registrations retain the replica and pin but may not
  // have a device association until that tablet next reports the same file.
  await db.sql`UPDATE sync_window SET device=NULL WHERE user_id=${user} AND library=${second}`;
  await db.sql`INSERT INTO legacy_activity(user_id,library,root,anchor,used,opened,returned,state,replica,pending)
    VALUES(${user},${second},${root},${legacy},${old},${old},0,'tablet',${another},true)`;
  await survey(tablet, replica, legacy);
  await survey(tablet, another, anchor);
  expect(await read([second])).toHaveProperty("holders", {});
  await survey(other, another, legacy);
  await survey(tablet, replica, legacy);
  expect(await read([second])).toHaveProperty("holders", { [second]: other.device });
  expect(await run({ request: second }, owner)).toMatchObject({ status: [[second, "requested"]], holders: {} });
  await store.revoke(user, "device", other.device!);
  await rejected(run({ items: [[second, anchor, replica, old, "resume", legacy]] }), 409);
  const replacement = await f.device();
  expect(await run({ items: [[second, anchor, another, old, "resume", legacy]] }, replacement))
    .toMatchObject({ status: [[second, "upload"]] });
  expect(await read([second])).toMatchObject({ status: [[second, "returning"]], holders: {} });
});

test("proof batches rotate across old notebooks and exclude fresh opens after a cutover", async () => {
  await using f = await fixture();
  const { store, db, run } = f;
  const items: unknown[][] = [];
  for (let i = 0; i < 10; i++) {
    const scope = i.toString(16).padStart(32, "0");
    const row = await seed(store, user, scope);
    items.push([scope, row.commitment, replica, old, "seen"]);
  }
  const row = await seed(store, user, first);
  await db.sql`INSERT INTO legacy_activity(user_id,library,root,anchor,used,opened,returned,state,pending)
    VALUES(${user},${first},${root},${row.commitment},${old},${old},0,'online',false)`;
  const opened = Date.now();
  items.push([first, row.commitment, replica, opened, "open"]);
  await f.backup();
  const checks = async () => (await run({ items })).checks!.map(([id]) => id);
  const batch = await checks();
  expect(batch).toHaveLength(8);
  const all = new Set([...batch, ...await checks()]);
  expect(all.size).toBe(10);
  expect(all.has(first)).toBeFalse();
  const [activity] = await db.sql`SELECT used::float8, opened::float8 FROM sync_window WHERE library=${first}`;
  expect(activity).toMatchObject({ used: opened, opened });
}, 90_000);

test("recently used books remain online except under genuine pressure from a newer edit", async () => {
  await using f = await fixture();
  const { store, run, owner } = f;
  const a = await seed(store, user, first), b = await seed(store, user, second);
  await f.backup();
  const rows = [[first, a.commitment, replica, Date.now() - day, "seen"],
    [second, b.commitment, replica, Date.now() - 300_000, "seen"]];
  expect((await run({ items: rows })).checks).toHaveLength(0);
  const bytes = await store.usageTotal(user);
  await store.setUserQuota(user, bytes);
  const post = () => handlePacks(new Request(url + second + "/append", {
    method: "POST", body: JSON.stringify({ saves: [save(identity(), second, 1)] }),
  }), owner);
  await rejected(post(), 507);
  const checks = (await run({ items: rows })).checks!;
  expect(checks.map(([id]) => id)).toEqual([first]);
  const nonce = checks[0]![1];
  expect((await run({ confirm: [nonce, proof(nonce, [a])] })).status).toEqual([[first, "tablet"]]);
  expect((await post())?.status).toBe(200);
  expect(await store.usageTotal(user)).toBe(bytes);
}, 90_000);

test("a browser retry keeps the original visit time and a held book waits for a fresh open or request", async () => {
  await using f = await fixture();
  const { store, db, run, owner } = f;
  const row = await seed(store, user, first);
  const open = [first, row.commitment, await inventoryTag(db.sql, user, first)];
  const visit = (openedAt: number) => run({ open, openedAt }, owner);
  const used = async () => (await db.sql`SELECT used::float8 FROM sync_window
    WHERE user_id=${user} AND library=${first}`)[0].used;
  await visit(old);
  await visit(old - day);
  await visit(old);
  expect(await used()).toBe(old);
  await rejected(visit(-1), 400);
  await f.backup();
  const survey = (time: number, action: string) => run({ items: [[first, row.commitment, replica, time, action]] });
  const confirm = (nonce: string) => run({ confirm: [nonce, proof(nonce, [row])] });
  const offload = (await survey(old, "seen")).checks![0]![1];
  expect((await confirm(offload)).status).toEqual([[first, "tablet"]]);
  // A tablet or offline browser can check in weeks after the visit.
  expect((await survey(old + day, "open")).status).toEqual([[first, "tablet"]]);
  expect((await run({ request: first }, owner)).status).toEqual([[first, "requested"]]);
  expect((await survey(old, "seen")).status).toEqual([[first, "upload"]]);
  const restored = (await survey(old, "seen")).checks![0]![1];
  expect((await confirm(restored)).status).toEqual([]);
  await visit(Date.now() - day);
  expect(await used()).toBe(old);
  const fresh = Date.now();
  await visit(fresh);
  expect(await used()).toBe(fresh);
  await rejected(visit(fresh + 60_000), 409);
  await visit(fresh + day);
  await visit(fresh + day);
  expect(await used()).toBe(fresh);
  const ahead = fresh + 120_000;
  await survey(ahead, "open");
  const credited = await used();
  expect(credited).toBeLessThanOrEqual(Date.now());
  await survey(ahead, "open");
  expect(await used()).toBe(credited);
}, 90_000);

test("quota pressure from an edit larger than its notebook can accommodate leaves recent files online", async () => {
  await using f = await fixture();
  const { store, run, owner } = f;
  const a = await seed(store, user, first);
  const b = await seed(store, user, second, sizedSave(second, 1, 8192));
  const third = "55".repeat(16), c = await seed(store, user, third);
  await f.backup();
  const bytes = await store.usageTotal(user);
  await store.setUserQuota(user, bytes);
  const items = [[first, a.commitment, replica, Date.now() - day, "seen"],
    [second, b.commitment, replica, Date.now() - 600_000, "seen"],
    [third, c.commitment, replica, Date.now() - 300_000, "seen"]];
  // The target, directory and newer notebook must all remain online.
  for (const growth of [bytes - entryBytes(b) + 1, entryBytes(a) + 1]) {
    const post = handlePacks(new Request(url + second + "/append", {
      method: "POST", body: JSON.stringify({ saves: [sizedSave(second, 1, growth)] }),
    }), owner);
    await rejected(post, 507);
    expect(await run({ items })).toMatchObject({ paused: true, checks: [] });
  }
  expect(await store.usageTotal(user)).toBe(bytes);
}, 90_000);

test("a funded return releases its pressure before another recent file can be paused", async () => {
  await using f = await fixture();
  const { store, run, owner } = f;
  const third = "55".repeat(16);
  const a = await seed(store, user, first);
  const b = await seed(store, user, second, sizedSave(second, 1, 512));
  const c = await seed(store, user, third, sizedSave(third, 1, 1024));
  await f.backup();
  const bytes = await store.usageTotal(user);
  const items = [[first, a.commitment, replica, Date.now() - 2 * day, "seen"],
    [second, b.commitment, replica, old, "seen"], [third, c.commitment, replica, Date.now() - day, "seen"]];
  const confirm = (nonce: string, row: typeof a) => run({ confirm: [nonce, proof(nonce, [row])] });
  await confirm((await run({ items })).checks![0]![1], b);
  await store.setUserQuota(user, bytes - entryBytes(a));
  await run({ request: second }, owner);
  const pressure = await run({ items });
  expect(pressure).toMatchObject({ paused: true });
  const firstProof = pressure.checks!.find(([scope]) => scope === first)![1];
  await confirm(firstProof, a);
  expect(await run({ items })).toMatchObject({ paused: false, checks: [],
    status: [[first, "tablet"], [second, "upload"]] });
  const proofForReturn = (await run({ items })).checks!;
  expect(proofForReturn.map(([scope]) => scope)).toEqual([second]);
  await confirm(proofForReturn[0]![1], b);
  expect(await run({ items })).toMatchObject({ paused: false, checks: [], status: [[first, "tablet"]] });
  expect(await store.usageTotal(user)).toBe(bytes - entryBytes(a));
}, 90_000);

test("a refused atomic save protects every notebook it needs to retry", async () => {
  await using f = await fixture();
  const { store, db, run, owner } = f;
  const a = await seed(store, user, first);
  const b = await seed(store, user, second);
  await f.backup();
  const items = [[first, a.commitment, replica, Date.now() - 2 * day, "seen"],
    [second, b.commitment, replica, Date.now() - day, "seen"]];
  await run({ items });
  const writes = await Promise.all([first, root].map(async stream => ({
    stream, tag: await inventoryTag(db.sql, user, stream), save: save(identity(), stream, 1),
  })));
  const limit = await store.usageTotal(user) + entryBytes(writes[0]!.save);
  const commit = (items = writes) => handlePacks(new Request(url + "commit", {
    method: "POST", body: JSON.stringify({ items }),
  }), owner);
  // A refusal on the first stream still has to account for the second.
  await store.setUserQuota(user, await store.usageTotal(user));
  await rejected(commit([...writes].reverse()), 507);
  expect((await run({ items })).checks).toEqual([]);
  await store.setUserQuota(user, limit);
  const tooLarge = [writes[0]!, { ...writes[1]!, save: sizedSave(root, 1, entryBytes(b) + 1) }];
  await rejected(commit(tooLarge), 507);
  expect((await run({ items })).checks).toEqual([]);
  await rejected(commit(), 507);
  const checks = (await run({ items })).checks!;
  expect(checks.map(([scope]) => scope)).toEqual([second]);
  // A save to any prerequisite invalidates both the pending transaction
  // and the challenge issued to make room for it.
  const stale = checks[0]![1];
  const edit = await seed(store, user, first);
  await rejected(commit(), 412);
  await rejected(run({ confirm: [stale, proof(stale, [b])] }), 409);
  expect(await run({ items })).toMatchObject({ checks: [], paused: false });
  writes[0]!.tag = await inventoryTag(db.sql, user, first);
  await store.setUserQuota(user, limit + entryBytes(edit));
  await rejected(commit(), 507);
  const nonce = (await run({ items })).checks![0]![1];
  await run({ confirm: [nonce, proof(nonce, [b])] });
  expect((await commit())?.status).toBe(200);
  expect(await store.usageTotal(user)).toBe(limit + entryBytes(edit));
}, 90_000);

test("temporary uploads share the remaining account allowance without forcing unrelated files out", async () => {
  await using f = await fixture();
  const { store, db, owner, usage } = f;
  const before = await store.usageTotal(user);
  const data = Buffer.alloc(2048, 9), charge = data.length + 64;
  const limit = before + charge;
  await store.setUserQuota(user, limit);
  const put = (scope: string, body = data) => handlePacks(new Request(url + scope + "/objects/" + digest(body),
    { method: "PUT", body }), owner);
  expect((await put(first))?.status).toBe(200);
  expect((await put(first))?.status).toBe(200);
  await rejected(put(second), 507);
  expect(await usage.need(db.sql, user, limit)).toBeUndefined();
  expect(await usage.physical(db.sql)).toBe(before + charge);
  const replacement = Buffer.alloc(data.length, 8);
  await rejected(put(first, replacement), 507);
  expect(await usage.need(db.sql, user, limit)).toBeDefined();
  await db.sql`UPDATE pack_objects SET expires_at=now()-interval '1 minute' WHERE user_id=${user}`;
  expect((await put(first, replacement))?.status).toBe(200);
  expect(await usage.need(db.sql, user, limit)).toBeUndefined();
  const extra = Buffer.alloc(150, 8);
  await rejected(handlePacks(new Request(url + first + "/objects/" + digest(extra),
    { method: "PUT", body: extra }), owner), 507);
  expect(await usage.need(db.sql, user, limit)).toBeDefined();
  // Expired uploads in other streams wait for garbage collection but no
  // longer reserve space. A small committed edit also takes precedence.
  await db.sql`UPDATE pack_objects SET expires_at=now()-interval '1 minute' WHERE user_id=${user}`;
  expect((await put(second))?.status).toBe(200);
  expect(await usage.need(db.sql, user, limit)).toBeUndefined();
  const edit = save(identity(), root, 1);
  const response = await handlePacks(new Request(url + root + "/append", {
    method: "POST", body: JSON.stringify({ saves: [edit] }),
  }), owner);
  expect(response?.status).toBe(200);
  expect(await store.usageTotal(user)).toBe(before + entryBytes(edit));
  await rejected(handlePacks(new Request(url + second + "/objects/" + digest(extra),
    { method: "PUT", body: extra }), owner), 507);
  expect(await usage.need(db.sql, user, limit)).toBeUndefined();
});

test("a staged first upload must fit alongside its verified directory", async () => {
  await using f = await fixture();
  const { store, db, run, usage } = f;
  const a = await seed(store, user, first);
  await f.backup();
  const directory = root + "/" + await inventoryTag(db.sql, user, root);
  const owner = usage.context({ userId: user, via: "selfhost" }, true, undefined, directory);
  await store.setUserQuota(user, await store.usageTotal(user));
  const data = Buffer.alloc(entryBytes(a) - 64 + 1);
  const items = [[first, a.commitment, replica, Date.now() - day, "seen"]];
  for (const client of [owner, f.owner]) {
    await rejected(handlePacks(new Request(url + second + "/objects/" + digest(data),
      { method: "PUT", body: data }), client), 507);
    expect(await run({ items })).toMatchObject({ paused: true, checks: [] });
  }
  const limit = await store.usageTotal(user) + entryBytes(a);
  await store.setUserQuota(user, limit);
  const put = () => handlePacks(new Request(url + second + "/objects/" + digest(data),
    { method: "PUT", body: data }), owner);
  await rejected(put(), 507);
  expect((await run({ items })).checks).toHaveLength(1);
  await seed(store, user, root);
  await rejected(put(), 409);
  expect(await usage.need(db.sql, user, limit)).toBeUndefined();
}, 90_000);

test("retained legacy bytes do not keep a funded editor save under pressure", async () => {
  await using f = await fixture();
  const { store, db, owner, usage } = f;
  const row = await seed(store, user, first);
  const bytes = await store.usageTotal(user);
  await store.setUserQuota(user, bytes);
  await db.sql`UPDATE accounts SET legacy_bytes=${bytes} WHERE user_id=${user}`;
  const edit = save(identity(), root, 1);
  const post = () => handlePacks(new Request(url + root + "/append", {
    method: "POST", body: JSON.stringify({ saves: [edit] }),
  }), owner);
  await rejected(post(), 507);
  expect(await usage.need(db.sql, user, bytes)).toBeDefined();
  await owner.transaction(true, tx => usage.charge(tx, user, first, -entryBytes(row)));
  expect(await store.usageTotal(user)).toBe(bytes);
  expect(await usage.need(db.sql, user, bytes)).toBeUndefined();
  expect((await post())?.status).toBe(200);
});

test("a guest edit that reaches quota cannot displace the owner's recent notebooks", async () => {
  await using f = await fixture();
  const { store, db, run, owner, usage } = f;
  const personal = await seed(store, user, first);
  const token = "weft_share_" + "fe".repeat(32);
  const link = new Request("http://fixture.invalid/api/shares", { method: "POST",
    body: JSON.stringify({ stream: second, role: "edit", tokenHash: digest(token) }) });
  expect((await handleShares(link, owner))?.status).toBe(200);
  const grant = await authorizeShare(new Request("http://fixture.invalid/api/shares/access",
    { headers: { authorization: "Bearer " + token } }), db.sql);
  const guest = usage.context({ userId: user, via: "share" }, false, grant!);
  await f.backup();
  const bytes = await store.usageTotal(user);
  await store.setUserQuota(user, bytes);
  const edit = save(identity(), second, 1, 1);
  const post = () => handlePacks(new Request(url + second + "/append", {
    method: "POST", body: JSON.stringify({ saves: [edit] }),
  }), guest);
  await rejected(post(), 507);
  const items = [[first, personal.commitment, replica, Date.now() - day, "seen"]];
  expect(await run({ items })).toMatchObject({ paused: false, checks: [] });
  await store.setUserQuota(user, bytes + entryBytes(edit));
  expect((await post())?.status).toBe(200);
  expect(await store.usageTotal(user)).toBe(bytes + entryBytes(edit));
}, 90_000);

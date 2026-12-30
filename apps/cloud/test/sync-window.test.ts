import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, utimesSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { startCloud } from "../src/server";
import { CloudStore } from "../src/store";
import { Usage } from "../src/usage";
import { access, enroll } from "../src/library-access";
import { SyncWindow } from "../src/sync-window";
import { authorizeShare, handleShares } from "../src/shares";
import { exportPacks, inventoryTag, handlePacks, pruneStaged, subscribeChanges } from "../src/packs";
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
    const hold = async (...sizes: [string, number][]) => {
      const rows = new Map<string, ReturnType<typeof save>>();
      for (const [stream, size] of sizes) rows.set(stream, await seed(store, user, stream, sizedSave(stream, 1, size)));
      await backup();
      const items = Array.from(rows, ([stream, row]) => [stream, row.commitment, replica, old, "seen"]);
      const checks = (await run({ items })).checks!;
      expect(checks).toHaveLength(items.length);
      for (const [stream, nonce] of checks) {
        const hash = proof(nonce, [rows.get(stream)!]);
        expect((await run({ confirm: [nonce, hash] })).status).toEqual([[stream, "tablet"]]);
      }
      return rows;
    };
    return { store, db, usage, owner, tablet, run, device, backup, hold, [Symbol.asyncDispose]: close };
  } catch (error) { await close(); throw error; }
}

async function rejected(promise: Promise<unknown>, status: number) {
  const result = await promise.catch(error => error);
  expect(result).toBeInstanceOf(Response);
  expect(result).toHaveProperty("status", status);
  return result as Response;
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
  const prefix = JSON.stringify([[identity().writer, 1]]);
  const inline = () => handlePacks(new Request(endpoint + "/inventory", {
    headers: { "x-weft-have": prefix },
  }), owner);
  await rejected(inline(), 423);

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
  expect(await (await inline())!.json()).toMatchObject({ page: { saves: [b] } });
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

test("a warm tablet survey does not repeat database checks per online notebook", async () => {
  await using f = await fixture();
  const { store, run, tablet, db } = f;
  const opened = Date.now() - day;
  const items: unknown[][] = [];
  for (let i = 0; i < 30; i++) {
    const scope = i.toString(16).padStart(32, "0");
    const row = await seed(store, user, scope);
    items.push([scope, row.commitment, replica, opened, "open"]);
  }
  await f.backup();
  expect(await run({ items })).toMatchObject({ status: [], checks: [] });

  // Count statements while the account write lock blocks unrelated edits.
  // Exercise real transactions and billing queries without a timing threshold.
  const warm = async (rows: unknown[][]) => {
    let statements = 0;
    const measured: typeof tablet = {
      ...tablet,
      transaction: (write, action, stream, beforeCommit) => tablet.transaction(write, (tx, admit, generation) =>
        action(new Proxy(tx, {
          apply(target, receiver, args) {
            if (args[0]?.raw && /^\s*(SELECT|WITH|UPDATE|INSERT|DELETE)\b/i.test(args[0][0])) statements++;
            return Reflect.apply(target, receiver, args);
          },
        }), admit, generation), stream, beforeCommit),
    };
    expect(await run({ items: rows }, measured)).toMatchObject({ status: [], checks: [] });
    return statements;
  };
  const one = await warm(items.slice(0, 1));
  expect(one).toBeGreaterThan(0);
  expect(await warm(items)).toBeLessThanOrEqual(one + 1);

  // Only a genuinely newer visit should change a member of this batch.
  const changed = [...items[7]!];
  changed[3] = opened + 1;
  await rejected(run({ items: [changed, ...items] }), 400);
  expect(await db.sql`SELECT 1 FROM sync_window WHERE user_id=${user} AND opened>${opened}`).toHaveLength(0);
  expect(await run({ items: [changed, ...items.slice(8)] })).toMatchObject({ status: [], checks: [] });
  const visits = await db.sql`SELECT library FROM sync_window WHERE user_id=${user} AND opened>${opened}`;
  expect(visits).toEqual([{ library: changed[0] }]);
}, 90_000);

test("a billing change postpones every old notebook and invalidates a pending offload", async () => {
  await using f = await fixture();
  const { db, store, run } = f;
  const a = await seed(store, user, first), b = await seed(store, user, second);
  await f.backup();
  const items = [[first, a.commitment, replica, old, "seen"], [second, b.commitment, replica, old, "seen"]];
  const checks = (await run({ items })).checks!;
  expect(checks).toHaveLength(2);
  const nonce = checks.find(([scope]) => scope === first)![1];
  // The plan is still Free, but the 50-day window has started again.
  await db.sql`INSERT INTO creem_customers(customer,user_id) VALUES ('customer',${user})`;
  await db.sql`INSERT INTO creem_subscriptions(id,user_id,customer,period,updated,status,paid_until)
    VALUES('expired',${user},'customer','month',${Date.now()},'expired',0)`;
  await rejected(run({ confirm: [nonce, proof(nonce, [a])] }), 409);
  expect(await run({ items })).toMatchObject({ free: true, status: [], checks: [] });
}, 90_000);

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
  expect(await usage.report(user)).toMatchObject({ bytes, combined: { active: bytes - entryBytes(row), bytes: bytes - entryBytes(row), limit: 2 * bytes } });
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
  // An archived notebook fills the combined allowance even though there
  // is now enough active space. Never expose the owner's totals to guests.
  await store.setUserQuota(user, null);
  await f.hold(["55".repeat(16), bytes + entryBytes(edit) + 1]);
  await store.setUserQuota(user, bytes + entryBytes(edit));
  expect(await (await rejected(post(), 507)).json()).toEqual({ error: "shared storage limit reached" });
  expect(await run({ items })).toMatchObject({ paused: false, checks: [] });
  await store.setUserQuota(user, bytes + entryBytes(edit) + 1);
  expect((await post())?.status).toBe(200);
  expect(await store.usageTotal(user)).toBe(bytes + entryBytes(edit));
}, 90_000);

test("Free counts retained history once, serializes new saves and still returns a verified copy over the ceiling", async () => {
  await using f = await fixture();
  const { owner, store, db, usage, run } = f;
  const limit = 4096, size = 512, active = await store.usageTotal(user);
  const held = await f.hold([first, 1024], [second, 3072], ["55".repeat(16), limit - active - size]);
  const writes = await Promise.all([root, first].map(async stream => ({
    stream, tag: await inventoryTag(db.sql, user, stream), save: save(identity(), stream, 1),
  })));
  await rejected(handlePacks(new Request(url + "commit", {
    method: "POST", body: JSON.stringify({ items: writes }),
  }), owner), 423);
  await store.setUserQuota(user, limit);
  const stream = "66".repeat(16);
  const append = (row: ReturnType<typeof save>) => handlePacks(new Request(url + stream + "/append", {
    method: "POST", body: JSON.stringify({ saves: [row] }),
  }), owner).catch(error => error as Response);
  const rows = [sizedSave(stream, 1, size), sizedSave(stream, 1, size)];
  const results = await Promise.all(rows.map(append));
  expect(results.map(r => r?.status).sort()).toEqual([200, 507]);
  expect(await results.find(r => r?.status === 507)!.json()).toMatchObject({
    reason: "retained", usage: limit * 2, limit: limit * 2,
  });
  const winner = rows[results.findIndex(r => r?.status === 200)]!;
  expect((await append(winner))?.status).toBe(200);
  expect(await usage.report(user)).toEqual({ bytes: active + size, limit, combined: { active: active + size, bytes: limit * 2, limit: limit * 2 } });
  expect(await usage.physical(db.sql)).toBe(limit * 2);
  expect(await usage.need(db.sql, user, limit)).toBeUndefined();
  const exported = async () => {
    const files = [];
    for await (const { path, bytes } of exportPacks(db.sql, user)) files.push([path, digest(bytes)]);
    return files;
  };
  const before = await exported();
  expect(before.length).toBeGreaterThan(3);
  await store.setUserQuota(user, limit - 1);
  await run({ request: first }, owner);
  const row = held.get(first)!;
  const resume = () => run({ items: [[first, row.commitment, replica, old, "resume"]] });
  expect((await resume()).status).toEqual([[first, "upload"]]);
  const nonce = (await resume()).checks![0]![1];
  expect((await run({ confirm: [nonce, proof(nonce, [row])] })).status).toEqual([]);
  expect(await usage.report(user)).toMatchObject({ bytes: active + size + 1024,
    combined: { bytes: limit * 2, limit: (limit - 1) * 2 } });
  expect(await exported()).toEqual(before);
  expect((await append(save(identity(), stream, 1)))?.status).toBe(507);
  expect(await usage.physical(db.sql)).toBe(limit * 2);
}, 90_000);

test("temporary pieces share Free retained room with edits, expire and are charged once on promotion", async () => {
  await using f = await fixture();
  const { store, db, usage, owner } = f;
  const limit = 4096, active = await store.usageTotal(user);
  const data = Buffer.alloc(448, 1), id = digest(data), staged = data.length + 64;
  const edit = save(identity(), root, 1, 0, [id]);
  const room = staged + entryBytes(edit);
  await f.hold([first, 3072], [second, 3072], ["55".repeat(16), 2048 - active - room]);
  await store.setUserQuota(user, limit);
  const put = (bytes: Buffer) => handlePacks(new Request(url + root + "/objects/" + digest(bytes),
    { method: "PUT", body: bytes }), owner);
  const append = (row: typeof edit) => handlePacks(new Request(url + root + "/append", {
    method: "POST", body: JSON.stringify({ saves: [row] }),
  }), owner);
  const results = await Promise.all([put(data), put(Buffer.alloc(data.length, 2))].map(p => p.catch(error => error as Response)));
  expect(results.map(r => r?.status).sort()).toEqual([200, 507]);
  expect(await usage.physical(db.sql)).toBe(2 * limit - entryBytes(edit));
  const byOne = sizedSave(root, 1, entryBytes(edit) + 1);
  expect(await (await rejected(append(byOne), 507)).json()).toMatchObject({ reason: "retained" });
  await db.sql`UPDATE pack_objects SET expires_at=now()-interval '1 minute' WHERE user_id=${user}`;
  expect((await put(data))?.status).toBe(200);
  expect((await put(data))?.status).toBe(200);
  expect((await append(edit))?.status).toBe(200);
  expect(await usage.report(user)).toEqual({ bytes: active + room, limit, combined: { active: active + room, bytes: 2 * limit, limit: 2 * limit } });
  await rejected(put(Buffer.alloc(1)), 507);
  await owner.transaction(true, tx => pruneStaged(tx, user));
  expect(await usage.physical(db.sql)).toBe(2 * limit);
}, 90_000);

test("an impossible combined save cannot displace recent notebooks even after a pressure challenge", async () => {
  await using f = await fixture();
  const { owner, run, db, store } = f;
  const limit = 2048;
  const a = await seed(store, user, first, sizedSave(first, 1, 1400));
  const active = await store.usageTotal(user);
  const room = 2 * limit - active - 1536;
  await f.hold([second, 1536]);
  await store.setUserQuota(user, limit);
  const items = [[first, a.commitment, replica, Date.now() - day, "seen"]];
  await run({ items });
  const fresh = "55".repeat(16);
  const writes = [{ stream: fresh, tag: null, save: sizedSave(fresh, 1, 400) },
    { stream: root, tag: await inventoryTag(db.sql, user, root), save: sizedSave(root, 1, room - 399) }];
  const commit = () => handlePacks(new Request(url + "commit", {
    method: "POST", body: JSON.stringify({ items: writes }),
  }), owner);
  expect(await (await rejected(commit(), 507)).json()).toMatchObject({ reason: "retained" });
  expect((await run({ items })).checks).toEqual([]);
  writes[1]!.save = sizedSave(root, 1, room - 400);
  expect(await (await rejected(commit(), 507)).json()).toMatchObject({ reason: "quota" });
  const nonce = (await run({ items })).checks![0]![1];
  const data = Buffer.alloc(80);
  expect((await handlePacks(new Request(url + root + "/objects/" + digest(data),
    { method: "PUT", body: data }), owner))?.status).toBe(200);
  await rejected(run({ confirm: [nonce, proof(nonce, [a])] }), 409);
  expect((await run({ items })).checks).toEqual([]);
  expect(await store.usageTotal(user)).toBe(active);
}, 90_000);

test("an expiring attachment invalidates a refused atomic save even when another upload takes its place", async () => {
  await using f = await fixture();
  const { store, db, run, owner } = f;
  const limit = 4096, active = 3000;
  const recent = await seed(store, user, first, sizedSave(first, 1, active - await store.usageTotal(user)));
  const file = Buffer.alloc(960, 1), id = digest(file), fresh = "55".repeat(16);
  const entries = [{ stream: fresh, tag: null, save: sizedSave(fresh, 1, 1100) },
    { stream: root, tag: await inventoryTag(db.sql, user, root), save: save(identity(), root, 1, 0, [id]) }];
  const room = file.length + 64 + entries.reduce((n, item) => n + entryBytes(item.save), 0);
  await f.hold([second, 2 * limit - active - room]);
  await store.setUserQuota(user, limit);
  const items = [[first, recent.commitment, replica, Date.now() - day, "seen"]];
  await run({ items });
  const put = (bytes: Buffer) => handlePacks(new Request(url + root + "/objects/" + digest(bytes),
    { method: "PUT", body: bytes }), owner);
  const commit = () => handlePacks(new Request(url + "commit", {
    method: "POST", body: JSON.stringify({ items: entries }),
  }), owner);
  expect((await put(file))?.status).toBe(200);
  await db.sql`UPDATE pack_objects SET expires_at=statement_timestamp()+interval '2 seconds'
    WHERE user_id=${user} AND stream=${root} AND id=${id}`;
  // The first stream fails the active allowance. Its second dependency
  // would promote the staged file and exactly fill the combined budget.
  expect(await (await rejected(commit(), 507)).json()).toMatchObject({ reason: "quota" });
  const nonce = (await run({ items })).checks![0]![1];
  await db.sql`SELECT pg_sleep(greatest(0, extract(epoch FROM expires_at-statement_timestamp())))
    FROM pack_objects WHERE user_id=${user} AND stream=${root} AND id=${id}`;
  expect((await put(Buffer.alloc(file.length, 2)))?.status).toBe(200);
  await rejected(commit(), 409);
  await rejected(run({ confirm: [nonce, proof(nonce, [recent])] }), 409);
  expect((await run({ items })).checks).toEqual([]);
  expect(await store.usageTotal(user)).toBe(active);
}, 90_000);

test("an earlier bulk step protects its reserve throughout a failed atomic save", async () => {
  await using f = await fixture();
  const { owner, run, store, db } = f;
  const active = 300_000, limit = 1 << 20;
  const recent = await seed(store, user, first, sizedSave(first, 1, active - await store.usageTotal(user)));
  const data = [Buffer.alloc(600_000 - 64, 1), Buffer.alloc(limit - active - 600_000 - 64, 2)];
  const items = ["55".repeat(16), "66".repeat(16)].map((stream, i) => ({
    stream, tag: null, save: save(identity(), stream, 1, 0, [digest(data[i]!)]),
  }));
  const initialPeak = entryBytes(items[0]!.save) + Math.floor(limit / 100);
  await f.hold([second, limit - initialPeak]);
  await store.setUserQuota(user, limit);
  const survey = { items: [[first, recent.commitment, replica, Date.now() - day, "seen"]] };
  await run(survey);
  for (const [i, bytes] of data.entries()) {
    const req = new Request(url + items[i]!.stream + "/objects/" + digest(bytes), { method: "PUT", body: bytes });
    expect((await handlePacks(req, owner))?.status).toBe(200);
  }
  const commit = () => handlePacks(new Request(url + "commit", {
    method: "POST", body: JSON.stringify({ items }),
  }), owner);
  expect(await (await rejected(commit(), 507)).json()).toMatchObject({ reason: "quota" });
  const nonce = (await run(survey)).checks![0]![1];
  const other = "77".repeat(16);
  expect((await handlePacks(new Request(url + other + "/append", {
    method: "POST", body: JSON.stringify({ saves: [sizedSave(other, 1, 1000)] }),
  }), owner))?.status).toBe(200);
  expect(await (await rejected(commit(), 507)).json()).toMatchObject({ reason: "retained" });
  await rejected(run({ confirm: [nonce, proof(nonce, [recent])] }), 409);
  expect((await run(survey)).checks).toEqual([]);
  expect((await db.sql`SELECT count(*)::int AS n FROM pack_objects WHERE expires_at IS NOT NULL`)[0].n).toBe(2);
}, 90_000);

test("global capacity is checked before offering a move and again after another owner writes", async () => {
  const previous = process.env.WEFT_CAPACITY_BYTES;
  process.env.WEFT_CAPACITY_BYTES = "5000";
  try {
    await using f = await fixture();
    const { owner, run, store, db, usage } = f;
    const active = 3500;
    const recent = await seed(store, user, first, sizedSave(first, 1, active - await store.usageTotal(user)));
    await f.hold([second, 400]);
    await store.setUserQuota(user, 3600);
    const survey = { items: [[first, recent.commitment, replica, Date.now() - day, "seen"]] };
    await run(survey);
    const stream = "55".repeat(16);
    const append = (size: number) => handlePacks(new Request(url + stream + "/append", {
      method: "POST", body: JSON.stringify({ saves: [sizedSave(stream, 1, size)] }),
    }), owner);
    // 85% is 4250. A hold changes no physical bytes.
    await rejected(append(600), 507);
    expect((await run(survey)).checks).toEqual([]);
    await rejected(append(350), 507);
    const nonce = (await run(survey)).checks![0]![1];
    await seed(store, "peer", root, sizedSave(root, 1, 350));
    expect(await usage.physical(db.sql)).toBe(4250);
    await rejected(run({ confirm: [nonce, proof(nonce, [recent])] }), 409);
    expect((await run(survey)).checks).toEqual([]);
    expect(await store.usageTotal(user)).toBe(active);
  } finally {
    if (previous === undefined) delete process.env.WEFT_CAPACITY_BYTES;
    else process.env.WEFT_CAPACITY_BYTES = previous;
  }
}, 90_000);

test("key changes and shared reviews protect all expected streams and count every marker", async () => {
  await using f = await fixture();
  const { owner, run, store, db } = f;
  const active = 3800, catalogue = "55".repeat(16);
  const profile = (box: string) => JSON.stringify([box.repeat(160), { recovery: "r".repeat(80) }]);
  await db.sql`INSERT INTO library_access(user_id,root,tag,envelope)
    VALUES (${user},${root},${digest(profile("A"))},${profile("A")})`;
  await seed(store, user, catalogue, sizedSave(catalogue, 1, 450));
  const recent = await seed(store, user, first, sizedSave(first, 1, active - await store.usageTotal(user)));
  await f.hold([second, 3500]);
  await store.setUserQuota(user, 4096);
  const survey = { items: [[first, recent.commitment, replica, Date.now() - day, "seen"]] };
  await run(survey);
  const expected = await Promise.all([catalogue, root, first].map(async stream =>
    ({ stream, tag: await inventoryTag(db.sql, user, stream) })));
  const rotate = (row: ReturnType<typeof save>) => owner.transaction(true, (tx, admit, generation) =>
    enroll(store, tx, owner, admit, generation, { generation, root, anchor: row.commitment, save: row,
      before: digest(profile("A")), envelope: profile("B"), rotate: true, expected,
      additional: [{ stream: catalogue, save: save(identity(), catalogue, 1, 1) }] }));
  const large = save(identity(), root, 1, 1, [], Buffer.alloc(900));
  expect(await (await rejected(rotate(large), 507)).json()).toMatchObject({ reason: "retained" });
  expect((await run(survey)).checks).toEqual([]);
  expect(await (await rejected(rotate(save(identity(), root, 1, 1)), 507)).json()).toMatchObject({ reason: "quota" });
  expect((await run(survey)).checks).toEqual([]);
  expect((await access(db.sql, user)).generation).toBe(0);
  const head = await inventoryTag(db.sql, user, root);
  const directed = f.usage.context({ via: "selfhost", userId: user }, true, undefined, root + "/" + head);
  const merge = (ctx: typeof owner, size: number) => handleShares(new Request("http://fixture.invalid/api/shares/merge", {
    method: "POST", body: JSON.stringify({ target: catalogue, saves: [save(identity(), catalogue, 1)], expected,
      requestId: digest("review"), revoke: [], finalize: { target: root, saves: [sizedSave(root, 1, size)] } }),
  }), ctx);
  for (const ctx of [owner, directed]) {
    expect(await (await rejected(merge(ctx, 900), 507)).json()).toMatchObject({ reason: "retained" });
    expect(await (await rejected(merge(ctx, 400), 507)).json()).toMatchObject({ reason: "quota" });
    expect((await run(survey)).checks).toEqual([]);
  }
  expect(await store.usageTotal(user)).toBe(active);
}, 90_000);

test("another stream’s staging can prevent a move from funding an otherwise eligible upload", async () => {
  await using f = await fixture();
  const { store, owner, run, db } = f;
  const recent = await seed(store, user, first, sizedSave(first, 1, 500));
  await seed(store, user, second, sizedSave(second, 1, 2000 - await store.usageTotal(user)));
  await f.backup();
  await store.setUserQuota(user, 4096);
  const survey = { items: [[first, recent.commitment, replica, Date.now() - day, "seen"]] };
  await run(survey);
  const put = (scope: string, size: number) => {
    const bytes = Buffer.alloc(size - 64);
    return handlePacks(new Request(url + scope + "/objects/" + digest(bytes), { method: "PUT", body: bytes }), owner);
  };
  expect((await put(second, 1000))?.status).toBe(200);
  await rejected(put("55".repeat(16), 2500), 507);
  expect((await run(survey)).checks).toEqual([]);
  await db.sql`UPDATE pack_objects SET expires_at=now()-interval '1 minute' WHERE user_id=${user} AND stream=${second}`;
  expect((await run(survey)).checks?.map(([scope]) => scope)).toEqual([first]);
}, 90_000);

test("return proof wakes an online tablet whose wait already checked the hidden signed append", async () => {
  await using f = await fixture();
  const original = await seed(f.store, user, first), update = save(identity(), first, 1);
  const head = await inventoryTag(f.db.sql, user, root), tip = await inventoryTag(f.db.sql, user, first);
  const options = { CLERK_SECRET_KEY: "sk_test_fixture", WEFT_PASSWORD: undefined, WEFT_BACKUP_DIR: dirname(await f.backup()) };
  const previous = Object.keys(options).map(k => [k, process.env[k]] as const);
  const set = (key: string, value?: string) => { if (value === undefined) delete process.env[key]; else process.env[key] = value; };
  const start = async () => {
    try {
      for (const [k, v] of Object.entries(options)) set(k, v);
      return await startCloud({ port: 0, db: f.db.url, testLocal: true });
    } finally { for (const [k, v] of previous) set(k, v); }
  };
  const cloud = await start();
  const { store } = cloud;
  const remove: Array<(() => void) | undefined> = [];
  try {
    const writer = await store.mintDeviceToken(user, "holder");
    const reader = await store.mintDeviceToken(user, "reader");
    const post = (token: string, path: string, body: unknown, prefer = "") =>
      fetch("http://127.0.0.1:" + cloud.port + "/api/encrypted/v3/" + path, {
        method: "POST", headers: { "x-device-token": token, prefer }, body: JSON.stringify(body),
      });
    const run = async (input: object, expected = 200) => {
      const reply = await post(writer, root + "/window", { head, ...input });
      expect(reply.status).toBe(expected);
      return await reply.json() as { checks: [string,string][]; status: string[][] };
    };
    const survey = (action: string) => run({ items: [[first, original.commitment, replica, old, action]] });
    const changes = (prefer?: string) => post(reader, "changes", [[first, tip]], prefer);
    // Observe completed device reads, including a recheck started after the append's own notice.
    const initial = Promise.withResolvers<void>(), hidden = Promise.withResolvers<void>();
    let barrier = initial, appending = false, rollBack = false, notices = 0, unrelated = 0;
    const transaction = store.transaction.bind(store);
    store.transaction = async (access, write, work) => {
      const read = barrier;
      const value = await transaction(access, write, async tx => {
        const answer = await work(tx);
        if (rollBack && write) throw Response.json({}, { status: 409 });
        return answer;
      });
      if (access.via === "device" && !write) read.resolve();
      return value;
    };
    remove.push(subscribeChanges(user, { streams: new Set([first]), wake() {
      notices++;
      if (appending) barrier = hidden;
    }}));
    for (const [owner, scope] of [[user, second], ["other", first]] as const) {
      remove.push(subscribeChanges(owner, { streams: new Set([scope]), wake() { unrelated++; } }));
    }
    expect(remove.every(Boolean)).toBe(true);
    const pending = changes("wait=9");
    await initial.promise;
    const hold = (await survey("seen")).checks[0]![1];
    expect((await run({ confirm: [hold, proof(hold, [original])] })).status).toEqual([[first, "tablet"]]);
    expect(notices).toBe(0);
    expect((await survey("resume")).status).toEqual([[first, "upload"]]);
    appending = true;
    expect((await post(writer, first + "/append", { saves: [update] })).status).toBe(200);
    await hidden.promise;
    appending = false;
    expect(await (await changes()).json()).toEqual([]);
    const beforeProof = notices;
    const stale = (await survey("resume")).checks[0]![1];
    await run({ confirm: [stale, proof(stale, [original])] }, 409);
    const aborted = (await survey("resume")).checks[0]![1];
    rollBack = true;
    await run({ confirm: [aborted, proof(aborted, [original, update])] }, 409);
    rollBack = false;
    const nonce = (await survey("resume")).checks[0]![1];
    expect(notices).toBe(beforeProof);
    expect((await run({ confirm: [nonce, proof(nonce, [original, update])] })).status).toEqual([]);
    const reply = await pending;
    expect(reply.headers.get("preference-applied")).toBe("wait=9");
    expect(await (await changes()).json()).toEqual([first]);
    expect(await reply.json()).toEqual([first]);
    expect(beforeProof).toBe(2); // One hint for the holder and one for the append.
    expect(notices).toBe(3);
    expect(unrelated).toBe(0);
  } finally {
    for (const off of remove) off?.();
    await cloud.stop();
  }
}, 30_000);

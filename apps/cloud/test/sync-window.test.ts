import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CloudStore } from "../src/store";
import { Usage } from "../src/usage";
import { SyncWindow } from "../src/sync-window";
import { inventoryTag, handlePacks, pruneStaged } from "../src/packs";
import { proof, seed, sizedSave, entryBytes, verifiedFixture } from "./relay-fixture";
import { digest, identity, save } from "./pack-fixture";
import { testDatabase } from "./postgres";

const user = "alice", root = "11".repeat(16), first = "22".repeat(16), second = "33".repeat(16);
const replica = "44".repeat(16), day = 86_400_000, old = Date.now() - 65 * day;
const url = "http://fixture.invalid/api/encrypted/v3/";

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

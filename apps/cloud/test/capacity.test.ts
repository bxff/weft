import { expect, test } from "bun:test";
import { mkdirSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyStorageUsage } from "../src/storage-usage";
import { Usage } from "../src/usage";
import { handlePacks } from "../src/packs";
import { jwt, origin, owner, peer, relayFixture } from "./hosted-fixture";
import { directory, entryBytes, feed, libraryId, seed, sizedSave } from "./relay-fixture";
import { digest, identity, save, tag, type Save } from "./pack-fixture";

type Fixture = Awaited<ReturnType<typeof relayFixture>>;
const headers = (user = owner) => ({ authorization: "Bearer " + jwt(user), origin });
const write = (f: Fixture, saves: Save[], user = owner) => fetch(f.base + feed + "/append", {
  method: "POST", headers: headers(user), body: JSON.stringify({ saves }),
});

test("80% blocks new owners, 85% blocks growth, and reads and retries still work", async () => {
  await using f = await relayFixture(false, true, { WEFT_CAPACITY_BYTES: "20000" });
  const root = sizedSave(libraryId, 1, 16_000);
  const next = sizedSave(libraryId, 1, 1_000);
  expect((await write(f, [root])).status).toBe(200);
  expect((await write(f, [next], peer)).status).toBe(503);
  expect((await write(f, [next])).status).toBe(200);
  expect((await write(f, [next])).status).toBe(200);
  for (const user of [owner, peer]) {
    const full = await write(f, [save(identity(), libraryId, 1)], user);
    expect(full.status).toBe(507);
    expect(await full.json()).toMatchObject({ reason: "capacity" });
  }
  expect(await f.cloud.store.usageTotal(owner)).toBe(17_000);
  expect(await f.cloud.store.usageTotal(peer)).toBe(0);
  expect((await fetch(f.base + feed + "/inventory", { headers: headers() })).status).toBe(200);
  await f.cloud.store.stageAccountPurge(owner);
  expect((await write(f, [next], peer)).status).toBe(200);
});

test("two racing tenants cannot overfill the last available space", async () => {
  await using f = await relayFixture(false, true, { WEFT_CAPACITY_BYTES: "10000" });
  const row = sizedSave(libraryId, 1, 5_000);
  const results = await Promise.all([write(f, [row]), write(f, [row], peer)]);
  expect(results.map(r => r.status).sort()).toEqual([200, 507]);
  expect(await f.cloud.store.usageTotal(owner) + await f.cloud.store.usageTotal(peer)).toBe(5_000);
});

test("large uploads leave room for ordinary edits within the quota", async () => {
  const limit = 1 << 20, spare = Math.floor(limit / 100);
  await using f = await relayFixture(false, true, { WEFT_QUOTA_CREATED_BYTES: String(limit) });
  const bulk = sizedSave(libraryId, 1, limit - spare);
  const full = await write(f, [sizedSave(libraryId, 1, limit - spare + 1)]);
  expect(full.status).toBe(507);
  expect(await full.json()).toMatchObject({ reason: "quota", usage: 0, limit, reserved: spare });
  expect((await write(f, [bulk])).status).toBe(200);
  expect((await write(f, [sizedSave(libraryId, 1, spare)])).status).toBe(200);
  expect((await write(f, [save(identity(), libraryId, 1)])).status).toBe(507);
  expect(await f.cloud.store.usageTotal(owner)).toBe(limit);
  expect((await write(f, [bulk])).status).toBe(200);
});

for (const writers of [1, 2]) test(`batching small edits from ${writers} writer(s) costs the same as separate saves`, async () => {
  const limit = 1 << 20;
  await using f = await relayFixture(false, true, { WEFT_QUOTA_CREATED_BYTES: String(limit) });
  const root = sizedSave(libraryId, 1, limit - 128 * 2560);
  expect((await write(f, [root])).status).toBe(200);
  const keys = Array.from({ length: writers }, identity);
  const body = Array.from({ length: 128 }, (_, i) =>
    sizedSave(libraryId, 1 + Math.floor(i / writers), 2560, keys[i % writers]));
  expect((await write(f, body)).status).toBe(200);
  expect((await write(f, body)).status).toBe(200);
  expect(await f.cloud.store.usageTotal(owner)).toBe(limit);
  expect((await write(f, [save(identity(), libraryId, 1)])).status).toBe(507);
});

test("an atomic multi-stream rejection reports committed bytes and the whole failed growth", async () => {
  await using f = await relayFixture(false, true, { WEFT_QUOTA_CREATED_BYTES: "500" });
  const store = f.cloud.store;
  const usage = await Usage.open(store, undefined, { capacity: 0, quota507: 0 }, true);
  const ctx = usage.context({ via: "selfhost", userId: owner }, true);
  const items = [directory, libraryId].map(stream => ({ stream, tag: null, save: save(identity(), stream, 1) }));
  const write = () => handlePacks(new Request(f.base + "/api/encrypted/v3/commit", {
    method: "POST", body: JSON.stringify({ items }),
  }), ctx);
  const failure = await write().catch(error => error as Response);
  expect(failure?.status).toBe(507);
  expect(await failure!.json()).toMatchObject({ reason: "quota", usage: 0, limit: 500 });
  expect(await store.usageTotal(owner)).toBe(0);
  expect((await usage.need(store.sql, owner, 500))?.growth).toBe(items.reduce((n, i) => n + entryBytes(i.save), 0));
  expect(await store.sql`SELECT stream FROM pack_streams`).toHaveLength(0);
  await store.setUserQuota(owner, 1000);
  expect((await write())?.status).toBe(200);
  expect(await usage.need(store.sql, owner, 1000)).toBeUndefined();
});

test("a missing PostgreSQL volume blocks new data without blocking existing reads", async () => {
  const volume = join(tmpdir(), "weft-missing-" + crypto.randomUUID());
  await using f = await relayFixture(false, true, { WEFT_PG_STORAGE_PATH: volume });
  const packet = save(identity(), libraryId, 1);
  const full = await write(f, [packet]);
  expect(full.status).toBe(507);
  expect(await full.json()).toMatchObject({ reason: "capacity" });
  expect((await fetch(f.base + feed + "/inventory", { headers: headers() })).status).toBe(200);
  expect(await f.cloud.store.usageTotal(owner)).toBe(0);

  mkdirSync(volume);
  try {
    expect((await write(f, [packet])).status).toBe(200);
    expect(await f.cloud.store.usageTotal(owner)).toBe(entryBytes(packet));
    // A lost reply can send the same retry twice. Charge it once.
    expect((await write(f, [packet])).status).toBe(200);
    expect(await f.cloud.store.usageTotal(owner)).toBe(entryBytes(packet));
  } finally {
    rmdirSync(volume);
  }
});

test("zero removes quota and capacity limits and clearing an override restores the default", async () => {
  await using f = await relayFixture(false, true, { WEFT_QUOTA_CREATED_BYTES: "500", WEFT_CAPACITY_BYTES: "0" });
  const root = sizedSave(libraryId, 1, 600);
  const full = await write(f, [root]);
  expect(full.status).toBe(507);
  expect(await full.json()).toMatchObject({ reason: "quota", class: "created", usage: 0, limit: 500 });
  await f.cloud.store.setUserQuota(owner, 0);
  expect((await write(f, [root])).status).toBe(200);
  await f.cloud.store.setUserQuota(owner, null);
  expect((await write(f, [save(identity(), libraryId, 1)])).status).toBe(507);
  expect((await write(f, [root])).status).toBe(200);
});

test("a full preview cache affects only that owner, even beyond 512 MiB across unrelated users", async () => {
  await using f = await relayFixture();
  const { db, cloud, base } = f;
  const sql = db.sql;
  const usage = await Usage.open(cloud.store, undefined, { capacity: 0, quota507: 0 }, true);
  const writer = async (user: string) => {
    const root = await seed(cloud.store, user, directory);
    const book = await seed(cloud.store, user);
    const token = await cloud.store.mintDeviceToken(user, "tablet");
    const headers = {
      "x-device-token": token, "x-weft-generation":"0",
      "x-base-revision": tag(libraryId, [book]),
      "x-weft-directory": directory + "/" + tag(directory, [root]),
    };
    return (body: Buffer) => fetch(base + feed + "/cover", {method:"PUT",headers,body});
  };
  const full = await writer(owner), free = await writer(peer);
  const baseBytes = await usage.physical(sql);
  // Repeating the same compressible synthetic bytes keeps this disk fixture
  // small while exercising actual row lengths and isolated owner accounting.
  const cover = Buffer.alloc(512 << 10, 1), id = digest(cover);
  await sql`INSERT INTO accounts(user_id) SELECT 'unrelated_'||i FROM generate_series(1,1025) i`;
  await sql`INSERT INTO encrypted_covers SELECT user_id,${libraryId},${id},${id},${cover}::bytea
    FROM accounts WHERE user_id LIKE 'unrelated_%'`;
  await sql`INSERT INTO encrypted_covers SELECT ${owner},lpad(to_hex(i),32,'0'),${id},${id},${cover}::bytea
    FROM generate_series(1,127) i`;
  expect(await usage.physical(sql)).toBe(baseBytes + 1152 * (cover.length + 512));
  expect((await full(cover)).status).toBe(507);
  expect((await free(cover)).status).toBe(204);
  expect((await free(cover)).status).toBe(204);
  expect((await free(Buffer.alloc(301, 1))).status).toBe(204);
  const [stored] = await sql`SELECT cover_bytes::float8 n FROM accounts WHERE user_id=${peer}`;
  expect(stored.n).toBe(301 + 512);
  await verifyStorageUsage(sql);
  await cloud.store.stageAccountPurge(owner);
  expect(await usage.physical(sql)).toBe(await cloud.store.usageTotal(peer) + 1025 * (cover.length + 512) + stored.n);
  await verifyStorageUsage(sql);
}, 120_000);

test("staged objects occupy space only once through promotion, rollback and cascading deletion", async () => {
  await using f = await relayFixture();
  const { db, cloud, base } = f;
  const usage = await Usage.open(cloud.store, undefined, {capacity:0, quota507:0}, true);
  const data = Buffer.alloc(4096, 3), id = digest(data);
  const put = () => fetch(base + feed + "/objects/" + id, { method: "PUT", headers: headers(), body: data });
  expect((await put()).status).toBe(200);
  expect((await put()).status).toBe(200);
  expect(await usage.physical(db.sql)).toBe(data.length + 64);
  await verifyStorageUsage(db.sql);
  const packet = save(identity(), libraryId, 1, 0, [id]);
  await cloud.store.setUserQuota(owner, data.length + 64);
  expect((await write(f, [packet])).status).toBe(507);
  expect(await usage.physical(db.sql)).toBe(data.length + 64);
  await cloud.store.setUserQuota(owner, null);
  expect((await write(f, [packet])).status).toBe(200);
  expect(await usage.physical(db.sql)).toBe(entryBytes(packet) + data.length + 64);
  await verifyStorageUsage(db.sql);
  await cloud.store.stageAccountPurge(owner);
  expect(await usage.physical(db.sql)).toBe(0);
  await db.sql`UPDATE storage_buckets SET bytes=bytes+1 WHERE bucket=20`;
  await expect(verifyStorageUsage(db.sql)).rejects.toThrow("physical usage");
});

import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CloudStore } from "../src/store";
import { SyncWindow } from "../src/sync-window";
import { startCloud } from "../src/server";
import { HOSTED_STORAGE_RESERVE } from "../src/storage-headroom";
import { feed, libraryId, revision } from "./revision-fixture";

function fixture(capacity: number, quota?: number) {
  const root = fs.mkdtempSync(join(tmpdir(), "weft-capacity-"));
  const old = { ...process.env };
  process.env.WEFT_CAPACITY_BYTES = String(capacity);
  if (quota === undefined) delete process.env.WEFT_QUOTA_CREATED_BYTES;
  else process.env.WEFT_QUOTA_CREATED_BYTES = String(quota);
  const db = join(root, "relay.db");
  const cloud = startCloud({ port: 0, db, testLocal: true });
  const base = "http://127.0.0.1:" + cloud.port;
  const keys = new Map(["owner", "other"].map(user => [user, cloud.store.mintApiKey(user, "writer").key]));
  const headers = (user: string) => ({ "x-api-key": keys.get(user)! });
  return {
    store: cloud.store, db, base, headers,
    write({ id, bytes, parent }: ReturnType<typeof revision>, user = "owner") {
      return fetch(base + feed + "/" + id + "?branch=" + libraryId, {
        method: "PUT", headers: { ...headers(user), "x-base-revision": parent }, body: bytes,
      });
    },
    read(id: string) {
      return fetch(base + feed + "/" + id, { headers: headers("owner") });
    },
    close() {
      cloud.stop();
      cloud.store.close();
      fs.rmSync(root, { recursive: true, force: true });
      for (const key of ["WEFT_CAPACITY_BYTES", "WEFT_QUOTA_CREATED_BYTES"]) {
        if (old[key] === undefined) delete process.env[key];
        else process.env[key] = old[key];
      }
    },
  };
}

test("80% blocks new owners, 85% blocks growth, retries and reads still work", async () => {
  const { write, read, store, close } = fixture(20_000);
  try {
    const root = revision(1, "new", 16_000 - 512);
    expect((await write(root)).status).toBe(200);
    expect((await write(revision(2), "other")).status).toBe(503);
    const next = revision(3, root.id, 1000 - 512);
    expect((await write(next)).status).toBe(200);
    expect((await write(next)).status).toBe(200);
    for (const [user, parent] of [["owner", next.id], ["other", "new"]] as const) {
      const full = await write(revision(4, parent), user);
      expect(full.status).toBe(507);
      expect((await full.json()).reason).toBe("capacity");
    }
    expect(store.totalUsageBytes()).toBe(17_000);
    expect(await (await read(root.id)).bytes()).toEqual(root.bytes);
    store.stageAccountPurge("owner");
    expect((await write(revision(2), "other")).status).toBe(200);
  } finally { close(); }
});

test("large uploads leave room for small saves inside the account quota", async () => {
  const limit = 1 << 20, spare = Math.floor(limit / 100);
  const { write, store, close } = fixture(0, limit);
  try {
    const bulk = revision(1, "new", limit - spare - 512);
    const full = await write(revision(2, "new", bulk.bytes.length + 1));
    expect(full.status).toBe(507);
    expect(await full.json()).toMatchObject({ reason: "quota", usage: 0, limit, reserved: spare });
    expect((await write(bulk)).status).toBe(200);
    const edit = revision(3, bulk.id, spare - 512);
    expect((await write(edit)).status).toBe(200);
    expect((await write(revision(4, edit.id))).status).toBe(507);
    expect(store.usageTotal("owner")).toBe(limit);
    expect((await write(bulk)).status).toBe(200);
  } finally { close(); }
});

for (const writers of [1, 2]) test(`batching small edits from ${writers} writer(s) costs the same as separate saves`, async () => {
  const limit = 1 << 20;
  const { base, headers, write, store, close } = fixture(0, limit);
  try {
    const root = revision(1, "new", limit - 128 * (2048 + 512) - 512);
    expect((await write(root)).status).toBe(200);
    const heads = [root.id, root.id];
    const body = JSON.stringify(Array.from({ length: 128 }, (_, i) => {
      const writer = i % writers;
      const row = revision(i + 2, heads[writer]!, 2048);
      heads[writer] = row.id;
      return [libraryId, writer ? "ab".repeat(16) : libraryId, row.parent, row.id, row.bytes.toString("base64")];
    }));
    const commit = () => fetch(base + "/api/encrypted/commit", { method: "POST", headers: headers("owner"), body });
    expect((await commit()).status).toBe(200);
    expect((await commit()).status).toBe(200);
    expect(store.usageTotal("owner")).toBe(limit);
    expect((await write(revision(130, heads[0]))).status).toBe(507);
  } finally { close(); }
});

test("a frozen notebook can return at its original charge up to the account quota", async () => {
  const copy = new CloudStore();
  const mount = spyOn(CloudStore.prototype, "syncWindow").mockImplementation(function (this: CloudStore) {
    return new SyncWindow(this["db"], this.encrypted, { log: copy.encrypted, path: "", verify() {}, close() {} },
      { WEFT_FREE_SYNC_WINDOW_ACCOUNTS: "owner" }, true);
  });
  try {
    const { store, base, close } = fixture(0);
    try {
      const dir = revision(1), scope = "ab".repeat(16);
      const book = { ...revision(2, "new", 512 << 10), library: scope, branch: scope };
      for (const db of [store, copy]) for (const row of [dir, book])
        db.encrypted.append("owner", row, () => null);
      const total = store.usageTotal("owner");
      const token = store.mintDeviceToken("owner", "tablet");
      const send = async (body: object) => {
        const res = await fetch(base + feed + "?window", {
          method: "POST", headers: { "x-device-token": token }, body: JSON.stringify({ head: dir.id, ...body }),
        });
        expect(res.status).toBe(200);
        return res.json();
      };
      const items = [[scope, book.id, "cc".repeat(16), Date.now() - 51 * 86_400_000, "seen"]];
      const prove = async () => {
        const nonce = (await send({ items })).checks[0][1];
        const proof = new Bun.CryptoHasher("sha256").update(nonce).update(Buffer.from(book.id, "hex")).update(book.bytes);
        return send({ confirm: [nonce, proof.digest("hex")] });
      };
      expect((await prove()).status).toEqual([[scope, "tablet"]]);
      await send({ request: scope });
      store.setUserQuota("owner", total - 1);
      expect(await send({ items })).toMatchObject({ status: [[scope, "requested"]], paused: true });
      expect(store.encrypted.read("owner", scope, book.id)).toBeNull();
      store.setUserQuota("owner", total);
      const disk = spyOn(store, "hasDatabaseHeadroom").mockReturnValue(false);
      try {
        expect(await send({ items })).toMatchObject({ status: [[scope, "requested"]], capacity: true });
      } finally { disk.mockRestore(); }
      expect((await send({ items })).status).toEqual([[scope, "upload"]]);
      expect((await prove()).status).toEqual([]);
      expect(store.usageTotal("owner")).toBe(total);
      expect(store.encrypted.read("owner", scope, book.id)?.id).toBe(book.id);
    } finally { close(); }
  } finally { mount.mockRestore(); copy.close(); }
});

test("physical capacity guard checks the DB and WAL directory, leaving prior revisions available", async () => {
  const { write, read, db, store, close } = fixture(1_000_000);
  const raw = fs.statfsSync(db, { bigint: true });
  const root = revision(1);
  let pressure = "";
  const stat = spyOn(fs, "statfsSync").mockImplementation((path => ({
    ...raw, bsize: 1n, bavail: BigInt(HOSTED_STORAGE_RESERVE + (String(path) === pressure ? 50 : 1024)),
  })) as typeof fs.statfsSync);
  try {
    expect((await write(root)).status).toBe(200);
    for (pressure of [db, join(db, "..")]) {
      const full = await write(revision(2, root.id));
      expect(full.status).toBe(507);
      expect((await full.json()).reason).toBe("capacity");
      expect((await read(root.id)).status).toBe(200);
    }
    expect(store.usageTotal("owner")).toBe(577);
  } finally { stat.mockRestore(); close(); }
});

test("zero removes quota and capacity limits and clearing an override restores the default", async () => {
  const { store, write, close } = fixture(0, 500);
  try {
    const root = revision(1);
    const full = await write(root);
    expect(full.status).toBe(507);
    expect(await full.json()).toMatchObject({ reason: "quota", class: "created", usage: 0, limit: 500 });
    store.setUserQuota("owner", 0);
    expect((await write(root)).status).toBe(200);
    store.setUserQuota("owner", null);
    expect((await write(revision(2, root.id))).status).toBe(507);
    expect((await write(root)).status).toBe(200);
  } finally { close(); }
  const unlimited = fixture(0, 0);
  try { expect((await unlimited.write(revision(1))).status).toBe(200); }
  finally { unlimited.close(); }
});

import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startCloud } from "../src/server";
import { CloudStore } from "../src/store";
import { accountTables } from "../src/account-purge-plan";
import { feed, libraryId, revision, seedRevision } from "./revision-fixture";

const target = "user", peer = "USER";

test("purge is atomic, survives reopen and fences only the exact owner", () => {
  const root = mkdtempSync(join(tmpdir(), "weft-purge-"));
  const path = join(root, "relay.db");
  let store = new CloudStore(path);
  try {
    for (const user of [target, peer]) {
      const first = seedRevision(store, user, 1);
      store.encrypted.enroll(user, { root: libraryId, anchor: first.id, before: null,
        envelope: JSON.stringify(["a".repeat(160), { recovery: "b".repeat(80) }]) });
      store["db"].run("INSERT INTO sync_window(user_id,library,root,anchor,used,opened,state) VALUES (?,?,?, ?,0,0,'tablet')",
        [user, Buffer.alloc(16, 1), "23".repeat(16), "22".repeat(32)]);
      const cover = revision(9);
      store["db"].run("INSERT INTO encrypted_covers VALUES (?,?,?,?,?)",
        [user, Buffer.alloc(16, 1), first.id, cover.id, cover.bytes]);
      store.mintApiKey(user, "script");
      store.mintDeviceToken(user, "device");
      store.setUserQuota(user, 2048);
      store.creem.reserve(user, "month");
      store.creem.publish({ id: "sub_" + user, user_id: user, customer: "cust_" + user, period: "month",
        updated: 1, status: "canceled", paid_until: 0 }, undefined, () => true,
        { id: "tran_" + user, periodStart: 1, reversed: true });
    }
    const rows = (user: string) => accountTables.map(table =>
      !!store["db"].query(`SELECT 1 FROM ${table} WHERE user_id=?`).get(user));
    store["db"].exec(`CREATE TRIGGER fail BEFORE DELETE ON user_usage
      BEGIN SELECT RAISE(ABORT, 'injected purge failure'); END`);
    expect(() => store.stageAccountPurge(target)).toThrow("injected purge failure");
    expect(rows(target).every(Boolean)).toBe(true);
    expect(store.isAccountFenced(target)).toBe(false);
    store["db"].exec("DROP TRIGGER fail");
    store.stageAccountPurge(target);
    store.close();
    store = new CloudStore(path);
    store.stageAccountPurge(target);
    expect(rows(target).some(Boolean)).toBe(false);
    expect(rows(peer).every(Boolean)).toBe(true);
    expect(store.isAccountFenced(target)).toBe(true);
    expect(store.isAccountFenced(peer)).toBe(false);
    expect(() => seedRevision(store, target, 1)).toThrow("Account is fenced");
    expect(() => store.mintDeviceToken(target, "device")).toThrow("Account is fenced");
    expect(() => store.mintApiKey(target, "script")).toThrow("Account is fenced");
    expect(() => store.setUserQuota(target, 2048)).toThrow("Account is fenced");
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test.each(["purge", "revoke"] as const)("a pending encrypted upload cannot write after %s", async action => {
  const relay = startCloud({ port: 0, testLocal: true });
  const authenticated = Promise.withResolvers<void>();
  const lookup = relay.store.userForDeviceToken.bind(relay.store);
  const spying = spyOn(relay.store, "userForDeviceToken").mockImplementation(token => {
    const user = lookup(token);
    if (user === target) authenticated.resolve();
    return user;
  });
  const request = new AbortController();
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  let upload: Promise<Response> | undefined;
  try {
    const retained = seedRevision(relay.store, peer, 2);
    const token = relay.store.mintDeviceToken(target, "Upload device");
    const body = new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } });
    const { bytes, id } = revision(1);
    upload = fetch(`http://127.0.0.1:${relay.port}${feed}/${id}?branch=${libraryId}`, {
      method: "PUT", headers: { "x-device-token": token, "x-base-revision": "new" }, body, signal: request.signal,
    });
    stream.enqueue(bytes);
    await Promise.race([
      authenticated.promise,
      upload.then(() => { throw new Error("Upload finished before the body was released"); }),
    ]);
    if (action === "purge") relay.store.stageAccountPurge(target);
    else relay.store.revokeDeviceToken(target, relay.store.listDeviceTokens(target)[0]!.id);
    stream.close();
    expect((await upload).status).toBe(action === "purge" ? 410 : 401);
    expect([...relay.store.encrypted.export(target)]).toEqual([]);
    expect([...relay.store.encrypted.export(peer)]).toEqual([retained]);
  } finally {
    request.abort();
    if (upload) await upload.catch(() => {});
    spying.mockRestore();
    relay.stop();
    relay.store.close();
  }
});

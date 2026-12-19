import { expect, spyOn, test } from "bun:test";
import { startCloud } from "../src/server";
import { CloudStore } from "../src/store";
import { purge } from "../src/account-purge";
import { testDatabase } from "./postgres";
import { feed, libraryId, seed } from "./relay-fixture";
import { identity, save } from "./pack-fixture";

const target = "user", peer = "USER";

test("purge is atomic, survives reopen and fences only the exact owner", async () => {
  await using db = await testDatabase();
  let store = await CloudStore.open(db.url);
  try {
    for (const user of [target, peer]) {
      const first = await seed(store, user);
      const sql = db.sql;
      const envelope = JSON.stringify(["a".repeat(160), { recovery: "b".repeat(80) }]);
      await sql`INSERT INTO library_access(user_id,root,tag,envelope)
        VALUES (${user},${libraryId},${Bun.SHA256.hash(envelope,"hex")},${envelope})`;
      await sql`INSERT INTO sync_window(user_id,library,root,anchor,used,opened,state) VALUES
        (${user},${libraryId},${"23".repeat(16)},${first.commitment},0,0,'online')`;
      await sql`INSERT INTO encrypted_covers VALUES
        (${user},${libraryId},${first.commitment},${first.commitment},${Buffer.from(first.body,"base64")})`;
      await store.mintApiKey(user, "script");
      await store.mintDeviceToken(user, "device");
      await store.setUserQuota(user, 2048);
      const pending = await store.creem.reserve(user, "month");
      await store.creem.publish({ id: "sub_"+user, user_id: user, customer: "cust_"+user, period: "month",
        updated: 1, status: "canceled", paid_until: 0 }, pending.id, { id: "tran_"+user, periodStart: 1, reversed: true });
      await store.creem.reserve(user, "annual");
    }
    const tables = ["accounts","credentials","pack_streams","pack_runs","pack_writers","pack_blocks","library_access",
      "sync_window","encrypted_covers","creem_checkouts","creem_subscriptions","creem_invoice_reversals","creem_customers"];
    const counts = async (user: string) => {
      const n = [];
      for (const table of tables) n.push((await db.sql`SELECT 1 FROM ${db.sql(table)} WHERE user_id=${user}`).length);
      return n;
    };
    const before = await counts(target);
    expect(before.every(Boolean)).toBe(true);
    await expect(db.sql.begin(async tx => { await purge(tx,target); throw Error("injected failure"); })).rejects.toThrow("injected failure");
    expect(await counts(target)).toEqual(before);
    expect(await store.isAccountFenced(target)).toBe(false);
    await store.stageAccountPurge(target);
    await store.close();
    store = await CloudStore.open(db.url);
    await store.stageAccountPurge(target);
    expect((await counts(target)).some(Boolean)).toBe(false);
    expect(await counts(peer)).toEqual(before);
    expect(await store.isAccountFenced(target)).toBe(true);
    expect(await store.isAccountFenced(peer)).toBe(false);
    await expect(seed(store,target)).rejects.toMatchObject({ status: 410 });
    await expect(store.mintDeviceToken(target,"tablet")).rejects.toMatchObject({ status: 410 });
    await expect(store.mintApiKey(target,"api")).rejects.toMatchObject({ status: 410 });
    await expect(store.setUserQuota(target,0)).rejects.toMatchObject({ status: 410 });
    await expect(Promise.resolve(db.sql`INSERT INTO accounts(user_id) VALUES (${target})`)).rejects.toThrow("Account is fenced");
    await expect(Promise.resolve(db.sql`INSERT INTO credentials(user_id,id,kind,verifier,label,created_at)
      VALUES (${target},'id','device','revoked','label',1)`)).rejects.toThrow();
  } finally { await store.close(); }
});

test.each(["purge", "revoke","hold"] as const)("a pending encrypted upload cannot write after %s", async action => {
  await using db = await testDatabase();
  const relay = await startCloud({ port: 0, db: db.url, testLocal: true });
  const other = await CloudStore.open(db.url);
  const authenticated = Promise.withResolvers<void>();
  const lookup = relay.store.lookup.bind(relay.store);
  const spying = spyOn(relay.store, "lookup").mockImplementation(async (kind, token) => {
    const grant = await lookup(kind, token);
    if (grant?.userId === target) authenticated.resolve();
    return grant;
  });
  const request = new AbortController();
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  let upload: Promise<Response> | undefined;
  try {
    const retained = await seed(relay.store, peer);
    const token = await relay.store.mintDeviceToken(target, "Upload device");
    const body = new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } });
    const bytes = Buffer.from(JSON.stringify({ saves: [save(identity(), libraryId, 1)] }));
    upload = fetch(`http://127.0.0.1:${relay.port}${feed}/append`, {
      method: "POST", headers: { "x-device-token": token }, body, signal: request.signal,
    });
    stream.enqueue(bytes);
    await Promise.race([
      authenticated.promise,
      upload.then(() => { throw Error("Upload finished before the body was released"); }),
    ]);
    if (action === "purge") await other.stageAccountPurge(target);
    else if (action === "revoke") await other.revoke(target,"device",(await other.list(target,"device"))[0]!.id);
    else await other.holdAccountDeletion(target, "a".repeat(64));
    stream.close();
    expect((await upload).status).toBe(action === "revoke" ? 401 : 410);
    expect(await other.usageTotal(target)).toBe(0);
    expect((await db.sql`SELECT user_id,writer FROM pack_runs`)[0]).toEqual({user_id:peer, writer:retained.writer});
  } finally {
    request.abort();
    if (upload) await upload.catch(() => {});
    spying.mockRestore();
    await relay.stop();
    await other.close();
  }
});

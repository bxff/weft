import { expect, test } from "bun:test";
import { notifyChanges } from "../src/packs";
import { jwt, origin, owner, peer, relayFixture } from "./hosted-fixture";
import { directory, feed, libraryId, seed } from "./relay-fixture";
import { identity, save, tag } from "./pack-fixture";

const url = "/api/encrypted/v3/changes";
const applied = "preference-applied";
const requested = "wait=9";
const ownerHeaders = () => ({ authorization: "Bearer " + jwt(owner), origin });

async function tablet(f: Awaited<ReturnType<typeof relayFixture>>) {
  const store = f.cloud.store;
  const token = await store.mintDeviceToken(owner, "test tablet");
  const auth = { "x-device-token": token };
  const initial = await seed(store, owner);
  const tip = tag(libraryId, [initial]);
  const ask = (signal?: AbortSignal, before: string | null = tip) => fetch(f.base + url, {
    method: "POST", headers: { ...auth, prefer: requested }, body: JSON.stringify([[libraryId, before]]),
    ...(signal && { signal }),
  });
  // Observe the real transaction after PostgreSQL has released the lock.
  // A write in the hook races the gap between that read and the HTTP reply.
  const transaction = store.transaction.bind(store);
  let reads = 0;
  const after = (hook: (read: number) => void | Promise<void>) => {
    store.transaction = async (access, write, work) => {
      const value = await transaction(access, write, work);
      if (access.via === "device" && !write) await hook(++reads);
      return value;
    };
  };
  return { auth, ask, after, reads: () => reads, tip };
}

test("the tablet wait is opt-in, bounded and leaves other change formats alone", async () => {
  await using f = await relayFixture();
  const { auth, ask, tip } = await tablet(f);
  const post = (headers: Record<string,string>) => fetch(f.base + url, {
    method: "POST", headers, body: JSON.stringify([[libraryId, tip]]),
  });
  const now = await ask(undefined, null);
  expect(now.headers.get(applied)).toBe(requested);
  expect(await now.json()).toEqual([libraryId]);
  const api = await f.cloud.store.mintApiKey(owner, "client");
  for (const headers of [auth, { ...auth, prefer: "wait=99" }, { ...ownerHeaders(), prefer: requested },
    { "x-api-key": api.key, prefer: requested }]) {
    const reply = await post(headers);
    expect(reply.headers.has(applied)).toBe(false);
    expect(await reply.json()).toEqual([]);
  }
  const previews = await post({ ...ownerHeaders(), prefer: requested, accept: "application/vnd.weft.covers+json; version=4" });
  expect(previews.headers.has(applied)).toBe(false);
  expect(await previews.json()).toEqual({ changed: [], available: [], needed: [libraryId] });
});

test("a commit between the initial device query and suspension cannot be missed", async () => {
  await using f = await relayFixture();
  const { ask, after, reads } = await tablet(f);
  after(async n => {
    if (n !== 1) return;
    const reply = await fetch(f.base + feed + "/append", { method: "POST", headers: ownerHeaders(),
      body: JSON.stringify({ saves: [save(identity(), libraryId, 1)] }) });
    expect(reply.status).toBe(200);
  });
  const reply = await ask(AbortSignal.timeout(4000));
  expect(await reply.json()).toEqual([libraryId]);
  expect(reply.headers.get(applied)).toBe(requested);
  expect(reads()).toBe(2);
});

test("an atomic browser save wakes a waiting tablet once and preserves request order", async () => {
  await using f = await relayFixture();
  const { auth, tip, after, reads } = await tablet(f);
  const other = "45".repeat(16);
  const dir = await seed(f.cloud.store, owner, directory);
  const stamp = tag(directory, [dir]);
  const initial = Promise.withResolvers<void>();
  after(() => initial.resolve());
  const pending = fetch(f.base + url, {
    method: "POST", headers: { ...auth, prefer: requested }, signal: AbortSignal.timeout(4000),
    body: JSON.stringify([[directory, stamp], [libraryId, tip]]),
  });
  await initial.promise;
  const commit = (before: string) => fetch(f.base + "/api/encrypted/v3/commit", {
    method: "POST", headers: ownerHeaders(), body: JSON.stringify({ items: [
      { stream: libraryId, tag: tip, save: save(identity(), libraryId, 1) },
      { stream: other, tag: null, save: save(identity(), other, 1) },
      { stream: directory, tag: before, save: save(identity(), directory, 1) },
    ] }),
  });
  expect((await commit("0".repeat(64))).status).toBe(412);
  expect(reads()).toBe(1);
  expect((await commit(stamp)).status).toBe(200);
  const reply = await pending;
  expect(await reply.json()).toEqual([directory, libraryId]);
  expect(reply.headers.get(applied)).toBe(requested);
  expect(reads()).toBe(2);
});

test("waiting isolates accounts and scopes, coalesces hints and rechecks the sync window", async () => {
  await using f = await relayFixture();
  const { ask, after, reads } = await tablet(f);
  const initial = Promise.withResolvers<void>(), held = Promise.withResolvers<void>();
  after(n => { (n === 1 ? initial : held).resolve(); });
  const pending = ask(AbortSignal.timeout(4000));
  await initial.promise;
  await seed(f.cloud.store, owner);
  notifyChanges(peer, libraryId);
  notifyChanges(owner, directory);
  await f.db.sql`INSERT INTO sync_window(user_id,library,root,anchor,opened,used,state)
    VALUES (${owner},${libraryId},${directory},${"a".repeat(64)},0,0,'tablet')`;
  expect(reads()).toBe(1);
  for (let i=0; i<300; i++) notifyChanges(owner, libraryId);
  await held.promise;
  await f.db.sql`UPDATE sync_window SET state='online' WHERE user_id=${owner} AND library=${libraryId}`;
  notifyChanges(owner, libraryId);
  const reply = await pending;
  expect(reply.headers.get(applied)).toBe(requested);
  expect(await reply.json()).toEqual([libraryId]);
  expect(reads()).toBe(3);
});

test("revoking a waiting device prevents a subsequent notification from disclosing a change", async () => {
  await using f = await relayFixture();
  const { ask, after } = await tablet(f);
  const initial = Promise.withResolvers<void>();
  after(() => initial.resolve());
  const pending = ask(AbortSignal.timeout(4000));
  await initial.promise;
  const [device] = await f.cloud.store.list(owner, "device");
  expect(await f.cloud.store.revoke(owner, "device", device!.id)).toBe(true);
  await seed(f.cloud.store, owner);
  notifyChanges(owner, libraryId);
  const response = await pending;
  expect(response.status).toBe(401);
  expect(await response.json()).toEqual({ error: "unauthorized" });
});

test("excess change waits fall back to polling and disconnects release the shared listener budget", async () => {
  await using f = await relayFixture();
  const { ask, after } = await tablet(f);
  const full = Promise.withResolvers<void>();
  const stop = new AbortController();
  after(n => { if (n === 16) full.resolve(); });
  const requests = Array.from({ length: 16 }, () => ask(stop.signal).catch(() => undefined));
  try {
    await full.promise;
    const extra = await ask(AbortSignal.timeout(3000));
    expect(extra.headers.has(applied)).toBe(false);
    expect(await extra.json()).toEqual([]);
  } finally {
    stop.abort();
    await Promise.all(requests);
  }
  // The server observes socket closure asynchronously. A current response
  // is immediate either way and reveals whether a slot was reclaimed.
  for (let i=0; i<20; i++) {
    const next = await ask(undefined, null);
    expect(await next.json()).toEqual([libraryId]);
    if (next.headers.get(applied) === requested) return;
    await Bun.sleep(10);
  }
  throw Error("Disconnected clients still own their wait slots");
});

test("an idle device pays for one query and returns the original empty result at nine seconds", async () => {
  await using f = await relayFixture();
  const { ask, after, reads } = await tablet(f);
  after(() => {});
  const start = performance.now();
  const response = await ask(AbortSignal.timeout(12_000));
  expect(response.headers.get(applied)).toBe(requested);
  expect(await response.json()).toEqual([]);
  expect(performance.now() - start).toBeGreaterThanOrEqual(8900);
  expect(reads()).toBe(1);
}, 15_000);

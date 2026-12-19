import { expect, test } from "bun:test";
import { streamNotebookExport } from "../src/account-export";
import { owner, peer, issuer, origin, jwt, relayFixture } from "./hosted-fixture";
import { feed, libraryId, seed, sizedSave } from "./relay-fixture";
import { identity, save } from "./pack-fixture";

function tarEntries(archive: Uint8Array) {
  const files = new Map<string, Buffer>();
  const buffer = Buffer.from(archive);
  for (let at = 0; at + 512 <= buffer.length;) {
    const header = buffer.subarray(at, at + 512);
    if (header[0] === 0) {
      expect(buffer.subarray(at)).toEqual(Buffer.alloc(1024));
      return files;
    }
    const path = header.subarray(0, 100).toString().split("\0")[0]!;
    const size = parseInt(header.toString("ascii", 124, 135), 8);
    const checksum = parseInt(header.toString("ascii", 148, 154), 8);
    expect(header.toString("ascii", 257, 263)).toBe("ustar\0");
    expect(header.reduce((n, byte, i) => n + (i >= 148 && i < 156 ? 32 : byte), 0)).toBe(checksum);
    files.set(path, buffer.subarray(at + 512, at + 512 + size));
    at += 512 + Math.ceil(size / 512) * 512;
  }
  throw new Error("truncated archive");
}

test("hosted export is independently disabled and requires the configured provider", async () => {
  for (const [enabled, validConfig] of [[false, true], [true, false]] as const) {
    const { base, close } = await relayFixture(enabled, validConfig);
    try {
      expect((await (await fetch(base + "/api/health")).json()).accountExport).toBe(false);
      for (const path of ["/api/account/export", "/api/account/export/download"]) {
        expect((await fetch(base + path, {
          method: "POST", headers: { origin, authorization: "Bearer " + jwt(owner) },
        })).status).toBe(404);
      }
    } finally {
      await close();
    }
  }
});

test("a signed-in operator can budget encrypted history without exposing the library", async () => {
  const { base, cloud, close } = await relayFixture(false, true, { WEFT_ADMIN_USERS: owner, WEFT_CAPACITY_BYTES: "1360" });
  try {
    const headers = (sub: string) => ({ origin, authorization: "Bearer " + jwt(sub) });
    const stats = (h = headers(owner)) => fetch(base + "/api/admin/stats", { headers: h });
    const limit = (bytes: unknown, cls = "created") => fetch(base + "/api/admin/quota", {
      method: "PUT", headers: headers(owner), body: JSON.stringify({ userId: peer, class: cls, bytes }),
    });
    expect((await stats(headers(peer))).status).toBe(404);
    expect((await stats({ ...headers(owner), origin: issuer })).status).toBe(404);
    const api = (await cloud.store.mintApiKey(owner, "client")).key;
    expect((await stats({ origin, authorization: "Bearer " + api })).status).toBe(401);
    expect((await limit(1, "sources")).status).toBe(400);
    expect((await limit(undefined)).status).toBe(400);
    const writer = identity();
    const rows = [1, 2, 3].map(n => sizedSave(libraryId,n,578,writer));
    const commit = (n: number) => fetch(base + feed + "/append", {
      method: "POST", headers: headers(peer), body: JSON.stringify({ saves: rows.slice(0,n) }),
    });
    expect(await (await limit(1155)).json()).toMatchObject({ limit: 1155, overridden: true });
    expect(await (await commit(2)).json()).toMatchObject({ reason: "quota", usage: 0 });
    expect(await (await limit(null)).json()).toMatchObject({ overridden: false });
    expect(await (await commit(3)).json()).toMatchObject({ reason: "capacity" });
    expect(await cloud.store.usageTotal(peer)).toBe(0);
    // Two metered saves of 578 bytes each fit exactly at 85%, even on retry.
    expect((await commit(2)).status).toBe(200);
    expect((await commit(2)).status).toBe(200);
    const usage = await stats();
    expect(usage.headers.get("cache-control")).toContain("no-store");
    expect(await usage.json()).toMatchObject({ totalBytes: 1156, topUsers: [{ user: peer, bytes: 1156 }] });
    await cloud.store.stageAccountPurge(peer);
    expect((await limit(0)).status).toBe(410);
  } finally { await close(); }
});

test("a hosted encrypted relay exports only the signed-in owner’s revisions", async () => {
  const { base, cloud, close } = await relayFixture(true);
  try {
    expect(await (await fetch(base + "/api/health")).json()).toMatchObject({
      authMode: "clerk", accountExport: true, encryptedOnly: true, libraryAccess: true,
    });
    const scope = "01".repeat(16);
    const headers = (sub: string) => ({ origin, authorization: "Bearer " + jwt(sub) });
    const access = (credentials: Record<string, string>, body = "null") =>
      fetch(base + "/api/account/library", { method: "POST", headers: { origin, ...credentials }, body });
    const envelope = JSON.stringify(["x".repeat(160), { recovery: "a".repeat(80) }]);
    const packet = save(identity(),scope,1);
    const forbidden = save(identity(),scope,1);
    for (const sub of [owner, peer]) {
      const row = sub === owner ? packet : forbidden;
      const put = await fetch(base + "/api/encrypted/v3/" + scope + "/append", {
        method: "POST", headers: headers(sub), body: JSON.stringify({ saves: [row] }),
      });
      expect(put.status).toBe(200);
      if (sub === owner) expect((await access(headers(sub), JSON.stringify({
        root: scope, anchor: row.commitment, before: null, generation: 0, envelope,
      }))).status).toBe(200);
    }
    expect((await (await access(headers(owner))).json()).envelope).toBe(envelope);
    expect((await (await access(headers(peer))).json()).envelope).toBeUndefined();
    expect((await access({ "x-api-key": (await cloud.store.mintApiKey(owner, "app")).key })).status).toBe(401);
    expect((await access({ "x-device-token": await cloud.store.mintDeviceToken(owner, "tablet") })).status).toBe(401);
    expect((await fetch(base + "/api/documents", { headers: headers(owner) })).status).toBe(404);
    const grant = await fetch(base + "/api/account/export", { method: "POST", headers: headers(owner) });
    expect(grant.status).toBe(200);
    const download = await fetch(base + "/api/account/export/download", {
      method: "POST", headers: { origin }, body: new URLSearchParams({ ticket: (await grant.json()).ticket }),
    });
    const files = tarEntries(await download.bytes());
    expect(JSON.parse(files.get(`packs/${scope}/saves/0.json`)!.toString())).toEqual([packet]);
    expect([...files.values()].some(bytes => bytes.includes(forbidden.commitment))).toBe(false);
    expect([...files.values()].some(bytes => bytes.includes(envelope))).toBe(false);
    expect(files.has("encrypted/1/content")).toBe(false);
    expect(files.has("complete.json")).toBe(true);
  } finally {
    await close();
  }
});

test("signed owner can redeem an export ticket only once at its issuing origin", async () => {
  const { cloud, base, close } = await relayFixture(true);
  try {
    await seed(cloud.store, owner);
    const post = (token: string, browserOrigin = origin, method = "POST", path = "/api/account/export") =>
      fetch(base + path, {
        method, headers: { origin: browserOrigin, authorization: "Bearer " + token },
      });
    async function downloadWith(ticket: string, browserOrigin = origin) {
      return fetch(base + "/api/account/export/download", {
        method: "POST", headers: { origin: browserOrigin }, body: new URLSearchParams({ ticket }),
      });
    }
    const health = await fetch(base + "/api/health");
    expect((await health.json()).accountExport).toBe(true);
    expect((await post(jwt(owner), "https://unrelated.invalid")).status).toBe(404);
    expect((await post(jwt(owner, "https://unrelated.invalid"))).status).toBe(404);
    expect((await post(jwt(owner, origin, "https://different-issuer.invalid"))).status).toBe(404);
    expect((await post("dev:" + owner)).status).toBe(401);
    const device = await cloud.store.mintDeviceToken(owner, "fixture");
    expect((await fetch(base + "/api/account/export", {
      method: "POST", headers: { origin, "x-device-token": device },
    })).status).toBe(401);
    expect((await post(jwt(owner), origin, "DELETE", "/api/account")).status).toBe(404);
    expect(await cloud.store.isAccountFenced(owner)).toBe(false);
    const startExport = () => post(jwt(owner));
    const exportTicket = async () => {
      const response = await startExport();
      expect(response.status).toBe(200);
      return (await response.json() as { ticket: string }).ticket;
    };
    const replaced = await exportTicket();
    const ticket = await exportTicket();
    expect((await downloadWith(replaced)).status).toBe(404);
    expect((await downloadWith(ticket, "https://unrelated.invalid")).status).toBe(404);
    const download = await downloadWith(ticket);
    expect(download.status).toBe(200);
    expect(download.headers.get("Cache-Control")).toBe("private, no-store");
    expect(download.headers.get("Content-Disposition")).toContain("weft-notebooks.tar");
    const files = tarEntries(await download.bytes());
    expect(JSON.parse(files.get("documents.json")!.toString())).toEqual({ documents: [] });
    expect((await downloadWith(ticket)).status).toBe(404);
    const pending = await exportTicket();
    await cloud.store.stageAccountPurge(owner);
    expect((await downloadWith(pending)).status).toBe(404);
    expect((await startExport()).status).toBe(410);
  } finally { await close(); }
});

test("exports hold a stable revision snapshot and stop while the owner is fenced", async () => {
  const { cloud, close } = await relayFixture(true);
  let finished = 0;
  try {
    const root = await seed(cloud.store, owner);
    const stream = await streamNotebookExport(cloud.store, owner, () => finished++);
    await seed(cloud.store, owner);
    const files = tarEntries(await new Response(stream).bytes());
    expect(JSON.parse(files.get(`packs/${libraryId}/saves/0.json`)!.toString())).toEqual([root]);
    expect(files.has("encrypted/1/content")).toBe(false);
    expect(finished).toBe(1);
    const paused = (await streamNotebookExport(cloud.store, owner, () => finished++)).getReader();
    expect((await paused.read()).done).toBe(false);
    await cloud.store.stageAccountPurge(owner);
    await expect(paused.read()).rejects.toThrow("Account closed");
    expect(finished).toBe(2);
  } finally { await close(); }
});

test("canceling a partial download releases the PostgreSQL snapshot immediately", async () => {
  const { cloud, close } = await relayFixture(true);
  let finished = 0;
  try {
    const reader = (await streamNotebookExport(cloud.store, owner, () => finished++)).getReader();
    expect((await reader.read()).done).toBe(false);
    const idle = () => cloud.store.sql`SELECT 1 FROM pg_stat_activity
      WHERE datname=current_database() AND state='idle in transaction'`;
    expect((await idle()).length).toBe(1);
    await reader.cancel();
    expect((await idle()).length).toBe(0);
    expect(finished).toBe(1);
  } finally { await close(); }
});

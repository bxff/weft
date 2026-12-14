import { seedRevision } from "./revision-fixture";
import { expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startCloud } from "../src/server";
import { streamNotebookExport } from "../src/account-export";

const owner = "user_synthetic_owner", peer = "user_synthetic_peer";
const issuer = "https://mock.clerk.invalid";
const origin = "https://synthetic.example";
const fixtureSecret = "sk_test_fixture";
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwtKey = publicKey.export({ type: "spki", format: "pem" }).toString();
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
function jwt(sub: string, azp = origin, iss = issuer) {
  const now = Math.floor(Date.now() / 1000);
  const data = b64({ alg: "RS256", typ: "JWT" }) + "." + b64({
    sub, azp, sid: "sess_synthetic_" + sub, iss, nbf: now - 60,
    iat: now, exp: now + 60,
  });
  return data + "." + sign("RSA-SHA256", Buffer.from(data), privateKey).toString("base64url");
}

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

function relayFixture(enabled: boolean, validConfig = true, options: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), "weft-notebook-export-"));
  const env = {
    ...options,
    HOST: "127.0.0.1",
    WEFT_PASSWORD: undefined,
    CLERK_SECRET_KEY: fixtureSecret,
    WEFT_ACCOUNT_EXPORT: enabled ? "1" : undefined,
    WEFT_ACCOUNT_AUTHORIZED_ORIGIN: origin,
    WEFT_ACCOUNT_PROVIDER_ISSUER: validConfig ? issuer : undefined,
  };
  const old = Object.keys(env).map(key => [key, process.env[key]] as const);
  function set(name: string, value: string | undefined) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  for (const [name, value] of Object.entries(env)) set(name, value);
  const cloud = startCloud({ port: 0, db: join(root, "relay.sqlite"), testClerkJwtKey: jwtKey });
  return {
    cloud, base: "http://127.0.0.1:" + cloud.port,
    close() {
      cloud.stop();
      cloud.store.close();
      for (const [name, value] of old) set(name, value);
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("hosted export is independently disabled and requires the configured provider", async () => {
  for (const [enabled, validConfig] of [[false, true], [true, false]] as const) {
    const { base, close } = relayFixture(enabled, validConfig);
    try {
      expect((await (await fetch(base + "/api/health")).json()).accountExport).toBe(false);
      for (const path of ["/api/account/export", "/api/account/export/download"]) {
        expect((await fetch(base + path, {
          method: "POST", headers: { origin, authorization: "Bearer " + jwt(owner) },
        })).status).toBe(404);
      }
    } finally {
      close();
    }
  }
});

test("a signed-in operator can budget encrypted history without exposing the library", async () => {
  const { base, cloud, close } = relayFixture(false, true, { WEFT_ADMIN_USERS: owner, WEFT_CAPACITY_BYTES: "1360" });
  try {
    const headers = (sub: string) => ({ origin, authorization: "Bearer " + jwt(sub) });
    const stats = (h = headers(owner)) => fetch(base + "/api/admin/stats", { headers: h });
    const limit = (bytes: unknown, cls = "created") => fetch(base + "/api/admin/quota", {
      method: "PUT", headers: headers(owner), body: JSON.stringify({ userId: peer, class: cls, bytes }),
    });
    expect((await stats(headers(peer))).status).toBe(404);
    expect((await stats({ ...headers(owner), origin: issuer })).status).toBe(404);
    const api = cloud.store.mintApiKey(owner, "client").key;
    expect((await stats({ origin, authorization: "Bearer " + api })).status).toBe(401);
    expect((await limit(1, "sources")).status).toBe(400);
    expect((await limit(undefined)).status).toBe(400);
    const rows = [1, 2, 3].map(n => {
      const scope = ("0" + n).repeat(16), bytes = Buffer.alloc(66, 1);
      bytes[65] = n;
      return [scope, scope, "new", new Bun.CryptoHasher("sha256").update(bytes).digest("hex"), bytes.toString("base64")];
    });
    const commit = (n: number) => fetch(base + "/api/encrypted/commit", {
      method: "POST", headers: headers(peer), body: JSON.stringify(rows.slice(0, n)),
    });
    expect(await (await limit(1155)).json()).toMatchObject({ limit: 1155, overridden: true });
    expect(await (await commit(2)).json()).toMatchObject({ reason: "quota", usage: 0 });
    expect(await (await limit(null)).json()).toMatchObject({ overridden: false });
    expect(await (await commit(3)).json()).toMatchObject({ reason: "capacity" });
    expect(cloud.store.usageTotal(peer)).toBe(0);
    // Two saves of 66 bytes + 512 each fit exactly at 85%, even on retry.
    expect((await commit(2)).status).toBe(200);
    expect((await commit(2)).status).toBe(200);
    const usage = await stats();
    expect(usage.headers.get("cache-control")).toContain("no-store");
    expect(await usage.json()).toMatchObject({ totalBytes: 1156, topUsers: [{ user: peer, bytes: 1156 }] });
    cloud.store.stageAccountPurge(peer);
    expect((await limit(0)).status).toBe(410);
  } finally { close(); }
});

test("a hosted encrypted relay exports only the signed-in owner’s revisions", async () => {
  const { base, cloud, close } = relayFixture(true);
  try {
    expect(await (await fetch(base + "/api/health")).json()).toMatchObject({
      authMode: "clerk", accountExport: true, encryptedOnly: true, libraryAccess: true,
    });
    const scope = "01".repeat(16);
    const headers = (sub: string) => ({ origin, authorization: "Bearer " + jwt(sub) });
    const access = (credentials: Record<string, string>, body = "null") =>
      fetch(base + "/api/account/library", { method: "POST", headers: { origin, ...credentials }, body });
    const envelope = JSON.stringify(["x".repeat(160), { recovery: "a".repeat(80) }]);
    const packet = Buffer.alloc(41, 1);
    for (const sub of [owner, peer]) {
      const body = sub === owner ? packet : Buffer.concat([packet, Buffer.of(2)]);
      const id = new Bun.CryptoHasher("sha256").update(body).digest("hex");
      const put = await fetch(base + "/api/encrypted/" + scope + "/" + id + "?branch=" + scope, {
        method: "PUT", headers: { ...headers(sub), "x-base-revision": "new" }, body,
      });
      expect(put.status).toBe(200);
      if (sub === owner) expect((await access(headers(sub), JSON.stringify({
        root: scope, anchor: id, before: null, envelope,
      }))).status).toBe(200);
    }
    expect((await (await access(headers(owner))).json()).envelope).toBe(envelope);
    expect((await (await access(headers(peer))).json()).envelope).toBeUndefined();
    expect((await access({ "x-api-key": cloud.store.mintApiKey(owner, "app").key })).status).toBe(401);
    expect((await access({ "x-device-token": cloud.store.mintDeviceToken(owner, "tablet") })).status).toBe(401);
    expect((await fetch(base + "/api/documents", { headers: headers(owner) })).status).toBe(404);
    const grant = await fetch(base + "/api/account/export", { method: "POST", headers: headers(owner) });
    expect(grant.status).toBe(200);
    const download = await fetch(base + "/api/account/export/download", {
      method: "POST", headers: { origin }, body: new URLSearchParams({ ticket: (await grant.json()).ticket }),
    });
    const files = tarEntries(await download.bytes());
    expect(files.get("encrypted/0/content")).toEqual(packet);
    expect([...files.values()].some(bytes => bytes.includes(envelope))).toBe(false);
    expect(files.has("encrypted/1/content")).toBe(false);
    expect(files.has("complete.json")).toBe(true);
  } finally {
    close();
  }
});

test("signed owner can redeem an export ticket only once at its issuing origin", async () => {
  const { cloud, base, close } = relayFixture(true);
  try {
    seedRevision(cloud.store, owner, 1);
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
    const device = cloud.store.mintDeviceToken(owner, "fixture");
    expect((await fetch(base + "/api/account/export", {
      method: "POST", headers: { origin, "x-device-token": device },
    })).status).toBe(401);
    expect((await post(jwt(owner), origin, "DELETE", "/api/account")).status).toBe(404);
    expect(cloud.store.isAccountFenced(owner)).toBe(false);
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
    cloud.store.stageAccountPurge(owner);
    expect((await downloadWith(pending)).status).toBe(404);
    expect((await startExport()).status).toBe(410);
  } finally { close(); }
});

test("exports hold a stable revision snapshot and stop while the owner is fenced", async () => {
  const { cloud, close } = relayFixture(true);
  let finished = 0;
  try {
    const root = seedRevision(cloud.store, owner, 1);
    const stream = streamNotebookExport(cloud.store, owner, () => finished++);
    seedRevision(cloud.store, owner, 2, root.id);
    const files = tarEntries(await new Response(stream).bytes());
    expect(files.get("encrypted/0/content")).toEqual(root.bytes);
    expect(files.has("encrypted/1/content")).toBe(false);
    expect(finished).toBe(1);
    const paused = streamNotebookExport(cloud.store, owner, () => finished++).getReader();
    expect((await paused.read()).done).toBe(false);
    cloud.store.stageAccountPurge(owner);
    await expect(paused.read()).rejects.toThrow("Account closed");
    expect(finished).toBe(2);
  } finally { close(); }
});

test("canceling a partial download releases the SQLite snapshot immediately", async () => {
  const { cloud, close } = relayFixture(true);
  let finished = 0;
  try {
    const reader = streamNotebookExport(cloud.store, owner, () => finished++).getReader();
    expect((await reader.read()).done).toBe(false);
    await reader.cancel();
    expect(finished).toBe(1);
  } finally { close(); }
});

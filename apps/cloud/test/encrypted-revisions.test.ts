import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { EncryptedRevisions, REVISION_OVERHEAD } from "../src/encrypted-revisions";
import { CloudStore } from "../src/store";
import { provisionLedger, recordDeletion, restoreWithLedger, RESTORE_LEDGER_KEY } from "../src/offline-restore-ledger";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { streamNotebookExport } from "../src/account-export";
import { startCloud } from "../src/server";

const library = "80".repeat(16), main = "00".repeat(16), draft = "ff".repeat(16);
const digest = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
// The relay checks framing and ciphertext integrity. Only clients can validate the tag.
const packet = (n: number) => Buffer.concat([Buffer.of(1), Buffer.alloc(64, n)]);

test("a preview relay can continue a branch written with text IDs", () => {
  const db = new Database(":memory:");
  try {
    db.exec(`CREATE TABLE encrypted_revisions (
      user_id TEXT, library TEXT, seq INTEGER, branch TEXT, parent TEXT, id TEXT, bytes BLOB,
      PRIMARY KEY (user_id, library, seq), UNIQUE (user_id, library, id))`);
    const id = digest(packet(1));
    db.run("INSERT INTO encrypted_revisions VALUES ('u', ?, 1, ?, 'new', ?, ?)", [library, main, id, packet(1)]);
    const log = EncryptedRevisions.open(db, true, false)!;
    const next = { library, branch: main, parent: id, id: digest(packet(2)), bytes: packet(2) };
    expect(log.append("u", next, () => null)).toEqual({ id: next.id, head: next.id });
    expect(log.since("u", library, [id])).toEqual([{ id: next.id, branch: main, parent: id }]);
    expect([...log.export("u")].map(row => row.id)).toEqual([id, next.id]);
    expect(EncryptedRevisions.backupDigest(db)?.required).toBe(false);
    db.run("UPDATE encrypted_revisions SET library=?", [Buffer.from(library, "hex")]);
    expect(() => EncryptedRevisions.backupDigest(db)).toThrow("Invalid encrypted revision storage");
  } finally {
    db.close();
  }
});

test("an encrypted database meters and fences revisions without a plaintext library", () => {
  const dir = mkdtempSync(join(tmpdir(), "weft-sealed-"));
  const file = join(dir, "live.db");
  let store = new CloudStore(file, { encrypted: "only" });
  try {
    const bytes = packet(1);
    const save = { library, branch: main, parent: "new", id: digest(bytes), bytes };
    store.encrypted!.append("u", save, () => null);
    const token = store.mintDeviceToken("u", "tablet", true);
    store.close();
    store = new CloudStore(file);
    const db = store["db"];
    expect(db.query("SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('pages','documents','page_ops','files','page_snapshots','document_retention')").all()).toEqual([]);
    expect(store.usageTotal("u")).toBe(bytes.length + REVISION_OVERHEAD);
    expect(store.userForDeviceToken(token, true)).toBe("u");
    db.run("CREATE TABLE extra(user_id)");
    expect(() => store.stageAccountPurge("u")).toThrow("review account purge");
    expect(store.encrypted!.read("u", library, save.id)?.bytes).toEqual(bytes);
    db.run("DROP TABLE extra");
    store.stageAccountPurge("u");
    expect(store.drainAccountPurge("u")).toEqual({ removed: 0, remaining: 0 });
    expect(store.usageTotal("u")).toBe(0);
    expect(store.userForDeviceToken(token, true)).toBeNull();
    expect(() => store.encrypted!.append("u", save, () => null)).toThrow("fenced");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("compacted backups preserve forks, check the last packet and replay deletions", () => {
  const dir = mkdtempSync(join(tmpdir(), "weft-history-"));
  const store = new CloudStore(join(dir, "live.db"), { encrypted: "only" });
  try {
    const ledger = join(dir, "ledger"), deployment = crypto.randomUUID();
    provisionLedger(ledger, deployment);
    store["db"].run("INSERT INTO config VALUES (?,?)", [RESTORE_LEDGER_KEY, deployment]);
    const log = store.encrypted!;
    const a = digest(packet(1)), b = digest(packet(2)), c = digest(packet(3));
    for (const user of ["owner", "retired"]) {
      for (const [n, parent, branch] of [[1, "new", main], [2, a, main], [3, a, draft]] as const) {
        const bytes = packet(n), id = digest(bytes);
        expect(log.append(user, { library, branch, parent, id, bytes }, () => null)).toEqual({ id, head: id });
      }
    }
    const archive = store.backup(join(dir, "backups"));
    const finalDir = join(dir, "restored"), minimumGeneration = recordDeletion(ledger, deployment, "retired");
    const restore = () => restoreWithLedger({ archive, finalDir, ledger, deployment, minimumGeneration });
    const db = new Database(join(archive, "weft.db"));
    try {
      db.run("UPDATE encrypted_revisions SET bytes=? WHERE seq=3", [packet(4)]);
      expect(restore).toThrow("integrity check");
      db.run("UPDATE encrypted_revisions SET bytes=?,parent='new' WHERE seq=3", [packet(3)]);
      expect(restore).toThrow("Invalid encrypted revision history");
      db.run("DELETE FROM encrypted_revisions WHERE seq=3");
      expect(restore).toThrow("differs from the backup");
    } finally { db.close(); }
    rmSync(join(archive, "encrypted.sha256"));
    expect(restore).toThrow("differs from the backup");
    const good = store.backup(join(dir, "backups"));
    const restored = new CloudStore(restoreWithLedger({ archive: good, finalDir, ledger, deployment, minimumGeneration }));
    try {
      expect([...restored.encrypted!.export("owner")].map(row => row.id)).toEqual([a, b, c]);
      expect([...restored.encrypted!.export("retired")]).toEqual([]);
    } finally { restored.close(); }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("one encrypted history survives forks, offline catch-up, retries, export and account deletion", async () => {
  const dir = mkdtempSync(join(tmpdir(), "weft-revisions-"));
  const db = join(dir, "relay.sqlite");
  const old = process.env.CLOUD_DEV_USER;
  process.env.CLOUD_DEV_USER = "1";
  let server = startCloud({ port: 0, db, encryptedSync: false });
  const request = (path = "", user = "owner", body?: Buffer, parent?: string) =>
    server.fetch(new Request("http://localhost/api/encrypted/" + library + path, {
      method: body ? "PUT" : "GET",
      headers: { authorization: "Bearer dev:" + user, ...(parent && { "x-base-revision": parent }) },
      ...(body && { body }),
    }));
  const pull = (have: string[], query = "", user = "owner") =>
    server.fetch(new Request("http://localhost/api/encrypted/" + library + query, {
      method: "POST", headers: { authorization: "Bearer dev:" + user }, body: JSON.stringify(have),
    }));
  const put = (n: number, parent: string, branch = main) =>
    request("/" + digest(packet(n)) + "?branch=" + branch, "owner", packet(n), parent);
  const [a, b, c, d] = [1, 2, 3, 4].map(i => digest(packet(i))) as [string, string, string, string];
  try {
    const key = server.store.mintApiKey("owner", "existing script").key;
    const pair = () => server.fetch(new Request("http://localhost/api/pair/encrypted", {
      method: "POST", headers: { authorization: "Bearer dev:owner" },
    }));
    const issue = () => server.fetch(new Request("http://localhost/api/keys/encrypted", {
      method: "POST", headers: { authorization: "Bearer dev:owner" },
    }));
    expect((await issue()).status).toBe(404);
    expect((await pair()).status).toBe(404);
    expect((await request()).status).toBe(404);
    server.stop();
    server = startCloud({ port: 0, db, encryptedSync: true });
    expect(server.store.userForApiKey(key)).toBe("owner");
    const { token } = await (await pair()).json() as { token: string };
    const tablet = (path: string, credential = token) => server.fetch(new Request("http://localhost" + path, {
      headers: { "x-device-token": credential },
    }));
    const feed = "/api/encrypted/" + library;
    const script = await (await issue()).json() as { id: string; key: string };
    const api = (path: string, credential = script.key) => server.fetch(new Request("http://localhost" + path, {
      headers: { "x-api-key": credential },
    }));
    expect((await api(feed, key)).status).toBe(401);
    expect((await api("/api/documents")).status).toBe(401);
    expect((await api("/ws")).status).toBe(401);
    for (const path of ["/api/documents", "/api/keys", "/ws"]) expect((await tablet(path)).status).toBe(401);
    expect((await tablet(feed)).status).toBe(200);
    expect(server.store.tabletSetupState("owner")).toBe("not-started");
    const legacy = server.store.mintDeviceToken("owner", "ordinary");
    expect((await tablet(feed, legacy)).status).toBe(401);
    expect((await tablet("/api/documents", legacy)).status).toBe(200);
    expect((await tablet(feed)).status).toBe(200);
    expect(server.store.hasMultipleDeviceClients("owner")).toBe(false);
    expect((await put(1, b)).status).toBe(409);
    for (const invalid of [Buffer.of(1), Buffer.alloc(65, 2)]) {
      expect((await request("/" + digest(invalid) + "?branch=" + main, "owner", invalid, "new")).status).toBe(400);
    }
    expect((await request("/" + b + "?branch=" + main, "owner", packet(1), "new")).status).toBe(400);
    const commit = (rows: unknown[]) => server.fetch(new Request("http://localhost/api/encrypted/commit", {
      method: "POST", headers: { authorization: "Bearer dev:group" }, body: JSON.stringify(rows),
    }));
    const row = (scope: string, n: number, parent: string) =>
      [scope, main, parent, digest(packet(n)), packet(n).toString("base64")];
    const group = [row(library, 1, "new"), row(draft, 2, "new"), row(library, 3, a)];
    const usage = () => server.store.usageBytes("group", "created");
    expect((await commit([...group, row(library, 4, a)])).status).toBe(409);
    expect((await commit([...group, [draft, main, b, d, packet(1).toString("base64")]])).status).toBe(400);
    expect(usage()).toBe(0);
    const headroom = server.store.hasDatabaseHeadroom;
    server.store.hasDatabaseHeadroom = (bytes = 0) => bytes < 1000;
    try {
      expect((await commit(group)).status).toBe(507);
      expect(usage()).toBe(0);
    } finally { server.store.hasDatabaseHeadroom = headroom; }
    server.store.setUserQuota("group", "created", 1000);
    expect((await commit(group)).status).toBe(507);
    expect(usage()).toBe(0);
    expect([...server.store.encrypted!.export("group")]).toEqual([]);
    server.store.setUserQuota("group", "created", null);
    expect(await (await commit(group)).json()).toEqual([a, b, c]);
    const charged = usage();
    server.store.setUserQuota("group", "created", charged);
    expect(await (await commit(group)).json()).toEqual([a, b, c]);
    expect(usage()).toBe(charged);
    expect((await put(1, "new")).status).toBe(200);
    expect((await put(2, a)).status).toBe(200);
    expect((await put(3, a)).status).toBe(409);
    expect((await put(3, "new", draft)).status).toBe(409);
    expect((await put(3, a, draft)).status).toBe(200);
    expect((await put(2, a, draft)).status).toBe(409);
    expect((await put(2, b)).status).toBe(409);
    const probe = (have: unknown, credential = token) =>
      server.fetch(new Request("http://localhost/api/encrypted/changes", {
        method: "POST", headers: { "x-device-token": credential }, body: JSON.stringify(have),
      }));
    const current = [library, [c, b]];
    expect(await (await probe([current, [draft, []]])).json()).toEqual([]);
    for (const tips of [[b], [a, c], [b, c, d], [b, b]]) {
      expect(await (await probe([[library, tips], [draft, []]])).json()).toEqual([library]);
    }
    expect(await (await probe([[library, []]], server.store.mintDeviceToken("other", "tablet", true))).json()).toEqual([]);
    expect((await probe([current], legacy)).status).toBe(401);
    for (const invalid of [[], [current, current], [[library, [123]]], [[library, {}]], Array(513).fill(current)]) {
      expect((await probe(invalid)).status).toBe(400);
    }
    expect(await (await pull([a])).json()).toEqual([
      { id: b, parent: a, branch: main }, { id: c, parent: a, branch: draft },
    ]);
    expect(await (await pull([a], "?inline=2")).json()).toEqual([
      { id: b, parent: a, branch: main }, { id: c, parent: a, branch: draft, packet: packet(3).toString("base64") },
    ]);
    expect(await (await pull([a, c])).json()).toEqual([{ id: b, parent: a, branch: main }]);
    expect(await (await pull([b])).json()).toEqual([{ id: c, parent: a, branch: draft }]);
    expect((await pull([a, b])).status).toBe(409);
    expect((await pull([d])).status).toBe(409);
    expect((await pull([c], "", "other")).status).toBe(409);
    expect((await pull(["bad"])).status).toBe(400);
    expect((await request("?after=" + c)).status).toBe(409);
    expect((await request("/" + a, "other")).status).toBe(404);
    expect(await (await request("", "other")).json()).toEqual([]);
    const used = server.store.usageBytes("owner", "created");
    expect(used).toBeGreaterThan(packet(1).length * 3);
    server.store.setUserQuota("owner", "created", used);
    server.stop();
    server = startCloud({ port: 0, db, encryptedSync: true });
    expect((await tablet(feed)).status).toBe(200);
    expect((await api(feed)).status).toBe(200);
    expect(server.store.revokeApiKey("owner", script.id)).not.toBe(script.key);
    expect((await api(feed)).status).toBe(401);
    const device = server.store.listDeviceTokens("owner").find(d => d.preview.startsWith("che_"))!;
    expect(device.preview).toBe(token.slice(0, 12) + "…" + token.slice(-4));
    const revoked = await server.fetch(new Request("http://localhost/api/devices/" + device.id, {
      method: "DELETE", headers: { authorization: "Bearer dev:owner" },
    }));
    expect(revoked.status).toBe(200);
    expect((await probe([current])).status).toBe(401);
    expect((await tablet(feed)).status).toBe(401);
    expect((await put(4, b)).status).toBe(507);
    expect(await (await put(1, "new")).json()).toEqual({ id: a, head: b });
    expect(await (await pull([c, b])).json()).toEqual([]);
    expect(Buffer.from(await (await request("/" + a)).arrayBuffer())).toEqual(packet(1));
    expect(server.store.usageBytes("owner", "created")).toBe(used);
    server.store.setUserQuota("owner", "created", null);
    const competing = await Promise.all([put(4, b), put(5, b)]);
    expect(competing.map(r => r.status).sort()).toEqual([200, 409]);
    const full = Buffer.alloc(4096, 1), large = Buffer.alloc(4097, 1);
    const insert = (bytes: Buffer, parent: string) =>
      request("/" + digest(bytes) + "?branch=" + draft, "owner", bytes, parent);
    expect((await insert(full, c)).status).toBe(200);
    expect((await insert(large, digest(full))).status).toBe(200);
    const inline = async (query: string) => (await (await pull([b, c], query)).json() as {packet?: string}[]).map(r => r.packet);
    expect(await inline("?inline=2")).toEqual([undefined, undefined, undefined]);
    expect(await inline("?inline=2&batch=1")).toEqual([undefined, full.toString("base64"), undefined]);
    const total = server.store.usageBytes("owner", "created");
    server.stop();
    server = startCloud({ port: 0, db, encryptedSync: false });
    expect((await request()).status).toBe(404);
    expect(server.store.usageBytes("owner", "created")).toBe(total);
    const archive = Buffer.from(await new Response(streamNotebookExport(server.store, "owner", () => {})).arrayBuffer());
    expect(archive.includes(packet(3))).toBe(true);
    expect(archive.includes(Buffer.from(c))).toBe(true);
    server.store.stageAccountPurge("owner");
    expect(server.store.encrypted!.since("owner", library, [])).toEqual([]);
    expect((await put(4, "new")).status).toBe(410);
  } finally {
    server.stop();
    if (old === undefined) delete process.env.CLOUD_DEV_USER;
    else process.env.CLOUD_DEV_USER = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a key change includes dormant branches and switches every notebook together", () => {
  const db = new Database(":memory:");
  try {
    const log = EncryptedRevisions.open(db, true, false)!;
    const accept = () => null;
    const row = (scope: string, branch: string, parent: string, bytes: Buffer) =>
      [scope, branch, parent, digest(bytes), bytes.toString("base64")];
    const root = digest(packet(1)), fork = digest(packet(2));
    const initial = [library, main].map(s => row(s, s, "new", packet(1)));
    const late = row(main, draft, root, packet(2));
    log.commit("u", [...initial, late], accept);
    const marker = Buffer.alloc(64, 2);
    const update = [library, main].map(s => [...row(s, s, root, marker), [root]]);
    const rotate = () => log.commit("u", update, accept, true);
    expect(rotate).toThrow();
    expect(log.since("u", library, [root])).toEqual([]);
    update[1]![5] = [root, fork];
    expect(rotate()).toEqual([digest(marker), digest(marker)]);
    expect(rotate()).toEqual([digest(marker), digest(marker)]);
    expect(log.commit("u", [late], accept)).toEqual([fork]);
    for (const branch of [draft, library]) {
      expect(() => log.commit("u", [row(main, branch, branch === draft ? fork : root, packet(3))], accept)).toThrow();
    }
    const edit = Buffer.from(marker);
    edit[50] = 7;
    expect(log.commit("u", [row(main, draft, fork, edit)], accept)).toEqual([digest(edit)]);
    const later = row(library, library, digest(marker), edit);
    log.commit("u", [later], accept);
    expect(rotate()).toEqual([digest(marker), digest(marker)]);
    expect(() => log.commit("u", [[...later, [digest(marker)]]], accept, true)).toThrow();
    update[1]![5] = [root];
    expect(rotate).toThrow();
    expect(EncryptedRevisions.backupDigest(db)?.required).toBe(true);
  } finally {
    db.close();
  }
});

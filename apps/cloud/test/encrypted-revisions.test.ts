import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { EncryptedRevisions, REVISION_OVERHEAD } from "../src/encrypted-revisions";
import { SyncWindow } from "../src/sync-window";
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

test("a marked encrypted preview continues a branch written with text IDs and empty page tables", () => {
  const store = new CloudStore();
  const db = store["db"];
  try {
    db.exec("DROP TABLE encrypted_revisions; CREATE TABLE pages (id TEXT)");
    db.exec(`CREATE TABLE encrypted_revisions (
      user_id TEXT, library TEXT, seq INTEGER, branch TEXT, parent TEXT, id TEXT, bytes BLOB,
      PRIMARY KEY (user_id, library, seq), UNIQUE (user_id, library, id))`);
    const id = digest(packet(1));
    db.run("INSERT INTO encrypted_revisions VALUES ('u', ?, 1, ?, 'new', ?, ?)", [library, main, id, packet(1)]);
    const log = EncryptedRevisions.open(db);
    expect(() => new SyncWindow(db, log, undefined, { WEFT_FREE_SYNC_WINDOW_ACCOUNTS: "u" }, true))
      .toThrow("Free sync requires BLOB revision IDs");
    const next = { library, branch: main, parent: id, id: digest(packet(2)), bytes: packet(2) };
    expect(log.append("u", next, () => null)).toEqual({ id: next.id, head: next.id });
    expect(log.since("u", library, [id])).toEqual([{ id: next.id, branch: main, parent: id }]);
    expect([...log.export("u")].map(row => row.id)).toEqual([id, next.id]);
    expect(log.syncedSizes("u", [library])).toEqual([2 * (packet(1).length + REVISION_OVERHEAD)]);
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
  let store = new CloudStore(file);
  try {
    const bytes = packet(1);
    const save = { library, branch: library, parent: "new", id: digest(bytes), bytes };
    store.encrypted.append("u", save, () => null);
    const token = store.mintDeviceToken("u", "tablet");
    store.close();
    store = new CloudStore(file);
    const db = store["db"];
    expect(db.query("SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('pages','documents','page_ops','files','page_snapshots','document_retention')").all()).toEqual([]);
    expect(store.usageTotal("u")).toBe(bytes.length + REVISION_OVERHEAD);
    expect(store.userForDeviceToken(token)).toBe("u");
    db.run("CREATE TABLE extra(user_id)");
    expect(() => store.stageAccountPurge("u")).toThrow("review account purge");
    expect(store.encrypted.read("u", library, save.id)?.bytes).toEqual(bytes);
    db.run("DROP TABLE extra");
    store.stageAccountPurge("u");
    expect(store.usageTotal("u")).toBe(0);
    expect(store.userForDeviceToken(token)).toBeNull();
    expect(() => store.encrypted.append("u", save, () => null)).toThrow("fenced");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("compacted backups preserve forks, check the last packet and replay deletions", () => {
  const dir = mkdtempSync(join(tmpdir(), "weft-history-"));
  const store = new CloudStore(join(dir, "live.db"));
  try {
    const ledger = join(dir, "ledger"), deployment = crypto.randomUUID();
    provisionLedger(ledger, deployment);
    store["db"].run("INSERT INTO config VALUES (?,?)", [RESTORE_LEDGER_KEY, deployment]);
    const log = store.encrypted;
    const a = digest(packet(1)), b = digest(packet(2)), c = digest(packet(3));
    for (const user of ["owner", "retired"]) {
      for (const [n, parent, branch] of [[1, "new", library], [2, a, library], [3, a, draft]] as const) {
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
      expect([...restored.encrypted.export("owner")].map(row => row.id)).toEqual([a, b, c]);
      expect([...restored.encrypted.export("retired")]).toEqual([]);
    } finally { restored.close(); }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("one encrypted history survives forks, offline catch-up, retries, export and account deletion", async () => {
  const dir = mkdtempSync(join(tmpdir(), "weft-revisions-"));
  const db = join(dir, "relay.sqlite");
  const start = () => startCloud({ port: 0, db, testLocal: true });
  let server = start();
  const keys = new Map(["owner", "group", "other"].map(user => [user, server.store.mintApiKey(user, "writer").key]));
  const request = (path = "", user = "owner", body?: Buffer, parent?: string) =>
    server.fetch(new Request("http://localhost/api/encrypted/" + library + path, {
      method: body ? "PUT" : "GET",
      headers: { authorization: "Bearer " + keys.get(user), ...(parent && { "x-base-revision": parent }) },
      ...(body && { body: new Uint8Array(body) }),
    }));
  const pull = (have: string[], query = "", user = "owner") =>
    server.fetch(new Request("http://localhost/api/encrypted/" + library + query, {
      method: "POST", headers: { authorization: "Bearer " + keys.get(user) }, body: JSON.stringify(have),
    }));
  const put = (n: number, parent: string, branch = library) =>
    request("/" + digest(packet(n)) + "?branch=" + branch, "owner", packet(n), parent);
  const [a, b, c, d] = [1, 2, 3, 4].map(i => digest(packet(i))) as [string, string, string, string];
  try {
    const token = server.store.mintDeviceToken("owner", "tablet");
    const tablet = (path: string, credential = token) => server.fetch(new Request("http://localhost" + path, {
      headers: { "x-device-token": credential },
    }));
    const feed = "/api/encrypted/" + library;
    const script = server.store.mintApiKey("owner", "script");
    const api = (path: string, credential = script.key) => server.fetch(new Request("http://localhost" + path, {
      headers: { "x-api-key": credential },
    }));
    const legacy = "chd_" + "0".repeat(32);
    expect((await api(feed, "chk_" + "0".repeat(64))).status).toBe(401);
    expect((await tablet(feed, legacy)).status).toBe(401);
    for (const path of ["/api/documents", "/ws"]) {
      expect((await api(path)).status).toBe(404);
      expect((await tablet(path)).status).toBe(404);
    }
    expect((await tablet("/api/keys")).status).toBe(401);
    expect((await tablet(feed)).status).toBe(200);
    expect((await put(1, "new", draft)).status).toBe(409);
    expect((await put(1, b)).status).toBe(409);
    for (const invalid of [Buffer.of(1), Buffer.alloc(65, 2)]) {
      expect((await request("/" + digest(invalid) + "?branch=" + library, "owner", invalid, "new")).status).toBe(400);
    }
    expect((await request("/" + b + "?branch=" + library, "owner", packet(1), "new")).status).toBe(400);
    const commit = (rows: unknown[]) => server.fetch(new Request("http://localhost/api/encrypted/commit", {
      method: "POST", headers: { authorization: "Bearer " + keys.get("group") }, body: JSON.stringify(rows),
    }));
    const row = (scope: string, n: number, parent: string) =>
      [scope, scope, parent, digest(packet(n)), packet(n).toString("base64")];
    const group = [[library, library, "new", a, ""], row(draft, 2, "new"), row(library, 3, a)];
    const stage = (user: string) => request("/" + a + "?stage=1", user, packet(1), "new");
    expect((await stage("other")).status).toBe(200);
    expect((await commit(group)).status).toBe(409);
    expect((await stage("group")).status).toBe(200);
    expect((await request("/" + a, "group")).status).toBe(404);
    const usage = () => server.store.usageTotal("group");
    const conflict = await commit([...group, row(library, 4, a)]);
    expect(conflict.status).toBe(409);
    expect(conflict.headers.get("access-control-allow-origin")).toBe("*");
    expect(conflict.headers.get("cache-control")).toBe("private, no-store");
    expect((await commit([...group, [draft, draft, b, d, packet(1).toString("base64")]])).status).toBe(400);
    expect(usage()).toBe(0);
    const headroom = server.store.hasDatabaseHeadroom;
    server.store.hasDatabaseHeadroom = (bytes = 0) => bytes < 1000;
    try {
      expect((await commit(group)).status).toBe(507);
      expect(usage()).toBe(0);
    } finally { server.store.hasDatabaseHeadroom = headroom; }
    server.store.setUserQuota("group", 1000);
    expect((await commit(group)).status).toBe(507);
    expect(usage()).toBe(0);
    expect([...server.store.encrypted.export("group")]).toEqual([]);
    server.store.setUserQuota("group", null);
    expect(await (await commit(group)).json()).toEqual([a, b, c]);
    const charged = usage();
    const sizes = [main, library, draft];
    expect(await (await pull(sizes, "?sizes=1", "group")).json()).toEqual([null, 2 * charged / 3, charged / 3]);
    expect(await (await pull(sizes, "?sizes=1", "other")).json()).toEqual([null, null, null]);
    expect((await pull([draft, draft], "?sizes=1", "group")).status).toBe(400);
    server.store.setUserQuota("group", charged);
    // A retry may repeat the staging request after a committed response was lost.
    expect((await stage("group")).status).toBe(200);
    expect((await commit([[library, draft, "new", a, ""]])).status).toBe(409);
    expect((await commit([[library, library, b, a, ""]])).status).toBe(409);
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
    expect(await (await probe([[library, []]], server.store.mintDeviceToken("other", "tablet"))).json()).toEqual([]);
    expect((await probe([current], legacy)).status).toBe(401);
    for (const invalid of [[], [current, current], [[library, [123]]], [[library, {}]], Array(513).fill(current)]) {
      expect((await probe(invalid)).status).toBe(400);
    }
    expect(await (await pull([a])).json()).toEqual([
      { id: b, parent: a, branch: library }, { id: c, parent: a, branch: draft },
    ]);
    expect(await (await pull([a], "?inline=2")).json()).toEqual([
      { id: b, parent: a, branch: library }, { id: c, parent: a, branch: draft, packet: packet(3).toString("base64") },
    ]);
    expect(await (await pull([a, c])).json()).toEqual([{ id: b, parent: a, branch: library }]);
    expect(await (await pull([b])).json()).toEqual([{ id: c, parent: a, branch: draft }]);
    expect((await pull([a, b])).status).toBe(409);
    expect((await pull([d])).status).toBe(409);
    expect((await pull([c], "", "other")).status).toBe(409);
    expect((await pull(["bad"])).status).toBe(400);
    expect((await request("?after=" + c)).status).toBe(409);
    expect((await request("/" + a, "other")).status).toBe(404);
    expect(await (await request("", "other")).json()).toEqual([]);
    const used = server.store.usageTotal("owner");
    expect(used).toBeGreaterThan(packet(1).length * 3);
    server.store.setUserQuota("owner", used);
    server.stop();
    server.store.close();
    server = start();
    expect((await tablet(feed)).status).toBe(200);
    expect((await api(feed)).status).toBe(200);
    expect(server.store.revokeApiKey("owner", script.id)).toBe(true);
    expect((await api(feed)).status).toBe(401);
    const device = server.store.listDeviceTokens("owner").find(d => d.preview.startsWith("che_"))!;
    expect(device.preview).toBe(token.slice(0, 12) + "…" + token.slice(-4));
    expect(server.store.revokeDeviceToken("owner", device.id)).toBe(true);
    expect((await probe([current])).status).toBe(401);
    expect((await tablet(feed)).status).toBe(401);
    expect((await put(4, b)).status).toBe(507);
    expect(await (await put(1, "new")).json()).toEqual({ id: a, head: b });
    expect(await (await pull([c, b])).json()).toEqual([]);
    expect(Buffer.from(await (await request("/" + a)).arrayBuffer())).toEqual(packet(1));
    expect(server.store.usageTotal("owner")).toBe(used);
    server.store.setUserQuota("owner", null);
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
    const packed = await pull([b, c], "?inline=2&batch=1&packed=1");
    expect(packed.headers.get("content-type")).toBe("application/octet-stream");
    const body = Buffer.from(await packed.arrayBuffer());
    const end = body.indexOf(10);
    expect(body[0]).toBe(0);
    const routes = JSON.parse(body.subarray(1, end).toString());
    expect(routes.map((r: { packet?: number }) => r.packet)).toEqual([undefined, full.length, large.length]);
    expect(body.subarray(end + 1)).toEqual(Buffer.concat([full, large]));
    expect(await (await pull([routes[0].id, digest(large)], "?inline=1&packed=1")).json()).toEqual([]);
    const total = server.store.usageTotal("owner");
    server.stop();
    server.store.close();
    server = start();
    expect((await request()).status).toBe(200);
    expect(server.store.usageTotal("owner")).toBe(total);
    const archive = Buffer.from(await new Response(streamNotebookExport(server.store, "owner", () => {})).arrayBuffer());
    expect(archive.includes(packet(3))).toBe(true);
    expect(archive.includes(Buffer.from(c))).toBe(true);
    server.store.stageAccountPurge("owner");
    expect(server.store.encrypted.since("owner", library, [])).toEqual([]);
    expect((await put(4, "new")).status).toBe(401);
  } finally {
    server.stop();
    server.store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("one long writer chain commits together without relaxing limits for mixed batches", () => {
  const store = new CloudStore();
  try {
    const log = store.encrypted, accept = () => null;
    let parent = "new";
    const rows = Array.from({ length: 129 }, (_, i) => {
      const bytes = packet(i), id = digest(bytes);
      expect(log.stage("u", library, id, bytes, accept)).toEqual({ id });
      const row = [library, library, parent, id, ""];
      parent = id;
      return row;
    });
    const mixed = rows.slice(0, 13);
    mixed[12] = [library, main, ...mixed[12]!.slice(2)];
    expect(log.commit("u", mixed, accept)).toMatchObject({ status: 400 });
    const refuse = () => new Response(null, { status: 507 });
    expect(() => log.commit("u", rows, refuse)).toThrow();
    expect(log.sequence("u", library)).toBe(0);
    const ids = rows.map(row => row[3]);
    expect(log.commit("u", rows, accept)).toEqual(ids);
    expect(log.commit("u", rows, refuse)).toEqual(ids);
    expect(log.sequence("u", library)).toBe(rows.length);
  } finally {
    store.close();
  }
});

test("a key change includes dormant branches and switches every notebook together", () => {
  const store = new CloudStore();
  const db = store["db"];
  try {
    const log = store.encrypted;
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
    const stale = { root: library, anchor: root, before: null,
      envelope: JSON.stringify(["x".repeat(160), { recovery: "a".repeat(80) }]) };
    expect(() => log.enroll("u", stale)).toThrow();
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

test("a library and its encrypted sign-in methods commit, restore and disappear together", () => {
  const store = new CloudStore();
  const log = store.encrypted;
  const root = digest(packet(1));
  const row = [library, library, "new", root, packet(1).toString("base64")];
  const box = (c: string) => JSON.stringify([c.repeat(160), { recovery: "a".repeat(80) }]);
  const first = { root: library, anchor: root, before: null, envelope: box("x") };
  const commit = (access: typeof first, full = false) => log.commit("u", [row],
    () => full ? new Response(null, { status: 507 }) : null, false, undefined, access);
  try {
    for (const slots of [{ password: "a".repeat(80) }, { recovery: "a".repeat(80), salt: "b".repeat(22) + "==" }])
      expect(() => commit({ ...first, envelope: JSON.stringify(["x".repeat(160), slots]) })).toThrow();
    expect(() => commit(first, true)).toThrow();
    expect(log.access("u")).toEqual({ existing: false });
    expect(commit(first)).toEqual([root]);
    expect(commit(first)).toEqual([root]);
    const before = log.access("u").tag;
    const checksum = log.digest().checksum;
    expect(() => commit({ ...first, envelope: box("y") })).toThrow();
    log.enroll("u", { ...first, before, envelope: box("z") });
    expect(log.digest().checksum).not.toBe(checksum);
    expect(() => log.enroll("u", { ...first, before })).toThrow();
    expect(log.access("u").envelope).toBe(box("z"));
    expect(log.access("other").existing).toBe(false);
    store.stageAccountPurge("u");
    expect(log.access("u").existing).toBe(false);
    expect(() => commit(first)).toThrow();
  } finally { store.close(); }
});

test("child writes require the supplied directory to stay current through staging and commit", async () => {
  const server = startCloud({ port: 0, testLocal: true });
  try {
    const log = server.store.encrypted, token = server.store.mintDeviceToken("u", "tablet");
    const send = (path: string, body: Uint8Array | string, directory: string) =>
      server.fetch(new Request("http://localhost/api/encrypted/" + path, {
        method: path === "commit" ? "POST" : "PUT", body,
        headers: { "x-device-token": token, "x-base-revision": "new", "x-weft-directory": directory },
      }));
    const a = digest(packet(1)), b = digest(packet(2)), id = digest(packet(3));
    const old = library + "/" + a, fresh = library + "/" + b;
    const put = (directory: string, stage = false) =>
      send(main + "/" + id + (stage ? "?stage" : "?branch=" + main), packet(3), directory);
    const commit = (directory: string) => send("commit", JSON.stringify([[main, main, "new", id, ""]]), directory);
    log.append("u", { library, branch: library, parent: "new", id: a, bytes: packet(1) }, () => null);
    for (const guard of ["", library, old + "/extra", draft + "/" + a, fresh]) expect((await put(guard)).status).toBe(409);
    expect((await put(old, true)).status).toBe(200);
    log.append("u", { library, branch: library, parent: a, id: b, bytes: packet(2) }, () => null);
    expect((await put(old, true)).status).toBe(409);
    expect((await put(old)).status).toBe(409);
    expect((await commit(old)).status).toBe(409);
    expect(log.sequence("u", main)).toBe(0);
    expect((await commit(fresh)).status).toBe(200);
    expect((await put(fresh)).status).toBe(200);
    log.append("u", { library, branch: draft, parent: b, id, bytes: packet(3) }, () => null);
    expect((await commit(fresh)).status).toBe(409);
    expect(log.sequence("u", main)).toBe(1);
  } finally { server.stop(); server.store.close(); }
});

test("encrypted covers follow the live key, never a branch, renewal or usage charge", async () => {
  const server = startCloud({ port: 0, testLocal: true });
  const { store } = server, log = store.encrypted;
  try {
    const tablet = { "x-device-token": store.mintDeviceToken("u", "tablet") };
    const client = { "x-api-key": store.mintApiKey("u", "client").key };
    const a = digest(packet(1)), b = digest(packet(2)), directory = library + "/" + a;
    const url = "http://localhost/api/encrypted/" + main + "/cover";
    const put = (body = packet(3), tip = b, root = directory, auth: Record<string, string> = tablet) =>
      server.fetch(new Request(url, { method: "PUT", body,
        headers: { ...auth, "x-base-revision": tip, "x-weft-directory": root } }));
    const get = (headers: Record<string, string> = client) => server.fetch(new Request(url, { headers }));
    const append = (scope: string, n: number, parent = "new") =>
      log.append("u", { library: scope, branch: scope, id: digest(packet(n)), bytes: packet(n), parent }, () => null);
    append(library, 1);
    append(main, 2);
    const used = store.usageTotal("u");
    expect((await put(packet(3), b, directory, client)).status).toBe(403);
    expect((await put(packet(3), a)).status).toBe(409);
    expect((await put(packet(3), b, library + "/" + b)).status).toBe(409);
    const missing = async () => (await server.fetch(new Request("http://localhost/api/encrypted/" + library + "?missing-covers", {
      method: "POST", headers: tablet, body: JSON.stringify([main]),
    }))).json();
    const repair = { ...tablet, "if-none-match": "*" };
    expect(await missing()).toEqual([main]);
    expect((await put(packet(3), b, directory, repair)).status).toBe(204);
    expect(await missing()).toEqual([]);
    expect((await put(packet(4), b, directory, repair)).status).toBe(412);
    const cover = await get();
    expect(new Uint8Array(await cover.arrayBuffer())).toEqual(packet(3));
    const etag = '"' + digest(packet(3)) + '"';
    expect(cover.headers.get("etag")).toBe(etag);
    store["db"].run("UPDATE encrypted_covers SET bytes=zeroblob(length(bytes))");
    expect((await put(packet(3), b, directory, repair)).status).toBe(204);
    expect((await put(packet(3), b, directory, repair)).status).toBe(412);
    store["db"].run("UPDATE encrypted_covers SET bytes=zeroblob(length(bytes))");
    expect((await get()).status).toBe(404);
    expect(await missing()).toEqual([main]);
    expect((await put(packet(3), b, directory, repair)).status).toBe(204);
    store["db"].run("UPDATE encrypted_covers SET bytes=zeroblob(length(bytes))");
    expect((await put()).status).toBe(204);
    expect(new Uint8Array(await (await get()).arrayBuffer())).toEqual(packet(3));
    const cached = { ...client, "if-none-match": etag };
    expect((await get(cached)).status).toBe(204);
    expect((await get({ "x-api-key": store.mintApiKey("other", "reader").key })).status).toBe(404);
    expect(store.usageTotal("u")).toBe(used);
    store.setUserQuota("u", used);
    expect((await put()).status).toBe(204);
    expect((await put(packet(4))).status).toBe(507);
    store["db"].run("UPDATE encrypted_covers SET bytes=zeroblob(length(bytes))");
    expect((await put(packet(3), b, directory, repair)).status).toBe(507);
    store.setUserQuota("u", used + 10000);
    expect((await put(packet(3), b, directory, repair)).status).toBe(204);
    append(main, 5, b);
    const c = digest(packet(5));
    expect((await put()).status).toBe(409);
    expect((await get(cached)).status).toBe(204);
    expect((await put(packet(4), c)).status).toBe(204);
    expect((await get(cached)).status).toBe(200);
    const db = store["db"];
    db.run(`INSERT INTO sync_window (user_id,library,root,anchor,used,opened,state,device)
      VALUES ('u',?,?,?,1,1,'returning',?)`, [Buffer.from(main, "hex"), library, b, store.deviceId(tablet["x-device-token"])!]);
    expect((await get(tablet)).status).toBe(423);
    expect(log.syncedSizes("u", [main])).toEqual([null]);
    expect((await put(packet(4), c)).status).toBe(423);
    expect((await put(packet(4), c, directory, repair)).status).toBe(423);
    db.run("UPDATE sync_window SET state='online'");
    const marker = Buffer.alloc(64, 2), next = digest(marker);
    const rotate = () => log.commit("u", [[main, main, c, next, marker.toString("base64"), [c]]], () => null, true);
    rotate();
    expect((await get()).status).toBe(404);
    expect((await put(packet(4), next)).status).toBe(409);
    const refreshed = Buffer.from(marker);
    refreshed[50] = 3;
    expect((await put(refreshed, next)).status).toBe(204);
    rotate();
    expect((await get()).status).toBe(200);
    store.stageAccountPurge("u");
    expect(db.query("SELECT 1 FROM encrypted_covers").get()).toBeNull();
  } finally { server.stop(); server.store.close(); }
});

test("packed catch-up stays within the receipt budget across pages and omits confirmed payloads", () => {
  const store = new CloudStore();
  try {
    const log = store.encrypted, ids: string[] = [];
    for (let i = 0; i < 137; i++) {
      const bytes = Buffer.alloc(i < 128 ? 4096 : 65536, i);
      bytes[0] = 1;
      const id = digest(bytes);
      log.append("u", { library, branch: library, parent: ids.at(-1) ?? "new", id, bytes }, () => null);
      ids.push(id);
    }
    const read = (known: string[], count: number, size: number) => {
      const batch = log.since("u", library, known, 1, "packed");
      if (!Buffer.isBuffer(batch)) throw Error("Expected packed receipts");
      const end = batch.indexOf(10);
      expect(JSON.parse(batch.subarray(1, end).toString())).toHaveLength(count);
      expect(batch.byteLength - end - 1).toBe(size);
      expect(batch.byteLength).toBeLessThan(768 << 10);
      return batch;
    };
    read([], 128, 512 << 10);
    // Nine 64 KiB packets cannot fit. All their headers must still arrive.
    const detached = log.since("u", library, [ids[127]!], 1, "packed");
    expect(Array.isArray(detached) && detached.map(row => row.id)).toEqual(ids.slice(128));
    expect(log.since("u", library, [ids[128]!], 1, "batch")).toEqual(
      ids.slice(129).map((id, i) => ({ id, branch: library, parent: ids[128 + i]! })));
    const tail = read([ids[128]!], 8, 512 << 10);
    expect(tail.subarray(-65536).equals(log.read("u", library, ids[136]!)!.bytes)).toBe(true);
    expect(log.since("u", library, [ids[136]!], 1, "packed")).toEqual([]);
  } finally { store.close(); }
});

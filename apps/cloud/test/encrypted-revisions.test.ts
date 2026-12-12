import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { streamNotebookExport } from "../src/account-export";
import { startCloud } from "../src/server";

const library = "01".repeat(16), main = "02".repeat(16), draft = "03".repeat(16);
const digest = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
// The relay checks framing and ciphertext integrity. Only clients can validate the tag.
const packet = (n: number) => Buffer.concat([Buffer.of(1), Buffer.alloc(64, n)]);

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
  const put = (n: number, parent: string, branch = main) =>
    request("/" + digest(packet(n)) + "?branch=" + branch, "owner", packet(n), parent);
  const [a, b, c, d] = [1, 2, 3, 4].map(i => digest(packet(i))) as [string, string, string, string];
  try {
    const key = server.store.mintApiKey("owner", "existing script").key;
    expect((await request()).status).toBe(404);
    server.stop();
    server = startCloud({ port: 0, db, encryptedSync: true });
    expect(server.store.userForApiKey(key)).toBe("owner");
    expect((await put(1, b)).status).toBe(409);
    for (const invalid of [Buffer.of(1), Buffer.alloc(65, 2)]) {
      expect((await request("/" + digest(invalid) + "?branch=" + main, "owner", invalid, "new")).status).toBe(400);
    }
    expect((await request("/" + b + "?branch=" + main, "owner", packet(1), "new")).status).toBe(400);
    expect((await put(1, "new")).status).toBe(200);
    expect((await put(2, a)).status).toBe(200);
    expect((await put(3, a)).status).toBe(409);
    expect((await put(3, "new", draft)).status).toBe(409);
    expect((await put(3, a, draft)).status).toBe(200);
    expect((await put(2, a, draft)).status).toBe(409);
    expect((await put(2, b)).status).toBe(409);
    expect(await (await request("?after=" + a)).json()).toEqual([
      { id: b, parent: a, branch: main }, { id: c, parent: a, branch: draft },
    ]);
    expect(await (await request("?after=" + a + "&inline=2")).json()).toEqual([
      { id: b, parent: a, branch: main }, { id: c, parent: a, branch: draft, packet: packet(3).toString("base64") },
    ]);
    expect((await request("?after=" + d)).status).toBe(409);
    expect((await request("/" + a, "other")).status).toBe(404);
    expect(await (await request("", "other")).json()).toEqual([]);
    const used = server.store.usageBytes("owner", "created");
    expect(used).toBeGreaterThan(packet(1).length * 3);
    server.store.setUserQuota("owner", "created", used);
    server.stop();
    server = startCloud({ port: 0, db, encryptedSync: true });
    expect((await put(4, b)).status).toBe(507);
    expect(await (await put(1, "new")).json()).toEqual({ id: a, head: b });
    expect(await (await request("?after=" + c)).json()).toEqual([]);
    expect(Buffer.from(await (await request("/" + a)).arrayBuffer())).toEqual(packet(1));
    expect(server.store.usageBytes("owner", "created")).toBe(used);
    server.store.setUserQuota("owner", "created", null);
    const competing = await Promise.all([put(4, b), put(5, b)]);
    expect(competing.map(r => r.status).sort()).toEqual([200, 409]);
    const total = server.store.usageBytes("owner", "created");
    server.stop();
    server = startCloud({ port: 0, db, encryptedSync: false });
    expect((await request()).status).toBe(404);
    expect(server.store.usageBytes("owner", "created")).toBe(total);
    const archive = Buffer.from(await new Response(streamNotebookExport(server.store, "owner", () => {})).arrayBuffer());
    expect(archive.includes(packet(3))).toBe(true);
    expect(archive.includes(Buffer.from(c))).toBe(true);
    server.store.stageAccountPurge("owner");
    expect(server.store.encrypted!.since("owner", library, null)).toEqual([]);
    expect((await put(4, "new")).status).toBe(410);
  } finally {
    server.stop();
    if (old === undefined) delete process.env.CLOUD_DEV_USER;
    else process.env.CLOUD_DEV_USER = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

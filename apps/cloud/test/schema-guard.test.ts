import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CloudStore } from "../src/store";
import { startCloud } from "../src/server";
import { LegacySnapshot } from "../src/legacy-snapshot";
import { testDatabase } from "./postgres";

test.each(["closed", "open WAL", "dual preview"])("v1 storage remains byte-identical on refusal (%s)", async mode => {
  const dir = mkdtempSync(join(tmpdir(), "weft-unmarked-"));
  const file = join(dir, "old library#1.db");
  const original = new Database(file);
  try {
    original.exec(`
      CREATE TABLE device_tokens (inventory_revision TEXT);
      CREATE TABLE pages (bytes BLOB);
      INSERT INTO pages VALUES (randomblob(128));
      CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT);
    `);
    if (mode === "dual preview") original.run("CREATE TABLE encrypted_revisions (library BLOB)");
    if (mode === "open WAL") {
      original.run("PRAGMA journal_mode = WAL");
      original.run("INSERT INTO pages VALUES (randomblob(12345))");
    } else original.close();
    const contents = () => readdirSync(dir).sort().map(name => [name, readFileSync(join(dir, name))]);
    const before = contents();
    expect(() => LegacySnapshot.open(file)).toThrow();
    await expect(startCloud({ port: 0, db: file, testLocal: true })).rejects.toThrow("PostgreSQL");
    expect(contents()).toEqual(before);
    mkdirSync(file + "-files");
    const blob = join(file + "-files", "source");
    writeFileSync(blob, "v1");
    expect(() => LegacySnapshot.open(file)).toThrow(mode === "open WAL" ? "journal" : "external files");
    expect(readFileSync(blob, "utf8")).toBe("v1");
  } finally {
    original.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a lost ledger or unreviewed schema cannot be initialized or purged as a fresh deployment", async () => {
  await using db = await testDatabase();
  await expect(CloudStore.open(db.url,false)).rejects.toThrow("Relay schema changed");
  const store = await CloudStore.open(db.url);
  try {
    await store.mintDeviceToken("owner","device");
    await db.sql`CREATE TABLE unknown_owner_data(user_id text)`;
    await expect(store.stageAccountPurge("owner")).rejects.toThrow("Relay schema changed");
    expect((await store.list("owner","device")).length).toBe(1);
    await expect(CloudStore.open(db.url)).rejects.toThrow("Relay schema changed");
    await db.sql`DROP TABLE unknown_owner_data`;
    await db.sql`DROP TABLE creem_invoice_reversals`;
    await expect(CloudStore.open(db.url)).rejects.toThrow("Relay schema changed");
  } finally { await store.close(); }
});

test("unconfigured startup cannot fall back to development impersonation", async () => {
  const previous = { ...process.env };
  try {
    delete process.env.CLERK_SECRET_KEY;
    delete process.env.WEFT_PASSWORD;
    process.env.CLOUD_DEV_USER = "1";
    await expect(startCloud({ port: 0 })).rejects.toThrow("Set WEFT_PASSWORD");
    await expect(startCloud({ testLocal: true })).rejects.toThrow("random port");
    await using db = await testDatabase();
    const relay = await startCloud({ db: db.url, testLocal: true, port: 0 });
    try {
      const r = await fetch(`http://127.0.0.1:${relay.port}/api/keys`, { headers: { authorization: "Bearer dev:owner" } });
      expect(r.status).toBe(401);
    } finally { await relay.stop(); }
  } finally {
    for (const name of ["CLERK_SECRET_KEY", "WEFT_PASSWORD", "CLOUD_DEV_USER"]) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
  }
});

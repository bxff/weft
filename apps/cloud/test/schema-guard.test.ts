import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CloudStore } from "../src/store";
import { startCloud } from "../src/server";
import { enrollDeletionWitness } from "../src/offline-restore-ledger";

test.each(["closed", "open WAL", "dual preview"])("v1 storage remains byte-identical on refusal (%s)", mode => {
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
    expect(() => new CloudStore(file)).toThrow("offline migration");
    expect(() => startCloud({ port: 0, db: file, testLocal: true })).toThrow("offline migration");
    expect(contents()).toEqual(before);
    mkdirSync(file + "-files");
    const blob = join(file + "-files", "source");
    writeFileSync(blob, "v1");
    expect(() => enrollDeletionWitness(file, {}, { binding: "test", rows: [] })).toThrow("offline migration");
    expect(readFileSync(blob, "utf8")).toBe("v1");
  } finally {
    original.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("missing database and populated page tables are never adopted as a fresh encrypted relay", () => {
  const root = mkdtempSync(join(tmpdir(), "weft-mixed-"));
  const file = join(root, "relay.db");
  try {
    mkdirSync(file + "-files");
    expect(() => new CloudStore(file)).toThrow("Missing relay database");
    rmSync(file + "-files", { recursive: true });
    const store = new CloudStore(file);
    store["db"].exec("CREATE TABLE pages (bytes); INSERT INTO pages VALUES ('unexpected')");
    expect(() => store.backup(join(root, "backup"))).toThrow("offline migration");
    store.close();
    expect(() => new CloudStore(file)).toThrow("offline migration");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("unconfigured startup cannot fall back to development impersonation", async () => {
  const previous = { ...process.env };
  try {
    delete process.env.CLERK_SECRET_KEY;
    delete process.env.WEFT_PASSWORD;
    process.env.CLOUD_DEV_USER = "1";
    expect(() => startCloud({ port: 0 })).toThrow("Set WEFT_PASSWORD");
    expect(() => startCloud({ testLocal: true })).toThrow("random port");
    const relay = startCloud({ testLocal: true, port: 0 });
    try {
      const r = await fetch(`http://127.0.0.1:${relay.port}/api/keys`, { headers: { authorization: "Bearer dev:owner" } });
      expect(r.status).toBe(401);
    } finally { relay.stop(); relay.store.close(); }
  } finally {
    for (const name of ["CLERK_SECRET_KEY", "WEFT_PASSWORD", "CLOUD_DEV_USER"]) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
  }
});

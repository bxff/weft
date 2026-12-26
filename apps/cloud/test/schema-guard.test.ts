import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CloudStore } from "../src/store";
import { initialize, verifySchema } from "../src/account-purge";
import { initializeBilling } from "../src/creem-billing";
import { initializePacks } from "../src/packs";
import { authorizeShare, initializeShares } from "../src/shares";
import { startCloud } from "../src/server";
import { checkStorage } from "../src/check-storage";
import { testDatabase } from "./postgres";

test("storage check refuses unknown or unverified volumes without changing files or initializing the relay", async () => {
  await using db = await testDatabase();
  const dir = mkdtempSync(join(tmpdir(), "weft-unmarked-"));
  const file = join(dir, "weft.db");
  const contents = () => readdirSync(dir).sort().map(name => [name, readFileSync(join(dir, name))]);
  try {
    await checkStorage(dir, db.url);
    writeFileSync(file + "-wal", "");
    await expect(checkStorage(dir, db.url)).rejects.toThrow("Previous relay data");
    const bytes = crypto.getRandomValues(new Uint8Array(128));
    writeFileSync(file, bytes);
    const before = contents();
    await expect(startCloud({ port: 0, db: file, testLocal: true })).rejects.toThrow("PostgreSQL");
    await expect(checkStorage(dir, db.url)).rejects.toThrow("Previous relay data");
    expect(contents()).toEqual(before);
    expect((await db.sql`SELECT to_regclass('public.config') IS NULL AS fresh`)[0].fresh).toBe(true);
    await (await CloudStore.open(db.url)).close();
    await expect(checkStorage(dir, db.url)).rejects.toThrow("Previous relay data");
    const receipt = JSON.stringify({ source: Bun.SHA256.hash(bytes,"hex") });
    await db.sql`INSERT INTO config VALUES ('import_receipt',${receipt})`;
    await checkStorage(dir, db.url);
    expect(contents()).toEqual(before);
    writeFileSync(file, "changed");
    await expect(checkStorage(dir, db.url)).rejects.toThrow("Previous relay data");
    writeFileSync(file, bytes);
    writeFileSync(file + "-wal", "active");
    await expect(checkStorage(dir, db.url)).rejects.toThrow("journal");
    expect(readFileSync(file + "-wal", "utf8")).toBe("active");
    writeFileSync(file + "-wal", "");
    mkdirSync(file + "-files");
    writeFileSync(join(file + "-files", "source"), "document");
    await expect(checkStorage(dir, db.url)).rejects.toThrow("external files");
    expect(await db.sql`SELECT 1 FROM config WHERE key='served'`).toHaveLength(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("retired storage options fail before the relay can initialize PostgreSQL", async () => {
  await using db = await testDatabase();
  const prior = process.env.WEFT_PREVIOUS_SQLITE_PATH;
  try {
    process.env.WEFT_PREVIOUS_SQLITE_PATH = "/unused";
    await expect(startCloud({port:0,db:db.url,testLocal:true})).rejects.toThrow("retired relay storage");
    expect((await db.sql`SELECT to_regclass('public.config') IS NULL AS fresh`)[0].fresh).toBe(true);
  } finally {
    if (prior===undefined) delete process.env.WEFT_PREVIOUS_SQLITE_PATH;
    else process.env.WEFT_PREVIOUS_SQLITE_PATH=prior;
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

test("verified older deployments keep existing live links when adding fixed previews", async () => {
  await using db = await testDatabase();
  await initialize(db.sql, async tx => {
    await initializeBilling(tx);
    await initializePacks(tx);
    await initializeShares(tx);
    await tx`ALTER TABLE pack_streams DROP COLUMN shared_snapshot`;
    await tx`ALTER TABLE encrypted_covers DROP COLUMN renderer, DROP COLUMN renderer_id`;
  });
  const token = "weft_share_" + "a".repeat(64), stream = "b".repeat(32);
  const old = Buffer.alloc(425, 2), id = Bun.SHA256.hash(old,"hex");
  await db.sql`INSERT INTO accounts (user_id) VALUES ('owner')`;
  await db.sql`INSERT INTO encrypted_covers VALUES ('owner', ${stream}, ${"1".repeat(64)}, ${id}, ${old})`;
  await db.sql`INSERT INTO pack_streams(user_id, stream, shared, share_generation, revision)
    VALUES ('owner', ${stream}, true, 1, 3)`;
  await db.sql`INSERT INTO share_grants(user_id, stream, token_hash, role)
    VALUES ('owner', ${stream}, ${Bun.SHA256.hash(token, "hex")}, 'view')`;
  await db.sql`CREATE TABLE unexpected_data(x text)`;
  await expect(CloudStore.open(db.url)).rejects.toThrow("Relay schema changed");
  await db.sql`DROP TABLE unexpected_data`;
  await verifySchema(db.sql);
  for (const fresh of [false, true]) {
    const store = await CloudStore.open(db.url, fresh);
    try {
      await verifySchema(store.sql);
      const [row] = await store.sql`SELECT shared_snapshot, revision::int FROM pack_streams WHERE stream=${stream}`;
      expect(row).toEqual({ shared_snapshot: false, revision: 3 });
      const [cover] = await store.sql`SELECT renderer,renderer_id,id,bytes FROM encrypted_covers WHERE library=${stream}`;
      expect(cover).toEqual({ renderer: 0, renderer_id: null, id, bytes: old });
      await expect(Promise.resolve(store.sql`UPDATE pack_streams SET shared_snapshot=true WHERE stream=${stream}`))
        .rejects.toThrow("pack_streams_snapshot");
      const grant = await authorizeShare(new Request("http://localhost/api/shares/access", {
        headers: { authorization: "Bearer " + token },
      }), store.sql);
      expect(grant?.allowedStream).toBe(stream);
    } finally { await store.close(); }
  }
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

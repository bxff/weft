import { expect, test } from "bun:test";
import { checkPostgres, postgres } from "../src/postgres";
import { readBytes, readJson } from "../src/request";
import { testDatabase } from "./postgres";

test("private PostgreSQL 18 fixtures isolate tables and never expose their socket to TCP", async () => {
  await using a = await testDatabase();
  await using b = await testDatabase();
  expect(a.url).not.toEqual(b.url);
  await a.sql`CREATE TABLE isolated (val TEXT)`;
  expect((await b.sql`SELECT to_regclass('isolated') AS rel, inet_server_addr() AS addr`)[0]).toEqual({ rel: null, addr: null });
  const other = postgres(a.url, 1);
  try {
    await checkPostgres(other);
    await other`INSERT INTO isolated VALUES ('same')`;
    expect((await a.sql`SELECT val FROM isolated`)[0].val).toBe("same");
  } finally { await other.close(); }
});

test("a filesystem path or an implicit deployment cannot select an unintended database", () => {
  for (const url of ["", "weft.db", ":memory:", "postgres://localhost", "postgres://user@localhost/prod?host=other"]) {
    expect(() => postgres(url)).toThrow();
  }
});

test("request bodies reject declared or streamed excess, malformed UTF-8 and invalid JSON", async () => {
  const request = (body?: BodyInit, headers?: HeadersInit) => new Request("http://localhost", { method: "POST", body, headers });
  expect(await readJson(request("[1]"), 3)).toEqual([1]);
  expect(await readBytes(request(), 0)).toHaveLength(0);
  await expect(readJson(request("null", { "content-length": "40" }), 4)).rejects.toMatchObject({ status: 413 });
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new Uint8Array(10)); controller.enqueue(new Uint8Array(1)); },
  });
  await expect(readBytes(request(body), 10)).rejects.toMatchObject({ status: 413 });
  await expect(readJson(request(new Uint8Array([34,255,34])), 3)).rejects.toMatchObject({ status: 400 });
  await expect(readJson(request("null!"), 5)).rejects.toMatchObject({ status: 400 });
});

test("the relay can initialize, publish and reopen with only database-owner privileges", async () => {
  await using db = await testDatabase({ isolatedCluster: true });
  const name = new URL(db.url).pathname.slice(1);
  const role = "app_" + crypto.randomUUID().replaceAll("-", "");
  await db.sql`CREATE ROLE ${db.sql(role)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION`;
  await db.sql`ALTER DATABASE ${db.sql(name)} OWNER TO ${db.sql(role)}`;
  const address = new URL(db.url);
  address.username = role;
  const { startCloud } = await import("../src/server");
  const { seed } = await import("./relay-fixture");
  for (const first of [true, false]) {
    const server = await startCloud({db:address.href, testLocal:true, port:0});
    try {
      expect((await server.store.sql`SELECT current_user AS role`)[0].role).toBe(role);
      if (first) await seed(server.store, "test");
      expect(await server.store.usageTotal("test")).toBeGreaterThan(0);
    } finally { await server.stop(); }
  }
});

test("concurrent relay stops both wait for database shutdown", async () => {
  await using db = await testDatabase();
  const { startCloud } = await import("../src/server");
  const relay = await startCloud({ db: db.url, port: 0, testLocal: true });
  const first = relay.stop();
  const second = relay.stop();
  expect(second).toBe(first);
  await second;
  expect((await db.sql`SELECT pg_try_advisory_xact_lock(1877,3) AS ok`)[0].ok).toBe(true);
  await expect(relay.store.totalUsageBytes()).rejects.toThrow();
});

test("fixture databases stay independent and cluster-level tests can request a separate postmaster", async () => {
  const first = await testDatabase();
  const firstUrl = new URL(first.url);
  try { await first.sql`CREATE TABLE private_fixture_state(id int)`; }
  finally { await first.close(); }
  const second = await testDatabase();
  try {
    const secondUrl = new URL(second.url);
    expect(secondUrl.pathname).not.toBe(firstUrl.pathname);
    if (process.env.WEFT_TEST_REUSE_PG === "1") {
      expect(secondUrl.searchParams.get("host")).toBe(firstUrl.searchParams.get("host"));
      expect(await second.sql`SELECT 1 FROM pg_database WHERE datname=${firstUrl.pathname.slice(1)}`).toHaveLength(0);
    }
    expect(await second.sql`SELECT 1 FROM pg_tables WHERE tablename='private_fixture_state'`).toHaveLength(0);
    await using own = await testDatabase({ isolatedCluster: true });
    expect(new URL(own.url).searchParams.get("host")).not.toBe(secondUrl.searchParams.get("host"));
    const role = "fixture_" + crypto.randomUUID().replaceAll("-", "");
    await own.sql`CREATE ROLE ${own.sql(role)}`;
    expect(await own.sql`SELECT 1 FROM pg_roles WHERE rolname=${role}`).toHaveLength(1);
    expect(await second.sql`SELECT 1 FROM pg_roles WHERE rolname=${role}`).toHaveLength(0);
  } finally { await second.close(); }
});

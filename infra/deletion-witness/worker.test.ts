import { expect, test } from "bun:test";
import { Database, type SQLQueryBindings } from "bun:sqlite";
import worker, { type Env } from "./worker";

const schema = await Bun.file(new URL("./migrations/0001_witness.sql", import.meta.url)).text();
const deployment = "test-witness";
const token = "s".repeat(64);
const provider = "a".repeat(64);
const cipher = "x".repeat(64);

function setup() {
  const db = new Database(":memory:");
  db.exec(schema);
  db.run("INSERT INTO witness_deployment(singleton,deployment) VALUES (1,?)", [deployment]);
  class Statement {
    constructor(private sql: string, private values: SQLQueryBindings[] = []) {}
    bind(...values: SQLQueryBindings[]) { return new Statement(this.sql, values); }
    query<Row>() { return { success: true, results: db.query<Row, SQLQueryBindings[]>(this.sql).all(...this.values) }; }
    async all<Row>() { return this.query<Row>(); }
  }
  const env: Env = {
    WITNESS_TOKEN: token,
    WITNESS_DEPLOYMENT: deployment,
    WITNESS_DB: {
      prepare(sql) { return new Statement(sql); },
      async batch<Row>(statements: Statement[]) {
        return db.transaction(() => statements.map(statement => statement.query<Row>())).immediate();
      },
    },
  };
  const headers = { authorization: `Bearer ${token}`, "X-WEFT-DEPLOYMENT": deployment };
  const request = (path = "/v1/intents", init: RequestInit = {}, binding = env) =>
    worker.fetch(new Request(`https://witness.invalid${path}`, { headers, ...init }), binding);
  const append = (subject: string, user_id = cipher, provider_tag = provider) => request("/v1/intents", {
    method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ subject, user_id, provider_tag }),
  });
  return { db, env, headers, request, append };
}

test("witness checks authorization and pinned database identity before exposing state", async () => {
  const { db, env, headers, request } = setup();
  try {
    expect((await request("/v1/intents", { headers: {} })).status).toBe(401);
    expect((await request("/v1/intents", { headers: { ...headers, authorization: `Bearer ${"z".repeat(64)}` } })).status).toBe(401);
    expect((await request("/v1/intents", { headers: { ...headers, "X-WEFT-DEPLOYMENT": "other" } })).status).toBe(403);
    expect((await request("/v1/intents", { headers: { ...headers, "X-WEFT-DEPLOYMENT": "other" } },
      { ...env, WITNESS_DEPLOYMENT: "other" })).status).toBe(503);
    const badPost = await request("/v1/intents", { method: "POST", headers: {
      ...headers, "X-WEFT-DEPLOYMENT": "other", "content-type": "application/json",
    }, body: JSON.stringify({ subject: provider, user_id: cipher, provider_tag: provider }) }, { ...env, WITNESS_DEPLOYMENT: "other" });
    expect(badPost.status).toBe(503);
    expect(db.query("SELECT 1 FROM intents").get()).toBeNull();
    expect((await request("/v1/intents", {}, { ...env, WITNESS_TOKEN: "" })).status).toBe(503);
    expect((await request("/v1/intents", { method: "DELETE" })).status).toBe(405);
    expect((await request("/v1/intents/extra")).status).toBe(404);
    const response = await request();
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ deployment, high_water: 0, items: [], next: null });
  } finally { db.close(); }
});

test("witness appends concurrently without gaps and keeps the original encrypted request on retry", async () => {
  const { db, append, request } = setup();
  try {
    const first = await append(provider);
    expect(await first.json()).toEqual({ deployment, seq: 1, subject: provider, user_id: cipher, provider_tag: provider });
    const retry = await append(provider, "y".repeat(64));
    expect(await retry.json()).toEqual({ deployment, seq: 1, subject: provider, user_id: cipher, provider_tag: provider });
    expect((await append(provider, cipher, "b".repeat(64))).status).toBe(409);
    const newSubjects = ["c".repeat(64), "d".repeat(64), "e".repeat(64)];
    const results = await Promise.all(newSubjects.map(subject => append(subject)));
    const rows = await Promise.all(results.map(async response => (await response.json()) as { seq: number }));
    expect(rows.map(row => row.seq).sort()).toEqual([2, 3, 4]);
    expect(await (await request("/v1/intents?after=4")).json()).toEqual({ deployment, high_water: 4, items: [], next: null });
    expect(() => db.run("DELETE FROM intents WHERE seq=1")).toThrow("append-only");
    expect(() => db.run("UPDATE intents SET user_id=? WHERE seq=1", [cipher])).toThrow("append-only");
    expect(() => db.run("UPDATE witness_deployment SET deployment='other' WHERE singleton=1")).toThrow("immutable");
  } finally { db.close(); }
});

test("primary pagination pins a high-water prefix and rejects rollback or malformed cursors", async () => {
  const { db, append, request } = setup();
  try {
    const insert = db.query("INSERT INTO intents (subject,user_id,provider_tag) VALUES (?,?,?)");
    for (let i = 0; i < 101; i++) insert.run(i.toString(16).padStart(64, "0"), cipher, provider);
    const a = await (await request()).json() as { items: { seq: number }[]; high_water: number; next: number };
    expect(a.high_water).toBe(101);
    expect(a.items.map(row => row.seq)).toEqual(Array.from({ length: 100 }, (_, i) => i + 1));
    expect(a.next).toBe(100);
    expect((await append("f".repeat(64))).status).toBe(200);
    const b = await (await request(`/v1/intents?after=${a.next}&through=${a.high_water}`)).json() as {
      items: { seq: number }[]; high_water: number; next: number | null;
    };
    expect(b.high_water).toBe(101);
    expect(b.items.map(row => row.seq)).toEqual([101]);
    expect(b.next).toBeNull();
    expect((await request("/v1/intents?after=101&through=100")).status).toBe(400);
    expect((await request("/v1/intents?after=0&through=103")).status).toBe(409);
    expect((await request("/v1/intents?after=9007199254740992")).status).toBe(400);
    expect((await request("/v1/intents?after=1&after=0")).status).toBe(400);
    expect((await request("/v1/intents?after=002")).status).toBe(400);
  } finally { db.close(); }
});

test("the witness rejects malformed envelopes and oversized bodies and fails closed when D1 is unavailable", async () => {
  const { db, env, request, headers, append } = setup();
  try {
    expect((await append(provider, "user_plaintext-id")).status).toBe(400);
    expect((await append(provider, "z".repeat(2000))).status).toBe(400);
    expect((await request("/v1/intents", { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: "{broken" })).status).toBe(400);
    expect((await request("/v1/intents", { method: "POST", headers, body: "{}" })).status).toBe(400);
    expect(db.query("SELECT 1 FROM intents").get()).toBeNull();
    expect((await request("/v1/intents", {}, { ...env, WITNESS_DB: { ...env.WITNESS_DB, prepare() { throw Error("D1 quota"); } } })).status).toBe(503);
  } finally { db.close(); }
});

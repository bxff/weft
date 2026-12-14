import { afterAll, beforeAll, expect, test } from "bun:test";
import { startCloud, type CloudServer } from "../src/server";
import { feed, revision } from "./revision-fixture";

let relay: CloudServer;
let base: string;
const previous = { ...process.env };
beforeAll(() => {
  process.env.WEFT_RATE_RPS = "2";
  process.env.WEFT_RATE_BURST = "3";
  relay = startCloud({ port: 0, testLocal: true });
  base = `http://127.0.0.1:${relay.port}`;
});
afterAll(() => {
  relay.stop();
  relay.store.close();
  for (const name of ["WEFT_RATE_RPS", "WEFT_RATE_BURST"]) {
    if (previous[name] === undefined) delete process.env[name];
    else process.env[name] = previous[name];
  }
});

test("the rate bucket is shared by all of an account's encrypted credentials", async () => {
  const api = relay.store.mintApiKey("owner", "script").key;
  const tablet = relay.store.mintDeviceToken("owner", "device");
  const peer = relay.store.mintDeviceToken("peer", "device");
  const read = (token: string) => fetch(base + feed, { headers: { "x-device-token": token } });
  for (let i = 0; i < 3; i++) {
    expect((await fetch(base + feed, { headers: { authorization: "Bearer " + api } })).status).toBe(200);
  }
  const limited = await read(tablet);
  expect(limited.status).toBe(429);
  expect(Number(limited.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
  expect((await limited.json()).retryAfterMs).toBeGreaterThan(0);
  expect((await read(peer)).status).toBe(200);
  for (let i = 0; i < 10; i++) expect((await fetch(base + "/api/health")).status).toBe(200);
  await Bun.sleep(700);
  expect((await read(tablet)).status).toBe(200);
});

test("malformed and oversized encrypted batches never become visible", async () => {
  const headers = { "x-api-key": relay.store.mintApiKey("batch", "writer").key };
  const send = (body: string) => fetch(base + "/api/encrypted/commit", { method: "POST", headers, body });
  const { library, branch, parent, id, bytes } = revision(1);
  const row = [library, branch, parent, id, bytes.toString("base64")];
  expect((await send(JSON.stringify(Array(129).fill(row)))).status).toBe(400);
  expect((await send("null!")).status).toBe(400);
  expect((await send(" ".repeat(1024 * 1024 + 1))).status).toBe(413);
  expect(relay.store.usageTotal("batch")).toBe(0);
});

test("login attempts are capped per IP", async () => {
  process.env.WEFT_PASSWORD = "synthetic";
  const s = startCloud({ port: 0, testLocal: true });
  try {
    for (let i = 0; i < 11; i++) {
      const r = await fetch(`http://127.0.0.1:${s.port}/api/login`, {
        method: "POST", body: JSON.stringify({ password: "wrong" }),
      });
      expect(r.status).toBe(i < 10 ? 401 : 429);
    }
  } finally {
    s.stop();
    s.store.close();
    if (previous.WEFT_PASSWORD === undefined) delete process.env.WEFT_PASSWORD;
    else process.env.WEFT_PASSWORD = previous.WEFT_PASSWORD;
  }
});

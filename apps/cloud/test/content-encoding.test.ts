import { testDatabase } from "./postgres";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { startCloud, type CloudServer } from "../src/server";

let dir: string;
let cloud: CloudServer;
const sdk = "export const editor = 'native';\n".repeat(500);
let database: Awaited<ReturnType<typeof testDatabase>>;
beforeAll(async () => {
  database = await testDatabase();
  dir = mkdtempSync(join(tmpdir(), "weft-precompressed-"));
  writeFileSync(join(dir, "sdk.js"), sdk);
  writeFileSync(join(dir, "sdk.js.gz"), gzipSync(sdk));
  writeFileSync(join(dir, "sdk.js.br"), brotliCompressSync(Buffer.from(sdk)));
  writeFileSync(join(dir, "gzip-only.js"), sdk);
  writeFileSync(join(dir, "gzip-only.js.gz"), gzipSync(sdk));
  writeFileSync(join(dir, "brotli-only.js"), sdk);
  writeFileSync(join(dir, "brotli-only.js.br"), brotliCompressSync(Buffer.from(sdk)));
  writeFileSync(join(dir, "index.html"), "<html>editor</html>");
  mkdirSync(join(dir, "_app"));
  mkdirSync(join(dir, "_app/immutable"));
  mkdirSync(join(dir, "fonts"));
  writeFileSync(join(dir, "_app/existing.js"), sdk);
  writeFileSync(join(dir, "_app/immutable/editor.example.js"), sdk);
  writeFileSync(join(dir, "_app/immutable/editor.example.js.br"), brotliCompressSync(Buffer.from(sdk)));
  writeFileSync(join(dir, "fonts/existing.woff2"), "font fixture");
  cloud = await startCloud({ db:database.url, port: 0, testLocal: true, staticDir: dir });
});
afterAll(async () => {
  await cloud.stop();
  await database.close();
  rmSync(dir, { recursive: true, force: true });
});

const get = (path: string, enc: string, extra: Record<string, string> = {}) =>
  fetch(`http://127.0.0.1:${cloud.port}${path}`, { headers: { accept: "text/html", "accept-encoding": enc, ...extra } });

test("static builds serve the negotiated encoding with the original MIME type", async () => {
  for (const [offer, expected] of [
    ["gzip, deflate, br, zstd", "br"], ["br;q=1,gzip;q=0.5", "br"], ["gzip", "gzip"], ["br;q=0, gzip;q=0, *;q=1", null],
    ["br;q=0.3,gzip;q=0.8", "gzip"], ["", null],
  ] as const) {
    const r = await get("/sdk.js", offer);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("javascript");
    expect(r.headers.get("content-encoding")).toBe(expected);
    expect(r.headers.get("vary")).toContain("Accept-Encoding");
    expect(await r.text()).toBe(sdk);
  }
  // Older builds have no compressed SPA fallback.
  expect(await (await get("/library", "gzip")).text()).toBe("<html>editor</html>");
  expect((await get("/library", "gzip, identity;q=0")).status).toBe(406);
  expect((await get("/sdk.js", "*;q=0")).status).toBe(406);
  expect((await get("/sdk.js", "br;Q=0, gzip;Q=0, identity;Q=0")).status).toBe(406);
});

test("static encoding ties preserve explicit identity and wildcard order", async () => {
  const responses = await Promise.all([
    get("/sdk.js", "identity,gzip,br"), get("/sdk.js", "gzip,*;q=1"),
    get("/sdk.js", "gzip, identity, br"), get("/brotli-only.js", "gzip, identity, br"),
  ]);
  expect(responses.map((response) => response.headers.get("content-encoding"))).toEqual([null, "gzip", "gzip", null]);
  for (const response of responses) {
    expect(response.headers.get("vary")).toBe("Accept-Encoding");
    expect(await response.text()).toBe(sdk);
  }
});

test("fingerprinted editor assets can be reused across notebook opens", async () => {
  const editor = "/_app/immutable/editor.example.js";
  for (const encoding of ["identity", "br"]) {
    const response = await get(editor, encoding);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(await response.text()).toBe(sdk);
  }
  expect((await get("/_app/existing.js", "identity")).headers.get("cache-control")).toBeNull();
  expect((await get("/_app/immutable/missing.js", "identity")).headers.get("cache-control")).toBe("no-store");
  expect((await get("/library", "identity")).headers.get("cache-control")).toBe("no-store");
});

test("the Chromium offer falls back to the available static sidecar", async () => {
  for (const [path, expected] of [["/gzip-only.js", "gzip"], ["/brotli-only.js", "br"]] as const) {
    const response = await get(path, "gzip, deflate, br, zstd");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-encoding")).toBe(expected);
    expect(response.headers.get("vary")).toBe("Accept-Encoding");
    expect(await response.text()).toBe(sdk);
  }
});

test("missing assets anywhere return 404 while HTML page navigation keeps its shell", async () => {
  for (const path of [
    "/_app/immutable/missing.js", "/fonts/missing.woff2", "/images/missing.png",
    "/styles/missing.css", "/missing.js.map", "/manifest.webmanifest", "/favicon.ico",
    "/service-worker.js", "/data.json", "/missing.html", "/assets/missing.custom",
    "/images/missing%2Epng", "/images/missing.png/", "/assets/extensionless",
    "/docs/introduction", "/fonts/extensionless", "/_app/extensionless", "/unknown",
  ]) {
    for (const offer of ["identity", "gzip", "br, gzip, identity;q=0"]) {
      const response = await get(path, offer);
      expect(response.status).toBe(404);
      expect(await response.text()).toBe("");
      expect(response.headers.get("content-encoding")).toBeNull();
    }
  }
  for (const path of ["/install", "/login", "/library", "/settings/keys"]) {
    const navigation = await get(path, "gzip", { "sec-fetch-dest": "document" });
    expect(navigation.status).toBe(200);
    expect(await navigation.text()).toBe("<html>editor</html>");
    expect(navigation.headers.get("vary")).toBe("Accept-Encoding, Accept, Sec-Fetch-Dest");
  }
  for (const headers of [
    { accept: "*/*" },
    { accept: "application/json" },
    { accept: "text/html;q=0, */*;q=1" },
    { accept: "text/html", "sec-fetch-dest": "image" },
    { accept: "text/html", "sec-fetch-dest": "script" },
    { accept: "text/html", "sec-fetch-dest": "empty" },
  ]) {
    const response = await get("/library", "gzip", headers);
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("");
    expect(response.headers.get("vary")).toBe("Accept-Encoding, Accept, Sec-Fetch-Dest");
  }
  expect((await get("/missing%zz", "identity")).status).toBe(400);
  for (const [path, body] of [["/_app/existing.js", sdk], ["/fonts/existing.woff2", "font fixture"]] as const) {
    const response = await get(path, "identity");
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(body);
  }
});

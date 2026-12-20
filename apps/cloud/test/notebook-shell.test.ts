import { testDatabase } from "./postgres";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { startCloud } from "../src/server";

test("the library serves its prerendered shell, with a fallback for generic builds", async () => {
  const dir = mkdtempSync(join(tmpdir(), "weft-notebook-shell-"));
  await using db = await testDatabase();
    const server = await startCloud({ db:db.url, port: 0, testLocal: true, staticDir: dir });
  try {
    const get = (path: string) => fetch(`http://127.0.0.1:${server.port}${path}`, {
      headers: { accept: "text/html", "accept-encoding": "gzip" }, redirect: "manual",
    });
    writeFileSync(join(dir, "index.html"), "generic shell");
    expect(await (await get("/library")).text()).toBe("generic shell");
    mkdirSync(join(dir, "library"));
    writeFileSync(join(dir, "library.html"), "encrypted library");
    writeFileSync(join(dir, "library.html.gz"), gzipSync("encrypted library"));
    for (const path of ["/library", "/library/", "/library.html"]) {
      const response = await get(path);
      expect(response.headers.get("content-encoding")).toBe("gzip");
      expect(response.headers.get("cache-control")).toBe(path === "/library.html" ? "no-cache" : "no-store");
      expect(await response.text()).toBe("encrypted library");
    }
    expect((await get("/index.html")).headers.get("cache-control")).toBe("no-store");
    for (const path of ["/", "/join", "/app/book/page"]) {
      const response = await get(path);
      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toBe("/library");
    }
    for (const path of ["/login", "/install", "/settings", "/settings/keys"]) {
      expect(await (await get(path)).text()).toBe("generic shell");
    }
    mkdirSync(join(dir, "docs"));
    writeFileSync(join(dir, "docs/setup.html"), "setup");
    expect(await (await get("/docs/setup")).text()).toBe("setup");
    expect((await get("/docs/missing")).status).toBe(404);
    mkdirSync(join(dir, "blog"));
    writeFileSync(join(dir, "blog.html"), "blog");
    writeFileSync(join(dir, "blog/early-edits.html"), "post");
    expect(await (await get("/blog")).text()).toBe("blog");
    expect(await (await get("/blog/early-edits/")).text()).toBe("post");
    expect((await get("/blog/missing")).status).toBe(404);
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

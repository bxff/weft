import { expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RmDocument, crdtId, lww, uuidToBytesLE } from "@weft/rm-format";
import { startCloud } from "../src/server";
import { streamNotebookExport } from "../src/account-export";

const owner = "user_synthetic_owner", peer = "user_synthetic_peer";
const issuer = "https://mock.clerk.invalid";
const origin = "https://synthetic.example";
const fixtureSecret = "sk_test_fixture";
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwtKey = publicKey.export({ type: "spki", format: "pem" }).toString();
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
function jwt(sub: string, azp = origin, iss = issuer) {
  const now = Math.floor(Date.now() / 1000);
  const data = b64({ alg: "RS256", typ: "JWT" }) + "." + b64({
    sub, azp, sid: "sess_synthetic_" + sub, iss, nbf: now - 60,
    iat: now, exp: now + 60,
  });
  return data + "." + sign("RSA-SHA256", Buffer.from(data), privateKey).toString("base64url");
}

function tarEntries(archive: Uint8Array) {
  const files = new Map<string, Buffer>();
  const buffer = Buffer.from(archive);
  for (let at = 0; at + 512 <= buffer.length;) {
    const header = buffer.subarray(at, at + 512);
    if (header[0] === 0) {
      expect(buffer.subarray(at)).toEqual(Buffer.alloc(1024));
      return files;
    }
    const path = header.subarray(0, 100).toString().split("\0")[0]!;
    const size = parseInt(header.toString("ascii", 124, 135), 8);
    const checksum = parseInt(header.toString("ascii", 148, 154), 8);
    expect(header.toString("ascii", 257, 263)).toBe("ustar\0");
    expect(header.reduce((n, byte, i) => n + (i >= 148 && i < 156 ? 32 : byte), 0)).toBe(checksum);
    files.set(path, buffer.subarray(at + 512, at + 512 + size));
    at += 512 + Math.ceil(size / 512) * 512;
  }
  throw new Error("truncated archive");
}

function nativePageWithImage() {
  const imageAuthor = "aaaaaaaa-0000-4000-a000-000000000001";
  const imageId = "bbbbbbbb-0000-4000-a000-000000000002";
  const imageFile = imageId + ".png";
  const withImage = RmDocument.empty(imageAuthor);
  withImage.blocks.push({
    type: "sceneImageInfo", extraData: new Uint8Array(), version: { min: 1, current: 1 },
    images: [{ uuid: imageId, filename: lww(crdtId(1, 11), imageFile), flags: lww(crdtId(1, 12), Uint8Array.of(17, 0)) }],
  });
  withImage.appendImage({
    kind: "image", uuid: lww(crdtId(1, 12), uuidToBytesLE(imageId)), timestamp: crdtId(0, 0),
    vertices: [0, 0, 0, 0, 10, 0, 1, 0, 10, 10, 1, 1], indices: [0, 1, 2], filename: null,
  }, { authorUuid: imageAuthor });
  return { withImage, imageFile };
}

function relayFixture(enabled: boolean, validConfig = true, encryptedSync: false | "only" = false, options: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), "weft-notebook-export-"));
  const env = {
    ...options,
    HOST: "127.0.0.1",
    WEFT_PASSWORD: undefined,
    CLERK_SECRET_KEY: fixtureSecret,
    WEFT_ACCOUNT_EXPORT: enabled ? "1" : undefined,
    WEFT_ACCOUNT_AUTHORIZED_ORIGIN: origin,
    WEFT_ACCOUNT_PROVIDER_ISSUER: validConfig ? issuer : undefined,
  };
  const old = Object.keys(env).map(key => [key, process.env[key]] as const);
  function set(name: string, value: string | undefined) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  for (const [name, value] of Object.entries(env)) set(name, value);
  const cloud = startCloud({ port: 0, db: join(root, "relay.sqlite"), testClerkJwtKey: jwtKey, encryptedSync });
  return {
    cloud, base: "http://127.0.0.1:" + cloud.port,
    close() {
      cloud.stop();
      (cloud.store as unknown as { db: Database }).db.close();
      for (const [name, value] of old) set(name, value);
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("hosted export is independently disabled and requires the configured provider", async () => {
  for (const [enabled, validConfig] of [[false, true], [true, false]]) {
    const { base, close } = relayFixture(enabled, validConfig);
    try {
      expect((await (await fetch(base + "/api/health")).json()).accountExport).toBe(false);
      for (const path of ["/api/account/export", "/api/account/export/download"]) {
        expect((await fetch(base + path, {
          method: "POST", headers: { origin, authorization: "Bearer " + jwt(owner) },
        })).status).toBe(404);
      }
    } finally {
      close();
    }
  }
});

test("a signed-in operator can budget encrypted history without exposing the library", async () => {
  const { base, cloud, close } = relayFixture(false, true, "only", { WEFT_ADMIN_USERS: owner, WEFT_CAPACITY_BYTES: "1360" });
  try {
    const headers = (sub: string) => ({ origin, authorization: "Bearer " + jwt(sub) });
    const stats = (h = headers(owner)) => fetch(base + "/api/admin/stats", { headers: h });
    const limit = (bytes: unknown, cls = "created") => fetch(base + "/api/admin/quota", {
      method: "PUT", headers: headers(owner), body: JSON.stringify({ userId: peer, class: cls, bytes }),
    });
    expect((await stats(headers(peer))).status).toBe(404);
    expect((await stats({ ...headers(owner), origin: issuer })).status).toBe(404);
    const api = cloud.store.mintApiKey(owner, "client", true).key;
    expect((await stats({ origin, authorization: "Bearer " + api })).status).toBe(401);
    expect((await limit(1, "sources")).status).toBe(400);
    expect((await limit(undefined)).status).toBe(400);
    const rows = [1, 2, 3].map(n => {
      const scope = ("0" + n).repeat(16), bytes = Buffer.alloc(66, 1);
      bytes[65] = n;
      return [scope, scope, "new", new Bun.CryptoHasher("sha256").update(bytes).digest("hex"), bytes.toString("base64")];
    });
    const commit = (n: number) => fetch(base + "/api/encrypted/commit", {
      method: "POST", headers: headers(peer), body: JSON.stringify(rows.slice(0, n)),
    });
    expect(await (await limit(1155)).json()).toMatchObject({ limit: 1155, overridden: true });
    expect(await (await commit(2)).json()).toMatchObject({ reason: "quota", usage: 0 });
    expect(await (await limit(null)).json()).toMatchObject({ overridden: false });
    expect(await (await commit(3)).json()).toMatchObject({ reason: "capacity" });
    expect(cloud.store.usageTotal(peer)).toBe(0);
    // Two saves of 66 bytes + 512 each fit exactly at 85%, even on retry.
    expect((await commit(2)).status).toBe(200);
    expect((await commit(2)).status).toBe(200);
    const usage = await stats();
    expect(usage.headers.get("cache-control")).toContain("no-store");
    expect(await usage.json()).toMatchObject({ totalBytes: 1156, topUsers: [{ user: peer, bytes: 1156 }] });
    cloud.store.stageAccountPurge(peer);
    expect((await limit(0)).status).toBe(410);
  } finally { close(); }
});

test("a hosted encrypted relay exports only the signed-in owner’s revisions", async () => {
  const { base, close } = relayFixture(true, true, "only");
  try {
    expect(await (await fetch(base + "/api/health")).json()).toMatchObject({
      authMode: "clerk", accountExport: true, encryptedOnly: true,
    });
    const scope = "01".repeat(16);
    const headers = (sub: string) => ({ origin, authorization: "Bearer " + jwt(sub) });
    const packet = Buffer.alloc(41, 1);
    for (const sub of [owner, peer]) {
      const body = sub === owner ? packet : Buffer.concat([packet, Buffer.of(2)]);
      const id = new Bun.CryptoHasher("sha256").update(body).digest("hex");
      const put = await fetch(base + "/api/encrypted/" + scope + "/" + id + "?branch=" + scope, {
        method: "PUT", headers: { ...headers(sub), "x-base-revision": "new" }, body,
      });
      expect(put.status).toBe(200);
    }
    expect((await fetch(base + "/api/documents", { headers: headers(owner) })).status).toBe(404);
    const grant = await fetch(base + "/api/account/export", { method: "POST", headers: headers(owner) });
    expect(grant.status).toBe(200);
    const download = await fetch(base + "/api/account/export/download", {
      method: "POST", headers: { origin }, body: new URLSearchParams({ ticket: (await grant.json()).ticket }),
    });
    const files = tarEntries(await download.bytes());
    expect(files.get("encrypted/0/content")).toEqual(packet);
    expect(files.has("encrypted/1/content")).toBe(false);
    expect(files.has("complete.json")).toBe(true);
  } finally {
    close();
  }
});

test("signed owner downloads a completed, scoped archive; missing images fail closed", async () => {
  const { cloud, base, close } = relayFixture(true);
  try {
    cloud.store.putDocuments(owner, JSON.stringify({ documents: [
      { id: "own", pages: [{ id: "page" }] },
      { id: "folder", type: "folder" },
      { id: "excluded", parent: "folder", pages: [{ id: "page" }] },
      { id: "deleted", deleted: true, pages: [{ id: "page" }] },
      { id: "trashed", parent: "trash", pages: [{ id: "page" }] },
    ] }));
    cloud.store.setSyncExclusions(owner, ["folder"]);
    for (const id of ["excluded", "deleted", "trashed", "orphan"]) {
      cloud.store.putFile(owner, id, Uint8Array.of(99));
      cloud.store.putOverlay(owner, id, "page", '{"shapes":[{"id":"private"}]}');
    }
    cloud.store.putOverlay(owner, "own", "omitted-page", '{"shapes":[{"id":"unlisted"}]}');
    cloud.store.putDocuments(peer, '{"documents":[{"id":"peer","pages":[{"id":"other-page"}]}]}');
    cloud.store.putFile(owner, "own", new Uint8Array([0, 17, 255]));
    cloud.store.putFile(peer, "peer", new Uint8Array([1, 23, 35]));
    const native = RmDocument.empty("aaaaaaaa-0000-4000-a000-000000000001").serialize();
    cloud.store.putPage(owner, "own", "page", "", native, "fixture");
    cloud.store.putOverlay(owner, "own", "page", '{"shapes":[{"type":"text"}]}');
    cloud.store.putAsset(owner, "own", "page", "pic.png", new Uint8Array([7]));
    cloud.store.putPage(peer, "peer", "other-page", "", native, "peer-fixture");
    const post = (token: string, browserOrigin = origin, method = "POST", path = "/api/account/export") =>
      fetch(base + path, {
        method, headers: { origin: browserOrigin, authorization: "Bearer " + token },
      });
    async function downloadWith(ticket: string, browserOrigin = origin) {
      return fetch(base + "/api/account/export/download", {
        method: "POST", headers: { origin: browserOrigin }, body: new URLSearchParams({ ticket }),
      });
    }
    const health = await fetch(base + "/api/health");
    expect((await health.json()).accountExport).toBe(true);
    expect((await post(jwt(owner), "https://unrelated.invalid")).status).toBe(404);
    expect((await post(jwt(owner, "https://unrelated.invalid"))).status).toBe(404);
    expect((await post(jwt(owner, origin, "https://different-issuer.invalid"))).status).toBe(404);
    expect((await post("dev:" + owner)).status).toBe(401);
    const device = cloud.store.mintDeviceToken(owner, "fixture");
    expect((await fetch(base + "/api/account/export", {
      method: "POST", headers: { origin, "x-device-token": device },
    })).status).toBe(404);
    expect((await post(jwt(owner), origin, "DELETE", "/api/account")).status).toBe(404);
    expect(cloud.store.isAccountFenced(owner)).toBe(false);
    const startExport = () => post(jwt(owner));
    const exportTicket = async () => {
      const response = await startExport();
      expect(response.status).toBe(200);
      return (await response.json() as { ticket: string }).ticket;
    };
    const replaced = await exportTicket();
    const ticket = await exportTicket();
    expect((await downloadWith(replaced)).status).toBe(404);
    expect((await downloadWith(ticket, "https://unrelated.invalid")).status).toBe(404);
    const download = await downloadWith(ticket);
    expect(download.status).toBe(200);
    expect(download.headers.get("Cache-Control")).toBe("private, no-store");
    expect(download.headers.get("Content-Disposition")).toContain("weft-notebooks.tar");
    const files = tarEntries(new Uint8Array(await download.arrayBuffer()));
    expect(JSON.parse(files.get("documents.json")!.toString())).toEqual({ documents: [{ id: "own", pages: [{ id: "page" }] }] });
    expect(files.get("pages/0/native.rm")).toEqual(Buffer.from(native));
    expect(JSON.parse(files.get("pages/0/page.json")!.toString()).overlay).toEqual({ shapes: [{ type: "text" }] });
    expect(files.has("pages/0/assets/0")).toBe(false);
    expect(JSON.parse(files.get("pages/0/page.json")!.toString()).assetFiles).toEqual([]);
    expect(files.get("sources/0/content")).toEqual(Buffer.from([0, 17, 255]));
    expect(files.has("pages/1/native.rm")).toBe(false);
    expect(files.has("sources/1/content")).toBe(false);
    expect((await downloadWith(ticket)).status).toBe(404);
    // Separate account: an orphan native image must block issuance, and an
    // orphan that appears after a healthy preflight must break the download.
    const imageUser = "user_synthetic_image_export";
    const imageDoc = "image-book", imagePage = "page";
    const { withImage, imageFile } = nativePageWithImage();
    const imageExport = () => post(jwt(imageUser));
    cloud.store.putDocuments(imageUser, JSON.stringify({ documents: [{ id: imageDoc, pages: [{ id: imagePage }] }] }));
    cloud.store.putPage(imageUser, imageDoc, imagePage, "", withImage.serialize(), "fixture");
    const refused = await imageExport();
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: "export-missing-images" });

    cloud.store.putAsset(imageUser, imageDoc, imagePage, imageFile, Uint8Array.of(5));
    cloud.store.putAsset(imageUser, imageDoc, imagePage, "unplaced.png", Uint8Array.of(88));
    const imageTicket = async () => {
      const response = await imageExport();
      expect(response.status).toBe(200);
      return (await response.json() as { ticket: string }).ticket;
    };
    const db = (cloud.store as unknown as { db: Database }).db;
    // A migrated image row may still need a digest when it is streamed.
    db.run("UPDATE assets SET etag=NULL WHERE user_id=? AND file=?", [imageUser, imageFile]);
    const readAsset = spyOn(cloud.store, "getAsset");
    let legacyTicket: string;
    try {
      legacyTicket = await imageTicket();
      expect(readAsset).not.toHaveBeenCalled();
    } finally { readAsset.mockRestore(); }
    const healthy = await downloadWith(legacyTicket);
    const healthyFiles = tarEntries(new Uint8Array(await healthy.arrayBuffer()));
    expect(healthyFiles.get("pages/0/assets/0")).toEqual(Buffer.of(5));
    expect(healthyFiles.has("pages/0/assets/1")).toBe(false);
    expect(JSON.parse(healthyFiles.get("pages/0/page.json")!.toString()).assetFiles).toEqual([imageFile]);
    expect([...healthyFiles.keys()].at(-1)).toBe("complete.json");
    expect(JSON.parse(healthyFiles.get("complete.json")!.toString())).toEqual({ complete: true });
    const lateTicket = await imageTicket();
    db.run("DELETE FROM assets WHERE user_id=? AND doc=? AND page=? AND file=?", [imageUser, imageDoc, imagePage, imageFile]);
    const late = await downloadWith(lateTicket).then(async response => ({
      status: response.status, bytes: new Uint8Array(await response.arrayBuffer()),
    })).catch((error: unknown) => {
      // Linux Bun can reset before headers; macOS Bun can expose a partial
      // 200 body. Do not accept arbitrary network, application or test errors.
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ECONNRESET") throw error;
      return null;
    });
    if (late) {
      expect(late.status).toBe(200);
      expect(() => tarEntries(late.bytes)).toThrow("truncated archive");
      expect(Buffer.from(late.bytes).includes("complete.json\0")).toBe(false);
    }
    expect((await downloadWith(lateTicket)).status).toBe(404);


  } finally {
    close();
  }
});



test("an export is a stable library snapshot across document, page, asset, and template edits", async () => {
  const { cloud, close } = relayFixture(true);
  const chunks: Uint8Array[] = [];
  let finished = 0;
  try {
    const store = cloud.store;
    const prior = { documents: [{ id: "note", name: "before", pages: [{ id: "page" }] }] };
    const { withImage, imageFile } = nativePageWithImage();
    const native = withImage.serialize();
    store.putDocuments(owner, JSON.stringify(prior));
    store.putPage(owner, "note", "page", "", native, "before");
    store.putOverlay(owner, "note", "page", '{"shapes":[{"id":"before"}]}');
    store.putAsset(owner, "note", "page", imageFile, Uint8Array.of(1));
    store.putTemplate(owner, "template", "image/png", Uint8Array.of(3));
    const reader = streamNotebookExport(store, owner, () => finished++).getReader();
    chunks.push((await reader.read()).value!);
    store.putDocuments(owner, JSON.stringify({ documents: [{ ...prior.documents[0], name: "after" }] }));
    store.putOverlay(owner, "note", "page", '{"shapes":[{"id":"after"}]}');
    store.putAsset(owner, "note", "page", imageFile, Uint8Array.of(2));
    store.putTemplate(owner, "template", "image/svg+xml", Uint8Array.of(4));
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      chunks.push(part.value);
    }
    const entries = tarEntries(Buffer.concat(chunks));
    expect(JSON.parse(entries.get("documents.json")!.toString())).toEqual(prior);
    expect(JSON.parse(entries.get("pages/0/page.json")!.toString()).overlay).toEqual({ shapes: [{ id: "before" }] });
    expect(entries.get("pages/0/assets/0")).toEqual(Buffer.of(1));
    expect(JSON.parse(entries.get("templates/0/template.json")!.toString()).mime).toBe("image/png");
    expect(entries.get("templates/0/content")).toEqual(Buffer.of(3));
    expect(entries.has("complete.json")).toBe(true);
    expect(finished).toBe(1);
  } finally { close(); }
});

test("a retired source cannot yield a completed archive of mixed revisions", async () => {
  const { cloud, close } = relayFixture(true);
  let finished = 0;
  try {
    cloud.store.putDocuments(owner, '{"documents":[{"id":"note","pages":[]}]}');
    cloud.store.putFile(owner, "note", Uint8Array.of(1));
    const stream = streamNotebookExport(cloud.store, owner, () => finished++);
    cloud.store.putFile(owner, "note", Uint8Array.of(2));
    await expect(new Response(stream).arrayBuffer()).rejects.toThrow("A source file changed");
    expect(finished).toBe(1);
  } finally { close(); }
});


test("canceling a partial download releases the SQLite snapshot immediately", async () => {
  const { cloud, close } = relayFixture(true);
  let finished = 0;
  try {
    const reader = streamNotebookExport(cloud.store, owner, () => finished++).getReader();
    expect((await reader.read()).done).toBe(false);
    await reader.cancel();
    expect(finished).toBe(1);
  } finally { close(); }
});

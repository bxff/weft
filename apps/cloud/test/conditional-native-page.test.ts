import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { Pen, PenColor, RmDocument, crdtId } from "@weft/rm-format";
import { encodeSnapshot, type OverlayDocument } from "@weft/sync-engine";
import { startCloud } from "../src/server";

const user = "conditional-page";
const doc = "11111111-1111-4111-8111-111111111111";
const page = "22222222-2222-4222-8222-222222222222";
const author = "33333333-3333-4333-8333-333333333333";
const endpoint = `/api/documents/${doc}/pages/${page}/rm`;
const writeEndpoint = endpoint + "-conditional";
const condition = { "x-weft-rm-condition": "1" };

function edit(bytes: Uint8Array, point: number, nativeCounters = false) {
  const doc = RmDocument.parse(bytes);
  doc.appendLine({
    kind: "line", tool: Pen.BALLPOINT_2, color: PenColor.BLACK, thicknessScale: 2,
    startingLength: 0, timestamp: crdtId(0, 0), moveId: null,
    points: [point, point + 10].map(x => ({ x, y: 100, width: 30, speed: 0, direction: 0, pressure: 128 })),
  }, { authorUuid: author });
  if (nativeCounters) {
    const page = doc.blocks.find(block => block.type === "pageInfo");
    if (!page) throw Error("Fixture must contain native page counters");
    page.loadsCount += 1;
    page.mergesCount += 1;
  }
  return doc.serialize() as Uint8Array<ArrayBuffer>;
}

for (const backedByOperations of [false, true]) {
  test(`conditional native page compares an exact head and persists the entire accepted branch (${backedByOperations ? "operations" : "blob"})`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "conditional-rm-"));
    const relay = startCloud({ db: join(dir, "cloud.db"), port: 0 });
    const request = (path: string, init?: RequestInit) => fetch(`http://127.0.0.1:${relay.port}${path}`, init);
    const device = relay.store.mintDeviceToken(user, "tablet");
    const deviceAuth = { "x-device-token": device };
    const keyAuth = { "x-api-key": relay.store.mintApiKey(user, "exchange").key };
    try {
      const inventory = await request("/api/documents", {
        method: "PUT", headers: { ...deviceAuth, "content-type": "application/json" },
        body: JSON.stringify({ documents: [{ id: doc, name: "Fixture", type: "notebook", parent: "", pages: [{ id: page }] }] }),
      });
      expect(inventory.status).toBe(200);
      const blank = RmDocument.empty(author).serialize() as Uint8Array<ArrayBuffer>;
      relay.store.putPage(user, doc, page, "", blank, "fixture");
      const overlay: OverlayDocument = { shapes: [{
        shapeId: "shape:retained", kind: "geo", props: { w: 10, h: 20 },
        x: 40, y: 50, rotation: 0, rendered: [], renderRevision: "fixture",
        state: "live", version: { ts: 1, actor: "fixture" },
      }] };
      if (backedByOperations) relay.store.putSnapshot(user, doc, page, encodeSnapshot(blank, overlay));
      else relay.store.putOverlay(user, doc, page, JSON.stringify(overlay));
      const get = () => request(endpoint, { headers: { ...keyAuth, ...condition } });
      const before = await get();
      expect(before.status).toBe(200);
      expect(before.headers.get("x-weft-rm-condition")).toBe("1");
      expect(before.headers.get("x-weft-snapshot-authority")).toMatch(/^[0-9a-f-]{36}$/);
      expect(before.headers.get("etag")).toMatch(/^"[0-9a-f]{64}"$/);
      const head = new Uint8Array(await before.arrayBuffer());
      const added = edit(head, 100, true);
      const version = { "if-match": before.headers.get("etag")!, "x-base-revision": before.headers.get("x-rm-revision")! };
      const put = (body: Uint8Array<ArrayBuffer>, fields: Record<string, string>, auth: Record<string, string> = keyAuth) => request(writeEndpoint, {
        method: "PUT", headers: { ...auth, ...condition, ...fields }, body,
      });
      expect((await request(writeEndpoint, { method: "PUT", headers: keyAuth, body: added })).status).toBe(400);
      expect((await request(endpoint, { method: "PUT", headers: { ...keyAuth, ...condition }, body: added })).status).toBe(405);
      expect((await put(added, {})).status).toBe(428);
      expect((await put(added, { ...version, "if-match": "*" })).status).toBe(412);
      expect((await put(added, { ...version, "x-base-revision": "foreign" })).status).toBe(412);
      expect((await put(added, { ...version, "if-match": '"' + "0".repeat(64) + '"' })).status).toBe(412);
      const saved = await put(added, version, deviceAuth);
      expect(saved.status).toBe(200);
      expect(await saved.json()).toEqual({
        revision: saved.headers.get("x-rm-revision"),
        nativeSha256: new Bun.CryptoHasher("sha256").update(added).digest("hex"),
      });
      expect(saved.headers.get("etag")).not.toBe(version["if-match"]);
      expect((await put(edit(head, 200), version)).status).toBe(412);
      const current = await get();
      expect(new Uint8Array(await current.arrayBuffer())).toEqual(added);
      const currentVersion = {
        "if-match": current.headers.get("etag")!, "x-base-revision": current.headers.get("x-rm-revision")!,
      };
      expect((await put(blank, currentVersion)).status).toBe(422);
      expect((await put(Uint8Array.of(1, 2, 3, 4), currentVersion)).status).toBe(422);
      expect(new Uint8Array(await (await get()).arrayBuffer())).toEqual(added);
      const ordinary = await request(endpoint, { headers: keyAuth });
      expect(ordinary.headers.get("x-weft-rm-condition")).toBeNull();
      expect(new Uint8Array(await ordinary.arrayBuffer())).toEqual(added);
      const retainedOverlay = await request(endpoint.replace(/rm$/, "overlay"), { headers: keyAuth });
      expect(await retainedOverlay.json()).toEqual(overlay);
      if (!backedByOperations) {
        const next = edit(added, 300);
        relay.store.setSyncExclusions(user, [doc]);
        expect((await put(next, currentVersion)).status).toBe(403);
        relay.store.setSyncExclusions(user, []);

        const revoked = relay.store.mintApiKey(user, "revoked during upload");
        const inFlight = httpRequest(`http://127.0.0.1:${relay.port}${writeEndpoint}`, {
          method: "PUT", headers: { ...condition, ...currentVersion, "x-api-key": revoked.key,
            "content-length": next.length },
        });
        const status = new Promise<number | undefined>((resolve, reject) => {
          inFlight.once("response", response => {
            response.resume();
            resolve(response.statusCode);
          });
          inFlight.once("error", reject);
        });
        try {
          inFlight.write(next.subarray(0, 1));
          const until = Date.now() + 3000;
          while (relay.store.listApiKeys(user).find(key => key.id === revoked.id)?.lastUsedAt == null &&
              Date.now() < until) await Bun.sleep(5);
          expect(typeof relay.store.listApiKeys(user).find(key => key.id === revoked.id)?.lastUsedAt).toBe("number");
          relay.store.revokeApiKey(user, revoked.id);
          inFlight.end(next.subarray(1));
          expect(await status).toBe(401);
        } finally {
          inFlight.destroy();
          await status.catch(() => {});
        }
        expect(new Uint8Array(await (await get()).arrayBuffer())).toEqual(added);
        const other = startCloud({ db: join(dir, "cloud.db"), port: 0 });
        try {
          const otherUrl = `http://127.0.0.1:${other.port}${endpoint}`;
          const observed = await fetch(otherUrl, { headers: { ...condition, ...keyAuth } });
          expect(observed.headers.get("x-weft-snapshot-authority")).not.toBe(current.headers.get("x-weft-snapshot-authority"));
          expect(observed.headers.get("x-rm-revision")).toBe(currentVersion["x-base-revision"]);
          expect(observed.headers.get("etag")).not.toBe(currentVersion["if-match"]);
          expect(new Uint8Array(await observed.arrayBuffer())).toEqual(added);
          expect((await fetch(otherUrl + "-conditional", {
            method: "PUT", headers: { ...condition, ...keyAuth, ...currentVersion }, body: next,
          })).status).toBe(412);
        } finally {
          other.stop();
          (other.store as unknown as { db: Database }).db.close();
        }
      }
    } finally {
      relay.stop();
      (relay.store as unknown as { db: Database }).db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

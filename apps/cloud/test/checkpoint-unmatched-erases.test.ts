import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pen, PenColor, RmDocument, crdtId, createRootText, insertText, linearizeRootText } from "@weft/rm-format";
import { HttpTransport, MemoryStorage, OfflineSession, applyOps, encodeOp, encodeSnapshot, idToOpRef, lineBlockToAddOp } from "@weft/sync-engine";
import { startCloud } from "../src/server";
import { COMPACT_EVERY_N_OPS, saveReceiptBytes, SNAPSHOT_KEEP } from "../src/store";

const account = "checkpoint-erase";
const docId = "33333333-1111-4111-8111-111111111111";
const pageId = "33333333-2222-4222-8222-222222222222";
const author = "33333333-3333-4333-8333-333333333333";
const endpoint = `/api/documents/${docId}/pages/${pageId}`;
const auth = { authorization: `Bearer dev:${account}` };

function draw() {
  const native = RmDocument.empty(author);
  const blank = native.serialize();
  const line = native.appendLine({
    kind: "line", tool: Pen.BALLPOINT_2, color: PenColor.BLACK, thicknessScale: 2, startingLength: 0,
    timestamp: crdtId(0, 0), moveId: null,
    points: [100, 180].map(x => ({ x, y: 150, width: 30, speed: 0, direction: 0, pressure: 128 })),
  }, { authorUuid: author });
  return { blank, line, drawn: native.serialize(), add: lineBlockToAddOp(native, line) };
}

function liveLines(bytes: Uint8Array) {
  return RmDocument.parse(bytes).blocks.filter(block => block.type === "sceneLineItem" && !block.deletedLength && block.line);
}

function open(dbPath: string, guardedSaveEpoch = "", options: {
  nativeTextConvergence?: boolean;
} = {}) {
  process.env.CLOUD_DEV_USER = "1";
  const relay = startCloud({ db: dbPath, port: 0, guardedSaveEpoch, ...options });
  const origin = `http://127.0.0.1:${relay.port}`;
  const client = new HttpTransport({ baseUrl: origin, getAuthToken: () => `dev:${account}` });
  return {
    store: relay.store,
    client,
    request: (path: string, init?: RequestInit) => fetch(origin + path, init),
    get: async () => (await client.getPage(docId, pageId))!,
    close: () => {
      client.close();
      relay.stop();
      (relay.store as unknown as { db: Database }).db.close();
    },
  };
}

function pinBlank(relay: ReturnType<typeof open>, blank: Uint8Array) {
  relay.store.putPage(account, docId, pageId, "", blank, "fixture");
  expect(relay.store.seedSnapshotFromBlob(account, docId, pageId)).toBe(true);
  return relay.store.latestSnapshot(account, docId, pageId)!.seq;
}

async function preparePhoto(relay: ReturnType<typeof open>, id = "33333333-4444-4444-8444-444444444444") {
  const token = relay.store.mintDeviceToken(account, "fixture inventory");
  expect((await relay.request("/api/documents", {
    method: "PUT", headers: { "content-type": "application/json", "x-device-token": token },
    body: JSON.stringify({ documents: [{ id: docId, name: "Fixture", type: "notebook", parent: "", pages: [{ id: pageId }] }] }),
  })).status).toBe(200);
  const predecessor = await relay.request(endpoint + "/snapshot", { headers: auth });
  expect(predecessor.status).toBe(200);
  const filename = id + ".png";
  const photo = Uint8Array.of(1, 2, 3);
  const hash = new Bun.CryptoHasher("sha256").update(photo).digest("hex");
  const identity = { ...auth, "x-weft-snapshot-authority": predecessor.headers.get("x-weft-snapshot-authority")!,
    "x-weft-publication-asset-sha256": hash };
  expect((await relay.request(endpoint + "/placement-assets/" + filename, {
    method: "PUT", headers: identity, body: photo,
  })).status).toBe(200);
  const native = RmDocument.parse((await relay.get()).bytes);
  const overlay = { shapes: [] };
  applyOps(native, overlay, [{ type: "insert-image", assetUuid: id, filename,
    vertices: [0, 0, 0, 0, 100, 0, 1, 0, 100, 100, 1, 1, 0, 100, 0, 1] }], { authorUuid: author });
  const packet = encodeSnapshot(native.serialize(), overlay) as Uint8Array<ArrayBuffer>;
  const request = (target = relay) => target.request(endpoint + "/snapshot-once", {
    method: "PUT", headers: { ...identity, connection: "close", "x-weft-publication-id": id,
      "x-weft-publication-base": predecessor.headers.get("x-snapshot-seq")! },
    body: packet,
  });
  return { packet, request };
}

async function publishPhoto(relay: ReturnType<typeof open>) {
  const { packet, request } = await preparePhoto(relay);
  const usage = relay.store.usageBytes(account, "created");
  const previous = await relay.get();
  const changes = relay.store.changesSince(account, 0);
  relay.store.setUserQuota(account, "created", usage + packet.length + 32);
  const denied = await request();
  expect(denied.status).toBe(507);
  expect(denied.headers.get("x-weft-publication-status")).toBe("uncommitted-admission");
  expect(await relay.get()).toEqual(previous);
  expect(relay.store.changesSince(account, 0)).toEqual(changes);
  expect(relay.store.usageBytes(account, "created")).toBe(usage);
  relay.store.setUserQuota(account, "created", null);
  const accepted = await request();
  expect(accepted.status).toBe(200);
  const receipt = await accepted.json();
  const used = relay.store.usageBytes(account, "created");
  relay.store.setUserQuota(account, "created", used);
  expect(await (await request()).json()).toEqual(receipt);
  expect(relay.store.usageBytes(account, "created")).toBe(used);
  relay.store.setUserQuota(account, "created", null);
  return { request, receipt };
}

test("an exact photo preserves an unknown operation that arrived after preparation", async () => {
  const relay = open(":memory:");
  try {
    pinBlank(relay, draw().blank);
    const prior = await preparePhoto(relay);
    const accepted = await prior.request();
    expect(accepted.status).toBe(200);
    const receipt = await accepted.json();
    const next = await preparePhoto(relay, crypto.randomUUID());
    const opaque = new TextEncoder().encode('{"op":"future-stroke-change","revision":2}');
    relay.store.appendOps(account, docId, pageId, [opaque], author);
    const checkpoint = relay.store.latestSnapshot(account, docId, pageId)!;
    const feed = relay.store.changesSince(account, 0);
    const usage = relay.store.usageBytes(account, "created");

    const refused = await next.request();
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: "unknown" });
    const retry = await prior.request();
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual(receipt);
    expect(relay.store.latestSnapshot(account, docId, pageId)).toEqual(checkpoint);
    expect(relay.store.opsSince(account, docId, pageId, checkpoint.opSeq).map(row => row.op)).toEqual([opaque]);
    expect(relay.store.changesSince(account, 0)).toEqual(feed);
    expect(relay.store.usageBytes(account, "created")).toBe(usage);
  } finally { relay.close(); }
});

test.each(["keep-all", "truncate", "browser checkpoint", "exact photo checkpoint"] as const)(
  "a delayed add remains erased after %s and relay reopen",
  async mode => {
    const dir = mkdtempSync(join(tmpdir(), "weft-checkpoint-erase-"));
    const dbPath = join(dir, "relay.sqlite");
    let relay = open(dbPath);
    try {
      const { add, blank } = draw();
      pinBlank(relay, blank);
      const unrelated = encodeOp({ op: "delete-object", id: "shape:other", version: { ts: 1, actor: author } });
      const before = await relay.client.appendOps(docId, pageId, [encodeOp({ op: "tombstone", id: add.id }), unrelated], author);
      const initialUsage = relay.store.usageBytes(account, "created");
      const initialSnapshotUsage = relay.store.usageByDoc(account)[0]!.snapshotBytes;
      let photo: Awaited<ReturnType<typeof publishPhoto>> | undefined;
      if (mode === "browser checkpoint") {
        const current = await relay.get();
        await relay.client.putSnapshot(docId, pageId, encodeSnapshot(current.bytes, { shapes: [] }), current.revision);
      } else if (mode === "exact photo checkpoint") {
        photo = await publishPhoto(relay);
      } else {
        const result = relay.store.compact(account, docId, pageId, { keepAll: mode === "keep-all", keepRecentOps: 0 });
        expect(result.opsTruncated).toBe(mode === "truncate" ? 1 : 0);
      }
      const checkpoint = relay.store.latestSnapshot(account, docId, pageId)!;
      expect(checkpoint.opSeq).toBe(before.lastSeq);
      if (mode === "keep-all") {
        const charge = checkpoint.bytes.length + Buffer.byteLength(JSON.stringify([add.id]));
        expect(relay.store.usageBytes(account, "created") - initialUsage).toBe(charge);
        expect(relay.store.usageByDoc(account)[0]!.snapshotBytes - initialSnapshotUsage).toBe(charge);
        expect(relay.store.usageBytes("other-account", "created")).toBe(0);
      }
      const usageBeforeReopen = relay.store.usageBytes(account, "created");
      const beforeReopen = await relay.get();
      relay.close();
      relay = open(dbPath);
      expect(await relay.get()).toEqual(beforeReopen);
      expect(relay.store.usageBytes(account, "created")).toBe(usageBeforeReopen);
      const after = await relay.client.appendOps(docId, pageId, [encodeOp(add)], author);
      const latest = await relay.get();
      expect(liveLines(latest.bytes)).toHaveLength(0);
      expect(RmDocument.parse(latest.bytes).blocks.some(block => block.type === "sceneLineItem" && block.deletedLength === 1)).toBe(true);
      expect(relay.store.stateAt(account, docId, pageId, after.lastSeq).rm).toEqual(latest.bytes);
      if (photo) {
        const usage = relay.store.usageBytes(account, "created");
        relay.store.setUserQuota(account, "created", usage);
        const retried = await photo.request(relay);
        expect(retried.status).toBe(200);
        expect(await retried.json()).toMatchObject({ seq: photo.receipt.seq, merged: photo.receipt.merged });
        expect(await relay.get()).toEqual(latest);
        expect(relay.store.usageBytes(account, "created")).toBe(usage);
      }
    } finally {
      relay.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test.each(["operation", "snapshot"] as const)("a historical %s rewind restores its own unresolved erase state", async target => {
  const relay = open(":memory:");
  try {
    const { blank, add } = draw();
    const before = pinBlank(relay, blank);
    const erased = await relay.client.appendOps(docId, pageId, [encodeOp({ op: "tombstone", id: add.id })], author);
    const during = relay.store.compact(account, docId, pageId).snapshotSeq!;
    const append = () => relay.client.appendOps(docId, pageId, [encodeOp(add)], author);
    await append();
    expect(liveLines((await relay.get()).bytes)).toHaveLength(0);

    if (target === "snapshot") relay.store.revertToSnapshot(account, docId, pageId, during);
    else relay.store.revertTo(account, docId, pageId, erased.lastSeq);
    await append();
    expect(liveLines((await relay.get()).bytes)).toHaveLength(0);

    if (target === "snapshot") relay.store.revertToSnapshot(account, docId, pageId, before);
    else relay.store.revertTo(account, docId, pageId, 0);
    await append();
    expect(liveLines((await relay.get()).bytes)).toHaveLength(1);
  } finally { relay.close(); }
});

test("exact-base physical native Undo still permits same-ID Redo after compaction and reopen", async () => {
  const dir = mkdtempSync(join(tmpdir(), "weft-checkpoint-redo-"));
  const dbPath = join(dir, "relay.sqlite");
  let relay = open(dbPath);
  try {
    const { blank, line, drawn, add } = draw();
    pinBlank(relay, blank);
    const token = relay.store.mintDeviceToken(account, "native same-ID redo");
    const put = async (bytes: Uint8Array) => {
      const response = await relay.request(endpoint + "/rm", { method: "PUT",
        headers: { "x-device-token": token, "x-base-revision": (await relay.get()).revision },
        body: bytes as Uint8Array<ArrayBuffer> });
      expect(response.status).toBe(200);
    };
    await put(drawn);
    const current = RmDocument.parse((await relay.get()).bytes);
    current.blocks.splice(current.blocks.findIndex(block => block.type === "sceneLineItem" && block.line), 1);
    await put(current.serialize());
    relay.store.compact(account, docId, pageId);
    relay.close();
    relay = open(dbPath);

    const restored = RmDocument.parse((await relay.get()).bytes);
    expect(liveLines(restored.serialize())).toHaveLength(0);
    restored.blocks.push(line);
    await put(restored.serialize());
    const result = RmDocument.parse((await relay.get()).bytes);
    const restoredLine = result.blocks.find(block => block.type === "sceneLineItem" && block.line);
    expect(restoredLine).toBeTruthy();
    expect(lineBlockToAddOp(result, restoredLine!).id).toEqual(add.id);
  } finally {
    relay.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ordinary and native snapshot writes cannot override a verified unmatched erase", async () => {
  const relay = open(":memory:");
  try {
    const { blank, drawn, add } = draw();
    pinBlank(relay, blank);
    await relay.client.appendOps(docId, pageId, [encodeOp({ op: "tombstone", id: add.id })], author);
    relay.store.compact(account, docId, pageId);
    const before = await relay.get();
    const beforeUsage = relay.store.usageBytes(account, "created");
    const browser = await relay.request(endpoint + "/snapshot", {
      method: "PUT", headers: { ...auth, "x-base-revision": before.revision },
      body: encodeSnapshot(drawn, { shapes: [] }) as Uint8Array<ArrayBuffer>,
    });
    expect(browser.status).toBe(422);
    const token = relay.store.mintDeviceToken(account, "fixture stale ink");
    const native = await relay.request(endpoint + "/rm", {
      method: "PUT", headers: { "x-device-token": token, "x-base-revision": before.revision },
      body: drawn as Uint8Array<ArrayBuffer>,
    });
    expect(native.status).toBe(422);
    expect(await relay.get()).toEqual(before);
    expect(relay.store.usageBytes(account, "created")).toBe(beforeUsage);
  } finally { relay.close(); }
});

test("a routine opaque checkpoint keeps its exact bytes and prior verified erase evidence", async () => {
  const relay = open(":memory:");
  try {
    const { blank, add } = draw();
    pinBlank(relay, blank);
    await relay.client.appendOps(docId, pageId, [encodeOp({ op: "tombstone", id: add.id })], author);
    const opaque = new TextEncoder().encode("opaque snapshot from a legacy publisher");
    const put = (bytes: Uint8Array<ArrayBuffer>) => relay.request(endpoint + "/snapshot", {
      method: "PUT", headers: auth, body: bytes,
    });
    expect((await put(opaque)).status).toBe(200);
    const stored = await relay.request(endpoint + "/snapshot", { headers: auth });
    expect(new Uint8Array(await stored.arrayBuffer())).toEqual(opaque);
    // No native state can be inferred from this opaque checkpoint. An older
    // verified erase survives a future understood replacement.
    await relay.client.appendOps(docId, pageId, [encodeOp({
      op: "tombstone", id: { author, clock: add.id.clock + 1 },
    })], author);
    expect((await put(encodeSnapshot(blank, { shapes: [] }) as Uint8Array<ArrayBuffer>)).status).toBe(200);
    await relay.client.appendOps(docId, pageId, [encodeOp(add)], author);
    expect(liveLines((await relay.get()).bytes)).toHaveLength(0);
  } finally { relay.close(); }
});

for (const nativeTextConvergence of [false, true]) test(
  `routine appends defer unaffordable automatic compaction with text convergence ${nativeTextConvergence}`,
  async () => {
  const relay = open(":memory:", "", { nativeTextConvergence });
  try {
    const { blank, add } = draw();
    const first = pinBlank(relay, blank);
    const erase = encodeOp({ op: "tombstone", id: add.id });
    const unrelated = encodeOp({ op: "revert-marker", toSeq: 0 });
    relay.store.appendOps(account, docId, pageId, [
      erase, ...Array<Uint8Array>(COMPACT_EVERY_N_OPS - 2).fill(unrelated),
    ], author);
    const before = relay.store.usageBytes(account, "created");
    const bytesWithoutSidecar = relay.store.latestSnapshot(account, docId, pageId)!.bytes.length;
    relay.store.setUserQuota(account, "created", before + unrelated.length + bytesWithoutSidecar);

    const accepted = await relay.client.appendOps(docId, pageId, [unrelated], author);
    expect(accepted.firstSeq).toBe(accepted.lastSeq);
    expect(relay.store.latestSnapshotSeq(account, docId, pageId)).toBe(first);
    expect(relay.store.latestOpSeq(account, docId, pageId)).toBe(accepted.lastSeq);
    expect(relay.store.usageBytes(account, "created")).toBe(before + unrelated.length);

    relay.store.setUserQuota(account, "created", 0);
    await relay.client.appendOps(docId, pageId, [unrelated], author);
    expect(relay.store.latestSnapshotSeq(account, docId, pageId)).toBeGreaterThan(first);
    await relay.client.appendOps(docId, pageId, [encodeOp(add)], author);
    expect(liveLines((await relay.get()).bytes)).toHaveLength(0);
  } finally { relay.close(); }
});

test("an ambiguous author table in a routine checkpoint cannot clear earlier verified erase evidence", async () => {
  const relay = open(":memory:");
  try {
    const { blank, add } = draw();
    pinBlank(relay, blank);
    await relay.client.appendOps(docId, pageId, [encodeOp({ op: "tombstone", id: add.id })], author);
    const ambiguous = RmDocument.parse(blank);
    const authors = ambiguous.blocks.find(block => block.type === "authorIds")!;
    authors.authors.set(2, author.toUpperCase());
    await relay.client.putSnapshot(docId, pageId, encodeSnapshot(ambiguous.serialize(), { shapes: [] }));
    const unproven = { author, clock: add.id.clock + 1 };
    await relay.client.appendOps(docId, pageId, [encodeOp({
      op: "tombstone", id: unproven,
    })], author);
    relay.store.compact(account, docId, pageId);

    // New evidence from the ambiguous checkpoint is ineligible. The first
    // erase was verified before it and still must win over this delayed add.
    await relay.client.putSnapshot(docId, pageId, encodeSnapshot(blank, { shapes: [] }));
    await relay.client.appendOps(docId, pageId, [encodeOp(add)], author);
    expect(liveLines((await relay.get()).bytes)).toHaveLength(0);
    await relay.client.appendOps(docId, pageId, [encodeOp({ ...add, id: unproven })], author);
    expect(liveLines((await relay.get()).bytes)).toHaveLength(1);
  } finally { relay.close(); }
});

test("legacy checkpoint bytes and usage survive the additive schema migration", async () => {
  const dir = mkdtempSync(join(tmpdir(), "weft-checkpoint-old-schema-"));
  const dbPath = join(dir, "relay.sqlite");
  let relay = open(dbPath);
  try {
    const { blank, add } = draw();
    const snapshotSeq = pinBlank(relay, blank);
    const checkpoint = relay.store.getSnapshotBytes(account, docId, pageId, snapshotSeq);
    const before = await relay.get();
    const usage = relay.store.usageBytes(account, "created");
    relay.close();
    const legacy = new Database(dbPath);
    try {
      for (const event of ["ai", "ad", "au"]) legacy.run(`DROP TRIGGER page_snapshots_usage_${event}`);
      legacy.run("ALTER TABLE page_snapshots DROP COLUMN unmatched_ink_erases");
    } finally { legacy.close(); }
    relay = open(dbPath);
    expect(await relay.get()).toEqual(before);
    expect(relay.store.getSnapshotBytes(account, docId, pageId, snapshotSeq)).toEqual(checkpoint);
    expect(relay.store.usageBytes(account, "created")).toBe(usage);
    await relay.client.appendOps(docId, pageId, [encodeOp({ op: "tombstone", id: add.id })], author);
    relay.store.compact(account, docId, pageId);
    await relay.client.appendOps(docId, pageId, [encodeOp(add)], author);
    expect(liveLines((await relay.get()).bytes)).toHaveLength(0);
  } finally {
    relay.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a fresh browser adopts the folded delayed add without changing the append receipt range", async () => {
  const relay = open(":memory:");
  const { add, blank } = draw();
  let browser: OfflineSession | undefined;
  try {
    pinBlank(relay, blank);
    await relay.client.appendOps(docId, pageId, [encodeOp({ op: "tombstone", id: add.id })], author);
    const compacted = relay.store.compact(account, docId, pageId);
    browser = await OfflineSession.open(new MemoryStorage(), relay.client, docId, pageId, {
      clientId: "fresh-browser", authorUuid: "33333333-5555-4555-8555-555555555555", onPatch: () => {},
    });
    await browser.reconcile();
    const unrelated = encodeOp({ op: "delete-object", id: "shape:unrelated", version: { ts: 1, actor: author } });
    const before = await relay.client.appendOps(docId, pageId, [unrelated], author);
    expect(relay.store.latestSnapshot(account, docId, pageId)!.seq).toBe(compacted.snapshotSeq);

    const receipt = await relay.client.appendOps(docId, pageId, [encodeOp(add), unrelated], author);
    expect(receipt).toEqual({ firstSeq: before.lastSeq + 1, lastSeq: before.lastSeq + 2 });
    const folded = relay.store.latestSnapshot(account, docId, pageId)!;
    expect(folded.seq).toBeGreaterThan(compacted.snapshotSeq!);
    expect(folded.opSeq).toBe(receipt.lastSeq);
    await browser.reconcile();
    expect(liveLines(browser.document.serialize())).toHaveLength(0);
    expect(browser.document.blocks.some(block => block.type === "sceneLineItem" && block.deletedLength === 1)).toBe(true);
    expect(liveLines((await relay.get()).bytes)).toHaveLength(0);
  } finally {
    browser?.dispose();
    relay.close();
  }
});

test("a denied delayed-add checkpoint leaves the operation range and scope quota unchanged", async () => {
  const relay = open(":memory:");
  try {
    const { add, blank } = draw();
    pinBlank(relay, blank);
    await relay.client.appendOps(docId, pageId, [encodeOp({ op: "tombstone", id: add.id })], author);
    const before = relay.store.compact(account, docId, pageId);
    const usage = relay.store.usageBytes(account, "created");
    const wire = encodeOp(add);
    relay.store.setUserQuota(account, "created", usage + wire.length);
    const request = () => relay.request(endpoint + "/ops", {
      method: "POST", headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ author, ops: [Buffer.from(wire).toString("base64")] }),
    });
    const denied = await request();
    expect(denied.status).toBe(507);
    expect((await denied.json()).reason).toBe("quota");
    expect(relay.store.latestOpSeq(account, docId, pageId)).toBe(before.head);
    expect(relay.store.latestSnapshot(account, docId, pageId)!.seq).toBe(before.snapshotSeq);
    expect(relay.store.usageBytes(account, "created")).toBe(usage);

    relay.store.setUserQuota(account, "created", null);
    const retry = await request();
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual({ firstSeq: before.head + 1, lastSeq: before.head + 1 });
    expect(liveLines((await relay.get()).bytes)).toHaveLength(0);
  } finally { relay.close(); }
});

test.each(["ordinary", "rewind-by-op", "rewind-by-checkpoint"] as const)(
  "%s checkpoint rejects new erase metadata beyond the retained quota", async mode => {
    const relay = open(":memory:");
    try {
      const { blank, add } = draw();
      pinBlank(relay, blank);
      const erased = await relay.client.appendOps(docId, pageId, [encodeOp({ op: "tombstone", id: add.id })], author);
      const compacted = relay.store.compact(account, docId, pageId);
      const snapshot = relay.store.latestSnapshot(account, docId, pageId)!;
      const usage = relay.store.usageBytes(account, "created");
      // Include the small rewind marker, but leave too little room for a
      // second stored copy of the unresolved erase.
      const markerBytes = mode === "ordinary" ? 0 : Buffer.byteLength(JSON.stringify({ op: "revert-marker", toSeq: erased.lastSeq }));
      relay.store.setUserQuota(account, "created", usage + snapshot.bytes.length + markerBytes + 16);
      const changes = relay.store.changesSince(account, 0);
      const prior = await relay.get();
      const response = mode === "ordinary"
        ? await relay.request(endpoint + "/snapshot", { method: "PUT", headers: { ...auth, "x-base-revision": prior.revision },
            body: snapshot.bytes as Uint8Array<ArrayBuffer> })
        : await relay.request(endpoint + "/revert", { method: "POST",
            headers: { ...auth, "content-type": "application/json" },
            body: JSON.stringify(mode === "rewind-by-op" ? { toSeq: erased.lastSeq } : { toSnapshot: compacted.snapshotSeq }) });
      expect(response.status).toBe(507);
      expect((await response.json()).reason).toBe("quota");
      expect(await relay.get()).toEqual(prior);
      expect(relay.store.latestOpSeq(account, docId, pageId)).toBe(compacted.head);
      expect(relay.store.changesSince(account, 0)).toEqual(changes);
      expect(relay.store.usageBytes(account, "created")).toBe(usage);
    } finally { relay.close(); }
  },
);

test("replacing a pruned erase checkpoint uses its actual retained size", async () => {
  const relay = open(":memory:");
  try {
    const { blank, add } = draw();
    pinBlank(relay, blank);
    await relay.client.appendOps(docId, pageId, [encodeOp({ op: "tombstone", id: add.id })], author);
    relay.store.compact(account, docId, pageId);
    const packet = relay.store.latestSnapshot(account, docId, pageId)!.bytes;
    for (let index = 0; index < SNAPSHOT_KEEP; index++) {
      relay.store.putSnapshotMerged(account, docId, pageId, packet);
    }
    const previous = await relay.get();
    const before = relay.store.usageBytes(account, "created");
    relay.store.setUserQuota(account, "created", before + packet.length + 20);
    expect((await relay.request(endpoint + "/snapshot", {
      method: "PUT", headers: { ...auth, "x-base-revision": previous.revision },
      body: packet as Uint8Array<ArrayBuffer>,
    })).status).toBe(200);
    expect(relay.store.usageBytes(account, "created")).toBe(before);
  } finally { relay.close(); }
});

test("an erase for an already-known group does not block a later unrelated checkpoint", async () => {
  const relay = open(":memory:");
  try {
    const doc = RmDocument.empty(author);
    doc.createLayer("Existing", { authorUuid: author });
    const group = doc.blocks.find(block => block.type === "sceneGroupItem")!;
    pinBlank(relay, doc.serialize());
    await relay.client.appendOps(docId, pageId, [encodeOp({ op: "tombstone", id: idToOpRef(doc, group.itemId) })], author);
    relay.store.compact(account, docId, pageId);
    const checkpoint = await relay.get();
    const unrelated = RmDocument.parse(checkpoint.bytes);
    unrelated.createLayer("Later", { authorUuid: author });
    expect((await relay.request(endpoint + "/snapshot", {
      method: "PUT", headers: { ...auth, "x-base-revision": checkpoint.revision },
      body: encodeSnapshot(unrelated.serialize(), { shapes: [] }) as Uint8Array<ArrayBuffer>,
    })).status).toBe(200);
    expect(RmDocument.parse((await relay.get()).bytes).layers().map(layer => layer.label)).toContain("Later");
  } finally { relay.close(); }
});

test("an invalid native checkpoint is still rejected when the operation tail is empty", () => {
  const relay = open(":memory:");
  try {
    relay.store.putSnapshot(account, docId, pageId, encodeSnapshot(Uint8Array.of(1, 2, 3), { shapes: [] }));
    expect(() => relay.store.reconstructDevicePage(account, docId, pageId)).toThrow();
  } finally { relay.close(); }
});

test("an unrelated opaque append keeps its exact bytes and does not force a checkpoint", async () => {
  const relay = open(":memory:");
  try {
    const { blank, add } = draw();
    pinBlank(relay, blank);
    await relay.client.appendOps(docId, pageId, [encodeOp({ op: "tombstone", id: add.id })], author);
    const checkpoint = relay.store.compact(account, docId, pageId);
    const opaque = Uint8Array.of(0xff, 0, 0x55);
    const range = await relay.client.appendOps(docId, pageId, [opaque], author);
    expect(range).toEqual({ firstSeq: checkpoint.head + 1, lastSeq: checkpoint.head + 1 });
    expect(relay.store.latestSnapshotSeq(account, docId, pageId)).toBe(checkpoint.snapshotSeq!);
    const ops = await relay.client.opsSince(docId, pageId, checkpoint.head);
    expect(ops.map(op => op.op)).toEqual([opaque]);
  } finally { relay.close(); }
});

test.each([
  ["unknown JSON predecessor", new TextEncoder().encode('{"op":"future-page-property","value":"rotated"}'), "publisher"],
  ["opaque predecessor", Uint8Array.of(255, 0, 5), "publisher"],
  ["invalid predecessor with known opcode", new TextEncoder().encode('{"op":"delete-object","id":"shape:x","version":null}'), "rewind"],
  ["invalid rendered overlay predecessor", new TextEncoder().encode(
    '{"op":"upsert-object","id":"shape:x","objType":"geo","transform":{"x":2,"y":1,"rotation":0},"version":{"ts":1,"actor":"web"},"rendered":[null]}',
  ), "rewind"],
  ["unknown operation in the same batch", new TextEncoder().encode('{"op":"future-action"}'), "retry"],
] as const)("a forced checkpoint refuses an %s without consuming the range", async (_name, opaque, recovery) => {
  const relay = open(":memory:");
  try {
    const { blank, add } = draw();
    pinBlank(relay, blank);
    await relay.client.appendOps(docId, pageId, [encodeOp({ op: "tombstone", id: add.id })], author);
    relay.store.compact(account, docId, pageId);
    const previous = recovery === "retry" ? undefined : await relay.client.appendOps(docId, pageId, [opaque], author);
    const checkpoint = (await relay.client.getSnapshot(docId, pageId))!;
    const originalTail = await relay.client.opsSince(docId, pageId, checkpoint.opSeq, checkpoint.seq);
    expect(originalTail.map(({ seq, op }) => ({ seq, op }))).toEqual(previous ? [{ seq: previous.lastSeq, op: opaque }] : []);
    const head = relay.store.latestOpSeq(account, docId, pageId);
    const changes = relay.store.latestChangeSeq(account);
    const usage = relay.store.usageBytes(account, "created");
    const wires = previous ? [encodeOp(add)] : [opaque, encodeOp(add)];
    for (let retry = 0; retry < 2; retry++) {
      const res = await relay.request(endpoint + "/ops", {
        method: "POST", headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ author, ops: wires.map(wire => Buffer.from(wire).toString("base64")) }),
      });
      expect(res.status).toBe(422);
      expect(await res.json()).toEqual({ error: "unresolved-checkpoint-fold" });
    }
    const after = (await relay.client.getSnapshot(docId, pageId))!;
    expect(after).toEqual(checkpoint);
    expect(relay.store.latestOpSeq(account, docId, pageId)).toBe(head);
    expect(relay.store.latestChangeSeq(account)).toBe(changes);
    expect(relay.store.usageBytes(account, "created")).toBe(usage);
    expect(await relay.client.opsSince(docId, pageId, after.opSeq, after.seq)).toEqual(originalTail);

    if (recovery === "publisher") {
      // Only a publisher-supplied checkpoint can advance the opaque range.
      await relay.client.putSnapshot(docId, pageId, encodeSnapshot(blank, { shapes: [] }));
    } else if (recovery === "rewind") {
      relay.store.revertToSnapshot(account, docId, pageId, checkpoint.seq);
    }
    await relay.client.appendOps(docId, pageId, [encodeOp(add)], author);
    expect(liveLines((await relay.get()).bytes)).toHaveLength(0);
  } finally { relay.close(); }
});

test("guarded op batches keep their exact receipt when a delayed add forces a native checkpoint", async () => {
  const dir = mkdtempSync(join(tmpdir(), "weft-checkpoint-op-receipt-"));
  const dbPath = join(dir, "relay.sqlite");
  const authority = crypto.randomUUID();
  let relay = open(dbPath, authority);
  try {
    const { blank, add } = draw();
    pinBlank(relay, blank);
    await relay.client.appendOps(docId, pageId, [encodeOp({ op: "tombstone", id: add.id })], author);
    const before = relay.store.compact(account, docId, pageId);
    const snapshotBase = before.snapshotSeq!;
    const receiptStorage = saveReceiptBytes(account, docId, pageId);
    const originalUsage = relay.store.usageBytes(account, "created");
    const ops = [encodeOp(add)];
    const body = JSON.stringify({ baseSeq: snapshotBase, batch: { author, ops: ops.map(op => Buffer.from(op).toString("base64")) } });
    const id = crypto.randomUUID();
    const headers = { ...auth, "content-type": "application/json", "x-op-batch-id": id, "x-weft-save-epoch": authority };
    const put = (bytes = body) => relay.request(endpoint + "/ops-batch", { method: "POST", headers, body: bytes });

    relay.store.setUserQuota(account, "created", originalUsage + ops[0]!.length + receiptStorage);
    expect((await put()).status).toBe(507);
    expect(relay.store.latestOpSeq(account, docId, pageId)).toBe(before.head);
    expect(relay.store.latestSnapshotSeq(account, docId, pageId)).toBe(snapshotBase);
    const future = Buffer.from('{"op":"future-action"}').toString("base64");
    relay.store.setUserQuota(account, "created", 0);
    const refused = await put(JSON.stringify({
      baseSeq: snapshotBase, batch: { author, ops: [future, Buffer.from(ops[0]!).toString("base64")] },
    }));
    expect(refused.status).toBe(422);
    expect(await refused.json()).toEqual({ error: "unresolved-checkpoint-fold" });

    const accepted = await put();
    expect(accepted.status).toBe(200);
    expect(accepted.headers.get("x-op-batch-id")).toBe(id);
    const receipt = await accepted.json();
    expect(receipt).toEqual({ firstSeq: before.head + 1, lastSeq: before.head + 1 });
    const current = (await relay.client.getSnapshot(docId, pageId))!;
    expect(current.seq).toBeGreaterThan(snapshotBase);
    expect(current.opSeq).toBe(before.head + 1);
    const native = await relay.get();
    expect(liveLines(native.bytes)).toHaveLength(0);
    const retainedUsage = relay.store.usageBytes(account, "created");
    relay.store.setUserQuota(account, "created", retainedUsage);
    relay.close();
    relay = open(dbPath, crypto.randomUUID());

    const retried = await put();
    expect(retried.status).toBe(200);
    expect(await retried.json()).toEqual(receipt);
    expect(await relay.get()).toEqual(native);
    expect(relay.store.usageBytes(account, "created")).toBe(retainedUsage);
  } finally {
    relay.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a forced checkpoint refuses an opaque legacy overlay without changing it or its tail", async () => {
  const relay = open(":memory:");
  try {
    const { blank, add } = draw();
    pinBlank(relay, blank);
    await relay.client.appendOps(docId, pageId, [encodeOp({ op: "tombstone", id: add.id })], author);
    relay.store.compact(account, docId, pageId);
    const opaque = encodeSnapshot(blank, { shapes: [null as never] });
    await relay.client.putSnapshot(docId, pageId, opaque);
    const unrelated = encodeOp({ op: "delete-object", id: "shape:unrelated", version: { actor: author, ts: 1 } });
    await relay.client.appendOps(docId, pageId, [unrelated], author);
    const checkpoint = (await relay.client.getSnapshot(docId, pageId))!;
    expect(checkpoint.bytes).toEqual(opaque);
    const tail = await relay.client.opsSince(docId, pageId, checkpoint.opSeq, checkpoint.seq);

    const res = await relay.request(endpoint + "/ops", {
      method: "POST", headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ author, ops: [Buffer.from(encodeOp(add)).toString("base64")] }),
    });
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ error: "unresolved-checkpoint-fold" });
    expect(await relay.client.getSnapshot(docId, pageId)).toEqual(checkpoint);
    expect(await relay.client.opsSince(docId, pageId, checkpoint.opSeq, checkpoint.seq)).toEqual(tail);
  } finally { relay.close(); }
});

test("native limits hold a forced fold without consuming its operation range", async () => {
  const relay = open(":memory:");
  try {
    const { blank, add } = draw();
    pinBlank(relay, blank);
    await relay.client.appendOps(docId, pageId, [encodeOp({ op: "tombstone", id: add.id })], author);
    relay.store.compact(account, docId, pageId);
    const saturated = RmDocument.parse((await relay.get()).bytes);
    for (let i = 1; saturated.authorTable().size < 255; i++) {
      saturated.resolveAuthor(`aaaaaaaa-aaaa-4aaa-8aaa-${i.toString(16).padStart(12, "0")}`);
    }
    await relay.client.putSnapshot(docId, pageId, encodeSnapshot(saturated.serialize(), { shapes: [] }));
    await relay.client.appendOps(docId, pageId, [encodeOp({
      op: "tombstone", id: { author: "ffffffff-ffff-4fff-8fff-ffffffffffff", clock: 99 },
    })], author);
    const checkpoint = (await relay.client.getSnapshot(docId, pageId))!;
    const tail = await relay.client.opsSince(docId, pageId, checkpoint.opSeq, checkpoint.seq);
    const before = relay.store.latestChangeSeq(account);
    const rejected = await relay.request(endpoint + "/ops", {
      method: "POST", headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ author, ops: [Buffer.from(encodeOp(add)).toString("base64")] }),
    });
    expect(rejected.status).toBe(422);
    expect(await rejected.json()).toEqual({ error: "unresolved-checkpoint-fold" });
    expect(await relay.client.getSnapshot(docId, pageId)).toEqual(checkpoint);
    expect(await relay.client.opsSince(docId, pageId, checkpoint.opSeq, checkpoint.seq)).toEqual(tail);
    expect(relay.store.latestChangeSeq(account)).toBe(before);
  } finally { relay.close(); }
});

test("a guarded snapshot charges retained erase metadata and preserves an accepted receipt", async () => {
  const authority = crypto.randomUUID();
  const relay = open(":memory:", authority);
  try {
    const { blank, add } = draw();
    const first = pinBlank(relay, blank);
    await relay.client.appendOps(docId, pageId, [encodeOp({ op: "tombstone", id: add.id })], author);
    const packet = encodeSnapshot((await relay.get()).bytes, { shapes: [] }) as Uint8Array<ArrayBuffer>;
    const usageBefore = relay.store.usageBytes(account, "created");
    const id = crypto.randomUUID();
    const put = () => relay.request(endpoint + "/snapshot", {
      method: "POST", body: packet,
      headers: { ...auth, "x-weft-save-epoch": authority, "x-snapshot-publication-id": id, "x-snapshot-base-seq": String(first) },
    });
    relay.store.setUserQuota(account, "created", usageBefore + packet.length + saveReceiptBytes(account, docId, pageId));
    expect((await put()).status).toBe(507);
    expect(relay.store.latestSnapshotSeq(account, docId, pageId)).toBe(first);
    expect(relay.store.usageBytes(account, "created")).toBe(usageBefore);

    relay.store.setUserQuota(account, "created", 0);
    const accepted = await put();
    expect(accepted.status).toBe(200);
    const receipt = await accepted.json();
    await relay.client.appendOps(docId, pageId, [encodeOp(add)], author);
    expect(liveLines((await relay.get()).bytes)).toHaveLength(0);
    const retainedUsage = relay.store.usageBytes(account, "created");
    relay.store.setUserQuota(account, "created", retainedUsage);
    const retried = await put();
    expect(retried.status).toBe(200);
    expect(await retried.json()).toEqual(receipt);
    expect(relay.store.usageBytes(account, "created")).toBe(retainedUsage);
  } finally { relay.close(); }
});

test("one checkpoint preserves ink erase and text lineage through truncation, rewind, and all three receipts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "weft-both-checkpoint-sidecars-"));
  const dbPath = join(dir, "relay.sqlite");
  const authority = crypto.randomUUID();
  const options = { nativeTextConvergence: true };
  let relay = open(dbPath, authority, options);
  const inspect = new Database(dbPath);
  const metadata = (seq = relay.store.latestSnapshotSeq(account, docId, pageId)) => inspect.query<
    { size: number; text_lineage: string | null; unmatched_ink_erases: string | null }, [number]
  >("SELECT size, text_lineage, unmatched_ink_erases FROM page_snapshots WHERE seq=?").get(seq)!;
  const sidecars = (seq?: number) => {
    const { text_lineage, unmatched_ink_erases } = metadata(seq);
    return { text_lineage, unmatched_ink_erases };
  };
  try {
    const { blank, add } = draw();
    const original = RmDocument.parse(blank);
    createRootText(original);
    const anchor = insertText(original, null, "AZ", { authorUuid: author });
    const base = pinBlank(relay, original.serialize());
    const revision = (await relay.get()).revision;
    const web = RmDocument.parse(original.serialize());
    const tablet = RmDocument.parse(original.serialize());
    insertText(web, anchor, "browser", { authorUuid: "77777777-7777-4777-8777-777777777777" });
    insertText(tablet, anchor, "tablet", { authorUuid: author });
    relay.store.putSnapshotMerged(account, docId, pageId, encodeSnapshot(web.serialize(), { shapes: [] }), revision);
    relay.store.applyDevicePut(account, docId, pageId, tablet.serialize(), revision);
    expect(metadata().text_lineage).toBeTruthy();
    const erased = relay.store.appendOps(account, docId, pageId, [encodeOp({ op: "tombstone", id: add.id })], author);
    const originalBoth = relay.store.compact(account, docId, pageId).snapshotSeq!;
    const expected = sidecars(originalBoth);
    expect(expected.unmatched_ink_erases).toBe(JSON.stringify([add.id]));
    expect(expected.text_lineage).toBeTruthy();
    expect(sidecars(base)).toEqual({ unmatched_ink_erases: null, text_lineage: null });

    relay.store.appendOps(account, docId, pageId, [encodeOp({
      op: "delete-object", id: "shape:unused", version: { actor: author, ts: 1 },
    })], author);
    const compacted = relay.store.compact(account, docId, pageId, { keepAll: false, keepRecentOps: 0 });
    expect(compacted.opsTruncated).toBe(1);
    expect(sidecars()).toEqual(expected);
    relay.store.revertTo(account, docId, pageId, erased.lastSeq);
    expect(sidecars()).toEqual(expected);
    relay.store.revertToSnapshot(account, docId, pageId, originalBoth);
    expect(sidecars()).toEqual(expected);

    const predecessor = relay.store.latestSnapshot(account, docId, pageId)!;
    const snapshot = new Uint8Array(predecessor.bytes);
    const usage = relay.store.usageBytes(account, "created");
    const { text_lineage, unmatched_ink_erases } = expected;
    const largestField = Math.max(Buffer.byteLength(text_lineage!), Buffer.byteLength(unmatched_ink_erases!));
    const id = crypto.randomUUID();
    const save = () => relay.request(endpoint + "/snapshot", {
      method: "POST", body: snapshot,
      headers: { ...auth, connection: "close", "x-weft-save-epoch": authority, "x-snapshot-publication-id": id,
        "x-snapshot-base-seq": String(predecessor.seq) },
    });
    // The body, receipt and either sidecar fit individually. Together their
    // retained size crosses the same account cap inside the guarded commit.
    relay.store.setUserQuota(account, "created", usage + snapshot.length + saveReceiptBytes(account, docId, pageId) + largestField);
    expect((await save()).status).toBe(507);
    expect(relay.store.usageBytes(account, "created")).toBe(usage);
    expect(relay.store.latestSnapshotSeq(account, docId, pageId)).toBe(predecessor.seq);
    relay.store.setUserQuota(account, "created", null);
    const accepted = await save();
    expect(accepted.status).toBe(200);
    const receipt = await accepted.json();
    expect(sidecars()).toEqual(expected);
    const photo = await publishPhoto(relay);
    expect(sidecars()).toEqual(expected);

    const preCapture = await relay.get();
    const capture = RmDocument.parse(preCapture.bytes);
    capture.appendLine({
      kind: "line", tool: Pen.BALLPOINT_2, color: PenColor.BLACK, thicknessScale: 2, startingLength: 0,
      timestamp: crdtId(0, 0), moveId: null,
      points: [20, 30].map(x => ({ x, y: 70, width: 30, speed: 0, pressure: 128, direction: 0 })),
    }, { authorUuid: "88888888-8888-4888-8888-888888888888" });
    const capturedBytes = new Uint8Array(capture.serialize());
    const device = relay.store.mintDeviceToken(account, "same capture owner");
    const other = relay.store.mintDeviceToken(account, "separate device");
    const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
    const uploadCapture = (token?: string) => relay.request(endpoint + "/rm-with-history", {
      method: "PUT", body: capturedBytes,
      headers: {
        ...(token ? { "x-device-token": token } : auth), connection: "close",
        "x-base-revision": preCapture.revision, "x-weft-native-base-sha256": sha256(preCapture.bytes),
      },
    });
    const seen = await relay.request(endpoint + "/rm", {
      headers: { "x-device-token": device, "x-weft-native-history": "1" },
    });
    expect(sha256(await seen.bytes())).toBe(sha256(preCapture.bytes));
    const preCaptureUsage = relay.store.usageBytes(account, "created");
    expect((await uploadCapture()).status).toBe(403);
    const captureSave = await uploadCapture(device);
    expect(captureSave.status).toBe(200);
    const captureReceipt = await captureSave.json();
    expect(captureReceipt.nativeSha256).toBe(sha256(capturedBytes));
    expect(relay.store.usageBytes(account, "created") - preCaptureUsage).toBeGreaterThan(saveReceiptBytes(account, docId, pageId));
    relay.store.compact(account, docId, pageId);
    expect(sidecars()).toEqual(expected);
    const charged = relay.store.usageBytes(account, "created");
    relay.close();
    const nextAuthority = crypto.randomUUID();
    relay = open(dbPath, nextAuthority, options);
    expect(relay.store.usageBytes(account, "created")).toBe(charged);
    relay.store.setUserQuota(account, "created", charged);
    expect(await (await save()).json()).toEqual(receipt);
    expect(await (await photo.request(relay)).json()).toEqual({ ...photo.receipt, authority: nextAuthority });
    // A separate device cannot reuse the first writer’s receipt under the cap.
    expect((await uploadCapture(other)).status).toBe(507);
    expect(await (await uploadCapture(device)).json()).toEqual({ ...captureReceipt, revision: (await relay.get()).revision });
    expect(sidecars()).toEqual(expected);
    expect(relay.store.usageBytes(account, "created")).toBe(charged);
    relay.store.setUserQuota(account, "created", null);

    const retainedAliases = relay.store.guardedTextAliases(account, docId, pageId, relay.store.latestSnapshotSeq(account, docId, pageId));
    await relay.client.appendOps(docId, pageId, [encodeOp(add)], author);
    const current = RmDocument.parse((await relay.get()).bytes);
    expect(liveLines(current.serialize()).map(block => block.type === "sceneLineItem" && block.line?.points[0]?.x)).toEqual([20]);
    expect(metadata().unmatched_ink_erases).toBeNull();
    expect(metadata().text_lineage).toBe(text_lineage);
    expect(relay.store.guardedTextAliases(account, docId, pageId, relay.store.latestSnapshotSeq(account, docId, pageId)))
      .toEqual(retainedAliases);
    const labels = linearizeRootText(current.tree().rootText!).flatMap(paragraph => paragraph.spans.map(span => span.text)).join("");
    expect(labels).toBe("AtabletbrowserZ");
    expect([...current.tree().walk()].filter(([, item]) => item.kind === "image")).toHaveLength(1);
  } finally {
    inspect.close();
    relay.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

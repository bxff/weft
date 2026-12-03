import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { RmDocument } from "@weft/rm-format";
import { encodeSnapshot, type DocumentInfo } from "@weft/sync-engine";
import { pdfObjects } from "../../../e2e/pdf-fixture";
import { startCloud, type CloudServer } from "../src/server";

function pdf(widths: number[]) {
  return pdfObjects([
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${widths.map((_, i) => `${i+3} 0 R`).join(" ")}] /Count ${widths.length} >>`,
    ...widths.map(width => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} 120] /Resources <<>> >>`),
  ]);
}

function withPhotoRegistry(native: Uint8Array) {
  const page = RmDocument.parse(native);
  page.blocks.push({ type: "sceneImageInfo", version: { min: 1, current: 3 }, extraData: new Uint8Array(),
    images: [{ uuid: crypto.randomUUID(), filename: { value: "photo.png", timestamp: { part1: 1, part2: 2 } },
      flags: { value: new Uint8Array([17, 0]), timestamp: { part1: 1, part2: 2 } } }] });
  return page;
}

type ImportedBook = DocumentInfo & { create?: boolean; importedPdfSha256?: string; importedPdfPageCount?: number; pdfPageMapVerified?: boolean };

let server: CloudServer;
const user = "pdf-owner";
function start() {
  server = startCloud({ port: 0, db: ":memory:" });
  const post = (path: string, body: BodyInit, uid = user) =>
    server.fetch(new Request("http://relay" + path, { method: "POST", body, headers: { authorization: "Bearer dev:" + uid } }));
  const store = server.store;
  const docs = (): ImportedBook[] => JSON.parse(store.getDocuments(user)).documents;
  const draft = async (widths: number[], query = "") => {
    const r = await post("/api/documents/import?format=pdf&name=Draft" + query, pdf(widths));
    expect(r.status).toBe(200);
    const { id } = await r.json();
    return docs().find(d => d.id === id)!;
  };
  const preview = async (id: string, revision: Uint8Array) => {
    const r = await post(`/api/documents/${id}/revision/preview`, revision);
    expect(r.status).toBe(200);
    return r.json();
  };
  const commit = (id: string, revision: Uint8Array, token: string, choices: unknown, uid = user) => {
    const form = new FormData();
    form.set("pdf", new Blob([revision]), "v2.pdf");
    form.set("choices", JSON.stringify(choices));
    return post(`/api/documents/${id}/revision?token=${token}&name=Revised`, form, uid);
  };
  return { post, draft, preview, commit, store, docs };
}
let priorDevUser: string | undefined;
beforeEach(() => {
  priorDevUser = process.env.CLOUD_DEV_USER;
  process.env.CLOUD_DEV_USER = "1";
});
afterEach(() => {
  server?.stop();
  if (priorDevUser === undefined) delete process.env.CLOUD_DEV_USER;
  else process.env.CLOUD_DEV_USER = priorDevUser;
});

test("PDF import is replayable and the source survives source rotation and inventory echoes", async () => {
  const { draft, store, post, docs } = start();
  const requestId = crypto.randomUUID();
  const original = await draft([100,200], "&requestId=" + requestId);
  expect((await draft([100,200], "&requestId=" + requestId)).id).toBe(original.id);
  expect((await post("/api/documents/import?format=pdf&requestId=" + requestId, pdf([50]))).status).toBe(409);
  expect(docs()).toHaveLength(1);
  expect(original).toMatchObject({ type: "pdf", importedPdfPageCount: 2, create: true, pdfPageMapVerified: true });
  expect(original.pages.map(p => p.fileIndex)).toEqual([0,1]);
  expect(store.getFile(user, original.id)).toEqual(new Uint8Array(pdf([100,200])));
  const { create, importedPdfSha256, importedPdfPageCount, ...echo } = original;
  const tablet = store.mintDeviceToken(user, "First tablet");
  const sibling = store.mintDeviceToken(user, "Second tablet");
  const listFor = async (credential: string) => {
    const response = await server.fetch(new Request("http://relay/api/documents", {headers: {"x-device-token": credential}}));
    return (await response.json()).documents.find((d: {id: string}) => d.id === original.id);
  };
  const echoResponse = await server.fetch(new Request("http://relay/api/documents", {
    method: "PUT", headers: { "x-device-token": tablet, "content-type": "application/json" },
    body: JSON.stringify({ documents: [{ ...echo, lastModified: original.lastModified + 1 }] }),
  }));
  expect(echoResponse.status).toBe(200);
  expect(docs()[0]).toMatchObject({ create, importedPdfSha256, importedPdfPageCount });
  expect((await listFor(tablet)).create).toBeUndefined();
  expect((await listFor(sibling)).create).toBe(true);
  store.mergeDocuments(user, JSON.stringify({ documents: [{ id: "hot", lastOpened: Date.now()+10000 }] }), null);
  expect(store.putFile(user, "hot", pdf([10]), "application/pdf", pdf([100,200]).length)).toBe(false);
  expect(store.deleteFile(user, original.id)).toBe(0);
  const overwrite = await server.fetch(new Request(`http://relay/api/documents/${original.id}/file`, {
    method: "PUT", headers: { authorization: "Bearer dev:" + user, "content-type": "application/pdf" }, body: pdf([99]),
  }));
  expect(overwrite.status).toBe(409);
});

test("revision copies current native ink and folded overlay by PDF index without changing the original", async () => {
  const { draft, preview, commit, store, docs } = start();
  const original = await draft([100,200,300]);
  const first = original.pages[0].id;
  const native = readFileSync(new URL("../../../fixtures/ferrari-bridge-real-page.rm", import.meta.url));
  const overlay = { shapes: [{ shapeId: "shape:ink", kind: "draw-native" as const, props: {}, x: 3, y: 2,
    rotation: 0, state: "live" as const, rendered: [] }] };
  store.putSnapshot(user, original.id, first, encodeSnapshot(native, overlay), false, 0);
  const zoom = { mode: "customFit", orientation: "landscape", pageWidth: 1600, pageHeight: 1200,
    scale: 2, centerX: 300, centerY: 400 };
  store.mergeDocuments(user, JSON.stringify({ documents: [{ ...original, zoom, orientation: "landscape" }] }), null);
  const before = store.reconstructDevicePage(user, original.id, first);
  const revision = pdf([300,111,100,101]);
  const plan = await preview(original.id, revision);
  expect(plan.matches).toEqual([2,null,0]);
  expect(plan.oldIndices).toEqual([0,1,2]);
  expect(plan.pageIds).toEqual(original.pages.map(p => p.id));
  expect(plan.oldSourceSha256).toBe(original.importedPdfSha256);
  const choices = [2,3,0]; // explicit decision for the rewritten second page
  const r = await commit(original.id, revision, plan.token, choices);
  expect(r.status).toBe(200);
  const { id } = await r.json();
  expect(id).not.toBe(original.id);
  const target = docs().find(d => d.id === id)!;
  expect(target.pages).toHaveLength(4);
  expect(target).toMatchObject({ orientation: "landscape", zoom });
  const targetPage = target.pages[2].id;
  expect(store.getPage(user, id, targetPage)!.bytes).toEqual(before.bytes);
  expect(JSON.parse(store.getOverlay(user, id, targetPage)!)).toEqual(overlay);
  expect(store.getPage(user, id, target.pages[3].id)!.bytes).toEqual(store.getPage(user, original.id, original.pages[1].id)!.bytes);
  expect(store.reconstructDevicePage(user, original.id, first)).toEqual(before);
  expect(store.getFile(user, original.id)).toEqual(new Uint8Array(pdf([100,200,300])));
  store.setSyncExclusions(user, [original.id]); // lost reply, original now unavailable
  expect((await (await commit(original.id, revision, plan.token, choices)).json()).id).toBe(id);
  expect(docs()).toHaveLength(2);
});

test("opening the original in the editor preserves a revision plan until its editable content changes", async () => {
  const { draft, preview, commit, store } = start();
  const original = await draft([100, 200]);
  const page = original.pages[1].id;
  const bytes = store.getPage(user, original.id, page)!.bytes;
  const overlay = { shapes: [{ shapeId: "user-note", kind: "text", x: 2, y: 6, props: { text: "review" } }] };
  store.putOverlay(user, original.id, page, JSON.stringify(overlay));
  const revised = pdf([200, 101, 100]);
  const plan = await preview(original.id, revised);
  expect(store.latestSnapshotSeq(user, original.id, page)).toBe(0);
  const open = await server.fetch(new Request(`http://relay/api/documents/${original.id}/pages/${page}/snapshot`, {
    headers: { authorization: "Bearer dev:" + user },
  }));
  expect(open.status).toBe(200);
  expect(store.latestSnapshotSeq(user, original.id, page)).toBeGreaterThan(0);
  expect((await preview(original.id, revised)).token).toBe(plan.token);
  expect((await commit(original.id, revised, plan.token, plan.matches)).status).toBe(200);
  // Changing just the snapshot's overlay must invalidate the old plan even
  // when the legacy native bytes and sidecar still match what was reviewed.
  store.putSnapshot(user, original.id, page, encodeSnapshot(bytes, { shapes: [] }), false, 0);
  expect((await commit(original.id, revised, plan.token, [null, 0])).status).toBe(409);
});

test("unverified and unsynced legacy pages, stale previews, duplicate destinations and quota fail closed", async () => {
  const { draft, preview, commit, post, store, docs } = start();
  const original = await draft([100,100,200]);
  const revision = pdf([200,100,100]);
  let plan = await preview(original.id, revision);
  expect(plan.matches).toEqual([null,null,0]);
  expect((await commit(original.id, revision, plan.token, [1,1,0])).status).toBe(422);
  expect((await commit(original.id, revision, plan.token, [1,2,1])).status).toBe(422);
  expect((await commit(original.id, revision, plan.token, [])).status).toBe(422);
  expect((await commit(original.id, revision, plan.token, [1,null,0], "other-user")).status).toBe(404);
  const first = original.pages[0].id;
  store.putPage(user, original.id, first, store.getPage(user, original.id, first)!.revision,
    RmDocument.empty(crypto.randomUUID()).serialize(), "tablet");
  expect((await commit(original.id, revision, plan.token, [null,null,0])).status).toBe(409);
  plan = await preview(original.id, revision);
  const usage = store.usageBytes(user, "created");
  store.setUserQuota(user, "created", usage + 300);
  const changes = store.changesSince(user, 0);
  expect((await commit(original.id, revision, plan.token, [1,null,0])).status).toBe(507);
  expect(store.changesSince(user, 0)).toEqual(changes);
  expect(store.usageBytes(user, "created")).toBe(usage);
  expect(store.residentSources(user)).toEqual([original.id]);
  expect(docs()).toHaveLength(1);
  const catalog = { ...original, lastModified: Date.now()+100, pages: [
    original.pages[2], { id: "unsynced", fileIndex: 0, lastModified: 9 }, { id: "inserted" },
  ] };
  delete catalog.pdfPageMapVerified;
  store.mergeDocuments(user, JSON.stringify({ documents: [catalog] }), "legacy");
  expect((await post(`/api/documents/${original.id}/revision/preview`, revision)).status).toBe(409);
  catalog.pdfPageMapVerified = true;
  store.mergeDocuments(user, JSON.stringify({ documents: [catalog] }), "updated-tablet");
  plan = await preview(original.id, revision);
  expect(plan.oldIndices).toEqual([2,0,null]);
  expect(plan.matches).toEqual([0,null,null]);
  expect(plan.unavailable).toEqual([false,true,true]);
  expect((await commit(original.id, revision, plan.token, [0,1,null])).status).toBe(422);
});

test("standalone RM import rejects a header-only file, cut blocks and images requiring sidecars", async () => {
  const { post, docs } = start();
  const native = RmDocument.empty(crypto.randomUUID()).serialize();
  for (const bytes of [native.slice(0,43), native.slice(0,-1), Buffer.concat([native, Buffer.of(1)])]) {
    expect((await post("/api/documents/import", bytes)).status).toBe(422);
  }
  const page = withPhotoRegistry(native);
  expect((await post("/api/documents/import", page.serialize())).status).toBe(422);
  expect(docs()).toHaveLength(0);
});

test("copy checks native image bytes and carries only registered sidecars, leaving unrelated photos behind", async () => {
  const { draft, preview, commit, store } = start();
  const doc = await draft([100]);
  const pageId = doc.pages[0].id;
  const current = store.getPage(user, doc.id, pageId)!;
  const native = withPhotoRegistry(current.bytes).serialize();
  store.putPage(user, doc.id, pageId, current.revision, native, "tablet");
  const revision = pdf([100,200]);
  const missing = await preview(doc.id, revision);
  const refused = await commit(doc.id, revision, missing.token, missing.matches);
  expect(refused.status).toBe(409);
  expect((await refused.json()).error).toContain("Original page 1");
  const photo = readFileSync(new URL("../../../fixtures/test-photo.png", import.meta.url));
  store.putAsset(user, doc.id, pageId, "photo.png", photo);
  store.putAsset(user, doc.id, pageId, "unused.png", Buffer.of(1,2,3));
  expect((await commit(doc.id, revision, missing.token, missing.matches)).status).toBe(409);
  const ready = await preview(doc.id, revision);
  const saved = await commit(doc.id, revision, ready.token, ready.matches);
  expect(saved.status).toBe(200);
  const { id } = await saved.json();
  const dest = JSON.parse(store.getDocuments(user)).documents.find((d: {id:string}) => d.id === id).pages[0].id;
  expect(store.getPage(user, id, dest)!.bytes).toEqual(native);
  expect(store.listAssets(user, id, dest)).toEqual(["photo.png"]);
  expect(store.getAsset(user, id, dest, "photo.png")).toEqual(new Uint8Array(photo));
});

test("import rejects a missing, wrong-type, trashed or excluded destination folder under the writer lock", async () => {
  const { draft, post, store } = start();
  const raw = RmDocument.empty(crypto.randomUUID()).serialize();
  const doc = await draft([100]);
  for (const parent of ["missing", "trash", doc.id]) {
    expect((await post("/api/documents/import?parent=" + parent, raw)).status).toBe(409);
  }
  const folder = { id: "folder", parent: "", type: "folder", name: "Shelf", lastModified: 10, pages: [] };
  store.mergeDocuments(user, JSON.stringify({documents:[folder]}), null);
  store.setSyncExclusions(user, [folder.id]);
  expect((await post("/api/documents/import?format=pdf&parent=folder", pdf([100]))).status).toBe(403);
});

test("API keys review revisions in their owner's library; import and tablet credentials stay separate", async () => {
  const { draft, store, docs } = start();
  const book = await draft([100, 200]);
  const revised = pdf([200, 300, 100]);
  const key = store.mintApiKey(user, "reviewer").key;
  const submit = (path: string, headers: Record<string, string>, body: BodyInit = revised) =>
    server.fetch(new Request("http://relay/api/documents/" + path, { method: "POST", headers, body }));
  const path = book.id + "/revision";
  const headers = { "x-api-key": key };
  const preview = await submit(path + "/preview", headers);
  expect(preview.status).toBe(200);
  const plan = await preview.json();
  expect(plan.matches).toEqual([2, 0]);
  expect((await submit(path + "/preview", { "x-api-key": store.mintApiKey("other", "other").key })).status).toBe(404);
  expect((await submit(path + "/preview", { "x-device-token": store.mintDeviceToken(user, "tablet") })).status).toBe(403);
  expect((await submit("import?format=pdf", headers)).status).toBe(403);
  const form = new FormData();
  form.set("pdf", new Blob([revised]), "v2.pdf");
  form.set("choices", JSON.stringify(plan.matches));
  const saved = await submit(path + "?token=" + plan.token, headers, form);
  expect(saved.status).toBe(200);
  expect((await saved.json()).id).not.toBe(book.id);
  expect(docs()).toHaveLength(2);
});

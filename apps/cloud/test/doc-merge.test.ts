/**
 * #50-lite (D11): PUT /api/documents is a per-doc LWW merge by lastModified,
 * not a blind whole-list swap. Pinned here:
 *  - the RACE the feature exists for: a stale daemon push no longer reverts a
 *    newer web rename (and vice versa — newer daemon metadata beats older web);
 *  - ties -> incoming wins (idempotent re-pushes stay no-ops);
 *  - missing/unparseable lastModified = 0 (pre-#50 lists: always-oldest) and
 *    string-vs-number lastModified both parse (daemon sends numbers, web may
 *    send strings);
 *  - absence semantics: ONLY the authoritative writer (daemon device token —
 *    complete tree) deletes by absence; browser/API writers merge-only;
 *  - cycle/dangling parents clamp to root, nothing is lost;
 *  - malformed input (bad JSON, id-less docs) cannot damage the stored list.
 */

import { expect, test } from "bun:test";
import { RmDocument, crdtId, lww, uuidToBytesLE } from "@weft/rm-format";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CloudStore } from "../src/store";

const U = "u";

function freshStore(): CloudStore {
  return new CloudStore(
    join(mkdtempSync(join(tmpdir(), "weft-docmerge-")), "t.db"),
  );
}

type Doc = {
  id: string;
  name: string;
  parent?: string;
  lastModified?: number | string;
  [k: string]: unknown;
};

const DEV = 'd'.repeat(64) // one device's manifest key (multi-tablet: per-device)
function put(s: CloudStore, docs: Doc[], authoritative: boolean | string = false): Doc[] {
  const key = authoritative === true ? DEV : authoritative === false ? null : authoritative;
  const json = s.mergeDocuments(U, JSON.stringify({ documents: docs }), key);
  return (JSON.parse(json) as { documents: Doc[] }).documents;
}

/** Non-tombstoned ids (deletions are LWW tombstones now, not removed rows). */
function liveIds(docs: Doc[]): string[] {
  return docs.filter((d) => (d as { deleted?: unknown }).deleted !== true).map((d) => d.id).sort();
}

function byId(docs: Doc[], id: string): Doc | undefined {
  return docs.find((d) => d.id === id);
}

test("the race: a stale daemon push does NOT revert a newer web rename", () => {
  const s = freshStore();
  // daemon seeds the tree
  put(s, [{ id: "a", name: "Notes", parent: "", lastModified: 100 }], true);
  // web renames (newer lastModified)
  put(s, [{ id: "a", name: "Renamed", parent: "", lastModified: 200 }]);
  // daemon re-pushes its STALE view of the same doc
  const merged = put(s, [{ id: "a", name: "Notes", parent: "", lastModified: 100 }], true);
  expect(byId(merged, "a")!.name).toBe("Renamed");
});

test("newer daemon metadata beats an older web edit (LWW is symmetric)", () => {
  const s = freshStore();
  put(s, [{ id: "a", name: "Old", parent: "", lastModified: 100 }]);
  const merged = put(s, [{ id: "a", name: "TabletRename", parent: "", lastModified: 300 }], true);
  expect(byId(merged, "a")!.name).toBe("TabletRename");
});

test("tie -> incoming wins (idempotent re-push is a no-op; winning fields travel whole-doc)", () => {
  const s = freshStore();
  put(s, [{ id: "a", name: "One", parent: "", lastModified: 100, zoom: { scale: 1 } }]);
  const merged = put(s, [{ id: "a", name: "Two", parent: "f", lastModified: 100 }]);
  const a = byId(merged, "a")!;
  expect(a.name).toBe("Two");
  // whole-doc LWW: the winner's record replaces the loser's entirely
  expect(a.zoom).toBeUndefined();
  // f dangles -> clamped to root
  expect(a.parent).toBe("");
});

test("missing lastModified = always-oldest (pre-#50 stored lists lose to any versioned edit, and vice versa)", () => {
  const s = freshStore();
  // stored list written by an OLDER build: no lastModified anywhere
  put(s, [{ id: "a", name: "Legacy", parent: "" }]);
  // any versioned edit beats it
  let merged = put(s, [{ id: "a", name: "Versioned", parent: "", lastModified: 5 }]);
  expect(byId(merged, "a")!.name).toBe("Versioned");
  // an INCOMING legacy record (no lm) cannot beat a stored versioned one
  merged = put(s, [{ id: "a", name: "LegacyAgain", parent: "" }]);
  expect(byId(merged, "a")!.name).toBe("Versioned");
});

test("lastModified as a numeric STRING parses (web) and compares against numbers (daemon)", () => {
  const s = freshStore();
  put(s, [{ id: "a", name: "Num", parent: "", lastModified: 100 }], true);
  const merged = put(s, [{ id: "a", name: "Str", parent: "", lastModified: "200" }]);
  expect(byId(merged, "a")!.name).toBe("Str");
  // and a garbage string counts as 0, never NaN-poisoning the compare
  const merged2 = put(s, [{ id: "a", name: "Garbage", parent: "", lastModified: "soon" }]);
  expect(byId(merged2, "a")!.name).toBe("Str");
});

test("absence: the daemon (authoritative) deletes by absence — tablet deletions still propagate", () => {
  const s = freshStore();
  put(s, [
    { id: "a", name: "Keep", parent: "", lastModified: 1 },
    { id: "b", name: "DeletedOnTablet", parent: "", lastModified: 1 },
  ], true);
  const merged = put(s, [{ id: "a", name: "Keep", parent: "", lastModified: 1 }], true);
  // deletion is now a TOMBSTONE (multi-tablet: siblings must see it), so the
  // row stays with deleted:true and only "a" remains live
  expect(liveIds(merged)).toEqual(["a"]);
  expect((byId(merged, "b") as { deleted?: boolean })?.deleted).toBe(true);
});

test("absence: a browser/API partial PUT can NEVER remove docs (merge-only)", () => {
  const s = freshStore();
  put(s, [
    { id: "a", name: "A", parent: "", lastModified: 1 },
    { id: "b", name: "B", parent: "", lastModified: 1 },
  ], true);
  // a third-party app that only knows about doc "a" renames it
  const merged = put(s, [{ id: "a", name: "A2", parent: "", lastModified: 2 }]);
  expect(merged.map((d) => d.id).sort()).toEqual(["a", "b"]);
  expect(byId(merged, "a")!.name).toBe("A2");
});

test("new docs from either side are added", () => {
  const s = freshStore();
  put(s, [{ id: "a", name: "A", parent: "", lastModified: 1 }], true);
  const merged = put(s, [{ id: "web1", name: "FromWeb", parent: "", lastModified: 2 }]);
  expect(merged.map((d) => d.id).sort()).toEqual(["a", "web1"]);
});

test("concurrent cross-moves that form a folder cycle clamp to root; nothing is lost", () => {
  const s = freshStore();
  put(s, [
    { id: "A", name: "FolderA", parent: "", lastModified: 1, type: "folder" },
    { id: "B", name: "FolderB", parent: "", lastModified: 1, type: "folder" },
  ], true);
  // web moves A into B; daemon (newer on B) moves B into A -> cycle A<->B
  put(s, [{ id: "A", name: "FolderA", parent: "B", lastModified: 2, type: "folder" }]);
  const merged = put(s, [{ id: "B", name: "FolderB", parent: "A", lastModified: 3, type: "folder" }]);
  const a = byId(merged, "A")!;
  const b = byId(merged, "B")!;
  // both survive, and at least one is clamped so no parent chain cycles
  expect(merged).toHaveLength(2);
  const parentOf = (id: string) => (byId(merged, id)!.parent as string) ?? "";
  const chainTerminates = (id: string): boolean => {
    const seen = new Set<string>();
    let p = parentOf(id);
    while (p !== "" && p !== "trash") {
      if (seen.has(p) || !byId(merged, p)) return false;
      seen.add(p);
      p = parentOf(p);
    }
    return true;
  };
  expect(chainTerminates("A")).toBe(true);
  expect(chainTerminates("B")).toBe(true);
  expect([a.parent, b.parent]).toContain("");
});

test("repairs only broken folder edges when child rows precede their parents", () => {
  const s = freshStore();
  const note = { id: "note", name: "Note", type: "notebook", parent: "B", lastModified: 1 };
  const a = { id: "A", name: "A", type: "folder", parent: "", lastModified: 1 };
  const b = { id: "B", name: "B", type: "folder", parent: "", lastModified: 1 };
  const tree = put(s, [note, a, b], true);
  expect(byId(tree, note.id)?.parent).toBe(b.id);
  put(s, [{ ...a, parent: b.id, fieldStamps: { parent: 2 } }]);
  const cycle = put(s, [{ ...b, parent: a.id, lastModified: 3 }], "e".repeat(64));
  expect(byId(cycle, note.id)?.parent).toBe(b.id);
  expect([byId(cycle, a.id)?.parent, byId(cycle, b.id)?.parent]).toContain("");
  const trashed = put(s, [{ ...b, parent: "trash", lastModified: 4 }]);
  expect(byId(trashed, note.id)?.parent).toBe(b.id);
  const deleted = put(s, [{ ...b, deleted: true, lastModified: 5 }]);
  expect(byId(deleted, note.id)?.parent).toBe("");
  const nonFolder = put(s, [{ id: "invalid", name: "Invalid child", parent: note.id }]);
  expect(byId(nonFolder, "invalid")?.parent).toBe("");
});

test("deleting a folder advances only its surviving child's parent register", () => {
  const s = freshStore();
  try {
    const source = "a".repeat(64);
    const sibling = "b".repeat(64);
    const parent = { id: "parent", type: "folder", name: "Parent", parent: "", lastModified: 10 };
    const retained = { id: "retained", type: "folder", name: "Retained", parent: parent.id,
      fieldStamps: { name: 12, parent: 15 }, lastModified: 20 };
    const note = { id: "note", type: "notebook", name: "Note", parent: retained.id, lastModified: 20 };
    put(s, [parent], source);
    put(s, [retained, note], sibling);
    expect(byId(put(s, [retained, note], sibling), retained.id)?.fieldStamps).toEqual(retained.fieldStamps);
    const deleted = put(s, [{ ...parent, deleted: true, lastModified: 21 }], source);
    expect(byId(deleted, retained.id)).toMatchObject({
      parent: "", lastModified: 20, fieldStamps: { name: 12, parent: 16 },
    });
    const echoed = put(s, [retained, note], sibling);
    expect(byId(echoed, retained.id)).toMatchObject({
      parent: "", lastModified: 20, fieldStamps: { name: 12, parent: 16 },
    });
    expect(byId(echoed, note.id)?.parent).toBe(retained.id);
  } finally { s.close(); }
});

test("an omitted excluded folder cannot expose surviving children from another device", () => {
  const s = freshStore();
  const boundary = { id: "excluded", name: "Excluded", type: "folder", parent: "", lastModified: 1 };
  const nested = { id: "nested", name: "Nested", type: "folder", parent: boundary.id, lastModified: 1 };
  const notebook = { id: "hidden", name: "Hidden", type: "notebook", parent: nested.id, lastModified: 1 };
  const visible = { id: "public", name: "Public", type: "notebook", parent: "", lastModified: 1 };
  put(s, [boundary, nested, visible], true);
  put(s, [notebook], "e".repeat(64));
  s.setSyncExclusions(U, [boundary.id]);
  const merged = put(s, [visible], true);
  expect(byId(merged, notebook.id)?.parent).toBe(nested.id);
  expect(s.isDocExcluded(U, notebook.id)).toBe(true);
  expect(JSON.parse(s.visibleDocuments(U)).documents.map((doc: Doc) => doc.id)).toEqual([visible.id]);
  s.setSyncExclusions(U, []);
  expect(s.isDocExcluded(U, notebook.id)).toBe(false);
  expect(byId(JSON.parse(s.visibleDocuments(U)).documents, notebook.id)?.parent).toBe(nested.id);
});

test("a dangling parent (folder missing from the merged tree) clamps to root", () => {
  const s = freshStore();
  const merged = put(s, [
    { id: "a", name: "Orphan", parent: "gone-folder", lastModified: 1 },
  ], true);
  expect(byId(merged, "a")!.parent).toBe("");
});

test("'trash' is a terminal parent, not dangling", () => {
  const s = freshStore();
  const merged = put(s, [
    { id: "a", name: "Trashed", parent: "trash", lastModified: 1 },
  ], true);
  expect(byId(merged, "a")!.parent).toBe("trash");
});

test("malformed input cannot damage the stored list", () => {
  const s = freshStore();
  put(s, [{ id: "a", name: "A", parent: "", lastModified: 1 }], true);
  // bad JSON -> parsed as empty, non-authoritative -> stored list untouched
  s.mergeDocuments(U, "{not json", false);
  // id-less / junk docs are skipped
  s.mergeDocuments(U, JSON.stringify({ documents: [{ name: "no-id" }, 42, null] }), false);
  const docs = (JSON.parse(s.getDocuments(U)) as { documents: Doc[] }).documents;
  expect(docs.map((d) => d.id)).toEqual(["a"]);
});

test("deep but acyclic nesting is untouched by the guard", () => {
  const s = freshStore();
  const merged = put(s, [
    { id: "f1", name: "F1", parent: "", lastModified: 1, type: "folder" },
    { id: "f2", name: "F2", parent: "f1", lastModified: 1, type: "folder" },
    { id: "f3", name: "F3", parent: "f2", lastModified: 1, type: "folder" },
    { id: "d", name: "Doc", parent: "f3", lastModified: 1 },
  ], true);
  expect(byId(merged, "d")!.parent).toBe("f3");
  expect(byId(merged, "f3")!.parent).toBe("f2");
});

test("a 3-node cycle (A->B->C->A) is broken; every doc survives with terminating chains", () => {
  const s = freshStore();
  put(s, [
    { id: "A", name: "A", parent: "", lastModified: 1, type: "folder" },
    { id: "B", name: "B", parent: "A", lastModified: 1, type: "folder" },
    { id: "C", name: "C", parent: "B", lastModified: 1, type: "folder" },
  ], true);
  const merged = put(s, [{ id: "A", name: "A", parent: "C", lastModified: 2, type: "folder" }]);
  expect(merged).toHaveLength(3);
  const parentOf = (id: string) => (byId(merged, id)!.parent as string) ?? "";
  for (const id of ["A", "B", "C"]) {
    const seen = new Set<string>();
    let p = parentOf(id);
    while (p !== "" && p !== "trash") {
      expect(seen.has(p)).toBe(false); // no cycle reachable from any node
      expect(byId(merged, p)).toBeDefined(); // no dangling hop either
      seen.add(p);
      p = parentOf(p);
    }
  }
});

test("a self-parent (A.parent = A) clamps to root", () => {
  const s = freshStore();
  const merged = put(s, [
    { id: "A", name: "Selfie", parent: "A", lastModified: 1, type: "folder" },
  ], true);
  expect(byId(merged, "A")!.parent).toBe("");
});

// ----- HTTP level: the real auth paths drive authoritative-vs-merge -----

import { startCloud, type CloudServer } from "../src/server";

test("HTTP: device-token PUT deletes by absence; browser PUT cannot; LWW holds end-to-end", async () => {
  process.env.CLOUD_DEV_USER = "1";
  const server: CloudServer = startCloud({ port: 0 });
  try {
    const base = `http://localhost:${server.port}`;
    const USER = "docmerge";
    const devToken = server.store.mintDeviceToken(USER, "test-tablet");
    const asDaemon = (body: unknown) =>
      fetch(`${base}/api/documents`, {
        method: "PUT",
        headers: { "x-device-token": devToken, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const asBrowser = (body: unknown) =>
      fetch(`${base}/api/documents`, {
        method: "PUT",
        headers: { authorization: `Bearer dev:${USER}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const list = async (): Promise<Doc[]> => {
      const r = await fetch(`${base}/api/documents`, {
        headers: { authorization: `Bearer dev:${USER}` },
      });
      return ((await r.json()) as { documents: Doc[] }).documents;
    };

    // daemon seeds two docs
    expect((await asDaemon({ documents: [
      { id: "a", name: "A", parent: "", lastModified: 100 },
      { id: "b", name: "B", parent: "", lastModified: 100 },
    ] })).status).toBe(200);

    // browser renames doc a (newer), pushing a PARTIAL list — b must survive
    expect((await asBrowser({ documents: [
      { id: "a", name: "A-web", parent: "", lastModified: 200 },
    ] })).status).toBe(200);
    let docs = await list();
    expect(docs.map((d) => d.id).sort()).toEqual(["a", "b"]);
    expect(byId(docs, "a")!.name).toBe("A-web");

    // daemon re-pushes its stale view WITHOUT b (deleted on tablet):
    // b disappears (authoritative absence), a keeps the newer web rename (LWW)
    expect((await asDaemon({ documents: [
      { id: "a", name: "A", parent: "", lastModified: 100 },
    ] })).status).toBe(200);
    docs = await list();
    expect(docs.map((d) => d.id)).toEqual(["a"]);
    expect(byId(docs, "a")!.name).toBe("A-web");
  } finally {
    server.stop();
  }
});

test("device inventory revisions reject delayed snapshots and recheck authority at commit", async () => {
  const server = startCloud({ port: 0 });
  const account = "inventory-revision";
  const token = server.store.mintDeviceToken(account, "tablet");
  const sibling = server.store.mintDeviceToken(account, "sibling");
  const url = "http://localhost/api/documents";
  const revision = (response: Response) => response.headers.get("x-weft-inventory-revision");
  const send = (method: string, credential?: string, body?: BodyInit, base?: string) => {
    const headers = new Headers();
    if (credential) headers.set("x-device-token", credential);
    if (base !== undefined) headers.set("x-weft-inventory-base", base);
    return server.fetch(new Request(url, { method, headers, body }));
  };
  const a = { id: "a", name: "A", type: "notebook", parent: "", lastModified: 10 };
  const b = { ...a, id: "b", name: "B", lastModified: 20 };
  const set = (documents: Doc[]) => JSON.stringify({ documents });
  const held = async (credential: string, body: string, base?: string) => {
    const entered = Promise.withResolvers<void>();
    let sink!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        sink = controller;
        entered.resolve();
      },
    }, { highWaterMark: 0 });
    const response = send("PUT", credential, stream, base);
    await entered.promise;
    return () => {
      sink.enqueue(new TextEncoder().encode(body));
      sink.close();
      return response;
    };
  };
  try {
    expect(revision(await send("HEAD"))).toBeNull();
    const initial = await send("HEAD", token);
    expect(initial.status).toBe(204);
    expect(initial.headers.get("cache-control")).toBe("no-store");
    expect(revision(initial)).toBe("0");

    const seeded = await send("PUT", token, set([a]));
    expect(seeded.status).toBe(200);
    const seedRevision = revision(seeded)!;
    expect(seedRevision).toBeTruthy();
    expect(seedRevision).not.toBe("0");
    expect(revision(await send("HEAD", sibling))).toBe("0");

    server.store.setSyncExclusions(account, ["private-folder"]);
    const exclusions = server.store.getExcludedDocInfo(account);
    const late = await held(token, JSON.stringify({
      documents: [a],
      excludedInfo: [{ id: "private-folder", name: "Stale name", type: "folder", parent: "" }],
    }));
    const newer = await send("PUT", token, set([a, b]), seedRevision);
    expect(newer.status).toBe(200);
    const next = revision(newer)!;
    expect(next).toMatch(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
    expect(next).not.toBe(seedRevision);
    const committed = server.store.getDocuments(account);
    const stale = await late();
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ error: "stale-inventory" });
    expect(revision(stale)).toBe(next);
    expect(server.store.getDocuments(account)).toBe(committed);
    expect(server.store.getExcludedDocInfo(account)).toEqual(exclusions);
    expect(revision(await send("HEAD", token))).toBe(next);
    expect((await send("PUT", token, set([a]), seedRevision)).status).toBe(409);
    const headerless = await send("PUT", token, set([a]));
    expect(headerless.status).toBe(409);
    expect(await headerless.json()).toEqual({ error: "stale-inventory" });
    expect(revision(headerless)).toBe(next);
    expect(server.store.getDocuments(account)).toBe(committed);

    const fenced = await held(token, set([a]), next);
    server.store.holdAccountDeletion(account);
    expect((await fenced()).status).toBe(410);
    server.store.releaseAccountDeletion(account);
    expect(server.store.getDocuments(account)).toBe(committed);
    expect(revision(await send("HEAD", token))).toBe(next);

    const revoked = await held(token, set([a]), next);
    const device = server.store.listDeviceTokens(account).find(entry => entry.label === "tablet")!;
    server.store.revokeDeviceToken(account, device.id);
    expect((await revoked()).status).toBe(401);
    expect(server.store.getDocuments(account)).toBe(committed);
    expect(revision(await send("HEAD", token))).toBeNull();
  } finally {
    server.stop();
    server.store.close();
  }
});

test("paired inventory reconciles reported notebooks and preserves absent ones across retries and rollback", async () => {
  const server = startCloud({ port: 0, pairedSync: true });
  const account = "paired-catalogue";
  const token = server.store.mintDeviceToken(account, "tablet");
  const revision = (reply: Response) => reply.headers.get("x-weft-inventory-revision")!;
  const scope = server.store.syncExclusionsRevision(account);
  const send = (method: string, documents: Doc[] = [], base?: string, paired = false,
    exclusions = scope, excludedInfo: Doc[] = []) =>
    server.fetch(new Request(`http://localhost/api/${paired ? "paired/catalogue" : "documents"}`, {
      method, headers: {
        "x-device-token": token,
        ...(base && { "x-weft-inventory-base": base }),
        ...(paired && { "x-weft-catalogue-exclusions": exclusions }),
      },
      ...(method === "PUT" && { body: JSON.stringify({ documents, excludedInfo }) }),
    }));
  const first = { id: "first", name: "First", parent: "", type: "notebook", lastModified: 10 };
  const absent = { ...first, id: "absent", name: "Offline copy" };
  const outer = { id: "outer", name: "Outer", parent: "", type: "folder", lastModified: 10 };
  const folder = { ...outer, id: "folder", name: "Folder", parent: outer.id, lastModified: 11 };
  try {
    expect(revision(await send("HEAD", [], undefined, true))).toBe("0");
    expect((await send("PUT", [first], undefined, true)).status).toBe(409);
    const seeded = await send("PUT", [first, absent, outer], "0");
    const moved = { ...first, parent: folder.id, lastModified: 11 };
    server.store.setSyncExclusions(account, [folder.id]);
    expect((await send("PUT", [moved, folder], revision(seeded), true)).status).toBe(409);
    server.store.setSyncExclusions(account, []);
    const deferred = await send("PUT", [moved], revision(seeded), true);
    expect(deferred.status).toBe(202);
    expect(JSON.parse(server.store.getDocuments(account)).documents.find((doc: Doc) => doc.id === first.id).parent).toBe("");
    const paired = await send("PUT", [moved, folder], revision(deferred), true);
    expect(paired.status).toBe(200);
    const cycle = await send("PUT", [{ ...outer, parent: folder.id, lastModified: 12 }], revision(paired), true);
    expect(cycle.status).toBe(202);
    const rollback = await send("PUT", [moved, folder], revision(cycle));
    expect(rollback.status).toBe(200);
    expect(server.store.deviceInventoryState(account, token)?.paired).toBe(true);

    server.store.setSyncExclusions(account, [folder.id, "unloaded-private"]);
    const currentScope = server.store.syncExclusionsRevision(account);
    const scoped = await send("PUT", [{ ...moved, parent: "", name: "Stale rename", lastModified: 13 }],
      revision(rollback), true, currentScope, [{ ...outer, parent: folder.id }, { ...folder, parent: "" }]);
    expect(scoped.status).toBe(202);
    expect(server.store.getSyncExclusions(account)).toEqual([folder.id, "unloaded-private"]);
    const entries = JSON.parse(server.store.getDocuments(account)).documents;
    expect(entries.find((doc: Doc) => doc.id === first.id)).toMatchObject({ parent: folder.id, name: first.name });
    expect(entries.find((doc: Doc) => doc.id === folder.id)?.parent).toBe(outer.id);
    expect(entries.find((doc: Doc) => doc.id === outer.id)?.parent).toBe("");
    expect(entries.find((doc: Doc) => doc.id === absent.id)).toMatchObject({ name: absent.name });
    expect(entries.some((doc: Doc) => doc.deleted === true)).toBe(false);
    const deviceKey = new Bun.CryptoHasher("sha256").update(token).digest("hex");
    expect(server.store.deviceManifest(account, deviceKey).has(absent.id)).toBe(true);
  } finally {
    server.stop();
    server.store.close();
  }
});

test("paired move offers require an agreed parent and preserve a different native move", async () => {
  const server = startCloud({ port: 0, pairedSync: true });
  const user = "paired-move-offer";
  const token = server.store.mintDeviceToken(user, "tablet");
  const scope = server.store.syncExclusionsRevision(user);
  const folder = (id: string) => ({ id, name: id, parent: "", type: "folder", lastModified: 10 });
  const folders = [folder("original"), folder("browser"), folder("tablet"), folder("successor")];
  const doc = { id: "notebook", name: "Notebook", parent: "original", type: "notebook", lastModified: 10 };
  const original = "a".repeat(64), changed = "b".repeat(64);
  let revision = "0";
  const request = (method: string, body?: object, base = revision) => server.fetch(new Request("http://localhost/api/paired/catalogue", {
    method,
    headers: { "x-device-token": token, "x-weft-inventory-base": base, "x-weft-catalogue-exclusions": scope },
    ...(body && { body: JSON.stringify(body) }),
  }));
  const report = async (value: typeof doc, digest: string, echo?: number) => {
    const result = await request("PUT", {
      documents: [value, ...folders], nativeMetadataSha256: { [doc.id]: digest },
      ...(echo === undefined ? {} : { nativeMetadataEchoes: { [doc.id]: { parent: echo } } }),
    });
    expect(result.status).toBe(200);
    revision = result.headers.get("x-weft-inventory-revision")!;
  };
  const moves = async () => (await (await request("GET")).json()).moves;
  try {
    await report(doc, original);
    let parent = doc.parent;
    for (let i = 0; i < 34; i++) {
      const destination = i % 2 === 0 ? "browser" : "successor";
      server.store.moveLibraryItems(user, [doc.id], parent, destination);
      expect(await moves()).toMatchObject([{ doc: doc.id, source: "original", destination }]);
      parent = destination;
    }
    expect(server.store.moveLibraryItems(user, [doc.id], parent, "browser")).toBe("moved");
    expect(await moves()).toMatchObject([{ doc: doc.id, source: "original", destination: "browser", sourceSha256: original }]);
    expect((await request("GET", undefined, "0")).status).toBe(409);

    await report({ ...doc, parent: "tablet", lastModified: 12 }, changed);
    expect(await moves()).toEqual([]);
    expect(JSON.parse(server.store.getDocuments(user)).documents.find((value: Doc) => value.id === doc.id)?.parent).toBe("browser");

    await report({ ...doc, lastModified: 13 }, changed);
    const [first] = await moves();
    expect(first).toMatchObject({ doc: doc.id, source: "original", destination: "browser", sourceSha256: changed });
    expect(server.store.moveLibraryItems(user, [doc.id], "browser", "successor")).toBe("moved");
    expect(await moves()).toMatchObject([{ doc: doc.id, source: "original", destination: "successor" }]);
    await report({ ...doc, parent: "browser", lastModified: 14 }, changed);
    expect(await moves()).toEqual([]);
    await report({ ...doc, parent: "browser", lastModified: 14 }, changed, first.stamp);
    expect(await moves()).toMatchObject([{ doc: doc.id, source: "browser", destination: "successor", sourceSha256: changed }]);
    server.store.setSyncExclusions(user, [doc.id]);
    expect((await request("GET")).status).toBe(409);
  } finally {
    server.stop();
    server.store.close();
  }
});

test("paired creations bind complete unknown documents to their exact ordered payloads", async () => {
  const server = startCloud({ port: 0, pairedSync: true });
  const user = "paired-creations";
  const token = server.store.mintDeviceToken(user, "tablet");
  const scope = server.store.syncExclusionsRevision(user);
  const doc = crypto.randomUUID(), first = crypto.randomUUID(), second = crypto.randomUUID();
  const folder = crypto.randomUUID();
  const parent = { id: folder, name: "Folder", type: "folder", parent: "", pages: [], lastModified: 10 };
  const notebook = { id: doc, name: "Notebook", type: "notebook", parent: folder, pages: [{ id: second }, { id: first }], lastModified: 10 };
  let revision = "0";
  const send = (path: string, method = "GET", body?: object, expected?: string) =>
    server.fetch(new Request(`http://localhost/api/paired/${path}`, {
      method,
      headers: {
        "x-device-token": token, "x-weft-inventory-base": revision, "x-weft-catalogue-exclusions": scope,
        ...(expected === undefined ? {} : { "if-match": expected }),
      },
      ...(body && { body: JSON.stringify(body) }),
    }));
  const report = async (documents: object[]) => {
    const reply = await send("catalogue", "PUT", { documents });
    expect(reply.status).toBe(200);
    revision = reply.headers.get("x-weft-inventory-revision")!;
  };
  const payloadGet = (path: string) => server.fetch(new Request(`http://localhost/api/documents/${path}`, {
    headers: { "x-device-token": token, "x-weft-paired-inbox": "1" },
  }));
  try {
    server.store.putDocuments(user, JSON.stringify({ documents: [notebook, parent] }));
    expect((await send("creations")).status).toBe(409);
    await report([]);
    expect(await (await send("creations")).json()).toEqual({ documents: [folder, doc] });
    expect(await (await send(`creations/${folder}`)).json()).toEqual({ document: parent, pages: [] });
    const path = `creations/${doc}`;
    expect((await send(path)).status).toBe(422);
    const native = RmDocument.empty(crypto.randomUUID()).serialize();
    const hash = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
    server.store.putPage(user, doc, first, "", native, "web-new");
    expect((await send(path)).status).toBe(422);
    const author = crypto.randomUUID();
    const image = crypto.randomUUID();
    const filename = image + ".png";
    const imagePage = RmDocument.empty(author);
    imagePage.blocks.push({
      type: "sceneImageInfo", extraData: new Uint8Array(), version: { min: 1, current: 1 },
      images: [{ uuid: image, filename: lww(crdtId(1, 11), filename), flags: lww(crdtId(1, 12), new Uint8Array([17, 0])) }],
    });
    imagePage.appendImage({
      kind: "image", uuid: lww(crdtId(1, 12), uuidToBytesLE(image)), timestamp: crdtId(0, 0),
      vertices: [0, 0, 0, 0, 10, 0, 1, 0, 10, 10, 1, 1], indices: [0, 1, 2], filename: null,
    }, { authorUuid: author });
    const imageNative = imagePage.serialize();
    server.store.putPage(user, doc, second, "", imageNative, "web-new");
    const nativePayload = await payloadGet(`${doc}/pages/${second}/rm`);
    expect(nativePayload.headers.get("x-weft-paired-inbox")).toBe("1");
    expect(hash(new Uint8Array(await nativePayload.arrayBuffer()))).toBe(hash(imageNative));
    expect((await send(path)).status).toBe(422);
    const assetBytes = new Uint8Array([1, 2, 3]);
    server.store.putAsset(user, doc, second, filename, assetBytes);
    const offered = await send(path);
    const payload = await offered.text();
    const etag = offered.headers.get("etag")!;
    expect(etag).toBe(`"${hash(Buffer.from(payload))}"`);
    expect(JSON.parse(payload)).toEqual({
      document: notebook,
      pages: [
        { id: second, sha256: hash(imageNative), assets: [{ name: filename, sha256: hash(assetBytes) }] },
        { id: first, sha256: hash(native), assets: [] },
      ],
    });
    expect((await send(path, "GET", undefined, etag)).headers.get("etag")).toBe(etag);
    server.store.putDocuments(user, JSON.stringify({ documents: [parent, { ...notebook, name: "Renamed" }] }));
    expect((await send(path, "GET", undefined, etag)).status).toBe(412);
    await report([parent, notebook]);
    expect(await (await send("creations")).json()).toEqual({ documents: [] });
    expect((await send(path)).status).toBe(404);
    const pdf = Buffer.from("%PDF fixture source");
    const { id: imported } = server.store.importDocument(user, {
      key: "paired-import", digest: hash(pdf), name: "Imported", parent: folder, pageCount: 1,
      pdf: { bytes: pdf, sha256: hash(pdf) }, prepare: () => () => ({ native }),
    }, () => {});
    expect(await (await send("creations")).json()).toEqual({ documents: [imported] });
    expect(await (await send(`creations/${imported}`)).json()).toMatchObject({
      document: { id: imported, type: "pdf", pages: [{ fileIndex: 0 }] },
      source: { sha256: hash(pdf), size: pdf.length },
      pages: [{ sha256: hash(native), assets: [] }],
    });
    const source = await payloadGet(`${imported}/file`);
    expect(source.headers.get("x-weft-paired-inbox")).toBe("1");
    expect(hash(new Uint8Array(await source.arrayBuffer()))).toBe(hash(pdf));
    server.store.setSyncExclusions(user, [folder]);
    expect((await send(`creations/${imported}`)).status).toBe(409);
    expect((await payloadGet(`${imported}/file`)).status).toBe(403);
    expect((await payloadGet(`${doc}/pages/${second}/rm`)).status).toBe(403);
  } finally {
    server.stop();
    server.store.close();
  }
});

test("paired page lists preserve concurrent native additions and require an exact intermediate offer echo", async () => {
  const previousDev = process.env.CLOUD_DEV_USER;
  process.env.CLOUD_DEV_USER = "1";
  const server = startCloud({ port: 0, pairedSync: true });
  const user = "paired-page-lists";
  const token = server.store.mintDeviceToken(user, "tablet");
  const sibling = server.store.mintDeviceToken(user, "sibling");
  const doc = crypto.randomUUID();
  const [a, b, c, added, native] = Array.from({ length: 5 }, () => crypto.randomUUID()) as [string, string, string, string, string];
  const book = (order: string[], lastModified = Date.now() + 1000) => ({
    id: doc, type: "notebook", name: "Notebook", parent: "", lastModified,
    pages: order.map(id => ({ id, template: "Blank" })),
  });
  let revision = "0";
  const scope = server.store.syncExclusionsRevision(user);
  const request = (path: string, method: string, headers: Record<string, string>, body?: object) =>
    server.fetch(new Request(`http://localhost/api/${path}`, {
      method, headers, ...(body && { body: JSON.stringify(body) }),
    }));
  const browser = (path: string, method: string, body: object) =>
    request(path, method, { authorization: `Bearer dev:${user}`, "content-type": "application/json" }, body);
  const device = (path: string, method = "GET", body?: object, etag?: string) => request(path, method, {
    "x-device-token": token, "x-weft-inventory-base": revision, "x-weft-catalogue-exclusions": scope,
    ...(etag === undefined ? {} : { "if-match": etag }),
  }, body);
  const report = async (order: string[], hash: string, echo?: string) => {
    const reply = await device("paired/catalogue", "PUT", {
      documents: [book(order)], nativeNotebookContents: { [doc]: hash },
      ...(echo && { nativeNotebookOrderEchoes: { [doc]: echo } }),
    });
    expect(reply.status).toBe(200);
    revision = reply.headers.get("x-weft-inventory-revision")!;
  };
  const path = `paired/page-lists/${doc}`;
  const hashA = "a".repeat(64), hashB = "b".repeat(64), hashC = "c".repeat(64);
  try {
    await report([a, b, c], hashA);
    const siblingReport = (base: string, order: string[], echo?: string) => request("paired/catalogue", "PUT", {
      "x-device-token": sibling, "x-weft-inventory-base": base, "x-weft-catalogue-exclusions": scope,
    }, {
      documents: [book(order)], nativeNotebookContents: { [doc]: hashA },
      ...(echo && { nativeNotebookOrderEchoes: { [doc]: echo } }),
    });
    const siblingStart = await siblingReport("0", [a, b, c]);
    expect(siblingStart.status).toBe(200);
    expect(await (await device("paired/page-lists")).json()).toEqual({ documents: [] });
    expect((await browser(`documents/${doc}/pages`, "POST", { id: added })).status).toBe(201);
    expect((await browser("documents", "PUT", { documents: [book([b, a, c, added])] })).status).toBe(200);
    const offer = await device(path);
    const issued = offer.headers.get("etag")!;
    const first = await offer.json();
    expect(first).toMatchObject({
      doc, previous: [a, b, c], previousSha256: hashA, order: [b, a, c, added],
      pages: [{ id: added, template: "Blank", assets: [] }],
    });
    expect((await device(path, "GET", undefined, issued)).headers.get("etag")).toBe(issued);

    const target = [a, c, added, b];
    expect((await browser("documents", "PUT", { documents: [book(target)] })).status).toBe(200);
    expect((await device(path, "GET", undefined, issued)).status).toBe(412);
    const siblingEcho = await siblingReport(siblingStart.headers.get("x-weft-inventory-revision")!, [b, a, c, added], issued);
    expect(siblingEcho.status).toBe(200);
    expect((await request(path, "GET", {
      "x-device-token": sibling, "x-weft-inventory-base": siblingEcho.headers.get("x-weft-inventory-revision")!,
      "x-weft-catalogue-exclusions": scope,
    })).status).toBe(404);
    const nativeBytes = RmDocument.empty(crypto.randomUUID()).serialize();
    server.store.putPage(user, doc, native, "", nativeBytes, "tablet");
    await report([c, b, a, native], hashC);
    expect(JSON.parse(server.store.getDocuments(user)).documents[0].pages.map((page: { id: string }) => page.id))
      .toEqual([...target, native]);
    expect(await (await device("paired/page-lists")).json()).toEqual({ documents: [] });

    await report([b, a, c, added], hashB, '"not-an-issued-etag"');
    expect((await device(path)).status).toBe(404);
    await report([b, a, c, added], hashB, issued);
    expect(await (await device(path)).json()).toMatchObject({
      previous: [b, a, c, added], previousSha256: hashB, order: [...target, native], pages: [{ id: native }],
    });
    expect((await browser("documents", "PUT", { documents: [book([a, c, added, native], Date.now() + 2000)] })).status).toBe(200);
    expect(await (await device("paired/page-lists")).json()).toEqual({ documents: [] });
  } finally {
    server.stop();
    server.store.close();
    if (previousDev === undefined) delete process.env.CLOUD_DEV_USER;
    else process.env.CLOUD_DEV_USER = previousDev;
  }
});

test("an EMPTY authoritative push never wipes the library (malformed body / factory-reset guard)", () => {
  const s = freshStore();
  put(s, [
    { id: "a", name: "A", parent: "", lastModified: 1 },
    { id: "b", name: "B", parent: "", lastModified: 1 },
  ], true);
  // zero-doc authoritative pushes: empty list, junk-only list, bad JSON
  expect(put(s, [], true).map((d) => d.id).sort()).toEqual(["a", "b"]);
  s.mergeDocuments(U, JSON.stringify({ documents: [null, { name: "no-id" }] }), DEV);
  s.mergeDocuments(U, "not json at all", DEV);
  const docs = (JSON.parse(s.getDocuments(U)) as { documents: Doc[] }).documents;
  expect(docs.map((d) => d.id).sort()).toEqual(["a", "b"]);
  // but a NON-empty authoritative push still deletes by absence one at a time
  // (as a tombstone: siblings must observe it)
  const merged = put(s, [{ id: "a", name: "A", parent: "", lastModified: 1 }], true);
  expect(liveIds(merged)).toEqual(["a"]);
});

test("a web-created doc (create:true) survives the daemon's authoritative absence-removal", () => {
  const s = freshStore();
  // web creates a folder — lives only in the cloud until the daemon materializes it
  put(s, [{ id: "webfolder", name: "New folder", type: "folder", create: true, lastModified: 100 }]);
  // an existing tablet doc
  put(s, [{ id: "tabletdoc", name: "Note", lastModified: 100 }], true);
  // the daemon's authoritative push does NOT contain the web folder (not on tablet yet)
  const after = put(s, [{ id: "tabletdoc", name: "Note", lastModified: 200 }], true);
  // the web folder must NOT be deleted by absence
  expect(byId(after, "webfolder")).toBeTruthy();
  expect(byId(after, "webfolder")!.create).toBe(true);
  // once the daemon materializes + pushes it back WITHOUT the marker, it's normal
  const done = put(
    s,
    [
      { id: "tabletdoc", name: "Note", lastModified: 300 },
      { id: "webfolder", name: "New folder", type: "folder", lastModified: 300 },
    ],
    true,
  );
  expect(byId(done, "webfolder")!.create).toBeUndefined();
  // and now a real tablet deletion (absence) DOES delete it (tombstone)
  const gone = put(s, [{ id: "tabletdoc", name: "Note", lastModified: 400 }], true);
  expect((byId(gone, "webfolder") as { deleted?: boolean })?.deleted).toBe(true);
})

test("#80: a web MOVE (fieldStamps.parent) never clobbers a concurrent tablet RENAME", () => {
  const s = freshStore();
  const U = "perfield";
  // t=1: daemon pushes the doc (and the target folder, so the move's parent
  // is a real node — dangling parents clamp to root by design)
  s.mergeDocuments(
    U,
    JSON.stringify({
      documents: [
        { id: "folderX", name: "Folder X", parent: "", type: "folder", lastModified: 1000 },
        { id: "d1", name: "Old Name", parent: "", lastModified: 1000 },
      ],
    }),
    DEV,
  );
  // t=2: the tablet RENAMES (daemon push, whole-doc stamp)
  s.mergeDocuments(
    U,
    JSON.stringify({
      documents: [
        { id: "folderX", name: "Folder X", parent: "", type: "folder", lastModified: 1000 },
        { id: "d1", name: "Tablet Rename", parent: "", lastModified: 2000 },
      ],
    }),
    DEV,
  );
  // t=3: the web MOVES using a STALE copy (fetched before the rename) but
  // claims ONLY the parent field
  s.mergeDocuments(
    U,
    JSON.stringify({
      documents: [
        {
          id: "d1",
          name: "Old Name", // stale carried value
          parent: "folderX",
          lastModified: 3000,
          fieldStamps: { parent: 3000 },
        },
      ],
    }),
    null,
  );
  const docs = (JSON.parse(s.getDocuments(U)) as { documents: { id: string; name: string; parent: string; lastModified: number }[] }).documents;
  const d1 = docs.find((d) => d.id === "d1")!;
  expect(d1.name).toBe("Tablet Rename"); // the rename SURVIVES the move
  expect(d1.parent).toBe("folderX"); // and the move landed
  expect(d1.lastModified).toBe(3000); // device-ward apply will fire
  // the reverse race: tablet rename arrives AFTER the web move
  s.mergeDocuments(
    U,
    JSON.stringify({
      documents: [
        { id: "folderX", name: "Folder X", parent: "", type: "folder", lastModified: 1000 },
        { id: "d1", name: "Rename Two", parent: "", lastModified: 4000 },
      ],
    }),
    DEV,
  );
  const d2 = (JSON.parse(s.getDocuments(U)) as { documents: { id: string; name: string; parent: string }[] }).documents.find((d) => d.id === "d1")!;
  expect(d2.name).toBe("Rename Two");
  expect(d2.parent).toBe("folderX");
});

test("authenticated exclusion sidecar hides a moved folder and its other-device descendants until it moves back", async () => {
  const server = startCloud({ port: 0, pairedSync: true, experimentalNativeBranch: true });
  const account = "excluded-sidecar-move";
  const device = server.store.mintDeviceToken(account, "source tablet");
  const sibling = server.store.mintDeviceToken(account, "other tablet");
  const excluded = { id: crypto.randomUUID(), name: "Excluded", type: "folder", parent: "", lastModified: 10 };
  const moved = { id: crypto.randomUUID(), name: "Moved", type: "folder", parent: "", lastModified: 10 };
  const unrelated = { id: crypto.randomUUID(), name: "Visible", type: "notebook", parent: "", lastModified: 10 };
  const page = crypto.randomUUID();
  const child = { id: crypto.randomUUID(), name: "Child", type: "notebook", parent: moved.id,
    lastModified: 10, pages: [{ id: page }] };
  const base = `http://127.0.0.1:${server.port}/api/documents`;
  const stored = () => (JSON.parse(server.store.getDocuments(account)).documents as Doc[]);
  const visible = () => (JSON.parse(server.store.visibleDocuments(account)).documents as Doc[]);
  const report = (token: string, body: object) =>
    fetch(base, { method: "PUT", headers: { "x-device-token": token }, body: JSON.stringify(body) });
  try {
    expect((await report(device, { documents: [excluded, moved, unrelated] })).status).toBe(200);
    expect((await report(sibling, { documents: [child] })).status).toBe(200);
    server.store.setSyncExclusions(account, [excluded.id]);
    const bytes = Uint8Array.of(1, 2, 3);
    server.store.putPage(account, child.id, page, "", bytes, "fixture");

    expect((await report(device, {
      documents: [unrelated],
      excludedInfo: [excluded, { ...moved, parent: excluded.id }],
    })).status).toBe(200);
    expect(byId(stored(), moved.id)).toMatchObject({ parent: excluded.id, fieldStamps: { parent: 11 } });
    expect(byId(stored(), moved.id)?.deleted).toBeUndefined();
    expect(byId(stored(), child.id)?.parent).toBe(moved.id);
    expect(visible().map(doc => doc.id)).toEqual([unrelated.id]);
    expect(server.store.getSyncExclusions(account)).toEqual([excluded.id]);

    const fresh = server.store.mintDeviceToken(account, "fresh tablet");
    const catalogue = await (await fetch(base, { headers: { "x-device-token": fresh } })).json();
    expect(byId(catalogue.documents, child.id)?.create).toBeUndefined();
    const route = `${base}/${child.id}/pages/${page}`;
    const headers = { "x-device-token": sibling };
    expect((await fetch(route + "/native-branch-v2", { headers })).status).toBe(403);
    expect((await fetch(route + "/assets?for-rm-revision=proof", { headers })).status).toBe(403);
    expect((await fetch(route + "/assets?live-rm-proof=1", { headers })).status).toBe(403);
    expect((await fetch(route + "/stock-native", {
      headers: { ...headers, "x-weft-stock-parents": "root" },
    })).status).toBe(403);
    expect((await fetch(route + "/assets/fixture.png/replace", {
      method: "PUT", headers: { ...headers, "if-none-match": "*" }, body: bytes,
    })).status).toBe(403);
    expect(server.store.getPage(account, child.id, page)?.bytes).toEqual(bytes);

    // An empty presence sidecar must not auto-prune an exclusion whose
    // retained subtree still contains the other tablet's child.
    expect((await report(device, { documents: [unrelated], excludedInfo: [] })).status).toBe(200);
    expect(server.store.getSyncExclusions(account)).toEqual([excluded.id]);
    expect(visible().map(doc => doc.id)).toEqual([unrelated.id]);

    const freshSibling = server.store.mintDeviceToken(account, "new sibling");
    expect((await report(freshSibling, {
      documents: [], excludedInfo: [{ ...moved, parent: unrelated.id }],
    })).status).toBe(200);
    expect((await report(freshSibling, {
      documents: [
        { ...moved, lastModified: 50, fieldStamps: { parent: 50 } },
        { ...child, parent: "", lastModified: 50, fieldStamps: { parent: 50 } },
      ],
    })).status).toBe(200);
    expect(byId(stored(), moved.id)).toMatchObject({ parent: excluded.id, fieldStamps: { parent: 11 } });
    expect(byId(stored(), child.id)?.parent).toBe(moved.id);
    expect(visible().map(doc => doc.id)).toEqual([unrelated.id]);
    expect((await fetch(route + "/native-branch-v2", { headers })).status).toBe(403);

    expect((await report(device, {
      documents: [unrelated, { ...moved, lastModified: 11 }],
      excludedInfo: [excluded],
    })).status).toBe(200);
    expect(visible().map(doc => doc.id).sort()).toEqual([moved.id, child.id, unrelated.id].sort());
    expect(byId(visible(), moved.id)?.parent).toBe("");
    expect(byId(visible(), child.id)?.parent).toBe(moved.id);
    expect((await fetch(route + "/stock-native", {
      headers: { ...headers, "x-weft-stock-parents": "root" },
    })).status).toBe(204);
  } finally {
    server.stop();
    server.store.close();
  }
});

test("a page edit carrying the tablet's previous relay folder cannot undo a second browser move", () => {
  const store = freshStore();
  try {
    const folders = ["A", "B", "C"].map(id => ({ id, name: id, type: "folder", parent: "" }));
    const book = { id: "book", type: "notebook", parent: "A", name: "Notes", pages: [], lastModified: 1 };
    put(store, [...folders, book], DEV);
    expect(store.moveLibraryItems(U, ["book"], "A", "B")).toBe("moved");
    const first = JSON.parse(store.getDocuments(U)).documents.find((doc: Doc) => doc.id === "book");
    expect(store.moveLibraryItems(U, ["book"], "B", "C")).toBe("moved");
    const local = { ...book, parent: "B", name: "Tablet rename", lastModified: Date.now() + 100 };
    // An older tablet can carry B without identifying where it came from.
    const legacy = put(store, [...folders, local], DEV);
    expect(byId(legacy, "book")?.parent).toBe("C");
    const inventory = { documents: [...folders, local], nativeMetadataEchoes: { book: { parent: first.fieldStamps.parent } } };
    const doc = JSON.parse(store.mergeDocuments(U, JSON.stringify(inventory), DEV)).documents.find((d: Doc) => d.id === "book");
    expect([doc.parent, doc.name]).toEqual(["C", "Tablet rename"]);
    put(store, [...folders, { ...local, parent: "C" }], DEV);
    const next = put(store, [...folders, { ...local, parent: "A", lastModified: local.lastModified + 1 }], DEV);
    expect(byId(next, "book")?.parent).toBe("A");
    store.moveLibraryItems(U, ["book"], "A", "B");
    const appliedB = JSON.parse(store.getDocuments(U)).documents.find((d: Doc) => d.id === "book");
    const move = { documents: [...folders, { ...local, parent: "C" }],
      nativeMetadataBases: { book: { parent: ["B", appliedB.fieldStamps.parent] } } };
    const current = () => byId(JSON.parse(store.getDocuments(U)).documents, "book")?.parent;
    store.mergeDocuments(U, JSON.stringify(move), DEV);
    expect(current()).toBe("C");
    store.moveLibraryItems(U, ["book"], "C", "A");
    store.mergeDocuments(U, JSON.stringify(move), DEV);
    expect(current()).toBe("A");
  } finally { store.close(); }
});

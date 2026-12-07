import { SourceProofBusy } from "../src/source-pressure";
import { copyBackup } from "./copy-backup";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Pen, PenColor, RmDocument, crdtId } from "@weft/rm-format";
import { diffToOps, encodeOp, encodeSnapshot } from "@weft/sync-engine";
import { rewriteOpStorage } from "../src/op-storage";
import { CloudStore } from "../src/store";
import { RETENTION_WINDOW_MS, type RetentionSyncProof } from "../src/retention-proof";
import { HostedSyncWindow, isRetentionReceipt } from "../src/sync-window";
import { HOSTED_STORAGE_RESERVE } from "../src/storage-headroom";

const START = 1_800_000_000_000;
const USER = "retention-fixture";

let dir: string;
let livePath: string;
let coldDir: string;
let restorePath: string;
let live: CloudStore;
let verifier: CloudStore | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "weft-retention-"));
  const primary = join(dir, "primary");
  coldDir = join(dir, "cold");
  mkdirSync(primary);
  mkdirSync(coldDir);
  livePath = join(primary, "relay.db");
  restorePath = join(dir, "restored.db");
  live = new CloudStore(livePath);
});

afterEach(() => {
  verifier?.close();
  verifier = undefined;
  live.close();
  rmSync(dir, { recursive: true, force: true });
});

function captureRestore() {
  copyBackup(live.backup(join(dir, "backups")), restorePath);
  verifier = new CloudStore(restorePath, { readOnly: true });
  return verifier;
}

function digest(bytes: Uint8Array) {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

test("verified expiry reclaims hosted bytes and restores the exact causal checkpoint", () => {
  live.setRetentionArchiveDirectory(coldDir);
  const doc = "notebook";
  const page = "page";
  const rm = RmDocument.empty(crypto.randomUUID()).serialize();
  const checkpoint = encodeSnapshot(rm, { shapes: [] });
  const sha256 = digest(rm);
  live.putDocuments(USER, JSON.stringify({ documents: [{ id: doc, type: "notebook", pages: [{ id: page }] }] }));
  live.putPage(USER, doc, page, "", rm, "device");
  const seq = live.putSnapshot(USER, doc, page, checkpoint);
  const history = live.documentHistoryDigest(USER, doc);
  const used = live.usageBytes(USER, "created");
  expect(live.retentionState(USER, doc)).toBeNull();
  const proof: RetentionSyncProof = { pages: [{ id: page, sha256, assets: [] }],
    sourceSha256: null, openedAt: START, pendingEdits: false };
  expect(live.recordRetentionSync(USER, doc, { ...proof, pages: [] }, START)).toBe(false);
  expect(live.recordRetentionSync(USER, doc, proof, START)).toBe(true);
  expect(live.recordRetentionSync(USER, doc, proof, START + 120_000)).toBe(true);
  const due = START + RETENTION_WINDOW_MS;
  expect(live.retentionCanExpire(USER, doc, due)).toBe(false);
  expect(live.retentionNeedsProof(USER, due)).toEqual([doc]);
  expect(live.recordRetentionSync(USER, doc, { ...proof, openedAt: null }, due - 1)).toBe(true);
  expect(live.retentionCanExpire(USER, doc, due - 1)).toBe(false);
  expect(live.retentionCanExpire(USER, doc, due)).toBe(true);
  expect(live.expireRetentionDocument(USER, doc, due, live)).toBeNull();

  const restored = captureRestore();
  // A relocated row can use a different stored path for the same local blob.
  const peerSeq = live.putSnapshot("peer", doc, page, checkpoint);
  const shared = live["db"].query<{ path: string }, [number]>("SELECT path FROM page_snapshots WHERE seq=?").get(seq)!;
  live["db"].run("UPDATE page_snapshots SET path=? WHERE seq=?", [join("/relocated", basename(shared.path)), peerSeq]);
  live.setStorageHeadroom(HOSTED_STORAGE_RESERVE);
  const coldPath = fs.realpathSync(coldDir);
  const cold = fs.statfsSync(coldPath, { bigint: true });
  const statfs = fs.statfsSync;
  const pressure = spyOn(fs, "statfsSync").mockImplementation((path) => String(path) === coldPath
    ? { ...cold, bsize: 1n, bavail: BigInt(HOSTED_STORAGE_RESERVE) + 1n }
    : statfs(path, { bigint: true }));
  try {
    expect(live.expireRetentionDocument(USER, doc, due, restored)).toBeNull();
    expect(live.retentionState(USER, doc)).toBe("ready");
    expect(live.getSnapshotBytes(USER, doc, page, seq)).toEqual(checkpoint);
    expect(readdirSync(coldDir)).toEqual([".weft-retention-owner"]);
  } finally { pressure.mockRestore(); }
  expect(live.expireRetentionDocument(USER, doc, due, restored)).toEqual({ created: used, sources: 0 });
  expect(live.retentionStates(USER)).toEqual({ [doc]: "on-tablet" });
  expect(live.usageBytes(USER, "created")).toBe(0);
  expect(live.getPage(USER, doc, page)).toBeNull();
  expect(live.getSnapshotBytes(USER, doc, page, seq)).toBeNull();
  expect(live.getSnapshotBytes("peer", doc, page, peerSeq)).toEqual(checkpoint);

  // A corrupt capsule reference must never become an empty tablet-only fetch.
  const capsule = live["db"].query<{ id: string; key: string; size: number; digest: string }, [string, string]>(
    `SELECT capsule_id AS id, capsule_key AS key, capsule_size AS size, capsule_digest AS digest
     FROM document_retention WHERE user_id=? AND doc=?`,
  ).get(USER, doc)!;
  live["db"].run("UPDATE document_retention SET capsule_key=NULL WHERE user_id=? AND doc=?", [USER, doc]);
  expect(live.startRetentionFetch(USER, doc)).toBe("on-tablet");
  live["db"].run(`UPDATE document_retention SET capsule_id=NULL, capsule_size=NULL, capsule_digest=NULL
    WHERE user_id=? AND doc=?`, [USER, doc]);
  expect(live.startRetentionFetch(USER, doc)).toBe("on-tablet");
  live["db"].run(`UPDATE document_retention SET capsule_id=?, capsule_key=?, capsule_size=?, capsule_digest=?
    WHERE user_id=? AND doc=?`, [capsule.id, capsule.key, capsule.size, capsule.digest, USER, doc]);

  restored.close();
  verifier = undefined;
  rmSync(restorePath);
  rmSync(restorePath + "-files", { recursive: true });
  live.putDocuments(USER, JSON.stringify({
    documents: [{ id: doc, type: "notebook", pages: [{ id: page }, { id: "new-page" }] }],
  }));
  expect(() => live.startRetentionFetch(USER, doc, { created: used - 1, sources: 0 })).toThrow("weft-retention-quota");
  expect(live.startRetentionFetch(USER, doc, { created: used, sources: 0 })).toBe("fetching");
  expect(readdirSync(coldDir)).toEqual([".weft-retention-owner"]);
  expect(live.documentHistoryDigest(USER, doc)).toBe(history);
  expect(live.getSnapshotBytes(USER, doc, page, seq)).toEqual(checkpoint);
  expect(live.usageBytes(USER, "created")).toBe(used);
  expect(live.recordRetentionSync(USER, doc, { ...proof, openedAt: null }, due + 1)).toBe(false);
  live.putPage(USER, doc, "new-page", "", rm, "device");
  expect(live.recordRetentionSync(USER, doc, {
    ...proof, openedAt: null, pages: [...proof.pages, { id: "new-page", sha256, assets: [] }],
  }, due + 1)).toBe(true);
  expect(live.retentionState(USER, doc)).toBe("ready");
  expect(live.retentionCanExpire(USER, doc, due + 1)).toBe(false);
});

test("restart sweeps an unreferenced checkpoint and preserves a published checkpoint", () => {
  const rm = RmDocument.empty(crypto.randomUUID()).serialize();
  const checkpoint = encodeSnapshot(rm, { shapes: [] });
  const seq = live.putSnapshot(USER, "notebook", "page", checkpoint);
  const orphan = join(livePath + "-files", "snapshots", "a".repeat(64));
  writeFileSync(orphan, checkpoint);
  live.close();
  live = new CloudStore(livePath);
  expect(existsSync(orphan)).toBe(false);
  expect(live.getSnapshotBytes(USER, "notebook", "page", seq)).toEqual(checkpoint);
});

test("source rotation preserves a peer's differently rooted reference to the retired blob", () => {
  const pdf = Buffer.from("%PDF shared source");
  live.putDocuments(USER, JSON.stringify({ documents: [{ id: "old", lastOpened: 1 }, { id: "hot", lastOpened: 2 }] }));
  expect(live.putFile(USER, "old", pdf)).toBe(true);
  expect(live.putFile("peer", "old", pdf)).toBe(true);
  const shared = live.getFileRef(USER, "old")!;
  live["db"].run("UPDATE files SET path=? WHERE user_id=? AND doc=?", [join("/relocated", basename(shared.path)), "peer", "old"]);
  expect(live.putFile(USER, "hot", pdf, "application/pdf", pdf.byteLength)).toBe(true);
  expect(live.getFile(USER, "old")).toBeNull();
  expect(live.getFile("peer", "old")).toEqual(Uint8Array.from(pdf));
});

test("same-ID fetch only charges for the pages that will be restored", () => {
  const doc = { id: "notebook", type: "notebook", pages: [{ id: "keep" }, { id: "retire" }] };
  const rm = RmDocument.empty(crypto.randomUUID()).serialize();
  const checkpoint = encodeSnapshot(rm, { shapes: [] });
  const sha256 = digest(rm);
  const due = START + RETENTION_WINDOW_MS;
  live.setRetentionArchiveDirectory(coldDir);
  live.mergeDocuments(USER, JSON.stringify({ documents: [doc] }), "device");
  const kept = live.putSnapshot(USER, doc.id, "keep", checkpoint);
  const charge = live.usageBytes(USER, "created");
  const retired = live.putSnapshot(USER, doc.id, "retire", checkpoint);
  const proof: RetentionSyncProof = { sourceSha256: null, openedAt: START, pendingEdits: false,
    pages: doc.pages.map(({ id }) => ({ id, sha256, assets: [] })) };
  expect(live.recordRetentionSync(USER, doc.id, proof, START)).toBe(true);
  expect(live.recordRetentionSync(USER, doc.id, { ...proof, openedAt: null }, due)).toBe(true);
  const restored = captureRestore();
  expect(live.expireRetentionDocument(USER, doc.id, due, restored)).toEqual({ created: charge * 2, sources: 0 });
  live.mergeDocuments(USER, JSON.stringify({ documents: [{ ...doc, pages: [{ id: "keep" }] }],
    nativeDeletedPages: { [doc.id]: ["retire"] } }), "device");
  live.setRetentionCaps([USER], charge);
  expect(() => live.startRetentionFetch(USER, doc.id, { created: charge - 1, sources: 0 })).toThrow("weft-retention-quota");
  expect(live.retentionState(USER, doc.id)).toBe("on-tablet");
  expect(live.startRetentionFetch(USER, doc.id, { created: charge, sources: 0 })).toBe("fetching");
  expect(live.usageBytes(USER, "created")).toBe(charge);
  expect(live.getSnapshotBytes(USER, doc.id, "keep", kept)).toEqual(checkpoint);
  expect(live.getSnapshotBytes(USER, doc.id, "retire", retired)).toBeNull();
});

test("cohort sources rotate only with current tablet and independent archive proof", async () => {
  const old = { id: "old", type: "pdf", lastOpened: START, pages: [{ id: "page" }] };
  const hot = { id: "hot", type: "pdf", lastOpened: START + 1, pages: [{ id: "page" }] };
  const source = Buffer.from("%PDF source");
  const now = Date.now();
  const proof: RetentionSyncProof = {
    pages: [{ id: "page", sha256: null, assets: [] }],
    sourceSha256: digest(source),
    openedAt: now, pendingEdits: false,
  };
  live.putDocuments(USER, JSON.stringify({ documents: [old, hot] }));
  expect(live.putFile(USER, old.id, source)).toBe(true);
  expect(live.recordRetentionSync(USER, old.id, { ...proof, openedAt: now - 600_000 }, now - 600_000)).toBe(true);
  const restored = captureRestore();
  live.setRetentionCaps([USER], source.length);
  const submit = (archives: CloudStore[], limit = () => source.length) =>
    live.putHostedFile(USER, hot.id, source, "application/pdf", limit, archives, new AbortController().signal);
  await expect(submit([restored])).rejects.toThrow("weft-retention-quota");
  expect(live.retentionNeedsProof(USER, Date.now(), 1, new Set([old.id, hot.id]))).toEqual([old.id]);
  expect(live.recordRetentionSync(USER, old.id, { ...proof, openedAt: null }, now)).toBe(true);
  await expect(submit([])).rejects.toThrow("weft-retention-quota");
  expect(live.getFile(USER, old.id)).toEqual(Uint8Array.from(source));
  // The verifier runs outside the writer. Another account stays usable, and
  // a write during the proof invalidates it before any victim can be removed.
  live.putFile("peer", "pdf", source);
  const inFlight = submit([restored]).catch(error => error);
  expect(live.getFile("peer", "pdf")).toEqual(Uint8Array.from(source));
  const busy = submit([restored]).catch(error => error);
  live.putDocuments("peer", '{"documents":[{"id":"peer"}]}');
  expect(await busy).toBeInstanceOf(SourceProofBusy);
  expect(await inFlight).toBeInstanceOf(SourceProofBusy);
  let checked = false;
  await expect(submit([restored], () => {
    if (checked) {
      const later = Date.now() / 1000 + 60;
      utimesSync(restored.getFileRef(USER, old.id)!.path, later, later);
    }
    checked = true;
    return source.length;
  })).rejects.toThrow("Source proof changed");
  expect(live.getFile(USER, old.id)).toEqual(Uint8Array.from(source));
  expect(live.getFileRef(USER, hot.id)).toBeNull();
  expect(await submit([restored])).toBe(true);
  expect(live.getFile(USER, old.id)).toBeNull();
  expect(restored.getFile(USER, old.id)).toEqual(Uint8Array.from(source));
  expect(live.getFile(USER, hot.id)).toEqual(Uint8Array.from(source));
  expect(live.usageBytes(USER, "sources")).toBe(source.length);
});

for (const allVictims of [false, true]) {
  test(allVictims ? "pressure retries can attest and rotate thirteen sources atomically" :
    "rotation reaches the thirteenth candidate when colder copies do not match their restore", async () => {
    const cold = Array.from({ length: 13 }, (_, index) => `cold-${index + 1}`);
    const last = cold[12]!;
    const hot = "hot";
    const source = Buffer.from("%PDF archived");
    const changed = Buffer.from("%PDF modified");
    const incoming = allVictims ? Buffer.concat(cold.map(() => source)) : source;
    live.putDocuments(USER, JSON.stringify({ documents: [...cold, hot].map((id, index) => ({
      id, type: "pdf", lastOpened: String(START + index), pages: [{ id: "page" }],
    })) }));
    for (const doc of cold) expect(live.putFile(USER, doc, source)).toBe(true);
    const restored = captureRestore();
    const submit = () => live.putHostedFile(USER, hot, incoming, "application/pdf", () => 0, [restored], new AbortController().signal);
    const now = Date.now();
    const attest = (doc: string, bytes: Uint8Array) => expect(live.recordRetentionSync(USER, doc, {
      pages: [{ id: "page", sha256: null, assets: [] }], pendingEdits: false, openedAt: null,
      sourceSha256: digest(bytes),
    }, now)).toBe(true);
    const cap = source.length * cold.length;
    if (allVictims) {
      live.setRetentionCaps([USER], cap);
      await expect(submit()).rejects.toThrow("weft-retention-quota");
      expect(new Set(live.retentionNeedsProof(USER, Date.now(), 100))).toEqual(new Set(cold.slice(0, 12)));
      await expect(submit()).rejects.toThrow("weft-retention-quota");
      expect(live.retentionNeedsProof(USER, Date.now(), 1, new Set([last]))).toEqual([last]);
      for (const doc of cold.slice(0, 12)) attest(doc, source);
      await expect(submit()).rejects.toThrow("weft-retention-quota");
      expect(cold.every(doc => live.getFileRef(USER, doc))).toBe(true);
      expect(live.getFileRef(USER, hot)).toBeNull();
    } else {
      for (const doc of cold.slice(0, 12)) {
        expect(live.putFile(USER, doc, changed)).toBe(true);
        attest(doc, changed);
      }
      live.setRetentionCaps([USER], cap);
    }
    attest(last, source);
    expect(await submit()).toBe(true);
    expect(live.getFile(USER, hot)).toEqual(Uint8Array.from(incoming));
    expect(live.getFileRef(USER, last)).toBeNull();
    for (const doc of cold.slice(0, 12)) {
      expect(live.getFile(USER, doc)).toEqual(allVictims ? null : Uint8Array.from(changed));
    }
    expect(live.usageBytes(USER, "sources")).toBe(cap);
  });
}

test("first sync uses the tablet open date and leaves older documents on the tablet", () => {
  const doc = { id: "recent", type: "notebook", lastOpened: START, pages: [{ id: "blank" }] };
  const cold = { ...doc, id: "old", lastOpened: START - 10 };
  live.putDocuments(USER, JSON.stringify({ documents: [doc, cold] }));
  const seededAt = START + RETENTION_WINDOW_MS - 10;
  live.seedRetentionDocuments(USER, [doc, cold], seededAt);
  expect(live.retentionState(USER, doc.id)).toBe("fetching");
  const receipt: RetentionSyncProof = { pages: [{ id: "blank", sha256: null, assets: [] }],
    sourceSha256: null, openedAt: null, pendingEdits: false };
  expect(live.retentionState(USER, cold.id)).toBe("on-tablet");
  expect(live.recordRetentionSync(USER, cold.id, receipt, seededAt)).toBe(false);
  expect(live.recordRetentionSync(USER, doc.id, receipt, seededAt)).toBe(true);
  expect(live.retentionCanExpire(USER, doc.id, seededAt)).toBe(false);
  expect(live.retentionCanExpire(USER, doc.id, seededAt + 10)).toBe(true);
  const staleAt = seededAt + 600_000;
  expect(live.retentionNeedsProof(USER, staleAt, 1, new Set(["other"]))).toEqual([]);
  expect(live.retentionNeedsProof(USER, staleAt, 1, new Set([doc.id]))).toEqual([doc.id]);
  expect(live.recordRetentionSync(USER, doc.id, { ...receipt, openedAt: staleAt }, staleAt)).toBe(true);
  expect(live.retentionCanExpire(USER, doc.id, staleAt)).toBe(false);
});

test("aggregate cap atomically rejects writes and imports only for enrolled accounts", () => {
  const source = Buffer.from("%PDF fixture");
  const native = RmDocument.empty(crypto.randomUUID()).serialize();
  const hash = digest(source);
  const cap = source.length + native.length;
  live.setRetentionCaps([USER], cap);
  expect(live.putFile(USER, "source", source)).toBe(true);
  live.putPage(USER, "notebook", "page", "", native, "device");
  expect(live.usageTotal(USER)).toBe(cap);
  expect(() => live.putPage(USER, "notebook", "second", "", native, "device")).toThrow("weft-retention-quota");
  expect(live.getPage(USER, "notebook", "second")).toBeNull();
  expect(live.putFile(USER, "source", source)).toBe(true);
  expect(live.usageTotal(USER)).toBe(cap);
  const input = {
    key: "import-request", digest: hash, name: "Imported PDF", parent: "", pageCount: 1,
    prepare: () => () => ({ native }), pdf: { bytes: source, sha256: hash },
  };
  expect(() => live.importDocument(USER, input, () => {})).toThrow("weft-retention-quota");
  expect(live.importedDocument(USER, input.key, input.digest)).toBeUndefined();
  expect(live.usageTotal(USER)).toBe(cap);
  expect(live.importDocument("unenrolled", input, () => {}).created).toBe(true);
  expect(live.usageTotal("unenrolled")).toBe(cap);
});

test("online browser open waits for a fresh matching tablet receipt", () => {
  const doc = { id: "browser-open", type: "notebook", pages: [{ id: "page" }] };
  const native = RmDocument.empty(crypto.randomUUID()).serialize();
  const sha256 = digest(native);
  const proof: RetentionSyncProof = { pages: [{ id: "page", sha256, assets: [] }],
    sourceSha256: null, openedAt: null, pendingEdits: false };
  live.putDocuments(USER, JSON.stringify({ documents: [doc] }));
  live.putPage(USER, doc.id, "page", "", native, "device");
  expect(live.requestRetentionOpen(USER, doc.id, "missing", START)).toBe(false);
  expect(live.requestRetentionOpen(USER, doc.id, "page", START)).toBe(true);
  expect(live.retentionNeedsProof(USER, START + 1)).toEqual([doc.id]);
  expect(live.recordRetentionSync(USER, doc.id, { ...proof, pages: [] }, START + 1)).toBe(false);
  expect(live.retentionNeedsProof(USER, START + 2)).toEqual([doc.id]);
  expect(live.recordRetentionSync(USER, doc.id, proof, START + 2)).toBe(true);
  expect(live.retentionNeedsProof(USER, START + 3)).toEqual([]);
  const due = START + 2 + RETENTION_WINDOW_MS;
  expect(live.recordRetentionSync(USER, doc.id, proof, due)).toBe(true);
  expect(live.retentionCanExpire(USER, doc.id, due)).toBe(true);
});

test("an archived PDF rehydrates after a relay restart and waits for the changed tablet source", () => {
  live.setRetentionArchiveDirectory(coldDir);
  const doc = { id: "pdf", type: "pdf", pages: [{ id: "page", fileIndex: 0 }] };
  const original = Buffer.concat([Buffer.from("%PDF archived source"), randomBytes(1024 * 1024)]);
  const edit = Buffer.from("%PDF newer tablet source");
  const native = RmDocument.empty(crypto.randomUUID()).serialize();
  const checkpoint = encodeSnapshot(native, { shapes: [] });
  const proof: RetentionSyncProof = { pages: [{ id: "page", sha256: digest(native), assets: [] }],
    sourceSha256: digest(original), openedAt: START, pendingEdits: false };
  live.putDocuments(USER, JSON.stringify({ documents: [doc] }));
  expect(live.putFile(USER, doc.id, original)).toBe(true);
  const sourcePath = live.getFileRef(USER, doc.id)!.path;
  const seq = live.putSnapshot(USER, doc.id, "page", checkpoint);
  expect(live.recordRetentionSync(USER, doc.id, proof, START)).toBe(true);
  const due = START + RETENTION_WINDOW_MS;
  expect(live.recordRetentionSync(USER, doc.id, { ...proof, openedAt: null }, due)).toBe(true);
  const restored = captureRestore();
  expect(live.expireRetentionDocument(USER, doc.id, due, restored)).toEqual({ created: checkpoint.length, sources: original.length });
  expect(existsSync(sourcePath)).toBe(false);
  const coldBackup = live.backup(join(dir, "backups"));
  const coldCopies = join(coldBackup, "files", "capsules");
  const names = readdirSync(coldCopies);
  expect(names).toHaveLength(1);
  expect(readFileSync(join(coldCopies, names[0]!)).byteLength).toBeLessThan(4096);
  live.close();
  const newPath = join(dir, "primary", "replacement.db");
  copyBackup(coldBackup, newPath);
  rmSync(coldDir, { recursive: true });
  live = new CloudStore(newPath);
  expect(live.retentionState(USER, doc.id)).toBe("on-tablet");
  const restoredCapsules = join(newPath + "-files", "capsules");
  const capsule = join(restoredCapsules, readdirSync(restoredCapsules)[0]!);
  const healthy = readFileSync(capsule);
  const corrupt = Buffer.from(healthy);
  corrupt[corrupt.length - 1] = corrupt[corrupt.length - 1]! ^ 1;
  writeFileSync(capsule, corrupt);
  expect(live.startRetentionFetch(USER, doc.id)).toBe("on-tablet");
  expect(live.usageTotal(USER)).toBe(0);
  expect(live.getFile(USER, doc.id)).toBeNull();
  writeFileSync(capsule, healthy);
  expect(live.startRetentionFetch(USER, doc.id)).toBe("fetching");
  expect(existsSync(capsule)).toBe(false);
  expect(live.getFile(USER, doc.id)).toBeNull();
  expect(live.getSnapshotBytes(USER, doc.id, "page", seq)).toEqual(checkpoint);
  expect(live.recordRetentionSync(USER, doc.id, { ...proof, openedAt: null }, due + 1)).toBe(false);
  const newer = { ...proof, openedAt: null, sourceSha256: digest(edit) };
  expect(live.recordRetentionSync(USER, doc.id, newer, due + 1)).toBe(false);
  expect(live.putFile(USER, doc.id, edit)).toBe(true);
  expect(live.recordRetentionSync(USER, doc.id, newer, due + 1)).toBe(true);
  expect(live.retentionState(USER, doc.id)).toBe("ready");
  expect(live.getFile(USER, doc.id)).toEqual(Uint8Array.from(edit));
  expect(restored.getFile(USER, doc.id)).toEqual(Uint8Array.from(original));
});

test("expiry capsules keep the original of a browser-imported PDF", () => {
  live.setRetentionArchiveDirectory(coldDir);
  const source = Buffer.from("%PDF browser-imported original");
  const native = RmDocument.empty(crypto.randomUUID()).serialize();
  const sourceSha256 = digest(source);
  const { id } = live.importDocument(USER, { key: "browser-import", digest: sourceSha256,
    name: "Browser source", parent: "", pageCount: 1, pdf: { bytes: source, sha256: sourceSha256 },
    prepare: () => () => ({ native }),
  }, () => {});
  const { documents } = JSON.parse(live.getDocuments(USER)) as { documents: { id: string; pages: { id: string }[] }[] };
  const page = documents.find(doc => doc.id === id)!.pages[0]!.id;
  const proof: RetentionSyncProof = { pages: [{ id: page, sha256: digest(native), assets: [] }],
    sourceSha256, openedAt: START, pendingEdits: false };
  const due = START + RETENTION_WINDOW_MS;
  expect(live.recordRetentionSync(USER, id, proof, START)).toBe(true);
  expect(live.recordRetentionSync(USER, id, { ...proof, openedAt: null }, due)).toBe(true);
  const restored = captureRestore();
  expect(live.expireRetentionDocument(USER, id, due, restored)).toEqual({ created: native.length, sources: source.length });
  expect(live.getFile(USER, id)).toBeNull();
  expect(live.startRetentionFetch(USER, id)).toBe("fetching");
  expect(live.getFile(USER, id)).toEqual(new Uint8Array(source));
  expect(live.recordRetentionSync(USER, id, { ...proof, openedAt: null }, due + 1)).toBe(true);
});

test("expiry keeps hosted data until the independent copy matches bytes and replay state", () => {
  const doc = "verified-pdf", page = "page", asset = "ink.png";
  const ids = [USER, doc, page] as const;
  const source = Buffer.from("%PDF retained source");
  const rm = RmDocument.empty(crypto.randomUUID()).serialize();
  const checkpoint = encodeSnapshot(rm, { shapes: [] });
  const photo = Uint8Array.of(1, 2, 3);
  const db = live["db"];
  live.setRetentionArchiveDirectory(coldDir);
  const catalogue = { documents: [{ id: doc, name: "Original", type: "pdf", pages: [{ id: page }] }] };
  live.putDocuments(USER, JSON.stringify(catalogue));
  live.putFile(USER, doc, source);
  const seq = live.putSnapshot(USER, doc, page, checkpoint);
  live.putAsset(USER, doc, page, asset, photo);
  db.run("UPDATE assets SET guarded_write=1 WHERE user_id=? AND doc=? AND page=?", ids);
  db.run("INSERT INTO page_floors(user_id,doc,page) VALUES (?,?,?)", ids);
  db.run("INSERT INTO changes(user_id,doc,page,revision,created_at) VALUES (?,?,?,'ops:10+7',0)", ids);
  db.run("INSERT INTO device_doc_manifests(user_id,doc,device,page_catalogue) VALUES (?,?,'fixture',?)",
    [USER, doc, JSON.stringify([page])]);
  db.run("INSERT INTO page_op_batch_receipts VALUES (?,?,?,'batch','a',1,1)", ids);
  db.run("INSERT INTO page_snapshot_receipts VALUES (?,?,?,'snapshot','a',0,1,0)", ids);
  db.run("INSERT INTO page_native_branch_receipts VALUES (?,?,?,'capture','a',0,1,0)", ids);
  const proof: RetentionSyncProof = { pages: [{ id: page, sha256: digest(rm), assets: [{ name: asset, sha256: digest(photo) }] }],
    sourceSha256: digest(source), openedAt: START, pendingEdits: false };
  const due = START + RETENTION_WINDOW_MS;
  expect(isRetentionReceipt({ ...proof, pendingEdits: true })).toBe(false);
  expect(live.recordRetentionSync(USER, doc, proof, START)).toBe(true);
  expect(live.recordRetentionSync(USER, doc, { ...proof, openedAt: null }, due)).toBe(true);
  expect(live.retentionCanExpire(USER, doc, due)).toBe(true);
  const restored = captureRestore();
  for (const config of [{},
    { WEFT_FREE_SYNC_WINDOW_ACCOUNTS: USER, WEFT_RETENTION_RESTORES: "[]" },
    { WEFT_FREE_SYNC_WINDOW_ACCOUNTS: USER, WEFT_BILLING_PREVIEW: "1" },
    { WEFT_FREE_SYNC_WINDOW_ACCOUNTS: USER, WEFT_CREEM_ENABLED: "1" }]) {
    const policy = new HostedSyncWindow(live, { WEFT_RETENTION_RESTORES: JSON.stringify([restorePath]), ...config });
    try { expect(policy.expire(USER, doc, due)).toBe(false); }
    finally { policy.close(); }
  }

  const archive = new Database(restorePath, { readwrite: true, create: false });
  const kept = (condition: string) => {
    const used = live.usageTotal(USER);
    expect(live.expireRetentionDocument(USER, doc, due, restored), condition).toBeNull();
    expect(live.retentionState(USER, doc), condition).toBe("ready");
    expect(live.usageTotal(USER), condition).toBe(used);
  };
  try {
    for (const [table, column, changed, original] of [
      ["page_snapshots", "unmatched_ink_erases", JSON.stringify([{ author: crypto.randomUUID(), clock: 7 }]), null],
      ["page_snapshots", "text_lineage", JSON.stringify({ [crypto.randomUUID() + ":1"]: { clock: 2 } }), null],
      ["page_floors", "publication_floor", 7, 0],
      ["page_floors", "shared_tablet_merge", 1, 0],
      ["page_native_branch_receipts", "request_hash", "b", "a"],
      ["page_snapshot_receipts", "request_hash", "b", "a"],
      ["page_op_batch_receipts", "request_hash", "b", "a"],
      ["assets", "guarded_write", 0, 1],
      ["changes", "revision", "ops:9+7", "ops:10+7"],
    ] as const) {
      const where = `user_id=? AND doc=? AND page=?${table === "changes" ? " AND created_at=0" : ""}`;
      const update = archive.query(`UPDATE ${table} SET ${column}=? WHERE ${where}`);
      update.run(changed, ...ids);
      expect(archive.query(`SELECT ${column} AS value FROM ${table} WHERE ${where}`).all(...ids)).toEqual([{ value: changed }]);
      kept(`${table}.${column}`);
      update.run(original, ...ids);
    }
    for (const [table, column, filter, keys, changed, original] of [
      ["device_doc_manifests", "page_catalogue", "user_id=? AND doc=?", [USER, doc], "[]", JSON.stringify([page])],
      ["documents", "json", "user_id=?", [USER], JSON.stringify({ documents: [{ ...catalogue.documents[0], name: "Different" }] }), JSON.stringify(catalogue)],
      ["documents", "retired_notebook_pages", "user_id=?", [USER], JSON.stringify({ [doc]: ["retired"] }), "{}"],
    ] as const) {
      const update = archive.query(`UPDATE ${table} SET ${column}=? WHERE ${filter}`);
      expect(update.run(changed, ...keys).changes).toBe(1);
      kept(`${table}.${column}`);
      update.run(original, ...keys);
    }
    const stored = archive.query<{ path: string }, [number]>("SELECT path FROM page_snapshots WHERE seq=?").get(seq)!;
    for (const path of [restored.getFileRef(USER, doc)!.path, join(restorePath + "-files", "snapshots", basename(stored.path))]) {
      const saved = readFileSync(path);
      const corrupt = Buffer.from(saved);
      corrupt[0] ^= 1;
      writeFileSync(path, corrupt);
      kept("corrupt on-disk archived blob");
      writeFileSync(path, saved);
    }
    const changed = Uint8Array.of(3, 2, 1);
    db.run("UPDATE assets SET bytes=?,etag=? WHERE user_id=? AND doc=? AND page=?", [changed, digest(changed), ...ids]);
    expect(live.recordRetentionSync(USER, doc, { ...proof, openedAt: null }, due)).toBe(false);
    kept("attachment changed after tablet receipt");
    db.run("UPDATE assets SET bytes=?,etag=? WHERE user_id=? AND doc=? AND page=?", [photo, digest(photo), ...ids]);
    expect(live.expireRetentionDocument(USER, doc, due, restored)).toMatchObject({ sources: source.byteLength });
    expect(live.startRetentionFetch(USER, doc)).toBe("fetching");
    expect(live.putFile(USER, doc, source)).toBe(true);
    expect(live.recordRetentionSync(USER, doc, { ...proof, openedAt: null }, due)).toBe(true);
    const author = crypto.randomUUID();
    const edited = RmDocument.parse(rm);
    edited.appendLine({ kind: "line", tool: Pen.FINELINER_1, color: PenColor.BLACK, thicknessScale: 1,
      startingLength: 0, moveId: null, timestamp: crdtId(0, 1),
      points: [{ x: 1, y: 2, width: 5, speed: 1, direction: 0, pressure: 128 }] }, { authorUuid: author });
    live.putSnapshot(USER, doc, page, encodeSnapshot(edited.serialize(), { shapes: [] }));
    expect(live.recordRetentionSync(USER, doc, { ...proof, openedAt: null }, due)).toBe(false);
  } finally { archive.close(); }
});

test("expiry refuses an orphaned page even when the verifier has the same page", () => {
  const doc = "notebook", page = "page";
  const bytes = RmDocument.empty(crypto.randomUUID()).serialize();
  live.setRetentionArchiveDirectory(coldDir);
  live.putDocuments(USER, JSON.stringify({ documents: [{ id: doc, type: "notebook", pages: [{ id: page }] }] }));
  live.putPage(USER, doc, page, "", bytes, "device");
  live.putPage(USER, doc, "orphan", "", bytes, "device");
  const restored = captureRestore();
  const proof: RetentionSyncProof = { pages: [{ id: page, sha256: digest(bytes), assets: [] }],
    sourceSha256: null, openedAt: START, pendingEdits: false };
  const due = START + RETENTION_WINDOW_MS;
  expect(live.recordRetentionSync(USER, doc, proof, START)).toBe(true);
  expect(live.recordRetentionSync(USER, doc, { ...proof, openedAt: null }, due)).toBe(true);
  expect(live.expireRetentionDocument(USER, doc, due, restored)).toBeNull();
  expect(restored.getPage(USER, doc, "orphan")?.bytes).toEqual(bytes);
  expect(live.getPage(USER, doc, "orphan")?.bytes).toEqual(bytes);
  expect(live.getPage(USER, doc, page)?.bytes).toEqual(bytes);
});

test("capsules preserve exact replay across stopped operation storage rewrites", () => {
  const doc = "old";
  const page = "page";
  const author = "aaaaaaaa-0000-4000-a000-000000000037";
  const native = RmDocument.empty(author);
  const base = native.serialize();
  native.appendLine({
    kind: "line", tool: Pen.FINELINER_1, color: PenColor.BLACK, thicknessScale: 1,
    startingLength: 0, moveId: null, timestamp: crdtId(0, 1),
    points: Array.from({ length: 500 }, (_, x) => ({ x, y: 50, width: 5, speed: 1, direction: 0, pressure: 128 })),
  }, { authorUuid: author });
  const ops = diffToOps(base, native.serialize()).ops.map(encodeOp);
  live.setRetentionArchiveDirectory(coldDir);
  live.putDocuments(USER, JSON.stringify({ documents: [{ id: doc, type: "notebook", pages: [{ id: page }] }] }));
  live.putSnapshot(USER, doc, page, encodeSnapshot(base, { shapes: [] }));
  const head = live.appendOps(USER, doc, page, ops, "Fixture").lastSeq;
  const original = live.opsSince(USER, doc, page, 0);
  const history = live.documentHistoryDigest(USER, doc);
  const historicalState = live.stateAt(USER, doc, page, head);
  const bytes = live.usageTotal(USER);
  const sha256 = live.readRecoveryPage(USER, doc, page, null, null)!.body!.nativeSha256;
  const receipt: RetentionSyncProof = { pages: [{ id: page, sha256, assets: [] }],
    sourceSha256: null, openedAt: START, pendingEdits: false };
  copyBackup(live.backup(join(dir, "verify")), restorePath);
  expect(rewriteOpStorage(restorePath, "pack").rows).toBeGreaterThan(0);
  verifier = new CloudStore(restorePath, { readOnly: true });
  expect(live.recordRetentionSync(USER, doc, receipt, START)).toBe(true);
  let due = START + RETENTION_WINDOW_MS;
  for (const layout of ["pack", "unpack"] as const) {
    expect(live.recordRetentionSync(USER, doc, { ...receipt, openedAt: null }, due)).toBe(true);
    expect(live.expireRetentionDocument(USER, doc, due, verifier)?.created).toBe(bytes);
    live.close();
    rewriteOpStorage(livePath, layout);
    live = new CloudStore(livePath);
    live.setRetentionArchiveDirectory(coldDir);
    expect(live.startRetentionFetch(USER, doc)).toBe("fetching");
    expect(live.opsSince(USER, doc, page, 0)).toEqual(original);
    expect(live.documentHistoryDigest(USER, doc)).toBe(history);
    expect(live.stateAt(USER, doc, page, head)).toEqual(historicalState);
    expect(live.usageTotal(USER)).toBe(bytes);
    expect(live.recordRetentionSync(USER, doc, { ...receipt, openedAt: null }, due)).toBe(true);
    due += RETENTION_WINDOW_MS;
  }
});

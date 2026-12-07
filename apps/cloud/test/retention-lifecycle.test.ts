import { copyBackup } from "./copy-backup";
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Pen, PenColor, RmDocument, crdtId } from "@weft/rm-format";
import { diffToOps, encodeOp, encodeSnapshot } from "@weft/sync-engine";
import { rewriteOpStorage } from "../src/op-storage";
import { CloudStore, isRetentionQuotaError } from "../src/store";
import { RETENTION_WINDOW_MS, type RetentionSyncProof } from "../src/retention-proof";

const START = 1_800_000_000_000;
const USER = "retention-fixture";

test("verified expiry reclaims hosted bytes and restores the exact causal checkpoint", () => {
  const dir = mkdtempSync(join(tmpdir(), "weft-retention-lifecycle-"));
  mkdirSync(join(dir, "primary"));
  mkdirSync(join(dir, "cold"));
  const live = new CloudStore(join(dir, "primary", "live.db"));
  live.setRetentionArchiveDirectory(join(dir, "cold"));
  const doc = "notebook";
  const page = "page";
  const rm = RmDocument.empty(crypto.randomUUID()).serialize();
  const checkpoint = encodeSnapshot(rm, { shapes: [] });
  const sha256 = new Bun.CryptoHasher("sha256").update(rm).digest("hex");
  const restorePath = join(dir, "restored.db");
  let restored: CloudStore | undefined;
  try {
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

    copyBackup(live.backup(join(dir, "backups")), restorePath);
    restored = new CloudStore(restorePath, { readOnly: true });
    // A relocated row can use a different stored path for the same local blob.
    const peerSeq = live.putSnapshot("peer", doc, page, checkpoint);
    const shared = live["db"].query<{ path: string }, [number]>("SELECT path FROM page_snapshots WHERE seq=?").get(seq)!;
    live["db"].run("UPDATE page_snapshots SET path=? WHERE seq=?", [join("/relocated", basename(shared.path)), peerSeq]);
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
    restored = undefined;
    rmSync(restorePath);
    rmSync(restorePath + "-files", { recursive: true });
    live.putDocuments(USER, JSON.stringify({
      documents: [{ id: doc, type: "notebook", pages: [{ id: page }, { id: "new-page" }] }],
    }));
    expect(() => live.startRetentionFetch(USER, doc, { created: used - 1, sources: 0 })).toThrow("weft-retention-quota");
    expect(live.startRetentionFetch(USER, doc, { created: used, sources: 0 })).toBe("fetching");
    expect(readdirSync(join(dir, "cold"))).toEqual([".weft-retention-owner"]);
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
  } finally {
    restored?.close();
    live.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("restart sweeps an unreferenced checkpoint and preserves a published checkpoint", () => {
  const dir = mkdtempSync(join(tmpdir(), "weft-retention-snapshot-cleanup-"));
  const dbPath = join(dir, "relay.db");
  let store = new CloudStore(dbPath);
  try {
    const rm = RmDocument.empty(crypto.randomUUID()).serialize();
    const checkpoint = encodeSnapshot(rm, { shapes: [] });
    const seq = store.putSnapshot(USER, "notebook", "page", checkpoint);
    const orphan = join(dbPath + "-files", "snapshots", "a".repeat(64));
    writeFileSync(orphan, checkpoint);
    store.close();
    store = new CloudStore(dbPath);
    expect(existsSync(orphan)).toBe(false);
    expect(store.getSnapshotBytes(USER, "notebook", "page", seq)).toEqual(checkpoint);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("source rotation preserves a peer's differently rooted reference to the retired blob", () => {
  const live = new CloudStore();
  try {
    const pdf = Buffer.from("%PDF shared source");
    live.putDocuments(USER, JSON.stringify({ documents: [{ id: "old", lastOpened: 1 }, { id: "hot", lastOpened: 2 }] }));
    expect(live.putFile(USER, "old", pdf)).toBe(true);
    expect(live.putFile("peer", "old", pdf)).toBe(true);
    const shared = live.getFileRef(USER, "old")!;
    live["db"].run("UPDATE files SET path=? WHERE user_id=? AND doc=?", [join("/relocated", basename(shared.path)), "peer", "old"]);
    expect(live.putFile(USER, "hot", pdf, "application/pdf", pdf.byteLength)).toBe(true);
    expect(live.getFile(USER, "old")).toBeNull();
    expect(live.getFile("peer", "old")).toEqual(Uint8Array.from(pdf));
  } finally { live.close(); }
});

test("same-ID fetch only charges for the pages that will be restored", () => {
  const dir = mkdtempSync(join(tmpdir(), "weft-retention-retired-page-"));
  const primary = join(dir, "primary");
  const cold = join(dir, "cold");
  mkdirSync(primary);
  mkdirSync(cold);
  const live = new CloudStore(join(primary, "live.db"));
  const doc = { id: "notebook", type: "notebook", pages: [{ id: "keep" }, { id: "retire" }] };
  const rm = RmDocument.empty(crypto.randomUUID()).serialize();
  const checkpoint = encodeSnapshot(rm, { shapes: [] });
  const sha256 = new Bun.CryptoHasher("sha256").update(rm).digest("hex");
  const due = START + RETENTION_WINDOW_MS;
  let restored: CloudStore | undefined;
  try {
    live.setRetentionArchiveDirectory(cold);
    live.mergeDocuments(USER, JSON.stringify({ documents: [doc] }), "device");
    const kept = live.putSnapshot(USER, doc.id, "keep", checkpoint);
    const charge = live.usageBytes(USER, "created");
    const retired = live.putSnapshot(USER, doc.id, "retire", checkpoint);
    const proof: RetentionSyncProof = { sourceSha256: null, openedAt: START, pendingEdits: false,
      pages: doc.pages.map(({ id }) => ({ id, sha256, assets: [] })) };
    expect(live.recordRetentionSync(USER, doc.id, proof, START)).toBe(true);
    expect(live.recordRetentionSync(USER, doc.id, { ...proof, openedAt: null }, due)).toBe(true);
    const restorePath = join(dir, "restored.db");
    copyBackup(live.backup(join(dir, "backups")), restorePath);
    restored = new CloudStore(restorePath, { readOnly: true });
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
  } finally {
    restored?.close();
    live.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cohort sources rotate only with current tablet and independent archive proof", () => {
  const dir = mkdtempSync(join(tmpdir(), "weft-retention-sources-"));
  const live = new CloudStore(join(dir, "live.db"));
  const old = { id: "old", type: "pdf", lastOpened: START, pages: [{ id: "page" }] };
  const hot = { id: "hot", type: "pdf", lastOpened: START + 1, pages: [{ id: "page" }] };
  const source = Buffer.from("%PDF source");
  const now = Date.now();
  const proof: RetentionSyncProof = {
    pages: [{ id: "page", sha256: null, assets: [] }],
    sourceSha256: new Bun.CryptoHasher("sha256").update(source).digest("hex"),
    openedAt: now, pendingEdits: false,
  };
  const restorePath = join(dir, "restored.db");
  let restored: CloudStore | undefined;
  try {
    live.putDocuments(USER, JSON.stringify({ documents: [old, hot] }));
    expect(live.putFile(USER, old.id, source)).toBe(true);
    expect(live.recordRetentionSync(USER, old.id, { ...proof, openedAt: now - 600_000 }, now - 600_000)).toBe(true);
    copyBackup(live.backup(join(dir, "backups")), restorePath);
    restored = new CloudStore(restorePath, { readOnly: true });
    live.setRetentionCaps([USER], source.length);
    expect(() => live.putFile(USER, hot.id, source, "application/pdf", 0, [live, restored])).toThrow("weft-retention-quota");
    expect(live.retentionNeedsProof(USER, Date.now(), 1, new Set([old.id, hot.id]))).toEqual([old.id]);
    expect(live.recordRetentionSync(USER, old.id, { ...proof, openedAt: null }, now)).toBe(true);
    expect(live.retentionNeedsProof(USER, Date.now(), 1, new Set([old.id, hot.id]))).toEqual([]);
    expect(() => live.putFile(USER, hot.id, source, "application/pdf", source.length, null)).toThrow("weft-retention-quota");
    expect(live.getFile(USER, old.id)).toEqual(Uint8Array.from(source));
    expect(live.putFile(USER, hot.id, source, "application/pdf", 0, [live, restored])).toBe(true);
    expect(live.getFile(USER, old.id)).toBeNull();
    expect(restored.getFile(USER, old.id)).toEqual(Uint8Array.from(source));
    expect(live.getFile(USER, hot.id)).toEqual(Uint8Array.from(source));
    expect(live.usageBytes(USER, "sources")).toBe(source.length);
  } finally {
    restored?.close();
    live.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const allVictims of [false, true]) {
  test(allVictims ? "pressure retries can attest and rotate thirteen sources atomically" :
    "rotation reaches the thirteenth candidate when colder copies do not match their restore", () => {
    const dir = mkdtempSync(join(tmpdir(), "weft-retention-pressure-"));
    const live = new CloudStore(join(dir, "relay.db"));
    const restorePath = join(dir, "restored.db");
    let restored: CloudStore | undefined;
    try {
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
      copyBackup(live.backup(join(dir, "backups")), restorePath);
      restored = new CloudStore(restorePath, { readOnly: true });
      const archives = [restored];
      const now = Date.now();
      const attest = (doc: string, bytes: Uint8Array) => expect(live.recordRetentionSync(USER, doc, {
        pages: [{ id: "page", sha256: null, assets: [] }], pendingEdits: false, openedAt: null,
        sourceSha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
      }, now)).toBe(true);
      const cap = source.length * cold.length;
      if (allVictims) {
        live.setRetentionCaps([USER], cap);
        const submit = () => live.putFile(USER, hot, incoming, "application/pdf", 0, archives);
        expect(submit).toThrow("weft-retention-quota");
        expect(new Set(live.retentionNeedsProof(USER, Date.now(), 100))).toEqual(new Set(cold.slice(0, 12)));
        expect(submit).toThrow("weft-retention-quota");
        expect(live.retentionNeedsProof(USER, Date.now(), 1, new Set([last]))).toEqual([last]);
        for (const doc of cold.slice(0, 12)) attest(doc, source);
        expect(submit).toThrow("weft-retention-quota");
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
      expect(live.putFile(USER, hot, incoming, "application/pdf", 0, archives)).toBe(true);
      expect(live.getFile(USER, hot)).toEqual(Uint8Array.from(incoming));
      expect(live.getFileRef(USER, last)).toBeNull();
      for (const doc of cold.slice(0, 12)) {
        expect(live.getFile(USER, doc)).toEqual(allVictims ? null : Uint8Array.from(changed));
      }
      expect(live.usageBytes(USER, "sources")).toBe(cap);
    } finally {
      restored?.close();
      live.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("first sync uses the tablet open date and leaves older documents on the tablet", () => {
  const live = new CloudStore();
  try {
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
  } finally {
    live.close();
  }
});

test("aggregate cap atomically rejects writes and imports only for enrolled accounts", () => {
  const dir = mkdtempSync(join(tmpdir(), "weft-retention-cap-"));
  const live = new CloudStore(join(dir, "live.db"));
  const source = Buffer.from("%PDF fixture");
  const native = RmDocument.empty(crypto.randomUUID()).serialize();
  const hash = new Bun.CryptoHasher("sha256").update(source).digest("hex");
  const cap = source.length + native.length;
  try {
    live.setRetentionCaps([USER], cap);
    expect(live.putFile(USER, "source", source)).toBe(true);
    live.putPage(USER, "notebook", "page", "", native, "device");
    expect(live.usageTotal(USER)).toBe(cap);
    try {
      live.putPage(USER, "notebook", "second", "", native, "device");
      throw new Error("unexpected success");
    } catch (error) {
      expect(isRetentionQuotaError(error)).toBe(true);
    }
    expect(live.getPage(USER, "notebook", "second")).toBeNull();
    expect(live.putFile(USER, "source", source)).toBe(true);
    expect(live.usageTotal(USER)).toBe(cap);
    const input = {
      key: "import-request", digest: hash, name: "Imported PDF", parent: "", pageCount: 1,
      prepare: () => () => ({ native }), pdf: { bytes: source, sha256: hash },
    };
    try {
      live.importDocument(USER, input, () => {});
      throw new Error("unexpected success");
    } catch (error) {
      expect(isRetentionQuotaError(error)).toBe(true);
    }
    expect(live.importedDocument(USER, input.key, input.digest)).toBeUndefined();
    expect(live.usageTotal(USER)).toBe(cap);
    expect(live.importDocument("unenrolled", input, () => {}).created).toBe(true);
    expect(live.usageTotal("unenrolled")).toBe(cap);
  } finally {
    live.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("online browser open waits for a fresh matching tablet receipt", () => {
  const live = new CloudStore();
  const doc = { id: "browser-open", type: "notebook", pages: [{ id: "page" }] };
  const native = RmDocument.empty(crypto.randomUUID()).serialize();
  const sha256 = new Bun.CryptoHasher("sha256").update(native).digest("hex");
  const proof: RetentionSyncProof = { pages: [{ id: "page", sha256, assets: [] }],
    sourceSha256: null, openedAt: null, pendingEdits: false };
  try {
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
  } finally {
    live.close();
  }
});

test("an archived PDF rehydrates after a relay restart and waits for the changed tablet source", () => {
  const dir = mkdtempSync(join(tmpdir(), "weft-retention-pdf-"));
  mkdirSync(join(dir, "primary"));
  mkdirSync(join(dir, "cold"));
  const livePath = join(dir, "primary", "live.db");
  let live = new CloudStore(livePath);
  live.setRetentionArchiveDirectory(join(dir, "cold"));
  const doc = { id: "pdf", type: "pdf", pages: [{ id: "page", fileIndex: 0 }] };
  const original = Buffer.from("%PDF archived source");
  const edit = Buffer.from("%PDF newer tablet source");
  const hash = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  const proof: RetentionSyncProof = { pages: [{ id: "page", sha256: null, assets: [] }],
    sourceSha256: hash(original), openedAt: START, pendingEdits: false };
  const restorePath = join(dir, "restored.db");
  let restored: CloudStore | undefined;
  try {
    live.putDocuments(USER, JSON.stringify({ documents: [doc] }));
    expect(live.putFile(USER, doc.id, original)).toBe(true);
    expect(live.recordRetentionSync(USER, doc.id, proof, START)).toBe(true);
    const due = START + RETENTION_WINDOW_MS;
    expect(live.recordRetentionSync(USER, doc.id, { ...proof, openedAt: null }, due)).toBe(true);
    copyBackup(live.backup(join(dir, "backups")), restorePath);
    restored = new CloudStore(restorePath, { readOnly: true });
    expect(live.expireRetentionDocument(USER, doc.id, due, restored)).toEqual({ created: 0, sources: original.length });
    const coldBackup = live.backup(join(dir, "backups"));
    expect(readdirSync(join(coldBackup, "files", "capsules"))).toHaveLength(1);
    live.close();
    const newPath = join(dir, "primary", "replacement.db");
    copyBackup(coldBackup, newPath);
    rmSync(join(dir, "cold"), { recursive: true });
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
    expect(live.getFile(USER, doc.id)).toEqual(Uint8Array.from(original));
    const newer = { ...proof, openedAt: null, sourceSha256: hash(edit) };
    expect(live.recordRetentionSync(USER, doc.id, newer, due + 1)).toBe(false);
    expect(live.putFile(USER, doc.id, edit)).toBe(true);
    expect(live.recordRetentionSync(USER, doc.id, newer, due + 1)).toBe(true);
    expect(live.retentionState(USER, doc.id)).toBe("ready");
    expect(live.getFile(USER, doc.id)).toEqual(Uint8Array.from(edit));
    expect(restored.getFile(USER, doc.id)).toEqual(Uint8Array.from(original));
  } finally {
    restored?.close();
    live.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("account closure clears the cold recovery key and physically removes its capsule", () => {
  const dir = mkdtempSync(join(tmpdir(), "weft-retention-delete-"));
  mkdirSync(join(dir, "primary"));
  const external = join(dir, "cold");
  mkdirSync(external);
  const live = new CloudStore(join(dir, "primary", "live.db"));
  live.setRetentionArchiveDirectory(external);
  const doc = { id: "pdf", type: "pdf", pages: [{ id: "page", fileIndex: 0 }] };
  const bytes = Buffer.from("%PDF capsule account deletion fixture");
  const sourceSha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  const proof: RetentionSyncProof = { pages: [{ id: "page", sha256: null, assets: [] }],
    sourceSha256, openedAt: START, pendingEdits: false };
  let verifier: CloudStore | undefined;
  try {
    live.putDocuments(USER, JSON.stringify({ documents: [doc] }));
    live.putFile(USER, doc.id, bytes);
    expect(live.recordRetentionSync(USER, doc.id, proof, START)).toBe(true);
    const due = START + RETENTION_WINDOW_MS;
    expect(live.recordRetentionSync(USER, doc.id, { ...proof, openedAt: null }, due)).toBe(true);
    const db = join(dir, "verifier.db");
    copyBackup(live.backup(join(dir, "backups")), db);
    verifier = new CloudStore(db, { readOnly: true });
    expect(live.expireRetentionDocument(USER, doc.id, due, verifier)?.sources).toBe(bytes.length);
    const capsule = join(external, readdirSync(external).find(name => /^[0-9a-f]{64}$/.test(name))!);
    expect(readFileSync(capsule).includes(bytes)).toBe(false);
    live.stageAccountPurge(USER);
    expect(live.retentionState(USER, doc.id)).toBeNull();
    expect(live.startRetentionFetch(USER, doc.id)).toBeNull();
    expect(live.drainAccountPurge(USER)).toEqual({ removed: 1, remaining: 0 });
    expect(existsSync(capsule)).toBe(false);
  } finally {
    verifier?.close();
    live.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("capsules preserve exact replay across stopped operation storage rewrites", () => {
  const root = mkdtempSync(join(tmpdir(), "weft-retention-packed-"));
  mkdirSync(join(root, "primary"));
  const cold = join(root, "cold");
  mkdirSync(cold);
  const db = join(root, "primary", "relay.db");
  let live = new CloudStore(db);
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
  const verifierPath = join(root, "verify.db");
  let verifier: CloudStore | undefined;
  try {
    live.setRetentionArchiveDirectory(cold);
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
    copyBackup(live.backup(join(root, "verify")), verifierPath);
    expect(rewriteOpStorage(verifierPath, "pack").rows).toBeGreaterThan(0);
    verifier = new CloudStore(verifierPath, { readOnly: true });
    expect(live.recordRetentionSync(USER, doc, receipt, START)).toBe(true);
    let due = START + RETENTION_WINDOW_MS;
    for (const layout of ["pack", "unpack"] as const) {
      expect(live.recordRetentionSync(USER, doc, { ...receipt, openedAt: null }, due)).toBe(true);
      expect(live.expireRetentionDocument(USER, doc, due, verifier)?.created).toBe(bytes);
      live.close();
      rewriteOpStorage(db, layout);
      live = new CloudStore(db);
      live.setRetentionArchiveDirectory(cold);
      expect(live.startRetentionFetch(USER, doc)).toBe("fetching");
      expect(live.opsSince(USER, doc, page, 0)).toEqual(original);
      expect(live.documentHistoryDigest(USER, doc)).toBe(history);
      expect(live.stateAt(USER, doc, page, head)).toEqual(historicalState);
      expect(live.usageTotal(USER)).toBe(bytes);
      expect(live.recordRetentionSync(USER, doc, { ...receipt, openedAt: null }, due)).toBe(true);
      due += RETENTION_WINDOW_MS;
    }
  } finally {
    verifier?.close();
    live.close();
    rmSync(root, { recursive: true, force: true });
  }
});

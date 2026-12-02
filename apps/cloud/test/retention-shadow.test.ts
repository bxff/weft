import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Pen, PenColor, RmDocument, crdtId } from "@weft/rm-format";
import { applyOps, decodeSnapshot, encodeOp, encodeSnapshot, lineBlockToAddOp } from "@weft/sync-engine";
import { startCloud } from "../src/server";
import { runRetentionShadow, type ShadowInput } from "../src/retention-shadow";

const DAY = 24 * 60 * 60 * 1000;
const START = 1_800_000_000_000;
const USER = "shadow-fixture";
const browser = { authorization: `Bearer dev:${USER}` };

function draw(author: string, x: number) {
  const native = RmDocument.empty(author);
  const line = native.appendLine({
    kind: "line", tool: Pen.BALLPOINT_2, color: PenColor.BLACK, moveId: null,
    startingLength: 0, thicknessScale: 1, timestamp: crdtId(0, 0),
    points: [x, x + 25].map(x => ({ x, y: 10, width: 6, speed: 0, direction: 0, pressure: 128 })),
  }, { authorUuid: author });
  return { native, line };
}

function singlePagePdf() {
  let text = "%PDF-1.4\n";
  const entries = ["0000000000 65535 f \n"];
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>",
  ];
  for (const [index, object] of objects.entries()) {
    entries.push(text.length.toString().padStart(10, "0") + " 00000 n \n");
    text += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = text.length;
  text += `xref\n0 4\n${entries.join("")}trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(text);
}

function lineCount(native: RmDocument) {
  return [...native.tree().walk()].filter(([, item]) => item.kind === "line").length;
}

test("the offline observer compares Free expiry with cap pressure and a tablet-off Plus archive", async () => {
  const dir = mkdtempSync(join(tmpdir(), "weft-retention-shadow-"));
  const db = join(dir, "current.db");
  const old = process.env.CLOUD_DEV_USER;
  process.env.CLOUD_DEV_USER = "1";
  const cloud = startCloud({ port: 0, db });
  const base = `http://127.0.0.1:${cloud.port}/api/documents`;
  const notebook = { id: crypto.randomUUID(), type: "notebook", pages: [{ id: crypto.randomUUID() }], lastOpened: START };
  const pdf = { id: crypto.randomUUID(), type: "pdf", pages: [{ id: crypto.randomUUID() }], lastOpened: START };
  const incoming = { id: crypto.randomUUID(), type: "pdf", pages: [{ id: crypto.randomUUID() }], lastOpened: START + 51 * DAY };
  const pagePath = (doc: typeof notebook) => `${base}/${doc.id}/pages/${doc.pages[0]!.id}`;
  const device = { "x-device-token": cloud.store.mintDeviceToken(USER, "fixture tablet") };
  const source = singlePagePdf();
  const imageId = crypto.randomUUID(), attachment = imageId + ".png";
  const thumbnail = Uint8Array.from(Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64",
  ));
  try {
    cloud.store.putDocuments(USER, JSON.stringify({ documents: [notebook, pdf, incoming] }));
    for (const doc of [notebook, pdf]) {
      const authorUuid = crypto.randomUUID();
      const { native } = draw(authorUuid, 20);
      if (doc === pdf) {
        applyOps(native, { shapes: [] }, [{
          type: "insert-image", assetUuid: imageId, filename: attachment,
          vertices: [0, 0, 0, 0, 40, 0, 1, 0, 40, 40, 1, 1, 0, 40, 0, 1],
        }], { authorUuid });
        cloud.store.putAsset(USER, doc.id, doc.pages[0]!.id, attachment, thumbnail);
      }
      const bytes = native.serialize();
      const saved = await fetch(pagePath(doc) + "/rm", {
        method: "PUT", headers: device, body: Buffer.from(bytes),
      });
      expect(saved.ok).toBe(true);
      const seeded = await fetch(pagePath(doc) + "/snapshot", { headers: browser });
      expect(seeded.ok).toBe(true); // capture editable checkpoint and ink history
      expect(lineCount(RmDocument.parse(decodeSnapshot(new Uint8Array(await seeded.arrayBuffer())).rm))).toBe(1);
    }
    const sourceSaved = await fetch(`${base}/${pdf.id}/file`, {
      method: "PUT", headers: { ...device, "content-type": "application/pdf" }, body: source,
    });
    expect(sourceSaved.ok).toBe(true);
    // These replay receipts and retained erase metadata do not change the visible page.
    const ids = [USER, pdf.id, pdf.pages[0]!.id];
    const erase = JSON.stringify([{ author: crypto.randomUUID(), clock: 7 }]);
    const live = new Database(db);
    try {
      live.query("UPDATE page_snapshots SET unmatched_ink_erases=? WHERE user_id=? AND doc=? AND page=?").run(erase, ...ids);
      live.query("INSERT OR IGNORE INTO page_floors (user_id,doc,page) VALUES (?,?,?)").run(...ids);
      live.query("INSERT INTO changes (user_id,doc,page,revision,created_at) VALUES (?,?,?,'ops:10+7',0)").run(...ids);
      live.query("INSERT INTO device_doc_manifests (user_id,doc,device,page_catalogue) VALUES (?,?,'fixture',?)")
        .run(USER, pdf.id, JSON.stringify([pdf.pages[0]!.id]));
      live.query("INSERT INTO page_op_batch_receipts VALUES (?,?,?,'batch','a',1,1)").run(...ids);
      live.query("INSERT INTO page_snapshot_receipts VALUES (?,?,?,'snapshot','a',0,1,0)").run(...ids);
      live.query("INSERT INTO page_native_branch_receipts VALUES (?,?,?,'capture','a',0,1,0)").run(...ids);
    } finally { live.close(); }
    const saved = cloud.store.backup(join(dir, "archives"));
    const restored = join(dir, "restored.db");
    cpSync(join(saved, "weft.db"), restored);
    cpSync(join(saved, "files"), restored + "-files", { recursive: true });

    const start: ShadowInput = {
      user: USER, plan: "free", now: START, capBytes: cloud.store.usageTotal(USER),
      restoredBackups: [restored],
    };
    const capture = await runRetentionShadow(db, start);
    const evidence = [notebook, pdf].map(doc => {
      const revision = capture.docs.find(row => row.doc === doc.id)?.revision!;
      expect(revision).toMatch(/^[a-f0-9]{64}$/);
      return {
        doc: doc.id,
        sync: { result: "complete" as const, openedOnline: true, openedAt: START, completedAt: START, revision },
        tablet: { revision, pendingEdits: false },
      };
    });
    const projected = { ...start, evidence };
    expect((await runRetentionShadow(db, projected)).docs.filter(doc => doc.status === "recent")).toHaveLength(2);

    const day49 = await runRetentionShadow(db, { ...projected, now: START + 49 * DAY });
    expect(day49.window.candidates).toEqual([]);
    const at51 = START + 51 * DAY;
    const nearCap = await runRetentionShadow(db, {
      ...projected, now: at51, incoming: { doc: incoming.id, bytes: source.length, class: "sources" },
      offlineOpens: [{ doc: notebook.id, at: at51 }, { doc: pdf.id, at: at51 }, { doc: pdf.id, at: START + 49 * DAY }],
    });
    expect(nearCap.capOnly.wouldRotate).toEqual([{ doc: pdf.id, size: source.length }]);
    expect(nearCap.capOnly.admission).toBe("fits");
    expect(nearCap.window.candidates).toEqual([notebook.id, pdf.id]);
    expect(nearCap.window.reclaimedMeteredBytes).toBeGreaterThan(source.length);
    expect(nearCap.window.retainedBackupMeteredBytes).toBe(nearCap.window.reclaimedMeteredBytes);
    expect(nearCap.window.reclaimablePayloadBytes).toBeGreaterThan(source.length);
    expect(nearCap.window.retainedBackupPayloadBytes).toBe(nearCap.window.reclaimablePayloadBytes);
    expect(nearCap.window.offlineOpensNeedingTablet).toBe(2);
    expect(nearCap.docs.filter(row => row.status === "window-candidate").every(row => row.browserReady)).toBe(true);

    // Cap pressure can rotate only the source of a colder, independently
    // recoverable in-window PDF. Its notes, history and receipts stay resident.
    const pressure = { ...projected, now: START + 49 * DAY, incoming: { doc: incoming.id, bytes: source.length, class: "sources" as const } };
    const verifiedRotation = await runRetentionShadow(db, pressure);
    expect(verifiedRotation.window.candidates).toEqual([]);
    expect(verifiedRotation.window.wouldRotate).toEqual([{ doc: pdf.id, size: source.length }]);
    expect(verifiedRotation.window.reclaimedMeteredBytes).toBe(source.length);
    expect(verifiedRotation.window.admission).toBe("fits");
    const expiredNotebookBytes = nearCap.docs.find(row => row.doc === notebook.id)!.meteredBytes;
    const combined = await runRetentionShadow(db, {
      ...pressure, now: at51, incoming: { ...pressure.incoming, bytes: expiredNotebookBytes + source.length },
      evidence: evidence.map(item => item.doc === pdf.id
        ? { ...item, sync: { ...item.sync, openedAt: at51, completedAt: at51 } } : item),
    });
    expect(combined.window.candidates).toEqual([notebook.id]);
    expect(combined.window.wouldRotate).toEqual([{ doc: pdf.id, size: source.length }]);
    expect(combined.window.reclaimedMeteredBytes).toBe(expiredNotebookBytes + source.length);
    expect(combined.window.admission).toBe("fits");
    for (const scenario of [
      { ...pressure, plan: "unknown" as const }, { ...pressure, plan: "plus" as const },
      { ...pressure, restoredBackups: [] },
      { ...pressure, evidence: evidence.map(item => ({ ...item, tablet: { ...item.tablet, pendingEdits: true } })) },
      { ...pressure, evidence: evidence.map(item => ({ ...item, sync: { ...item.sync, result: "failed" as const } })) },
      { ...pressure, incoming: { ...pressure.incoming, bytes: source.length + 1 } },
    ]) {
      const blocked = await runRetentionShadow(db, scenario);
      expect(blocked.window.wouldRotate).toEqual([]);
      expect(blocked.window.admission).toBe("pause");
    }
    const archive = new Database(restored);
    try {
      for (const [table, column, changed, original] of [
        ["page_snapshots", "unmatched_ink_erases", null, erase],
        ["page_floors", "publication_floor", 7, 0],
        ["page_floors", "shared_tablet_merge", 1, 0],
        ["page_native_branch_receipts", "request_hash", "b", "a"],
        ["page_op_batch_receipts", "request_hash", "b", "a"],
        ["page_snapshot_receipts", "request_hash", "b", "a"],
      ] as const) {
        const update = archive.query(`UPDATE ${table} SET ${column}=? WHERE user_id=? AND doc=? AND page=?`);
        update.run(changed, ...ids);
        const drift = await runRetentionShadow(db, { ...projected, now: at51 });
        expect(drift.docs.find(row => row.doc === pdf.id)?.status).toBe("independent-history-unproven");
        expect((await runRetentionShadow(db, pressure)).window.admission).toBe("pause");
        update.run(original, ...ids);
      }
      for (const [sql, changed, original] of [
        ["UPDATE changes SET revision=? WHERE user_id=? AND doc=? AND created_at=0", "ops:9+7", "ops:10+7"],
        ["UPDATE device_doc_manifests SET page_catalogue=? WHERE user_id=? AND doc=? AND device='fixture'", "[]", JSON.stringify([pdf.pages[0]!.id])],
      ] as const) {
        const update = archive.query(sql);
        expect(update.run(changed, USER, pdf.id).changes).toBe(1);
        expect((await runRetentionShadow(db, { ...projected, now: at51 })).window.candidates).toEqual([notebook.id]);
        update.run(original, USER, pdf.id);
      }
      // A lineage-only change carries quota and affects future text replay
      // even though it leaves the native checkpoint bytes unchanged.
      const currentDb = new Database(db);
      try {
        const sql = "UPDATE page_snapshots SET text_lineage=? WHERE user_id=? AND doc=? AND page=?";
        const lineage = JSON.stringify({ [crypto.randomUUID() + ":1"]: { clock: 2 } });
        currentDb.query(sql).run(lineage, ...ids);
        const changed = await runRetentionShadow(db, { ...projected, now: at51 });
        expect(changed.usedBytes - capture.usedBytes).toBe(Buffer.byteLength(lineage));
        expect(changed.docs.reduce((bytes, doc) => bytes + doc.meteredBytes, 0)).toBe(changed.usedBytes);
        expect(changed.window.candidates).toEqual([notebook.id]);
        archive.query(sql).run(lineage, ...ids);
        expect((await runRetentionShadow(db, { ...projected, now: at51 })).window.candidates).toEqual([notebook.id, pdf.id]);
        currentDb.query(sql).run(null, ...ids);
        archive.query(sql).run(null, ...ids);
        // Guard enrollment changes the relay's future write behavior, but is
        // not part of the native image the tablet acknowledges.
        for (const copy of [currentDb, archive]) {
          if (!copy.query("SELECT 1 FROM pragma_table_info('assets') WHERE name='guarded_write'").get()) {
            copy.run("ALTER TABLE assets ADD COLUMN guarded_write INTEGER NOT NULL DEFAULT 0");
          }
        }
        const guard = archive.query("UPDATE assets SET guarded_write=? WHERE user_id=? AND doc=? AND page=? AND file=?");
        const { guarded_write: original } = archive.query<{ guarded_write: number }, string[]>(
          "SELECT guarded_write FROM assets WHERE user_id=? AND doc=? AND page=? AND file=?",
        ).get(...ids, attachment)!;
        guard.run(original ? 0 : 1, ...ids, attachment);
        const assetGuardDrift = await runRetentionShadow(db, { ...projected, now: at51 });
        expect(assetGuardDrift.docs.find(row => row.doc === pdf.id)?.revision).toBe(evidence[1]!.tablet.revision);
        expect(assetGuardDrift.window.candidates).toEqual([notebook.id]);
        guard.run(original, ...ids, attachment);
      } finally { currentDb.close(); }
      const current = JSON.parse(cloud.store.getDocuments(USER));
      const renamed = structuredClone(current);
      renamed.documents.find((entry: { id: string }) => entry.id === pdf.id).name = "Different restored name";
      archive.query("UPDATE documents SET json=? WHERE user_id=?").run(JSON.stringify(renamed), USER);
      expect((await runRetentionShadow(db, { ...projected, now: at51 })).window.candidates).toEqual([notebook.id]);
      archive.query("UPDATE documents SET json=?, retired_notebook_pages=? WHERE user_id=?")
        .run(JSON.stringify(current), JSON.stringify({ [pdf.id]: [crypto.randomUUID()] }), USER);
      expect((await runRetentionShadow(db, { ...projected, now: at51 })).window.candidates).toEqual([notebook.id]);
      archive.query("UPDATE documents SET retired_notebook_pages='{}' WHERE user_id=?").run(USER);
    } finally { archive.close(); }
    expect(capture.docs.reduce((bytes, doc) => bytes + doc.meteredBytes, 0)).toBe(capture.usedBytes);
    const failed = await runRetentionShadow(db, { ...projected, now: at51, evidence: evidence.map(record => ({
      ...record, sync: { ...record.sync, result: "failed", openedAt: at51, completedAt: at51 },
    })) });
    expect(failed.window.candidates).toEqual([]);
    expect(failed.docs.find(row => row.doc === notebook.id)?.lastCompletedAt).toBeNull();
    const offlineOnly = await runRetentionShadow(db, { ...projected, now: at51, evidence: evidence.map(record => ({
      ...record, sync: { ...record.sync, openedOnline: false, openedAt: at51, completedAt: at51 },
    })) });
    expect(offlineOnly.docs.find(row => row.doc === notebook.id)?.lastCompletedAt).toBeNull();
    const noArchive = await runRetentionShadow(db, { ...projected, now: at51, restoredBackups: [] });
    expect(noArchive.window.candidates).toEqual([]);
    expect(noArchive.docs.find(row => row.doc === notebook.id)?.status).toBe("independent-history-unproven");
    const paused = await runRetentionShadow(db, {
      ...projected, now: at51, restoredBackups: [],
      incoming: { doc: incoming.id, bytes: source.length, class: "created" },
    });
    expect(paused.window.admission).toBe("pause");
    const pending = await runRetentionShadow(db, { ...projected, now: at51, evidence: evidence.map(record => ({
      ...record, tablet: { ...record.tablet, pendingEdits: true },
    })) });
    expect(pending.window.candidates).toEqual([]);

    const reopened = await runRetentionShadow(db, { ...projected, now: at51, evidence: evidence.map(record => ({
      ...record, sync: { ...record.sync, openedAt: at51, completedAt: at51 },
    })) });
    expect(reopened.window.candidates).toEqual([]);
    expect(reopened.docs.filter(row => row.status === "recent").map(row => row.doc)).toEqual([notebook.id, pdf.id]);

    const originalRevisions = cloud.store.readRecoveryRevisions(USER, null).body;
    const plus = await runRetentionShadow(db, { ...start, plan: "plus", now: at51 });
    expect(plus.window.candidates).toEqual([]);
    expect(plus.docs.filter(row => row.status === "plus-no-cutoff" && row.browserReady).map(row => row.doc))
      .toEqual([notebook.id, pdf.id]);
    expect((await runRetentionShadow(db, { ...projected, plan: "unknown", now: at51 })).window.candidates).toEqual([]);
    expect(cloud.store.readRecoveryRevisions(USER, null).body).toEqual(originalRevisions);
    expect(cloud.store.usageTotal(USER)).toBe(start.capBytes);

    const sourceRead = await fetch(`${base}/${pdf.id}/file`, { headers: browser });
    expect(new Uint8Array(await sourceRead.arrayBuffer())).toEqual(source);
    const fromFreshBrowser = await fetch(pagePath(notebook) + "/snapshot", { headers: browser });
    expect(lineCount(RmDocument.parse(decodeSnapshot(new Uint8Array(await fromFreshBrowser.arrayBuffer())).rm))).toBe(1);
    const author = crypto.randomUUID();
    const newInk = draw(author, 80);
    const edit = await fetch(pagePath(notebook) + "/ops", {
      method: "POST", headers: { ...browser, "content-type": "application/json" },
      body: JSON.stringify({ author, ops: [Buffer.from(encodeOp(lineBlockToAddOp(newInk.native, newInk.line))).toString("base64")] }),
    });
    expect(edit.ok).toBe(true);
    const reconnect = await fetch(pagePath(notebook) + "/rm", { headers: device });
    expect(lineCount(RmDocument.parse(new Uint8Array(await reconnect.arrayBuffer())))).toBe(2);
    const stale = await runRetentionShadow(db, { ...projected, now: at51 });
    expect(stale.window.candidates).toEqual([pdf.id]); // the old tablet receipt cannot remove the browser edit

    const scenario = join(dir, "scenario.json");
    writeFileSync(scenario, JSON.stringify({ ...projected, now: at51 }));
    const cli = Bun.spawnSync([process.execPath, "run", "--cwd", "apps/cloud", "retention-shadow", db, scenario], {
      cwd: join(import.meta.dir, "../../.."), stdout: "pipe", stderr: "pipe",
      env: { ...process.env, PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ""}` },
    });
    if (cli.exitCode) throw new Error(cli.stderr.toString());
    expect(cli.exitCode).toBe(0);
    expect(JSON.parse(cli.stdout.toString()).window.candidates).toEqual([pdf.id]);

    const pdfPage = pdf.pages[0]!.id;
    const sameNative = cloud.store.readRecoveryPage(USER, pdf.id, pdfPage, null, null)!.body!;
    cloud.store.putSnapshot(USER, pdf.id, pdfPage, encodeSnapshot(
      new Uint8Array(Buffer.from(sameNative.nativeBase64!, "base64")), sameNative.overlay,
    ));
    const historyChanged = await runRetentionShadow(db, { ...projected, now: at51 });
    expect(historyChanged.docs.find(row => row.doc === pdf.id)?.status).toBe("independent-history-unproven");

    const pdfNative = cloud.store.pageRevisions(USER)[`${pdf.id}/${pdfPage}`];
    cloud.store.putAsset(USER, pdf.id, pdf.pages[0]!.id, attachment, Uint8Array.of(1, 2, 3));
    expect(cloud.store.pageRevisions(USER)[`${pdf.id}/${pdf.pages[0]!.id}`]).toBe(pdfNative);
    const assetChanged = await runRetentionShadow(db, { ...projected, now: at51 });
    expect(assetChanged.window.candidates).toEqual([]);
    expect(assetChanged.docs.find(row => row.doc === pdf.id)?.status).toBe("activity-unproven");
  } finally {
    cloud.stop();
    cloud.store.close();
    if (old === undefined) delete process.env.CLOUD_DEV_USER;
    else process.env.CLOUD_DEV_USER = old;
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

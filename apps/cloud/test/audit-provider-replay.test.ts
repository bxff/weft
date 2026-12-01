import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CloudStore } from "../src/store";
import { isAccountFenced, stageAccountPurge } from "../src/account-purge";
import { provisionLedger, recordDeletion, restoreWithLedger, RESTORE_LEDGER_KEY } from "../src/offline-restore-ledger";

const queue = (db: Database, user: string) => db.query<{ provider_tag: string; completed_at: number | null }, [string]>(
  "SELECT provider_tag, completed_at FROM account_manual_deletions WHERE user_id=?",
).get(user);

test("trusted external provider work survives restoring an older local backup", () => {
  const root = mkdtempSync(join(tmpdir(), "weft-provider-replay-test-"));
  const store = new CloudStore(join(root, "primary.db"));
  const ledger = join(root, "external.db");
  const deployment = "synthetic-tenant";
  const target = "deletion-target", peer = "unrelated-user", doc = "shared-document-id";
  const providerTag = "a".repeat(64);
  const db = store["db"];
  try {
    provisionLedger(ledger, deployment);
    db.run("INSERT INTO config (key,value) VALUES (?,?)", [RESTORE_LEDGER_KEY, deployment]);
    for (const user of [target, peer]) {
      store.putDocuments(user, JSON.stringify({documents:[{id:doc,name:"Synthetic"}]}));
      store.putFile(user, doc, Uint8Array.of(user === peer ? 2 : 1));
    }
    const archive = store.backup(join(root, "archives"));
    const generation = recordDeletion(ledger, deployment, target, providerTag);
    expect(recordDeletion(ledger, deployment, target, providerTag)).toBe(generation);
    expect(() => recordDeletion(ledger, deployment, target, "b".repeat(64))).toThrow("Deletion provider binding changed");
    // Exactly the draft's non-network stage: the live fence and pending queue commit together.
    stageAccountPurge(db, target, providerTag);
    expect(queue(db, target)).toEqual({ provider_tag: providerTag, completed_at: null });
    const restoredPath = restoreWithLedger({
      archive, finalDir: join(root, "restored"), ledger, deployment, minimumGeneration: generation,
    });
    const restored = new Database(restoredPath, { readonly: true });
    try {
      expect(isAccountFenced(restored, target)).toBe(true);
      expect(restored.query("SELECT 1 FROM files WHERE user_id=?").get(peer)).not.toBeNull();
      expect(restored.query("SELECT 1 FROM files WHERE user_id=?").get(target)).toBeNull();
      expect(queue(restored, target)).toEqual({ provider_tag: providerTag, completed_at: null });
    } finally { restored.close(); }

    db.run("UPDATE account_manual_deletions SET completed_at=1234 WHERE user_id=?", [target]);
    const postCompletion = store.backup(join(root, "archives"));
    const completed = new Database(restoreWithLedger({
      archive: postCompletion, finalDir: join(root, "completed"), ledger, deployment, minimumGeneration: generation,
    }), { readonly: true });
    try {
      expect(queue(completed, target)).toEqual({ provider_tag: providerTag, completed_at: 1234 });
    } finally { completed.close(); }

    const legacyUser = "legacy-storage-only-target";
    const legacyGeneration = recordDeletion(ledger, deployment, legacyUser);
    expect(legacyGeneration).toBe(generation + 1);
    expect(() => recordDeletion(ledger, deployment, legacyUser, providerTag)).toThrow(
      "Existing deletion intent has no provider binding",
    );
    expect(recordDeletion(ledger, deployment, legacyUser)).toBe(legacyGeneration);
  } finally { db.close(); rmSync(root, {recursive:true, force:true}); }
});

import type { SQL } from "bun";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CloudStore } from "../src/store";
import { isAccountFenced } from "../src/account-purge";
import { provisionLedger, recordDeletion, RESTORE_LEDGER_KEY } from "../src/offline-restore-ledger";
import { testDatabase } from "./postgres";
import { copyFixture, recoverFixture, seed } from "./relay-fixture";

const queue = async (sql: SQL, user: string) =>
  (await sql`SELECT provider_tag,completed_at::float8 FROM account_manual_deletions WHERE user_id=${user}`)[0];

test("trusted external provider work survives restoring an older local backup", async () => {
  await using db=await testDatabase();
  const root=mkdtempSync(join(tmpdir(),"weft-provider-replay-"));
  const store=await CloudStore.open(db.url);
  const ledger=join(root,"external.db");
  const deployment="synthetic-tenant";
  const target="deletion-target",peer="unrelated-user";
  const providerTag="a".repeat(64);
  try {
    provisionLedger(ledger,deployment);
    await db.sql`INSERT INTO config VALUES (${RESTORE_LEDGER_KEY},${deployment})`;
    await seed(store,target);
    await seed(store,peer);
    await using archive=await copyFixture(db.url,root);
    const generation=recordDeletion(ledger,deployment,target,providerTag);
    expect(recordDeletion(ledger,deployment,target,providerTag)).toBe(generation);
    expect(() => recordDeletion(ledger,deployment,target,"b".repeat(64))).toThrow("Deletion provider binding changed");
    await store.stageAccountPurge(target,providerTag);
    expect(await queue(db.sql,target)).toEqual({provider_tag:providerTag,completed_at:null});
    const env={WEFT_DELETION_DEPLOYMENT:deployment,WEFT_DELETION_LEDGER_PATH:ledger,WEFT_DELETION_MIN_GENERATION:String(generation)};
    await recoverFixture(archive,env);
    expect(await isAccountFenced(archive.sql,target)).toBe(true);
    expect((await archive.sql`SELECT user_id FROM pack_runs`)[0]).toEqual({user_id:peer});
    expect(await queue(archive.sql,target)).toEqual({provider_tag:providerTag,completed_at:null});

    await db.sql`UPDATE account_manual_deletions SET completed_at=1234 WHERE user_id=${target}`;
    await using completed=await copyFixture(db.url,root);
    await recoverFixture(completed,env);
    expect(await queue(completed.sql,target)).toEqual({provider_tag:providerTag,completed_at:1234});
    const legacyUser="legacy-storage-only-target";
    const legacyGeneration=recordDeletion(ledger,deployment,legacyUser);
    expect(legacyGeneration).toBe(generation+1);
    expect(() => recordDeletion(ledger,deployment,legacyUser,providerTag)).toThrow("Existing deletion intent has no provider binding");
    expect(recordDeletion(ledger,deployment,legacyUser)).toBe(legacyGeneration);
  } finally { await store.close(); rmSync(root,{recursive:true,force:true}); }
});

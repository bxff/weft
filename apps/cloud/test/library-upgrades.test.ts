import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { importSQLite } from "../src/import-sqlite";
import { RESTORE_LEDGER_KEY, provisionLedger, recordDeletion } from "../src/offline-restore-ledger";
import { testDatabase } from "./postgres";
import { fixture, primaryOwner as owner, hash } from "./legacy-fixture";
import { directory } from "./relay-fixture";

const issuer="https://test.invalid";
const oldOwnerTag=hash(JSON.stringify([issuer,directory,owner]));

test("an unclaimed legacy transfer is neither read nor removed by the new service", async () => {
  await using db=await testDatabase();
  using data=fixture();
  const base=join(data.dir,"upgrades");
  mkdirSync(base);
  const claim=join(base,owner+".json");
  writeFileSync(claim,"private, intentionally not parseable", {mode:0o600});
  data.stop();
  const env={WEFT_LIBRARY_UPGRADE_DIR:base,WEFT_ACCOUNT_PROVIDER_ISSUER:issuer};
  await expect(importSQLite(db.url,{...data.options,env})).rejects.toThrow("Complete outstanding library claims");
  expect(readFileSync(claim,"utf8")).toBe("private, intentionally not parseable");
});

test.each(["stale","other","rotated","deleted"])("consumed transfer requires its own rotated root or external fence (%s)", async mode => {
  await using db=await testDatabase();
  using data=fixture();
  const base=join(data.dir,"upgrades");
  mkdirSync(base);
  const receipt=join(base,directory+"."+oldOwnerTag+".used");
  writeFileSync(receipt,"",{mode:0o600});
  const env:NodeJS.ProcessEnv={WEFT_LIBRARY_UPGRADE_DIR:base,WEFT_ACCOUNT_PROVIDER_ISSUER:issuer};
  if (mode==="rotated") data.packet(owner,directory,2,data.root,66,directory,true);
  if (mode==="other") data.packet(owner,"ab".repeat(15)+"bb",1);
  if (mode==="deleted") {
    const path=join(data.dir,"external.db");
    provisionLedger(path,"trial");
    recordDeletion(path,"trial",owner);
    data.db.run("INSERT INTO config VALUES (?,?)",[RESTORE_LEDGER_KEY,"trial"]);
    Object.assign(env,{WEFT_DELETION_DEPLOYMENT:"trial",WEFT_DELETION_MIN_GENERATION:"1",WEFT_DELETION_LEDGER_PATH:path});
  }
  data.stop();
  const run=importSQLite(db.url,{...data.options,env});
  if (mode==="stale" || mode==="other") {
    await expect(run).rejects.toThrow("Missing rotated root or deletion fence");
    expect((await db.sql`SELECT 1 FROM accounts`).length).toBe(0);
  } else expect((await run).active).toBe(mode==="deleted"?1:2);
  expect(readFileSync(receipt,"utf8")).toBe("");
});

import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { verifyReplayedContents } from "../src/backup-proof";
import { importSQLite } from "../src/import-sqlite";
import { enroll } from "../src/library-access";
import { CloudStore } from "../src/store";
import { transfers } from "../src/transfers";
import { Usage } from "../src/usage";
import { envelope, fixture, hash, primaryOwner, secondOwner } from "./legacy-fixture";
import { identity, save, tag } from "./pack-fixture";
import { testDatabase } from "./postgres";
import { copyFixture, directory, libraryId, recoverFixture, seed } from "./relay-fixture";

const issuer = "https://issuer.invalid", origin = "https://relay.invalid";
const hosted = {WEFT_ACCOUNT_PROVIDER_ISSUER:issuer, WEFT_ACCOUNT_AUTHORIZED_ORIGIN:origin, CLERK_SECRET_KEY:"synthetic"};
const receipt = (user:string) => directory+"."+hash(JSON.stringify([issuer,directory,user]))+".used";

function pending(data:ReturnType<typeof fixture>) {
  const base = join(data.dir,"transfers");
  mkdirSync(base,{mode:0o700});
  data.db.run("DELETE FROM device_tokens");
  data.db.run("DELETE FROM api_keys");
  data.db.run("DELETE FROM library_access");
  data.stop();
  // Separate accounts may have the same opaque root.
  for (const [user,revision] of [[primaryOwner,data.root],[secondOwner,hash(Buffer.alloc(520,1))]] as const) {
    const file={version:2,relay:origin,library:directory,revision,key:hash(user)};
    writeFileSync(join(base,user+".json"),JSON.stringify({issuer,user,file}),{mode:0o600});
  }
  return {...hosted,WEFT_PENDING_TRANSFER_DIR:base};
}

test("independent spent receipts survive two transfers, recovery, retirement and legitimate deletion", async () => {
  await using db = await testDatabase();
  using data = fixture();
  const env = pending(data), base = env.WEFT_PENDING_TRANSFER_DIR;
  expect((await importSQLite(db.url,{...data.options,env})).transfers).toBe(2);
  const retired = {...env,WEFT_LEGACY_IMPORT:"0"};
  await expect(transfers(db.sql,retired)).rejects.toThrow("private directory");
  const claims = (await transfers(db.sql,env))!;
  const store = await CloudStore.open(db.url,false);
  try {
    const usage = await Usage.open(store,undefined,{capacity:0,quota507:0},false);
    async function prepare(user:string) {
      const {ticket} = claims.issue(user);
      const first = await seed(store,user,directory);
      const marker = save(identity(),directory,1,1);
      const expected = [{stream:directory,tag:tag(directory,[first])}];
      const ctx = usage.context({userId:user,via:"selfhost"},true);
      const activate = async (proof=ticket) => {
        const input = {root:directory,anchor:marker.commitment,envelope,before:null,rotate:true,
          generation:0,save:marker,ticket:proof,expected};
        let burn:()=>void;
        await ctx.transaction(true,async (tx,admit,generation) => {
          burn = await claims.claim(tx,user,input);
          await enroll(store,tx,ctx,admit,generation,input,true);
        },undefined,()=>burn());
        claims.purge(user);
      };
      return {ticket,expected,activate};
    }
    const first = await prepare(primaryOwner), second = await prepare(secondOwner);
    await expect(first.activate()).rejects.toMatchObject({status:409});
    const book = await seed(store,primaryOwner,libraryId);
    first.expected.push({stream:libraryId,tag:tag(libraryId,[book])});
    await expect(first.activate(second.ticket)).rejects.toMatchObject({status:409});
    await using before = await copyFixture(db.url,data.dir);
    await Promise.all([first.activate(),second.activate()]);
    expect(readdirSync(base).sort()).toEqual([receipt(primaryOwner),receipt(secondOwner)].sort());
    // An authenticated older copy still cannot revive an already spent transfer.
    await recoverFixture(before,{});
    await expect(transfers(before.sql,env)).rejects.toThrow("private directory");
    await using restored = await copyFixture(db.url,data.dir);
    await recoverFixture(restored,{});
    await verifyReplayedContents(restored.sql);
    expect((await transfers(restored.sql,retired))?.size).toBe(0);
    await expect(transfers(restored.sql,hosted)).rejects.toThrow("private directory");
    const spent = join(base,receipt(primaryOwner));
    const missing = join(data.dir,"missing.used");
    renameSync(spent,missing);
    await expect(transfers(restored.sql,retired)).rejects.toThrow("private directory");
    renameSync(missing,spent);
    await restored.sql`UPDATE library_access SET root=${libraryId} WHERE user_id=${primaryOwner}`;
    await expect(transfers(restored.sql,env)).rejects.toThrow("Missing rotated root");
    await restored.sql`DELETE FROM accounts WHERE user_id=${primaryOwner}`;
    await expect(transfers(restored.sql,env)).rejects.toThrow("Missing rotated root");
    await store.stageAccountPurge(primaryOwner);
    expect((await transfers(store.sql,retired))?.size).toBe(0);
    expect(readFileSync(spent,"utf8")).toBe("");
  } finally { await store.close(); }
});

test("a crash after burning a receipt cannot reissue a rolled-back transfer",async () => {
  await using db = await testDatabase();
  using data = fixture();
  const env = pending(data);
  await importSQLite(db.url,{...data.options,env});
  const claims = (await transfers(db.sql,env))!;
  const store = await CloudStore.open(db.url,false);
  try {
    await seed(store,secondOwner,directory);
    const {ticket} = claims.issue(secondOwner);
    await expect(db.sql.begin(async tx=>{
      const burn = await claims.claim(tx,secondOwner,{ticket,root:directory,rotate:true,before:null,expected:[{stream:directory}]});
      burn();
      throw Error("simulated rollback");
    })).rejects.toThrow("simulated rollback");
    const files = readdirSync(env.WEFT_PENDING_TRANSFER_DIR);
    expect(files).toContain(secondOwner+".json");
    expect(files).toContain(receipt(secondOwner));
    await expect(transfers(db.sql,env)).rejects.toThrow("private directory");
    expect(()=>claims.issue(secondOwner)).toThrow();
  } finally { await store.close(); }
});

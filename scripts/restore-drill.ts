/** Synthetic input only. Capture and verify can run on separate clean hosts. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { crdtId, Pen, PenColor, RmDocument } from "../packages/rm-format/src";
import { MemoryStorage } from "../packages/sync-engine/src/storage";
import { Stream, randomKey } from "../device/revisions/stream";
import init, { new_catalogue } from "../device/target/revisions/weft_revisions.js";
import { provisionLedger, recordDeletion, RESTORE_LEDGER_KEY } from "../apps/cloud/src/offline-restore-ledger";
import { startCloud } from "../apps/cloud/src/server";
import { CloudStore } from "../apps/cloud/src/store";
import { PgAdmin } from "../apps/cloud/src/pg-admin";
import { walFixture } from "../apps/cloud/test/wal-fixture";

const [phase, path] = process.argv.slice(2);
assert.ok(path && (phase==="capture" || phase==="verify"),"Pass capture or verify and a fresh drill directory");
const root=resolve(path);
const external=join(root,"external");
const archive=join(root,"archive");
const ledger=join(external,"ledger.sqlite");
const tokens=join(external,"synthetic-tokens.json");
const doc="aaaaaaaa-0000-4000-a000-000000000001", page="aaaaaaaa-0000-4000-a000-000000000002";
const target="synthetic-deleted", peer="synthetic-retained";
const deployment="restore-drill";
const source=await Bun.file("fixtures/encrypted-blank-page.pdf").bytes();
const asset=await Bun.file("fixtures/test-photo.png").bytes();
const json=(v:unknown)=>new TextEncoder().encode(JSON.stringify(v));
const photo=page+"/photo.png";
const scope="a1".repeat(16); // Equal opaque names deliberately exercise owner isolation.

type Account={user:string;key:string;token:string;api:string;original:string;ink:string;latest:string};
const client=(key:string,api:string,port:number)=>new Stream(
  {library:scope,key,relay:"http://127.0.0.1:"+port},
  {token:async()=>api,store:new MemoryStorage()},
);
await init({module_or_path:await Bun.file("device/target/revisions/weft_revisions_bg.wasm").arrayBuffer()});

for (const name of Object.keys(process.env)) {
  if ((name.startsWith("WEFT_") && !name.startsWith("WEFT_TEST_")) || name.startsWith("CLERK_") || name.startsWith("CLOUD_")) delete process.env[name];
}
const env:NodeJS.ProcessEnv={
  PATH:process.env.PATH, WEFT_DELETION_LEDGER_PATH:ledger, WEFT_DELETION_DEPLOYMENT:deployment,
  WEFT_DELETION_MIN_GENERATION:phase==="capture"?"0":"1",
};
Object.assign(process.env,env);

async function command(name:string,args:string[],settings:NodeJS.ProcessEnv,success=true) {
  const proc=Bun.spawn([process.execPath,"--no-env-file","apps/cloud/src/"+name+".ts",...args],
    {env:settings,stdout:"pipe",stderr:"pipe",stdin:"ignore"});
  const [status,out,err]=await Promise.all([proc.exited,new Response(proc.stdout).text(),new Response(proc.stderr).text()]);
  if (!success) {
    assert.notEqual(status,0);
    assert.match(err,/Ledger is stale/);
    return "";
  }
  assert.equal(status,0,err);
  return out.trim();
}

if (phase==="capture") {
  assert.equal(readdirSync(root).length,0,"Use an empty scratch directory");
  mkdirSync(external,{mode:0o700});
  await using f=await walFixture();
  provisionLedger(ledger,deployment);
  const store=await CloudStore.open(f.db);
  try { await store.sql`INSERT INTO config VALUES (${RESTORE_LEDGER_KEY},${deployment})`; }
  finally { await store.close(); }
  const relay=await startCloud({db:f.db,port:0,testLocal:true});
  const books:Stream[]=[];
  const rows:Account[]=[];
  const ink=RmDocument.empty(crypto.randomUUID());
  try {
    for (const user of [target,peer]) {
      const key=randomKey();
      const api=(await relay.store.mintApiKey(user,"test")).key;
      const token=await relay.store.mintDeviceToken(user,"test");
      const book=client(key,api,relay.port);
      books.push(book);
      await book.pull();
      const [metadata, content]=JSON.parse(new TextDecoder().decode(new_catalogue(json({
        name:user,parent:"",pages:[{id:page,fileIndex:0}],pdfPages:1,createdTime:1,
      }))));
      const original=await book.commit(new Map<string,Uint8Array>([
        ["document",new TextEncoder().encode(doc)],["metadata",json(metadata)],["content",json(content)],
        ["pdf",source],[page+"/ink",ink.serialize()],
      ]));
      rows.push({user,key,api,token,original,ink:"",latest:""});
    }
    const seed=JSON.parse(await command("backup",["seed"],f.env));
    assert.equal(seed.images,1);
    ink.appendLine({
      kind:"line",tool:Pen.FINELINER_2,color:PenColor.BLACK,timestamp:crdtId(0,0),moveId:null,
      thicknessScale:2,startingLength:0,
      points:[20,120].map(x=>({x,y:80,speed:0,width:20,direction:0,pressure:128})),
    },{authorUuid:crypto.randomUUID()});
    for (const [i,book] of books.entries()) rows[i]!.ink=await book.commit(new Map([[page+"/ink",ink.serialize()]]));
    const incremental=JSON.parse(await command("backup",["incremental"],f.env));
    assert.equal(incremental.images,2);
    assert.ok(incremental.stored<seed.stored);
    // These saves and their encrypted objects exist only in later WAL.
    const large=randomBytes(768<<10);
    writeFileSync(join(external,"object.sha256"),Bun.SHA256.hash(large,"hex"),{mode:0o600,flag:"wx"});
    for (const [i,book] of books.entries()) rows[i]!.latest=await book.commit(new Map<string,Uint8Array>(
      [[photo,asset],["opaque/source.bin",large]]));
    assert.equal((await relay.store.sql`SELECT count(*)::int n FROM pack_objects WHERE expires_at IS NULL`)[0].n>0,true);
    console.log("Verified seed and incremental bytes",seed.stored,incremental.stored);
  } finally {
    for(const book of books) book.close();
    await relay.stop();
  }
  const receipt=await command("backup",["seal","--offline"],f.env);
  writeFileSync(tokens,JSON.stringify({rows,receipt}),{mode:0o600,flag:"wx"});
  cpSync(f.archive,archive,{recursive:true,errorOnExist:true,force:false});
  copyFileSync(f.key,join(external,"key"));
  // This intent is newer than the archive. Transport the trusted floor separately.
  assert.equal(recordDeletion(ledger,deployment,target),1);
  console.log("Captured two synthetic owners and one external deletion receipt.");
} else {
  const {rows,receipt}=JSON.parse(readFileSync(tokens,"utf8")) as {rows:[Account,Account];receipt:string};
  const [revoked,retained]=rows;
  const secret=join(external,"key");
  chmodSync(secret,0o600);
  chmodSync(archive,0o700);
  const settings:NodeJS.ProcessEnv={
    ...env, WEFT_BACKUP_DIR:archive, WEFT_BACKUP_KEY_FILE:secret,
    WEFT_BACKUP_DATABASE_URL:"postgres://weft_trial@localhost/postgres",
    WEFT_PG_SERVER_BIN:process.env.WEFT_TEST_PG_BIN, WEFT_PG_CLIENT_BIN:process.env.WEFT_TEST_PG_CLIENT_BIN,
  };
  const dest=join(root,"restored");
  const args=["--offline","--receipt",receipt,"--destination",dest];
  await command("restore-backup",args,{...settings,WEFT_DELETION_MIN_GENERATION:"2"},false);
  assert.equal(existsSync(dest),false);
  const restored=await command("restore-backup",args,settings);
  const pg=new PgAdmin(settings);
  await pg.isolated(restored,async (sql,address)=>{
    // Inspect before a relay startup can replay missed fences.
    assert.equal((await sql`SELECT 1 FROM account_purge_fences WHERE user_id=${target}`).length,1);
    for (const table of ["accounts","credentials","pack_runs","pack_objects","pack_streams"]) {
      assert.equal((await sql`SELECT 1 FROM ${sql(table)} WHERE user_id=${target}`).length,0);
    }
    assert.equal((await sql`SELECT 1 FROM credentials WHERE user_id=${peer}`).length,0);
    assert.equal((await sql`SELECT sum(n)::int n FROM pack_runs WHERE user_id=${peer} AND prior=0`)[0].n,3);
    const relay=await startCloud({port:0,testLocal:true,db:address});
    try {
      const inventory=(token:string)=>fetch("http://127.0.0.1:"+relay.port+"/api/encrypted/v3/"+scope+"/inventory",
        {headers:{"x-device-token":token}});
      assert.equal((await inventory(revoked.token)).status,401);
      assert.equal((await inventory(retained.token)).status,401);
      assert.equal(await relay.store.lookup("apikey",retained.api),null);
      assert.equal((await inventory(await relay.store.mintDeviceToken(peer,"fresh"))).status,200);
      const api=(await relay.store.mintApiKey(peer,"fresh")).key;
      const book=client(retained.key,api,relay.port);
      try {
        await book.pull();
        assert.equal(book.anchor,retained.latest);
        for (const [id,count] of [[retained.original,0],[retained.ink,1],[retained.latest,1]] as const) {
          const native=RmDocument.parse((await book.read(id,page+"/ink"))!);
          assert.equal(native.blocks.filter(block=>block.type==="sceneLineItem").length,count);
          assert.deepEqual(await book.read(id,"pdf"),source);
          assert.equal(JSON.parse(new TextDecoder().decode(await book.read(id,"metadata"))).visibleName,peer);
        }
        assert.equal(await book.read(retained.ink,photo),undefined);
        assert.deepEqual(await book.read(retained.latest,photo),asset);
        assert.equal(Bun.SHA256.hash((await book.read(retained.latest,"opaque/source.bin"))!,"hex"),
          readFileSync(join(external,"object.sha256"),"utf8"));
      } finally { book.close(); }
      console.log("Decrypted original PDF, incremental ink and WAL-only photo. Deleted owner remains fenced.");
    } finally { await relay.stop(); }
  });
}

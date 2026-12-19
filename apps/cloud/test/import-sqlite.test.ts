import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, linkSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { importSQLite } from "../src/import-sqlite";
import { importPage } from "../src/legacy-read";
import { startCloud } from "../src/server";
import { CloudStore } from "../src/store";
import { Usage } from "../src/usage";
import { access } from "../src/library-access";
import { provisionLedger, recordDeletion, RESTORE_LEDGER_KEY } from "../src/offline-restore-ledger";
import { testDatabase } from "./postgres";
import { entryBytes, directory, feed, libraryId, proof, seed } from "./relay-fixture";
import { identity, save, tag } from "./pack-fixture";
import { api, deviceId, envelope, fixture, hash, primaryOwner as owner, replica, secondOwner as peer, tablet } from "./legacy-fixture";

test.each([true,false])("one-shot two-owner import retains credentials, login, billing, forks and source packets (binary keys %s)", async binary => {
  await using db = await testDatabase();
  using data = fixture(binary);
  let parent = data.anchor;
  for (let i=2;i<=65;i++) parent = data.packet(owner,libraryId,i,parent);
  data.packet(owner,libraryId,66,data.anchor,(4<<20)+30,"9a".repeat(16));
  data.packet(owner,libraryId,67,parent,111,libraryId,true);
  data.stop();
  const start = readFileSync(data.source);
  const receipt = await importSQLite(db.url,data.options);
  expect(receipt).toMatchObject({owners:2,active:2,credentials:2,packets:69,retained:69,pending:0,source:hash(start)});
  expect(readFileSync(data.source)).toEqual(start);
  expect(readFileSync(data.rollback)).toEqual(start);
  await expect(importSQLite(db.url,data.options)).rejects.toThrow("empty");
  const cloud = await startCloud({ port:0,db:db.url,testLocal:true });
  try {
    const {store}=cloud;
    expect(await store.getOrCreateJwtSecret()).toBe("9".repeat(64));
    expect(await store.lookup("device",tablet)).toEqual({userId:owner,via:"device",grant:deviceId});
    expect((await store.lookup("apikey",api))?.userId).toBe(peer);
    expect((await store.list(owner,"device"))[0]!.preview).not.toContain(tablet);
    expect(await store.userQuotaOverride(owner)).toBe(256<<20);
    expect(await access(db.sql,owner)).toMatchObject({envelope,generation:0,import:true,existing:true,root:directory});
    expect((await store.creem.forUser(owner))[0]?.customer).toBe("customer");
    expect((await db.sql`SELECT * FROM creem_invoice_reversals`)[0]).toMatchObject({user_id:owner,invoice_id:"prior"});
    expect((await db.sql`SELECT * FROM creem_checkouts`)[0]).toMatchObject({user_id:peer,id:"pending",checkout_url:null});
    expect((await db.sql`SELECT id FROM encrypted_covers WHERE user_id=${owner}`)[0]?.id).toBe(hash(Buffer.alloc(300,1)));
    const route = "http://127.0.0.1:"+cloud.port+"/api/encrypted/v3/import";
    const requirePage = async (cursor:string|null,headers:Record<string,string>) => {
      const response=await fetch(route+(cursor?"?after="+cursor:""),{headers});
      expect(response.status).toBe(200);
      return response.json() as Promise<{rows:{library:string;seq:number;id:string;parent:string;bytes:string}[];next:string|null}>;
    };
    const headers={"x-device-token":tablet};
    const first=await requirePage(null,headers);
    const filtered=async (library:string,after?:string) =>
      fetch(route+"?library="+library+(after?"&after="+after:""),{headers});
    const rootOnly=await (await filtered(directory)).json();
    expect(rootOnly.rows.map((r:{id:string})=>r.id)).toEqual([data.root]);
    expect(rootOnly.next).toBeNull();
    const bookOnly=await (await filtered(libraryId,first.next!)).json();
    expect(bookOnly.rows.map((r:{seq:number})=>r.seq)).toEqual([65]);
    expect((await filtered(directory,first.next!)).status).toBe(400);
    expect((await filtered("invalid")).status).toBe(400);
    expect(first.rows.length).toBe(64);
    const second=await requirePage(first.next,headers);
    expect(second.rows.length).toBe(1);
    const source=await requirePage(second.next,headers);
    expect(source.rows.length).toBe(1);
    expect(source.rows[0]?.parent).toBe(data.anchor);
    expect(Buffer.from(source.rows[0]!.bytes,"base64").length).toBe((4<<20)+30);
    const last=await requirePage(source.next,headers);
    expect(last.rows.map(r=>r.seq)).toEqual([67,1]);
    expect(last.next).toBeNull();
    expect((await requirePage(null,{"x-api-key":api})).rows.map(r=>r.id)).toEqual([hash(Buffer.alloc(520,1))]);
    expect((await fetch(route)).status).toBe(401);
    expect((await fetch(route+"?after=bad",{headers})).status).toBe(400);
    expect((await fetch(route,{headers,method:"POST"})).status).toBe(404);
    const prior=process.env.WEFT_LEGACY_IMPORT;
    try {
      process.env.WEFT_LEGACY_IMPORT="0";
      expect((await fetch(route,{headers})).status).toBe(404);
      expect((await access(db.sql,owner)).import).toBe(false);
      expect((await db.sql`SELECT 1 FROM legacy_ciphertext WHERE user_id=${owner}`).length).toBe(68);
    } finally {
      if (prior===undefined) delete process.env.WEFT_LEGACY_IMPORT;
      else process.env.WEFT_LEGACY_IMPORT=prior;
    }
    await store.stageAccountPurge(owner);
    expect((await db.sql`SELECT 1 FROM legacy_ciphertext WHERE user_id=${owner}`).length).toBe(0);
    expect((await requirePage(null,{"x-api-key":api})).rows.length).toBe(1);
  } finally { await cloud.stop(); }
});

test("cold originals require a matching independent copy and preserve physical and online accounting", async () => {
  await using db=await testDatabase();
  using data=fixture();
  const {checksum,charge}=data.backup();
  data.db.run("INSERT INTO sync_window VALUES (?,?,?,?,0,0,0,'tablet',?,?,?,?,NULL)",
    [owner,data.key(libraryId),directory,data.anchor,replica,deviceId,checksum,charge]);
  data.db.run("DELETE FROM encrypted_revisions WHERE user_id=? AND library=?",[owner,data.key(libraryId)]);
  data.stop();
  await expect(importSQLite(db.url,data.options)).rejects.toThrow("independent");
  expect((await db.sql`SELECT 1 FROM accounts`).length).toBe(0);
  const manifest=join(data.archive,"encrypted.sha256");
  const before=readFileSync(manifest);
  writeFileSync(manifest,"f".repeat(64));
  const options={...data.options,archive:data.archive};
  await expect(importSQLite(db.url,options)).rejects.toThrow("checksum");
  writeFileSync(manifest,before);
  expect((await importSQLite(db.url,options)).packets).toBe(3);
  expect((await importPage(db.sql,owner,null)).rows.map(r=>r.id)).toEqual([data.anchor,data.root]);
  const store=await CloudStore.open(db.url,false);
  try {
    const usage=await Usage.open(store,undefined,{capacity:0,quota507:0},false);
    expect(await store.usageTotal(owner)).toBe(128+512);
    const coverCharge = 300 + 512;
    expect(await usage.physical(db.sql)).toBe(await store.totalUsageBytes()+charge+coverCharge);
  } finally { await store.close(); }
});

test.each([false,true])("deferred tablet uploads stay pending until the replica verifies its whole v3 save (partial prefix %s)", async partial => {
  await using db=await testDatabase();
  using data=fixture();
  const old="ef".repeat(32);
  if (!partial) data.db.run("DELETE FROM encrypted_revisions WHERE user_id=? AND library=?",[owner,data.key(libraryId)]);
  data.db.run("INSERT INTO sync_window VALUES (?,?,?,?,0,0,0,?,?,?,NULL,NULL,?)",
    [owner,data.key(libraryId),directory,old,partial?"returning":"tablet",replica,partial?deviceId:null,
      JSON.stringify(partial?[data.anchor,old]:[old])]);
  data.stop();
  const receipt=await importSQLite(db.url,data.options);
  expect(receipt.pending).toBe(1);
  const oldRows=await importPage(db.sql,owner,null);
  expect(oldRows.rows.map(r=>r.id)).toEqual([data.root]);
  expect(oldRows.pending).toEqual([{root:directory,library:libraryId,anchor:old}]);
  expect((await importPage(db.sql,peer,null)).pending).toBeUndefined();
  const cloud=await startCloud({db:db.url,port:0,testLocal:true});
  try {
    const root=await seed(cloud.store,owner,directory);
    const row=save(identity(),libraryId,1);
    const base="http://127.0.0.1:"+cloud.port;
    const headers={"x-device-token":tablet};
    const window=(input:unknown) => fetch(base+"/api/encrypted/v3/"+directory+"/window",
      {method:"POST",headers,body:JSON.stringify({head:tag(directory,[root]),...input as object})});
    const append=()=>fetch(base+feed+"/append",{method:"POST",headers,body:JSON.stringify({saves:[row]})});
    expect((await append()).status).toBe(423);
    for (const action of ["seen","open","resume"]) {
      const status=await (await window({items:[[libraryId,old,replica,Date.now(),action]]})).json();
      expect(status.status).toEqual([[libraryId,partial?"requested":"tablet"]]);
      expect((await append()).status).toBe(423);
    }
    expect((await window({items:[[libraryId,old,replica,0,"resume",old]]})).status).toBe(409);
    const resume=(id=replica,pin=old) => window({items:[[libraryId,row.commitment,id,0,"resume",pin]]});
    expect((await resume("aa".repeat(16))).status).toBe(409);
    expect((await resume(replica,"bb".repeat(32))).status).toBe(409);
    expect(await (await resume()).json()).toMatchObject({status:[[libraryId,"upload"]]});
    expect((await append()).status).toBe(200);
    const {checks}=await (await resume()).json();
    const nonce=checks[0][1];
    expect(await (await window({confirm:[nonce,proof(nonce,[row])]})).json()).toMatchObject({status:[]});
    expect(await cloud.store.usageTotal(owner)).toBeGreaterThanOrEqual(entryBytes(row));
    expect((await db.sql`SELECT state FROM sync_window WHERE user_id=${owner}`)[0].state).toBe("online");
  } finally { await cloud.stop(); }
});

test("before cutover, independent deletion intents remove stale owner data and preserve provider work", async () => {
  await using db=await testDatabase();
  using data=fixture();
  const path=join(data.dir,"external.db");
  const deployment="trial", provider="1".repeat(64);
  provisionLedger(path,deployment);
  data.db.run("INSERT INTO config VALUES (?,?)",[RESTORE_LEDGER_KEY,deployment]);
  data.stop();
  recordDeletion(path,deployment,owner,provider);
  const env={WEFT_DELETION_MIN_GENERATION:"1",WEFT_DELETION_DEPLOYMENT:deployment,WEFT_DELETION_LEDGER_PATH:path};
  await expect(importSQLite(db.url,data.options)).rejects.toThrow("ledger");
  const result=await importSQLite(db.url,{...data.options,env});
  expect(result).toMatchObject({owners:2,active:1,credentials:1,retained:1});
  expect(await db.sql`SELECT user_id,provider_tag FROM account_manual_deletions`).toEqual([{user_id:owner,provider_tag:provider}]);
  expect((await importPage(db.sql,owner,null)).rows).toEqual([]);
  expect((await importPage(db.sql,peer,null)).rows.length).toBe(1);
});

test("an invalid stopped copy, mixed inventory and corruption all roll back the whole transfer", async () => {
  await using db=await testDatabase();
  using data=fixture();
  data.db.run("INSERT INTO pages VALUES ('unexpected')");
  data.stop();
  const restore=async (expected:string) => { await expect(importSQLite(db.url,data.options)).rejects.toThrow(expected); };
  await expect(importSQLite(db.url,{...data.options,rollback:data.source})).rejects.toThrow("rollback copy");
  linkSync(data.source,data.rollback+".linked");
  await expect(importSQLite(db.url,{...data.options,rollback:data.rollback+".linked"})).rejects.toThrow("rollback copy");
  const pg=data.source+".pg";
  mkdirSync(pg);
  symlinkSync(pg,pg+".link");
  const rollback=join(pg+".link","rollback.db");
  copyFileSync(data.rollback,rollback);
  for (const env of [{WEFT_PG_DATA:pg},{WEFT_BACKUP_DIR:pg}]) {
    await expect(importSQLite(db.url,{...data.options,rollback,env})).rejects.toThrow("outside PostgreSQL");
  }
  await restore("offline migration");
  using malformed=fixture();
  malformed.db.run("UPDATE encrypted_revisions SET bytes=randomblob(90) WHERE user_id=?",[peer]);
  malformed.stop();
  await expect(importSQLite(db.url,malformed.options)).rejects.toThrow("integrity");
  expect((await db.sql`SELECT count(*)::int n FROM accounts`)[0].n).toBe(0);
  using broken=fixture();
  broken.packet(owner,directory,2,"bc".repeat(32));
  broken.stop();
  await expect(importSQLite(db.url,broken.options)).rejects.toThrow("revision history");
  using valid=fixture();
  valid.stop();
  await expect(importSQLite(db.url,{...valid.options,owners:1})).rejects.toThrow("owners");
  mkdirSync(valid.source+"-files");
  copyFileSync(valid.rollback,join(valid.source+"-files","original"));
  await expect(importSQLite(db.url,valid.options)).rejects.toThrow("external files");
  expect((await db.sql`SELECT count(*)::int n FROM accounts`)[0].n).toBe(0);
});

test("actual relay and importer require the stopped source, then retire its read-only import route", async () => {
  await using db = await testDatabase();
  using data = fixture(false);
  data.stop();
  const original=readFileSync(data.source);
  const env = {
    PATH:process.env.PATH, HOST:"127.0.0.1", PORT:"0", WEFT_DATABASE_URL:db.url,
    WEFT_PASSWORD:"synthetic password", WEFT_PREVIOUS_SQLITE_PATH:data.source,
  };
  const run = (name:string, extra:NodeJS.ProcessEnv={}) => Bun.spawn([
    process.execPath,"--no-env-file",join(import.meta.dir,"../src/"+name+".ts"),
  ], {env:{...env,...extra},stdin:"ignore",stdout:"pipe",stderr:"pipe",timeout:30_000});
  const stopped = run("server");
  expect(await stopped.exited).toBe(1);
  expect(await new Response(stopped.stderr).text()).toContain("offline import");
  expect(await db.sql`SELECT 1 FROM config WHERE key='served'`).toHaveLength(0);
  const cutover = (rollback:string, mounted=data.source) => run("import-sqlite",{
    WEFT_SQLITE_PRIMARY:data.source, WEFT_SQLITE_ROLLBACK:rollback, WEFT_SQLITE_OWNERS:"2",
    WEFT_PREVIOUS_SQLITE_PATH:mounted,
  });
  const invalid=cutover(data.source);
  expect(await invalid.exited).toBe(1);
  expect(await new Response(invalid.stderr).text()).toContain("independent rollback copy");
  const latest=join(data.dir,"after-rehearsal.db");
  copyFileSync(data.source,latest);
  const changed=new Database(latest);
  const packet=Buffer.alloc(384,1);
  changed.run("INSERT INTO encrypted_revisions VALUES (?,?,?,?,?,?,?,NULL)",
    [owner,libraryId,2,libraryId,data.anchor,hash(packet),packet]);
  changed.close();
  const mismatch=cutover(data.rollback,latest);
  expect(await mismatch.exited).toBe(1);
  expect(await new Response(mismatch.stderr).text()).toContain("Mounted primary differs");
  const transfer=cutover(data.rollback);
  expect(await transfer.exited).toBe(0);
  expect(await new Response(transfer.stdout).json()).toMatchObject({
    owners:2,active:2,credentials:2,retained:3,source:hash(original),
  });
  const outdated=run("server",{WEFT_PREVIOUS_SQLITE_PATH:latest});
  expect(await outdated.exited).toBe(1);
  expect(await new Response(outdated.stderr).text()).toContain("offline import");
  const unsafe=join(data.dir,"uncheckpointed.db");
  copyFileSync(data.source,unsafe);
  writeFileSync(unsafe+"-wal","changed");
  const live=run("server",{WEFT_PREVIOUS_SQLITE_PATH:unsafe});
  expect(await live.exited).toBe(1);
  expect(await new Response(live.stderr).text()).toContain("checkpointed");
  expect(await db.sql`SELECT 1 FROM config WHERE key='served'`).toHaveLength(0);
  for (const [enabled,status] of [["1",200],["0",404]] as const) {
    const server=run("server",{WEFT_LEGACY_IMPORT:enabled});
    try {
      const started=await server.stdout.getReader().read();
      const port=/listening on :(\d+)/.exec(new TextDecoder().decode(started.value))?.[1];
      expect(port).toBeDefined();
      const result=await fetch(`http://127.0.0.1:${port}/api/encrypted/v3/import`,{headers:{"x-device-token":tablet}});
      expect(result.status).toBe(status);
      if (enabled==="1") expect((await result.json()).rows).toHaveLength(2);
      const inventory=await fetch(`http://127.0.0.1:${port}/api/encrypted/v3/${directory}/inventory`,{headers:{"x-device-token":tablet}});
      expect(inventory.status).toBe(200);
      expect(inventory.headers.get("x-weft-legacy-import")).toBe(enabled==="0" ? "retired" : null);
    } finally {
      server.kill("SIGTERM");
      await server.exited;
    }
  }
  expect(readFileSync(data.source)).toEqual(original);
  expect(readFileSync(data.rollback)).toEqual(original);
});

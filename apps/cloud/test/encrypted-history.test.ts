import { expect, test } from "bun:test";
import { join } from "node:path";
import { importPage } from "../src/legacy-read";
import { startCloud } from "../src/server";
import { CloudStore } from "../src/store";
import { Usage } from "../src/usage";
import { access } from "../src/library-access";
import { testDatabase } from "./postgres";
import { entryBytes, directory, feed, libraryId, proof, seed } from "./relay-fixture";
import { identity, save, tag } from "./pack-fixture";
import { api, deviceId, envelope, fixture, hash, primaryOwner as owner, replica, secondOwner as peer, tablet } from "./encrypted-fixture";

test("two owners retain their encrypted history, scoped credentials, billing and forks", async () => {
  await using db = await testDatabase();
  using data = await fixture(db);
  let parent = data.anchor;
  for (let i=2;i<=65;i++) parent = await data.packet(owner,libraryId,i,parent);
  await data.packet(owner,libraryId,66,data.anchor,(4<<20)+30,"9a".repeat(16));
  await data.packet(owner,libraryId,67,parent,111,libraryId,true);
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

test("corrupt retained ciphertext is rejected without exposing another owner’s history", async () => {
  await using db=await testDatabase();
  using data=await fixture(db);
  await db.sql`UPDATE legacy_ciphertext SET bytes=${Buffer.alloc(128,9)} WHERE user_id=${owner} AND library=${directory}`;
  await expect(importPage(db.sql,owner,null)).rejects.toThrow("Corrupt retained ciphertext");
  expect((await importPage(db.sql,peer,null)).rows.map(r=>r.id)).toEqual([data.secondRoot]);
});

test("cold originals preserve physical and online accounting", async () => {
  await using db=await testDatabase();
  using data=await fixture(db);
  const charge=128+512;
  await db.sql`INSERT INTO legacy_activity VALUES
    (${owner},${libraryId},${directory},${data.anchor},0,0,0,'tablet',${replica},${deviceId},${hash(data.anchor)},${charge},NULL,false)`;
  await db.sql`UPDATE accounts SET legacy_bytes=legacy_bytes-${charge} WHERE user_id=${owner}`;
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
  using data=await fixture(db);
  const old="ef".repeat(32);
  if (!partial) {
    await db.sql`DELETE FROM legacy_ciphertext WHERE user_id=${owner} AND library=${libraryId}`;
    await db.sql`UPDATE accounts SET legacy_bytes=128+512 WHERE user_id=${owner}`;
  }
  const device=partial ? deviceId : null;
  await db.sql`INSERT INTO sync_window(user_id,library,root,anchor,used,opened,returned,state,replica,device,initial)
    VALUES (${owner},${libraryId},${directory},${old},0,0,0,${partial?"requested":"tablet"},${replica},${device},true)`;
  await db.sql`INSERT INTO legacy_activity VALUES
    (${owner},${libraryId},${directory},${old},0,0,0,${partial?"returning":"tablet"},${replica},${device},
      NULL,NULL,${JSON.stringify(partial?[data.anchor,old]:[old])},true)`;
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

test("the relay advertises retirement and disables only the encrypted history endpoint", async () => {
  await using db = await testDatabase();
  using data = await fixture(db);
  for (const [enabled,status] of [["1",200],["0",404]] as const) {
    const server=Bun.spawn([process.execPath,"--no-env-file",join(import.meta.dir,"../src/server.ts")], {
      env:{PATH:process.env.PATH, HOST:"127.0.0.1", PORT:"0", WEFT_DATABASE_URL:db.url,
        WEFT_PASSWORD:"synthetic password", WEFT_LEGACY_IMPORT:enabled},
      stdin:"ignore",stdout:"pipe",stderr:"pipe",timeout:30_000,
    });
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
});

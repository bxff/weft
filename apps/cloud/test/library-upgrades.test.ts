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

import { existsSync, readdirSync } from "node:fs";
import { issuer as authIssuer, origin, jwt, jwtKey } from "./hosted-fixture";
import { secondOwner, envelope } from "./legacy-fixture";
import { identity, save, tag } from "./pack-fixture";
import { seed } from "./relay-fixture";
import { startCloud } from "../src/server";

test("a pending owner can claim once after cutover, without putting the temporary key in PostgreSQL", async () => {
  await using db=await testDatabase();
  using data=fixture();
  const base=join(data.dir,"pending");
  mkdirSync(base,{mode:0o700});
  const path=join(base,secondOwner+".json");
  const file={version:2,relay:origin,library:directory,revision:hash(Buffer.alloc(520,1)),key:"6b".repeat(32)};
  const env={WEFT_PENDING_TRANSFER_DIR:base,WEFT_ACCOUNT_AUTHORIZED_ORIGIN:origin,WEFT_ACCOUNT_PROVIDER_ISSUER:authIssuer};
  const write=(user:string)=>writeFileSync(path,JSON.stringify({user,issuer:authIssuer,file}),{mode:0o600});
  data.db.run("DELETE FROM api_keys");
  data.stop();
  write(owner);
  await expect(importSQLite(db.url,data.options)).rejects.toThrow("unclaimed");
  await expect(importSQLite(db.url,{...data.options,env})).rejects.toThrow("private directory");
  write(secondOwner);
  expect((await importSQLite(db.url,{...data.options,env})).transfers).toBe(1);
  const [row]=await db.sql`SELECT transfer_digest FROM accounts WHERE user_id=${secondOwner}`;
  expect(row.transfer_digest).toBe(hash(readFileSync(path)));
  const config={...env,CLERK_SECRET_KEY:"sk_test_fixture",HOST:"127.0.0.1"};
  const old=Object.keys(config).map(k=>[k,process.env[k]] as const);
  const boot=()=>startCloud({db:db.url,port:0,testClerkJwtKey:jwtKey});
  try {
    Object.assign(process.env,config);
    delete process.env.WEFT_PENDING_TRANSFER_DIR;
    await expect(boot()).rejects.toThrow("private directory");
    Object.assign(process.env,config);
    const relay=await boot();
    try {
      const address="http://127.0.0.1:"+relay.port;
      const post=(body:unknown,user=secondOwner,recent=true,route="/api/account/library")=>fetch(address+route,{
        method:"POST",headers:{origin,"Content-Type":"application/json",authorization:"Bearer "+jwt(user,origin,authIssuer,recent)},
        body:JSON.stringify(body)});
      const request={requestTransfer:true};
      expect((await (await post(null)).json()).transferring).toBe(true);
      expect((await post(request,owner)).status).toBe(404);
      expect((await post(request,secondOwner,false)).status).toBe(403);
      expect((await post({},secondOwner,true,"/api/keys/encrypted")).status).toBe(409);
      const opened=await post(request);
      expect(opened.headers.get("cache-control")).toContain("no-store");
      const {file:received,ticket}=await opened.json();
      expect(received).toEqual(file);
      expect((await (await post(request)).json()).ticket).toBe(ticket);
      const marker=save(identity(),directory,1,1);
      const change={root:directory,anchor:marker.commitment,envelope,before:null,rotate:true,
        generation:0,save:marker,ticket,expected:[{stream:directory,tag:tag(directory,[])}]};
      expect((await post(change)).status).toBe(409);
      const first=await seed(relay.store,secondOwner,directory);
      change.expected[0]!.tag=tag(directory,[first]);
      expect((await post({...change,ticket:"wrong"})).status).toBe(409);
      expect((await post({...change,expected:[]})).status).toBe(409);
      expect((await post({...change,save:{}})).status).not.toBe(200);
      expect(readdirSync(base)).toEqual([secondOwner+".json"]);
      expect((await post(change)).status).toBe(200);
      expect(existsSync(path)).toBe(false);
      expect(readdirSync(base)[0]).toEndWith(".used");
      expect((await post(request)).status).toBe(404);
      expect(await (await post(null)).json()).toMatchObject({generation:1,import:false});
      expect((await post(change)).status).toBe(200);
    } finally { await relay.stop(); }
    write(secondOwner);
    await expect(boot()).rejects.toThrow("private directory");
  } finally {
    for (const [key,value] of old) {
      if (value===undefined) delete process.env[key];
      else process.env[key]=value;
    }
  }
});

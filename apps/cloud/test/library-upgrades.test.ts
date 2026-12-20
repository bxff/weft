import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startCloud } from "../src/server";
import { transfers } from "../src/transfers";
import { fixture, primaryOwner as owner, secondOwner, envelope, hash } from "./encrypted-fixture";
import { issuer, origin, jwt, jwtKey } from "./hosted-fixture";
import { identity, save, tag } from "./pack-fixture";
import { testDatabase } from "./postgres";
import { directory, seed } from "./relay-fixture";

const oldOwnerTag=hash(JSON.stringify([issuer,directory,owner]));

test("an obsolete transfer directory is refused without reading or removing private files", async () => {
  await using db=await testDatabase();
  using data=await fixture(db);
  const claim=join(data.dir,owner+".json");
  writeFileSync(claim,"private, intentionally not parseable", {mode:0o600});
  const prior=process.env.WEFT_LIBRARY_UPGRADE_DIR;
  try {
    process.env.WEFT_LIBRARY_UPGRADE_DIR=data.dir;
    await expect(startCloud({db:db.url,port:0,testLocal:true})).rejects.toThrow("retired relay storage");
    expect(readFileSync(claim,"utf8")).toBe("private, intentionally not parseable");
  } finally {
    if (prior===undefined) delete process.env.WEFT_LIBRARY_UPGRADE_DIR;
    else process.env.WEFT_LIBRARY_UPGRADE_DIR=prior;
  }
});

test.each(["stale","other","rotated","deleted"])("consumed transfer requires its own rotated root or external fence (%s)", async mode => {
  await using db=await testDatabase();
  using data=await fixture(db);
  const base=join(data.dir,"pending");
  mkdirSync(base,{mode:0o700});
  const receipt=join(base,directory+"."+oldOwnerTag+".used");
  writeFileSync(receipt,"",{mode:0o600});
  const env={WEFT_PENDING_TRANSFER_DIR:base,WEFT_ACCOUNT_PROVIDER_ISSUER:issuer,
    WEFT_ACCOUNT_AUTHORIZED_ORIGIN:origin,CLERK_SECRET_KEY:"sk_test_fixture"};
  await db.sql`INSERT INTO config VALUES ('transfer_receipts','1')`;
  if (mode==="rotated") await data.packet(owner,directory,2,data.root,66,directory,true);
  if (mode==="other") await data.packet(secondOwner,directory,2,data.secondRoot,66,directory,true);
  if (mode==="deleted") {
    await db.sql`DELETE FROM accounts WHERE user_id=${owner}`;
    await db.sql`INSERT INTO account_purge_fences VALUES (${owner},${Date.now()})`;
  }
  const run=transfers(db.sql,env);
  if (mode==="stale" || mode==="other") {
    await expect(run).rejects.toThrow("Missing rotated root or deletion fence");
  } else expect((await run)?.size).toBe(0);
  expect(readFileSync(receipt,"utf8")).toBe("");
});

test("a pending owner can claim once after cutover, without putting the temporary key in PostgreSQL", async () => {
  await using db=await testDatabase();
  using data=await fixture(db);
  const base=join(data.dir,"pending");
  mkdirSync(base,{mode:0o700});
  const path=join(base,secondOwner+".json");
  const file={version:2,relay:origin,library:directory,revision:data.secondRoot,key:"6b".repeat(32)};
  const env={WEFT_PENDING_TRANSFER_DIR:base,WEFT_ACCOUNT_AUTHORIZED_ORIGIN:origin,WEFT_ACCOUNT_PROVIDER_ISSUER:issuer};
  const write=(user:string)=>writeFileSync(path,JSON.stringify({user,issuer,file}),{mode:0o600});
  await db.sql`DELETE FROM credentials WHERE user_id=${secondOwner}`;
  write(secondOwner);
  await db.sql`UPDATE accounts SET transfer_digest=${hash(readFileSync(path))} WHERE user_id=${secondOwner}`;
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
    write(owner);
    await expect(boot()).rejects.toThrow("private directory");
    write(secondOwner);
    const relay=await boot();
    try {
      const address="http://127.0.0.1:"+relay.port;
      const post=(body:unknown,user=secondOwner,recent=true,route="/api/account/library")=>fetch(address+route,{
        method:"POST",headers:{origin,"Content-Type":"application/json",authorization:"Bearer "+jwt(user,origin,issuer,recent)},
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

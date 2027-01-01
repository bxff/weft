import { expect,test } from "bun:test";
import type { SQL } from "bun";
import { randomBytes } from "node:crypto";
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { Archive } from "../src/archive";
import { readSeal, runBackup, sealForRecovery, verifyWal } from "../src/backup";
import { PgAdmin, type Target } from "../src/pg-admin";
import { startCloud } from "../src/server";
import { restoreBackup } from "../src/restore-backup";
import { markBoundary } from "../src/recovery";
import { config } from "../src/account-purge";
import { access } from "../src/library-access";
import { CloudStore } from "../src/store";
import { verifiedBackup, attestBackup, archiveFile } from "../src/backup-proof";
import { testDatabase } from "./postgres";
import { walFixture } from "./wal-fixture";
import { copyFixture, feed, libraryId, seed, verifiedFixture } from "./relay-fixture";
import { identity,save } from "./pack-fixture";

test("archive authentication rejects truncation, renaming, corruption and key mixups before exposing data", () => {
  const root=mkdtempSync("/tmp/weft-key-");
  const key=join(root,"key"),dir=join(root,"backup");
  mkdirSync(dir,{mode:0o700});
  writeFileSync(key,randomBytes(32),{mode:0o600});
  const env={WEFT_BACKUP_DIR:dir,WEFT_BACKUP_KEY_FILE:key};
  try {
    chmodSync(key,0o644);
    expect(()=>new Archive(env)).toThrow("private");
    chmodSync(key,0o600);
    expect(()=>new Archive({...env,WEFT_PG_DATA:root})).toThrow("separate");
    const primary=join(root,"data"), scratch=join(root,"scratch");
    mkdirSync(primary,{mode:0o700});
    symlinkSync(primary,scratch);
    expect(()=>new Archive({...env,WEFT_BACKUP_SCRATCH:scratch,WEFT_PG_DATA:primary})).toThrow("separate");
    expect(()=>new Archive({...env,WEFT_BACKUP_SCRATCH:dir})).toThrow("separate");
    expect(()=>new Archive({...env,WEFT_BACKUP_SCRATCH:"relative"})).toThrow("absolute");
    const archive=new Archive(env);
    const segment="0".repeat(24);
    const wal=join(root,"pg_wal");
    writeFileSync(wal,Buffer.alloc(16<<20));
    archive.wal("push",wal,segment);
    archive.wal("push",wal,segment);
    expect(archiveFile(dir,"wal-"+segment+".wft").bytes).toBeLessThan(100_000);
    archive.wal("pull",wal+"-copy",segment);
    expect(readFileSync(wal+"-copy").equals(readFileSync(wal))).toBeTrue();
    const name="file.wft";
    const input=randomBytes((9<<20)+27);
    const digest=archive.save(name,input);
    expect(archive.save(name,input)).toBe(digest);
    expect(()=>archive.save(name,randomBytes(129))).toThrow("Different data");
    const original=readFileSync(archive.path(name));
    expect(original.includes(input.subarray(0,100))).toBe(false);
    copyFileSync(archive.path(name),archive.path("other.wft"));
    expect(()=>archive.digest("other.wft")).toThrow("unauthenticated");
    expect(()=>archive.digest("../key")).toThrow();
    expect(()=>archive.wal("push",key,"../file")).toThrow();
    writeFileSync(key,randomBytes(32));
    expect(()=>new Archive(env).digest(name)).toThrow("unauthenticated");
    const out=join(root,"restore");
    const damaged=Buffer.from(original);
    damaged[damaged.length-3]^=1;
    for (const bad of [damaged,original.subarray(0,-1),Buffer.concat([original,Buffer.of(0)])]) {
      writeFileSync(archive.path(name),bad);
      expect(()=>archive.extract(name,out)).toThrow("unauthenticated");
      expect(existsSync(out)).toBe(false);
      expect(readdirSync(root).some(name=>name.startsWith(".writing-"))).toBe(false);
    }
    writeFileSync(archive.path(name),original);
    archive.extract(name,out);
    expect(Bun.SHA256.hash(readFileSync(out),"hex")).toBe(digest);
  } finally { rmSync(root,{recursive:true,force:true}); }
});

test("a live DB is not recovery evidence, and a damaged copy never replaces the last good receipt", async () => {
  await using db=await testDatabase({ isolatedCluster: process.env.WEFT_TEST_REUSE_PG === "1" });
  const dir=mkdtempSync("/tmp/weft-evidence-");
  const store=await CloudStore.open(db.url);
  try {
    await seed(store,"one");
    await seed(store,"two");
    const file=await verifiedFixture(store,db.url,dir);
    const last=await verifiedBackup(store.sql,dir);
    expect(await verifiedBackup(store.sql,dir,["another-image.wft"])).toBeNull();
    await expect(attestBackup(store.sql,db.sql,[file])).rejects.toThrow("independent");
    await using copy=await copyFixture(db.url,dir);
    await copy.sql`UPDATE pack_runs SET bodies=set_byte(bodies,0,get_byte(bodies,0)#1) WHERE user_id='two'`;
    await expect(attestBackup(store.sql,copy.sql,[copy.archive])).rejects.toBeDefined();
    expect(await verifiedBackup(store.sql,dir)).toBe(last);
    expect(Array.from(await store.sql`SELECT backup FROM recovery_receipts ORDER BY user_id`)).toEqual([{backup:last},{backup:last}]);
    expect(archiveFile(dir,file.name)).toEqual(file);
  } finally { await store.close(); rmSync(dir,{recursive:true,force:true}); }
});

test("online WAL verification checks a fixed prefix without sealing or interrupting the relay", async () => {
  await using f=await walFixture();
  const relay=await startCloud({db:f.db,port:0,testLocal:true});
  try {
    const sql=relay.store.sql, writer=identity();
    const append=(n:number)=>seed(relay.store,"owner",libraryId,save(writer,libraryId,n));
    const count=async (db:SQL)=>(await db`SELECT sum(n)::int AS n FROM pack_runs WHERE prior=0`)[0].n;
    await append(1);
    const token=await relay.store.mintDeviceToken("owner","active");
    await expect(verifyWal(f.pg)).rejects.toThrow("Missing verified backup");
    await runBackup(f.pg,"seed");
    const evidence=await config(sql,"verified_backup");
    const stillServing=async ()=>{
      const request=new Request("http://127.0.0.1:"+relay.port+feed+"/inventory",{headers:{"x-device-token":token}});
      expect((await relay.fetch(request)).status).toBe(200);
      expect(await config(sql,"verified_backup")).toBe(evidence);
      expect(await config(sql,"recovery_boundary")).toBeFalsy();
      expect(readdirSync(f.archive).some(name=>name.startsWith("seal-"))).toBe(false);
    };
    await append(2);
    await expect(sealForRecovery(f.pg)).rejects.toThrow("Stop the relay");
    const observer=new class extends PgAdmin {
      override isolated<T>(data:string,work:(db:SQL,address:string)=>Promise<T>,target?:Target) {
        return super.isolated(data,async (copy,address)=>{
          await append(3);
          await stillServing();
          expect(await count(copy)).toBe(2);
          expect(await count(sql)).toBe(3);
          return work(copy,address);
        },target);
      }
    }(f.env);
    const result=await verifyWal(observer);
    expect(result).toEqual({action:"verify-wal",verified:true,timeline:1,lsn:expect.any(String)});
    const destination=join(f.root,"unpublished");
    await expect(restoreBackup(f.pg,result.lsn,destination)).rejects.toThrow("recovery receipt");
    expect(existsSync(destination)).toBe(false);
    await stillServing();
    const [wal]=await sql`SELECT pg_walfile_name(${result.lsn}::pg_lsn) AS file`;
    renameSync(join(f.archive,"wal-"+wal.file+".wft"),join(f.root,"missing"));
    await expect(verifyWal(f.pg)).rejects.toThrow("recovery did not complete");
    await append(4);
    await stillServing();
  } finally { await relay.stop(); }
},180_000);

test("real PostgreSQL full, incremental, synthetic full and journal replay preserve the latest history and recovery methods", async () => {
  await using f=await walFixture();
  const store=await CloudStore.open(f.db);
  try {
    const user="alice";
    const writer=identity();
    const append=(n:number)=>seed(store,user,libraryId,save(writer,libraryId,n));
    const other=join(f.archive,"prior-archive");
    writeFileSync(other,"unrelated");
    await append(1);
    await seed(store,"bob");
    await store.mintApiKey(user,"old");
    await store.mintDeviceToken(user,"old");
    const box="a".repeat(160);
    const before=JSON.stringify([box,{recovery:"z".repeat(80)}]);
    await store.sql`INSERT INTO library_access(user_id,root,envelope,tag)
      VALUES (${user},${libraryId},${before},${Bun.SHA256.hash(before,"hex")})`;
    await expect(runBackup(f.pg,"incremental")).rejects.toThrow("seed");
    const first=await runBackup(f.pg,"scheduled");
    expect(first.action).toBe("seed");
    expect(first.images).toBe(1);
    await expect(runBackup(f.pg,"seed")).rejects.toThrow("already exists");
    await append(2);
    const incremental=await runBackup(f.pg,"scheduled");
    expect(incremental.action).toBe("incremental");
    expect(incremental.images).toBe(2);
    expect(incremental.stored).toBeLessThan(first.stored);
    const captured=readdirSync(f.archive).filter(name=>name.startsWith("backup-"));
    expect(captured.length).toBe(2);
    expect((await runBackup(f.pg,"combine")).images).toBe(1);
    for (const file of captured) expect(existsSync(join(f.archive,file))).toBe(true);
    expect((await runBackup(f.pg,"incremental")).images).toBe(2);
    await append(3);
    const methods={password:"p".repeat(80),salt:"s".repeat(22)+"==",recovery:"r".repeat(80),
      credential:"abcd",passkey:"k".repeat(80)};
    const after=JSON.stringify([box,{...methods,[crypto.randomUUID()]:"l".repeat(80),link:"j".repeat(92)}]);
    await store.sql`UPDATE library_access SET envelope=${after},tag=${Bun.SHA256.hash(after,"hex")} WHERE user_id=${user}`;
    const seal=await sealForRecovery(f.pg);
    const info=readSeal(f.pg,seal);
    await expect(verifyWal(f.pg)).rejects.toThrow("Sealed deployment");
    expect(info.chain.images.length).toBe(2);
    await expect(append(4)).rejects.toMatchObject({status:503});
    await expect(Promise.resolve(store.sql`UPDATE accounts SET quota=1`)).rejects.toThrow("sealed");
    await expect(restoreBackup(f.pg,seal,f.data)).rejects.toThrow("fresh");
    const walFiles=readdirSync(f.archive).filter(name=>/^wal-[0-9A-F]{24}\.wft$/.test(name)).sort();
    const latest=join(f.archive,walFiles.at(-1)!);
    const held=join(f.root,"missing");
    renameSync(latest,held);
    const dest=join(f.root,"target");
    await expect(restoreBackup(f.pg,seal,dest)).rejects.toThrow();
    expect(existsSync(dest)).toBe(false);
    renameSync(held,latest);
    const target=await restoreBackup(f.pg,seal,dest);
    await expect(restoreBackup(f.pg,seal,dest)).rejects.toThrow("fresh");
    await f.pg.isolated(target,async sql=>{
      expect((await sql`SELECT sum(n)::int n FROM pack_runs WHERE user_id=${user}`)[0].n).toBe(3);
      expect((await sql`SELECT sum(n)::int n FROM pack_runs WHERE user_id='bob'`)[0].n).toBe(1);
      expect((await sql`SELECT 1 FROM credentials`).length).toBe(0);
      expect((await access(sql,user)).envelope).toBe(JSON.stringify([box,methods]));
      expect(await verifiedBackup(sql,f.archive)).toBeNull();
    });
    expect(readFileSync(other,"utf8")).toBe("unrelated");
    expect(readdirSync(f.root).some(n=>n.startsWith(".weft-replay-"))).toBe(false);
  } finally { await store.close(); }
},180_000);

test("a damaged signed save written after the backup prevents final WAL publication", async () => {
  await using f=await walFixture();
  const store=await CloudStore.open(f.db);
  try {
    await seed(store,"alice");
    await runBackup(f.pg,"seed");
    await seed(store,"bob");
    await store.sql`UPDATE pack_runs SET bodies=set_byte(bodies,0,get_byte(bodies,0)#1) WHERE user_id='bob'`;
    await expect(verifyWal(f.pg)).rejects.toBeDefined();
    await expect(sealForRecovery(f.pg)).rejects.toBeDefined();
    expect(await config(store.sql,"recovery_boundary")).toBeFalsy();
    expect(readdirSync(f.archive).some(name=>name.startsWith("seal-"))).toBe(false);
  } finally { await store.close(); }
},120_000);

test("missing ancestors and WAL fail before sealing, offline repair also preserves an interrupted seal", async () => {
  await using f=await walFixture();
  const store=await CloudStore.open(f.db);
  const repair=async () => {
    const child=Bun.spawn([process.execPath,"--no-env-file",join(import.meta.dir,"../src/backup.ts"),"repair","--offline"],{
      env:f.env,stdout:"pipe",stderr:"inherit",
    });
    expect(await child.exited).toBe(0);
    const result=await new Response(child.stdout).json();
    expect(result).toMatchObject({action:"repair",images:1,verified:true});
    return join(f.archive,"backup-"+result.backup+".wft");
  };
  try {
    const writer=identity();
    const append=(n:number)=>seed(store,"owner",libraryId,save(writer,libraryId,n));
    await append(1);
    const seedInfo=await runBackup(f.pg,"seed");
    const image=join(f.archive,"backup-"+seedInfo.backup+".wft");
    const held=join(f.root,"old-image");
    await append(2);
    renameSync(image,held);
    await expect(sealForRecovery(f.pg)).rejects.toThrow("Missing verified backup");
    expect(await config(store.sql,"recovery_boundary")).toBeFalsy();
    await append(3);
    renameSync(held,image);

    const [wal]=await store.sql`SELECT pg_walfile_name(pg_current_wal_lsn()) AS file`;
    await store.sql`SELECT pg_switch_wal()`;
    const middle=join(f.archive,"wal-"+wal.file+".wft");
    const end=Date.now()+30_000;
    while (!existsSync(middle) && Date.now()<end) await Bun.sleep(100);
    renameSync(middle,join(f.root,"lost-wal"));
    await append(4);
    await expect(sealForRecovery(f.pg)).rejects.toThrow("recovery did not complete");
    expect(await config(store.sql,"recovery_boundary")).toBeFalsy();
    expect(readdirSync(f.archive).some(name=>name.startsWith("seal-"))).toBe(false);
    await append(5);

    const fresh=await repair();
    expect(existsSync(image)).toBe(true);
    await append(6);
    // Simulate the crash window between committing the permanent boundary
    // and persisting the receipt. Storage subsequently loses the new image.
    const boundary=await markBoundary(store.sql);
    renameSync(fresh,held);
    await expect(sealForRecovery(f.pg)).rejects.toBeDefined();
    expect(await config(store.sql,"recovery_boundary")).toBe(boundary);
    await expect(append(7)).rejects.toMatchObject({status:503});
    await repair();
    expect(await config(store.sql,"recovery_boundary")).toBe(boundary);
    const seal=await sealForRecovery(f.pg);
    expect(readSeal(f.pg,seal).boundary).toBe(boundary);
    const restored=await restoreBackup(f.pg,seal,join(f.root,"replacement"));
    await f.pg.isolated(restored,async sql=>{
      expect((await sql`SELECT sum(n)::int AS n FROM pack_runs`)[0].n).toBe(6);
    });
  } finally { await store.close(); }
},180_000);

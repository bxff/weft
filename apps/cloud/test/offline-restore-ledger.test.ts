import { expect,test } from "bun:test";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CloudStore } from "../src/store";
import { startCloud } from "../src/server";
import { provisionLedger, recordDeletion, RESTORE_LEDGER_KEY } from "../src/offline-restore-ledger";
import { markBoundary, finishRecovery } from "../src/recovery";
import { access } from "../src/library-access";
import { testDatabase } from "./postgres";
import { copyFixture, feed, libraryId, seed } from "./relay-fixture";
import { envelope } from "./encrypted-fixture";

async function withStartupLedger<T>(config: { path: string; identity: string; generation: number } | null, run: () => Promise<T>): Promise<T> {
  const keys = ["WEFT_DELETION_LEDGER_PATH", "WEFT_DELETION_DEPLOYMENT", "WEFT_DELETION_MIN_GENERATION"];
  const before = keys.map(key => process.env[key]);
  const set = (key: string, value?: string) => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  const values = config ? [config.path, config.identity, String(config.generation)] : [];
  try {
    keys.forEach((key, i) => set(key, values[i]));
    return await run();
  } finally {
    keys.forEach((key, i) => set(key, before[i]));
  }
}

test("restore needs the current independent ledger and the authenticated final WAL boundary", async () => {
  await using db=await testDatabase();
  const ext=mkdtempSync(join(tmpdir(),"weft-ledger-"));
  const ledger=join(ext,"external.db"), stale=join(ext,"stale.db"), deployment="trial";
  const target="target",peer="other";
  const store=await CloudStore.open(db.url);
  try {
    provisionLedger(ledger,deployment);
    cpSync(ledger,stale);
    await db.sql`INSERT INTO config VALUES (${RESTORE_LEDGER_KEY},${deployment})`;
    await seed(store,target);
    const retained=await seed(store,peer);
    const targetToken=await store.mintDeviceToken(target,"former");
    const peerToken=await store.mintDeviceToken(peer,"former");
    const [box,slots]=JSON.parse(envelope);
    const previous=JSON.stringify([box,{...slots,link:"A".repeat(92),[crypto.randomUUID()]:"b".repeat(80)}]);
    for (const user of [target,peer]) await db.sql`INSERT INTO library_access(user_id,root,tag,envelope)
      VALUES (${user},${libraryId},${Bun.SHA256.hash(previous,"hex")},${previous})`;
    await using copy=await copyFixture(db.url,ext);
    const committed = join(ext,"committed");
    const child = Bun.spawn([process.execPath, "--no-env-file", "--eval", `
      import {recordDeletion} from ${JSON.stringify(import.meta.resolve("../src/offline-restore-ledger.ts"))};
      const generation=recordDeletion(${JSON.stringify(ledger)},${JSON.stringify(deployment)},${JSON.stringify(target)});
      await Bun.write(${JSON.stringify(committed)},String(generation));
      await new Promise(r=>setTimeout(r,15000));
    `], {stdout:"ignore",stderr:"inherit"});
    try {
      const deadline=Date.now()+3000;
      for (;;) {
        if ((await Bun.file(committed).exists()) && (await Bun.file(committed).size)>0) break;
        if (child.exitCode!==null || Date.now()>=deadline) throw Error("Ledger worker did not commit");
        await Bun.sleep(10);
      }
    } finally {
      if (child.exitCode===null) child.kill("SIGKILL");
      await child.exited;
    }
    expect(child.signalCode).toBe("SIGKILL");
    const generation=Number(await Bun.file(committed).text());
    expect(generation).toBe(1);
    expect(recordDeletion(ledger, deployment, target)).toBe(generation);
    expect(await store.isAccountFenced(target)).toBe(false);
    const boundary=await markBoundary(copy.sql);
    const env={WEFT_DELETION_LEDGER_PATH:ledger,WEFT_DELETION_DEPLOYMENT:deployment,WEFT_DELETION_MIN_GENERATION:"1"};
    await expect(finishRecovery(copy.sql,"wrong",env)).rejects.toThrow("boundary");
    await expect(finishRecovery(copy.sql,boundary,{})).rejects.toThrow("external deletion ledger");
    await expect(finishRecovery(copy.sql,boundary,{...env,WEFT_BACKUP_DIR:ext})).rejects.toThrow("outside");
    await expect(finishRecovery(copy.sql,boundary,{...env,WEFT_DELETION_DEPLOYMENT:"different"})).rejects.toThrow("external deletion ledger");
    await expect(finishRecovery(copy.sql,boundary,{...env,WEFT_DELETION_LEDGER_PATH:stale})).rejects.toThrow("Ledger is stale");
    const start=()=>startCloud({port:0,testLocal:true,db:copy.url});
    const current={path:ledger,identity:deployment,generation};
    await expect(withStartupLedger(current,start)).rejects.toThrow("sealed");
    await finishRecovery(copy.sql,boundary,env);
    await expect(finishRecovery(copy.sql,boundary,env)).rejects.toThrow("boundary");
    await expect(withStartupLedger(null,start)).rejects.toThrow("external deletion ledger");
    await expect(withStartupLedger({...current,path:stale},start)).rejects.toThrow("Ledger is stale");
    const relay=await withStartupLedger(current,start);
    try {
      const list=(token:string)=>fetch("http://127.0.0.1:"+relay.port+feed+"/inventory",{headers:{"x-device-token":token}});
      expect((await list(targetToken)).status).toBe(401);
      expect((await list(peerToken)).status).toBe(401);
      expect((await list(await relay.store.mintDeviceToken(peer,"new tablet"))).status).toBe(200);
      expect(await relay.store.isAccountFenced(target)).toBe(true);
      expect((await access(copy.sql,target)).existing).toBe(false);
      expect((await access(copy.sql,peer)).envelope).toBe(envelope);
      expect((await copy.sql`SELECT user_id,writer FROM pack_runs`)[0]).toEqual({user_id:peer,writer:retained.writer});
      await expect(seed(relay.store,target)).rejects.toMatchObject({status:410});
      await expect(markBoundary(copy.sql)).rejects.toThrow("Stop the relay");
    } finally { await relay.stop(); }
    expect((await db.sql`SELECT 1 FROM credentials`).length).toBe(2);
  } finally { await store.close(); rmSync(ext,{recursive:true,force:true}); }
});

test("startup replays an external deletion before returning a listener", async () => {
  await using db=await testDatabase();
  const root=mkdtempSync(join(tmpdir(),"weft-external-"));
  const path=join(root,"mirror.db"),identity="trial";
  const store=await CloudStore.open(db.url);
  try {
    provisionLedger(path,identity);
    await db.sql`INSERT INTO config VALUES (${RESTORE_LEDGER_KEY},${identity})`;
    const device=await store.mintDeviceToken("erase","tablet");
    await seed(store,"erase");
    const peer=await seed(store,"peer");
    const generation=recordDeletion(path,identity,"erase");
    expect((await store.lookup("device",device))?.userId).toBe("erase");
    const relay=await withStartupLedger({path,identity,generation},()=>startCloud({port:0,testLocal:true,db:db.url}));
    try {
      expect(await relay.store.isAccountFenced("erase")).toBe(true);
      expect(await relay.store.lookup("device",device)).toBeNull();
      expect((await db.sql`SELECT user_id,writer FROM pack_runs`)[0]).toEqual({user_id:"peer",writer:peer.writer});
    } finally { await relay.stop(); }
  } finally { await store.close(); rmSync(root,{recursive:true,force:true}); }
});

test("a standalone deletion ledger can be enrolled offline and never replaces a serving deployment", async () => {
  await using db=await testDatabase();
  const dir=mkdtempSync(join(tmpdir(),"weft-ledger-cli-"));
  const ledger=join(dir,"deletions.sqlite"), deployment="isolated";
  provisionLedger(ledger,deployment);
  const env = {
    PATH:process.env.PATH, WEFT_DATABASE_URL:db.url, WEFT_DELETION_LEDGER_PATH:ledger,
    WEFT_DELETION_DEPLOYMENT:deployment,WEFT_DELETION_MIN_GENERATION:"0",
  };
  const enroll = () => Bun.spawn([process.execPath,"--no-env-file",join(import.meta.dir,"../src/restore-backup.ts"),
    "--offline","--enroll-ledger"],{env,stderr:"pipe",stdout:"pipe"});
  try {
    const initial = await startCloud({db:db.url,port:0,testLocal:true});
    try {
      const blocked = enroll();
      expect(await blocked.exited).toBe(1);
      expect(await new Response(blocked.stderr).text()).toContain("Stop the relay");
    } finally { await initial.stop(); }
    const enrolled = enroll();
    expect(await enrolled.exited).toBe(0);
    expect(await new Response(enrolled.stdout).text()).toContain("Ledger enrolled");
    await expect(startCloud({db:db.url,port:0,testLocal:true})).rejects.toThrow("external deletion ledger");
    await withStartupLedger({path:ledger,identity:deployment,generation:0},async()=>{
      const relay = await startCloud({db:db.url,port:0,testLocal:true});
      await relay.stop();
    });
  } finally { rmSync(dir,{recursive:true,force:true}); }
}, 90_000);

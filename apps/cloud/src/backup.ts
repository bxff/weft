// Physical PostgreSQL 18 backups. The scheduler transfers one full base,
// then changed blocks. No action here deletes any published ancestor or WAL.
import type { SQL } from "bun";
import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { BACKUP_SERIES, config, verifySchema } from "./account-purge";
import { archiveFile, attestBackup, verifiedBackup, verifyReplayedContents } from "./backup-proof";
import { PgAdmin, type Target } from "./pg-admin";
import { checkPostgres, postgres } from "./postgres";
import { markBoundary } from "./recovery";

type Action = "scheduled" | "seed" | "incremental" | "combine" | "verify" | "repair";
type Chain = { series: string; images: string[]; system: string; database: string };
export type Seal = { chain: Chain; boundary: string; target: Target };
const identifier = (v:unknown): v is string => typeof v==="string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v);
const image = (id:string) => "backup-"+id+".wft";
const current = (series:string) => "current-"+series+".wft";

function chain(value:unknown):Chain {
  const c=value as Chain;
  if (!c || !identifier(c.series) || !Array.isArray(c.images) || !c.images.length ||
      c.images.length>1024 || !c.images.every(identifier) || new Set(c.images).size!==c.images.length ||
      typeof c.database!=="string" || !/^[0-9]{1,24}$/.test(c.system)) throw Error("Invalid backup chain");
  return c;
}

export function readSeal(pg:PgAdmin,id:string) {
  if (!identifier(id)) throw Error("Use the last complete, independently retained recovery receipt");
  const seal=pg.archive.json("seal-"+id+".wft") as Seal;
  if (!seal || !identifier(seal.boundary) || !seal.target?.point?.startsWith("weft-"+seal.boundary+"-")) {
    throw Error("Invalid recovery receipt");
  }
  chain(seal.chain);
  return seal;
}

async function cluster(sql:SQL) {
  await checkPostgres(sql);
  await verifySchema(sql);
  const series=await config(sql,BACKUP_SERIES);
  if (!identifier(series)) throw Error("Missing deployment identity");
  const [row]=await sql`SELECT system_identifier::text AS system,current_database() AS database,
    current_setting('archive_mode') AS archive,current_setting('summarize_wal') AS summaries,
    current_setting('archive_command') AS command,current_setting('data_directory') AS directory,
    pg_is_in_recovery() AS standby,
    EXISTS(SELECT 1 FROM pg_tablespace WHERE pg_tablespace_location(oid)<>'') AS external
    FROM pg_control_system()`;
  return { series, system:String(row.system), database:String(row.database), settings:row };
}

export async function checkIdentity(sql:SQL,expected:Chain) {
  const actual=await cluster(sql);
  if (actual.series!==expected.series || actual.system!==expected.system || actual.database!==expected.database) {
    throw Error("Backup belongs to another deployment");
  }
}

async function expand(pg:PgAdmin,dir:string,id:string) {
  const data=join(dir,id);
  const tar=join(dir,id+".tar.gz");
  mkdirSync(data,{mode:0o700});
  // Verify every chunk before extraction. A corrupt archive never reaches tar.
  pg.archive.extract(image(id),tar);
  await pg.run("tar",["-xzf",tar,"-C",data]);
  unlinkSync(tar);
  return data;
}

async function publish(pg:PgAdmin,temp:string,dir:string) {
  const id=crypto.randomUUID();
  const tar=join(temp,"image.tar.gz");
  await pg.run("tar",["-czf",tar,"-C",dir,"."]);
  pg.archive.save(image(id),tar);
  unlinkSync(tar);
  return id;
}

async function reconstruct(pg:PgAdmin,temp:string,dirs:string[]) {
  const combined=await pg.combine(dirs,join(temp,"combined"));
  await pg.verify(combined);
  return combined;
}

export async function materialize(pg:PgAdmin,temp:string,input:Chain) {
  const dirs=[];
  for (const id of input.images) dirs.push(await expand(pg,temp,id));
  return reconstruct(pg,temp,dirs);
}

/** One independent process at a time, with a backend lock released on crash. */
async function exclusive<T>(pg:PgAdmin,work:(sql:SQL,state:Chain,lock:SQL)=>Promise<T>) {
  const sql=postgres(pg.address,3);
  try {
    const lock=await sql.reserve();
    try {
      if (!(await lock`SELECT pg_try_advisory_lock(1877,4) ok`)[0].ok) throw Error("Another backup is running");
      const {series,system,database,settings}=await cluster(sql);
      if (settings.external || settings.standby || settings.archive!=="on" || settings.summaries!=="on" ||
          !settings.command.includes("archive.ts") || !settings.command.includes("push")) {
        throw Error("Require a primary with local storage, continuous Weft WAL archival and WAL summaries");
      }
      pg.archive.requireSeparate(settings.directory);
      const name=current(series);
      const state=existsSync(pg.archive.path(name)) ? chain(pg.archive.json(name)) : {series,system,database,images:[]};
      if (state.series!==series || state.system!==system || state.database!==database) throw Error("Backup deployment changed");
      return await work(sql,state,lock);
    } finally { await lock.release(); }
  } finally { await sql.close({timeout:5}); }
}

export async function runBackup(pg:PgAdmin,action:Action) {
  return exclusive(pg,async (sql,previous)=>{
    const sealed=await config(sql,"recovery_boundary");
    const repair=action==="repair";
    if (sealed && !repair) throw Error("Sealed deployment");
    if (repair) {
      if (!(await sql`SELECT pg_try_advisory_xact_lock(1877,3) ok`)[0].ok) {
        throw Error("Stop the relay before replacing the backup base");
      }
      // A missing ancestor or an old WAL gap cannot be fixed incrementally.
      // Keep every old image. Publish a new pointer only after checking the
      // replacement seed. The original remains sealed if it was sealed.
      previous={...previous,images:[]};
      action="seed";
    }
    const scheduled=action==="scheduled";
    if (scheduled) {
      if (!previous.images.length && await config(sql,"verified_backup")) throw Error("Missing verified archive chain");
      action=previous.images.length ? "incremental" : "seed";
    }
    if (action==="seed" && previous.images.length) throw Error("A base already exists. Request an incremental backup.");
    if (action!=="seed" && !previous.images.length) throw Error("Create the independent encrypted seed first");
    if (action==="incremental" && previous.images.length>=1024) throw Error("Combine verified backups before extending this chain");
    const temp=mkdtempSync(join(pg.archive.scratch,"weft-backup-"));
    try {
      const dirs:string[]=[];
      for(const id of previous.images) dirs.push(await expand(pg,temp,id));
      let images=[...previous.images];
      if (action==="incremental" || action==="seed") {
        const data=join(temp,"capture");
        await pg.capture(data,dirs.at(-1));
        const id=await publish(pg,temp,data);
        images.push(id);
        dirs.push(await expand(pg,temp,id));
      }
      let verified=await reconstruct(pg,temp,dirs);
      if (action==="combine" || (scheduled && images.length>28)) {
        if (images.length<2) throw Error("No incremental backups to combine");
        const id=await publish(pg,temp,verified);
        images=[id];
        verified=await expand(pg,temp,id);
        await pg.verify(verified);
      }
      const state={...previous,images};
      const files=images.map(id=>archiveFile(pg.archive.dir,image(id)));
      // Boot only the restored bytes. Never grant offload from a creation
      // receipt, pg_basebackup's exit status or an untested file.
      await pg.isolated(verified,async restored=>{
        await checkIdentity(restored,state);
        if (sealed) {
          if (await config(restored,"recovery_boundary")!==sealed) throw Error("The seal was not captured");
          await verifyReplayedContents(restored);
        } else {
          await attestBackup(sql,restored,files);
        }
      });
      if (action!=="verify") pg.archive.save(current(state.series),Buffer.from(JSON.stringify(state)),true);
      return { action:repair ? "repair" : action, series:state.series, backup:images.at(-1), images:images.length, stored:files.at(-1)!.bytes, verified:true };
    } finally { rmSync(temp,{recursive:true,force:true}); }
  });
}

/** Flush a named WAL position and read it back from the independent archive. */
async function archiveTarget(pg:PgAdmin,sql:SQL,point:string):Promise<Target> {
  const [row]=await sql`SELECT pg_create_restore_point(${point})::text AS lsn`;
  const [wal]=await sql`SELECT pg_walfile_name(${row.lsn}::pg_lsn) AS file,
    (SELECT timeline_id FROM pg_control_checkpoint()) AS timeline`;
  await sql`SELECT pg_switch_wal()`;
  const end=Date.now()+120_000;
  const name="wal-"+wal.file+".wft";
  while (!existsSync(pg.archive.path(name))) {
    if (Date.now()>=end) throw Error("The final WAL segment has not reached the independent archive");
    await Bun.sleep(250);
  }
  pg.archive.digest(name);
  return {point,lsn:row.lsn,timeline:Number(wal.timeline)};
}

/** A verified seed alone cannot prove that all intervening WAL still exists.
 * Replay the actual chain on a private socket before relying on that path. */
async function rehearse(pg:PgAdmin,state:Chain,target:Target,boundary:string|null) {
  const temp=mkdtempSync(join(pg.archive.scratch,"weft-rehearsal-"));
  try {
    const data=await materialize(pg,temp,state);
    await pg.isolated(data,async restored=>{
      await checkIdentity(restored,state);
      if ((await config(restored,"recovery_boundary") ?? null)!==boundary) throw Error("Inconsistent recovery boundary");
      await verifyReplayedContents(restored);
    },target);
  } finally { rmSync(temp,{recursive:true,force:true}); }
}

/** Verify a committed prefix while writers continue. Only the offline seal
 * can certify a final boundary and authorize replacement of the primary. */
export async function verifyWal(pg:PgAdmin) {
  return exclusive(pg,async (_sql,state,lock)=>{
    if (!(await lock`SELECT pg_try_advisory_lock_shared(1877,3) ok`)[0].ok) throw Error("Recovery is in progress");
    try {
      if (await config(lock,"recovery_boundary")) throw Error("Sealed deployment");
      if (!state.images.length || !await verifiedBackup(lock,pg.archive.dir,state.images.map(image))) {
        throw Error("Missing verified backup for the current chain. Run seed or verify first.");
      }
      const target=await archiveTarget(pg,lock,"weft-"+crypto.randomUUID());
      await rehearse(pg,state,target,null);
      return { action:"verify-wal", verified:true, timeline:target.timeline, lsn:target.lsn };
    } finally { await lock`SELECT pg_advisory_unlock_shared(1877,3)`; }
  });
}

/** Hold the same exclusive writer gate through rehearsal and sealing. Failures
 * before markBoundary leave the primary writable. After it, only a validated
 * receipt may be published, and an offline replacement seed remains possible. */
export async function sealForRecovery(pg:PgAdmin) {
  return exclusive(pg,async (_sql,state,lock)=>{
    if (!(await lock`SELECT pg_try_advisory_lock(1877,3) ok`)[0].ok) throw Error("Stop the relay before sealing recovery");
    if (!state.images.length) throw Error("No verified backup to recover. Run repair --offline.");
    let boundary=await config(lock,"recovery_boundary");
    if (!boundary) {
      if (!await verifiedBackup(lock,pg.archive.dir)) throw Error("Missing verified backup. Run verify or repair --offline.");
      const probe=await archiveTarget(pg,lock,"weft-"+crypto.randomUUID());
      await rehearse(pg,state,probe,null);
      boundary=await markBoundary(lock);
    }
    if (!identifier(boundary)) throw Error("Invalid boundary");
    const id=crypto.randomUUID();
    const target=await archiveTarget(pg,lock,"weft-"+boundary+"-"+id.slice(0,8));
    await rehearse(pg,state,target,boundary);
    const seal:Seal={chain:state,boundary,target};
    pg.archive.save("seal-"+id+".wft",Buffer.from(JSON.stringify(seal)));
    return id;
  });
}

if (import.meta.main) {
  try {
    const [action,flag]=process.argv.slice(2);
    const pg=new PgAdmin();
    if (action==="seal" && flag==="--offline") console.log(await sealForRecovery(pg));
    else if (action==="verify-wal" && flag===undefined) console.log(JSON.stringify(await verifyWal(pg)));
    else if (action==="repair" && flag==="--offline") console.log(JSON.stringify(await runBackup(pg,"repair")));
    else if (action==="scheduled" || action==="seed" || action==="incremental" || action==="combine" || action==="verify") {
      console.log(JSON.stringify(await runBackup(pg,action)));
    } else throw Error("Use scheduled, seed, incremental, combine, verify, verify-wal, repair --offline, or seal --offline");
  } catch (error) {
    console.error(error instanceof Error && error.constructor===Error ? error.message : "Backup failed. Check the deployment and independent volume.");
    process.exitCode=1;
  }
}

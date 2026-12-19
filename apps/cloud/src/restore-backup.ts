/** Offline only. Restore into a new private data directory, never the source. */
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmdirSync, rmSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { outside, syncPath } from "./archive";
import { verifyReplayedContents } from "./backup-proof";
import { checkIdentity, materialize, readSeal } from "./backup";
import { deletionWitnessConfig } from "./deletion-witness";
import { enrollDeletionLedger } from "./offline-restore-ledger";
import { PgAdmin } from "./pg-admin";
import { finishRecovery } from "./recovery";
import { CloudStore } from "./store";

export async function restoreBackup(pg:PgAdmin, receipt:string, destination:string) {
  if (!isAbsolute(destination) || lstatSync(destination,{throwIfNoEntry:false})) throw Error("Require a fresh destination");
  const parent=realpathSync(dirname(destination));
  const dir=join(parent,basename(destination));
  const env=pg.env;
  const live=env.WEFT_PG_DATA || env.PGDATA;
  if (!outside(dir,pg.archive.dir) || !outside(pg.archive.dir,dir) ||
      live && existsSync(live) && !outside(dir,realpathSync(live))) {
    throw Error("Restore outside the primary and backup directories");
  }
  const seal=readSeal(pg,receipt);
  const scratch=mkdtempSync(join(parent,".weft-replay-"));
  try {
    const data=await materialize(pg,scratch,seal.chain);
    await pg.isolated(data,async sql=>{
      await checkIdentity(sql,seal.chain);
      const witness=deletionWitnessConfig(env);
      const snapshot=witness ? {binding:witness.binding,rows:await witness.list()} : undefined;
      await finishRecovery(sql,seal.boundary,{...env,WEFT_PG_DATA:dir},snapshot);
      await verifyReplayedContents(sql);
    },seal.target);
    // A concurrent publisher cannot replace a different target. Only expose
    // PGDATA when promotion, replay, authority checks and shutdown all passed.
    const target=join(dir,"data");
    mkdirSync(dir,{mode:0o700});
    try {
      renameSync(data,target);
      syncPath(target);
      syncPath(dir);
      syncPath(parent);
      return target;
    } catch (error) {
      if (existsSync(target)) renameSync(target,data);
      rmdirSync(dir);
      throw error;
    }
  } finally { rmSync(scratch,{recursive:true,force:true}); }
}

if (import.meta.main) {
  try {
    const {values}=parseArgs({options:{
      offline:{type:"boolean"}, receipt:{type:"string"}, destination:{type:"string"}, "enroll-witness":{type:"boolean"},
      "enroll-ledger":{type:"boolean"},
    }});
    const witnessed=!!values["enroll-witness"], local=!!values["enroll-ledger"];
    if (values.offline && witnessed!==local && !values.destination && !values.receipt) {
      const witness=deletionWitnessConfig(process.env);
      const url=process.env.WEFT_DATABASE_URL;
      if (!url || !!witness!==witnessed) throw Error("Set WEFT_DATABASE_URL and the matching ledger or witness configuration");
      const store=await CloudStore.open(url);
      try {
        await enrollDeletionLedger(store.sql,process.env,witness ? {binding:witness.binding,rows:await witness.list()} : undefined);
        console.log(witness ? "Witness enrolled" : "Ledger enrolled");
      } finally { await store.close(); }
    } else if (values.offline && !witnessed && !local && values.receipt && values.destination) {
      console.log(await restoreBackup(new PgAdmin(),values.receipt,resolve(values.destination)));
    } else throw Error("Use --offline --receipt ID --destination NEW_DIR or --offline with --enroll-ledger or --enroll-witness");
  } catch (error) {
    console.error(error instanceof Error && error.constructor===Error ? error.message : "Offline recovery failed. No relay was started.");
    process.exitCode=1;
  }
}

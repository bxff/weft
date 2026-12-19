import { Database } from "bun:sqlite";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKUP_SERIES } from "../src/account-purge";
import { LegacySnapshot } from "../src/legacy-snapshot";
import { encryptedVerifier } from "../src/store";
import { directory, libraryId } from "./relay-fixture";

export const primaryOwner = "user_synthetic_owner", secondOwner = "user_synthetic_second";
export const hash = (value: string|Uint8Array) => Bun.SHA256.hash(value,"hex");
export const envelope = JSON.stringify(["A".repeat(160),{ recovery:"x".repeat(80) }]);
export const replica = "65".repeat(16);
export const deviceId = crypto.randomUUID();
export const api = "chs_"+"b".repeat(64), tablet = "che_"+"a".repeat(64);

export function fixture(binary = true) {
  const dir = mkdtempSync(join(tmpdir(),"weft-v2-"));
  const source = join(dir,"stopped primary#1.db"), rollback = join(dir,"rollback.db"), archive = join(dir,"cold");
  mkdirSync(archive);
  const db = new Database(source);
  const kind = binary ? "BLOB" : "TEXT";
  db.exec(`
    CREATE TABLE config (key TEXT PRIMARY KEY,value TEXT);
    CREATE TABLE device_tokens (token TEXT PRIMARY KEY,id,user_id,label,created_at,last_used_at,inventory_revision TEXT AS ('0'));
    CREATE TABLE api_keys (id TEXT PRIMARY KEY,key,user_id,label,created_at,last_used_at);
    CREATE TABLE user_usage (user_id,class,bytes);
    CREATE TABLE user_quotas (user_id TEXT PRIMARY KEY,created_bytes);
    CREATE TABLE account_purge_fences(user_id TEXT PRIMARY KEY,fenced_at);
    CREATE TABLE account_manual_deletions(user_id TEXT PRIMARY KEY,provider_tag,due_at,attempts,completed_at);
    CREATE TABLE encrypted_revisions (user_id TEXT,library ${kind},seq INTEGER,branch ${kind},parent ${kind},id ${kind},bytes BLOB,
      rotation BLOB, PRIMARY KEY(user_id,library,seq),UNIQUE(user_id,library,id));
    CREATE TABLE sync_window (user_id,library,root,anchor,used,opened,returned,state,replica,device,checksum,charge,prefix);
    CREATE TABLE encrypted_covers(user_id,library,tip,id,bytes);
    CREATE TABLE library_access(user_id TEXT PRIMARY KEY,root,tag,envelope);
    CREATE TABLE creem_checkouts(id TEXT PRIMARY KEY,user_id UNIQUE,period,remote_id);
    CREATE TABLE creem_subscriptions(id TEXT PRIMARY KEY,user_id,customer,period,updated,status,paid_until,invoice_id,invoice_period_start);
    CREATE TABLE creem_invoice_reversals(user_id,subscription_id,invoice_id);
    CREATE TABLE pages(id TEXT);
  `);
  const key = (value:string) => binary && value!=="new" ? Buffer.from(value,"hex") : value;
  const packet = (user:string, scope:string, seq:number, parent="new", size=128, branch=scope, rotate=false) => {
    const bytes = Buffer.alloc(size,seq);
    bytes[0]=rotate ? 2 : 1;
    const id=hash(bytes);
    db.run("INSERT INTO encrypted_revisions VALUES (?,?,?,?,?,?,?,?)",
      [user,key(scope),seq,key(branch),key(parent),key(id),bytes,rotate ? bytes.subarray(0,17) : null]);
    return id;
  };
  db.run("INSERT INTO config VALUES (?,?),('jwt_secret',?)",[BACKUP_SERIES,crypto.randomUUID(),"9".repeat(64)]);
  db.run("INSERT INTO device_tokens VALUES (?,?,?,?,?,NULL)",[encryptedVerifier(tablet),deviceId,primaryOwner,"device",Date.now()]);
  db.run("INSERT INTO api_keys VALUES (?,?,?,?,?,NULL)",[crypto.randomUUID(),encryptedVerifier(api),secondOwner,"api",Date.now()]);
  db.run("INSERT INTO user_quotas VALUES (?,?)",[primaryOwner,256<<20]);
  db.run("INSERT INTO library_access VALUES (?,?,?,?)",[primaryOwner,directory,hash(envelope),envelope]);
  db.run("INSERT INTO creem_subscriptions VALUES ('sub',?,'customer','month',2,'active',?,'invoice',1)",
    [primaryOwner,Date.now()+86400000]);
  db.run("INSERT INTO creem_invoice_reversals VALUES (?,'sub','prior')",[primaryOwner]);
  db.run("INSERT INTO creem_checkouts VALUES ('pending',?,'annual',NULL)",[secondOwner]);
  const root=packet(primaryOwner,directory,1);
  packet(secondOwner,directory,1,"new",520);
  const anchor=packet(primaryOwner,libraryId,1);
  const cover=Buffer.alloc(300,1);
  db.run("INSERT INTO encrypted_covers VALUES (?,?,?,?,?)",[primaryOwner,key(libraryId),anchor,hash(cover),cover]);

  const backup = () => {
    const dest=join(archive,"weft.db");
    db.run("VACUUM INTO ?",[dest]);
    using snapshot=LegacySnapshot.open(dest);
    writeFileSync(join(archive,"encrypted.sha256"),snapshot.digest().checksum);
    return snapshot.digest([primaryOwner,Buffer.from(libraryId,"hex")]);
  };
  const stop = () => { db.close(); copyFileSync(source,rollback); };
  const options = { source, rollback, owners:2, env:{} };
  return { dir, source, rollback, archive, root, anchor, db, packet, key, options, stop, backup,
    [Symbol.dispose]() { db.close(); rmSync(dir,{recursive:true,force:true}); } };
}

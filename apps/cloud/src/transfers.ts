// Temporary bridge for hosted owners who never claimed their first vault.
// Only a digest enters PostgreSQL. Keep the original private directory and
// its independent, durable spent receipts across rollback and restore.
import type { SQL } from "bun";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync, unlinkSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { outside, syncPath } from "./archive";

const invalid = () => Error("Check the pending hosted transfers and their private directory");
const sha = (input: string | Uint8Array) => Bun.SHA256.hash(input,"hex");
const spent = /^([a-f0-9]{32})\.([a-f0-9]{64})\.used$/;
const tag = (issuer:string,root:string,user:string) => sha(JSON.stringify([issuer,root,user]));
const privateMode = (stat:ReturnType<typeof fstatSync>, mode:number) =>
  (Number(stat.mode)&0o7777)===mode && stat.uid===process.getuid?.();
const changed = () => Response.json({error:"Library transfer changed"},{status:409});

export async function transfers(tx:SQL, env:NodeJS.ProcessEnv, importing=false, web?:string) {
  const { WEFT_PENDING_TRANSFER_DIR:dir, WEFT_ACCOUNT_PROVIDER_ISSUER:issuer,
    WEFT_ACCOUNT_AUTHORIZED_ORIGIN:origin }=env;
  const waiting = new Map<string,string>();
  for (const row of await tx`SELECT user_id,transfer_digest FROM accounts WHERE transfer_digest IS NOT NULL`) {
    waiting.set(row.user_id,row.transfer_digest);
  }
  if (!dir) {
    if (waiting.size) throw invalid();
    return;
  }
  if (!issuer || !origin || !isAbsolute(dir) || !lstatSync(dir).isDirectory() ||
      !privateMode(lstatSync(dir),0o700) || env.WEFT_LEGACY_IMPORT==="0" ||
      (!importing && !env.CLERK_SECRET_KEY)) throw invalid();
  const base=realpathSync(dir);
  for (const path of [web,env.WEFT_PG_DATA,env.PGDATA,env.WEFT_BACKUP_DIR,env.WEFT_BACKUP_SCRATCH]) {
    if (!path) continue;
    const other=lstatSync(path,{throwIfNoEntry:false}) ? realpathSync(path) : resolve(path);
    if (!outside(base,other) || !outside(other,base)) throw invalid();
  }
  const path = (user:string) => join(base,user+".json");
  const receipt = (root:string,user:string) => join(base,root+"."+tag(issuer,root,user)+".used");
  function read(user:string) {
    // Callers obtain user only from the validated file names below.
    const fd=openSync(path(user),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    try {
      const stat=fstatSync(fd);
      if (!stat.isFile() || !privateMode(stat,0o600) || stat.nlink!==1 || stat.size>4096) throw invalid();
      const bytes=readFileSync(fd);
      let input;
      try { input=JSON.parse(bytes.toString("utf8")); } catch { throw invalid(); }
      const {version,relay,library,revision,key}=input?.file ?? {};
      if (input?.user!==user || input.issuer!==issuer || version!==2 || relay!==(env.WEFT_LIBRARY_UPGRADE_RELAY ?? origin) ||
        typeof library!=="string" || !/^[a-f0-9]{32}$/.test(library) ||
        typeof revision!=="string" || !/^[a-f0-9]{64}$/.test(revision) ||
        typeof key!=="string" || !/^[a-f0-9]{64}$/.test(key)) throw invalid();
      return {file:{version,relay,library,revision,key},digest:sha(bytes)};
    } finally { closeSync(fd); }
  }
  const active=new Map<string,{digest:string;ticket?:string}>();
  const remove=(user:string) => {
    unlinkSync(path(user));
    syncPath(base);
    active.delete(user);
  };
  for (const name of readdirSync(base)) {
    if (spent.test(name)) continue;
    const user=/^(user_[A-Za-z0-9_-]+)\.json$/.exec(name)?.[1];
    if (!user) throw invalid();
    if ((await tx`SELECT 1 FROM account_purge_fences WHERE user_id=${user}`).length) {
      if (!importing) remove(user);
      continue;
    }
    const {file,digest}=read(user);
    if (!importing && waiting.get(user)!==digest || lstatSync(receipt(file.library,user),{throwIfNoEntry:false})) throw invalid();
    if (importing) {
      const registered=await tx`UPDATE accounts SET transfer_digest=${digest}
        WHERE user_id=${user} AND generation=0 AND transfer_digest IS NULL
        AND NOT EXISTS(SELECT 1 FROM library_access WHERE user_id=${user})
        AND NOT EXISTS(SELECT 1 FROM credentials WHERE user_id=${user})
        AND NOT EXISTS(SELECT 1 FROM legacy_activity WHERE user_id=${user})
        AND NOT EXISTS(SELECT 1 FROM legacy_ciphertext WHERE user_id=${user} AND get_byte(bytes,0)=2)
        AND EXISTS(SELECT 1 FROM legacy_ciphertext WHERE user_id=${user} AND library=${file.library}
          AND branch=library AND seq=1 AND id=${file.revision})
        AND NOT EXISTS(SELECT 1 FROM legacy_ciphertext WHERE user_id=${user} AND library=${file.library} AND seq>1)
        RETURNING user_id`;
      if (!registered.length) throw invalid();
    }
    active.set(user,{digest});
  }
  if (!importing && waiting.size!==active.size) throw invalid();

  function checked(user:string) {
    const entry=active.get(user);
    if (!entry) throw changed();
    const {file,digest}=read(user);
    if (entry.digest!==digest || lstatSync(receipt(file.library,user),{throwIfNoEntry:false})) throw changed();
    return {file,entry};
  }
  return {
    size:active.size,
    pending:(user:string)=>active.has(user),
    issued:(user:string)=>!!active.get(user)?.ticket,
    purge(user:string) { if (active.has(user)) remove(user); },
    issue(user:string) {
      const {file,entry}=checked(user);
      return {file,ticket:entry.ticket ??= crypto.randomUUID()};
    },
    async claim(sql:SQL,user:string,input:unknown) {
      const {root,ticket,rotate,before,expected}=(input ?? {}) as Record<string,unknown>;
      const {file,entry}=checked(user);
      if (!entry.ticket || ticket!==entry.ticket || rotate!==true || root!==file.library || before!==null ||
          !Array.isArray(expected)) throw changed();
      // Do not retire the transfer if the browser skipped any original notebook.
      const included=new Set(expected.map(item=>item?.stream));
      const all=await sql<{library:string;uploaded:boolean}[]>`
        SELECT l.library, EXISTS(SELECT 1 FROM pack_streams s
          WHERE s.user_id=${user} AND s.stream=l.library AND NOT s.shared AND s.revision>0
          AND EXISTS(SELECT 1 FROM pack_runs r WHERE r.user_id=s.user_id AND r.stream=s.stream AND r.generation=0)
        ) AS uploaded FROM (SELECT DISTINCT library FROM legacy_ciphertext WHERE user_id=${user}) l`;
      if (!all.length || all.some(row=>!row.uploaded || !included.has(row.library)) || !(await sql`UPDATE accounts SET transfer_digest=NULL
        WHERE user_id=${user} AND generation=0 AND transfer_digest=${entry.digest} RETURNING user_id`).length) throw changed();
      return () => {
        // Burn just before commit. A crash here leaves the transfer blocked
        // until an operator reconciles the receipt with the verified primary.
        const fd=openSync(receipt(root,user),"wx",0o600);
        try { fsyncSync(fd); } finally { closeSync(fd); }
        syncPath(base);
      };
    },
  };
}

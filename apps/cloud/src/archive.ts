// Only the backup worker, WAL archiver and isolated restorer need this key.
// Authenticated, bounded chunks let full images exceed a single GCM message.
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import {
  closeSync, constants, existsSync, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync,
  readSync, realpathSync, renameSync, unlinkSync, writeSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";

const CHUNK = 8 << 20;
const MAGIC = Buffer.from("WEFTPG01");
const WAL_MAGIC = Buffer.from("WEFTWAL1");
const READ = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const WAL = /^(?:[A-F0-9]{24}(?:\.[A-F0-9]{8}\.backup|\.partial)?|[A-F0-9]{8}\.history)$/;
const invalid = () => Error("Invalid or unauthenticated archive");

function exact(fd:number,n:number) {
  const bytes=Buffer.allocUnsafe(n);
  for(let offset=0;offset<n;) {
    const got=readSync(fd,bytes,offset,n-offset,null);
    if (!got) throw invalid();
    offset+=got;
  }
  return bytes;
}

function write(fd:number,bytes:Buffer) {
  for(let off=0;off<bytes.length;) {
    const n=writeSync(fd,bytes,off,bytes.length-off);
    if (!n) throw Error("Archive write failed");
    off+=n;
  }
}

export function syncPath(path:string) {
  const fd=openSync(path,READ);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** Publish only after the complete new file reaches stable storage. */
function publish(path:string,consumer:(fd:number)=>void,replace=false) {
  const dir=dirname(path);
  const tmp=join(dir,".writing-"+crypto.randomUUID());
  const fd=openSync(tmp,"wx",0o600);
  try {
    try { consumer(fd); fsyncSync(fd); } finally { closeSync(fd); }
    if (replace) renameSync(tmp,path);
    else linkSync(tmp,path);
    syncPath(dir);
  } finally {
    if (existsSync(tmp)) unlinkSync(tmp);
  }
}

export function outside(path:string,dir:string) {
  const rel=relative(dir,path);
  return rel===".." || rel.startsWith("../") || isAbsolute(rel);
}

export class Archive {
  readonly dir:string;
  readonly scratch:string;
  private readonly key:Buffer;
  private readonly keyPath:string;
  constructor(env:NodeJS.ProcessEnv=process.env) {
    const dir=env.WEFT_BACKUP_DIR, secret=env.WEFT_BACKUP_KEY_FILE;
    if (!dir || !secret || !isAbsolute(dir) || !isAbsolute(secret) ||
        !lstatSync(dir).isDirectory() || !lstatSync(secret).isFile()) {
      throw Error("Configure absolute WEFT_BACKUP_DIR and WEFT_BACKUP_KEY_FILE paths");
    }
    this.dir=realpathSync(dir);
    const key=this.keyPath=realpathSync(secret);
    const stat=lstatSync(key);
    if (stat.size!==32 || stat.nlink!==1 || (stat.mode & 0o077)!==0 ||
        (lstatSync(this.dir).mode & 0o067)!==0 || !outside(key,this.dir)) {
      throw Error("Require private storage and a separate 32-byte recovery key");
    }
    const scratch=env.WEFT_BACKUP_SCRATCH || "/tmp";
    if (!isAbsolute(scratch)) throw Error("Use an absolute backup scratch directory");
    this.scratch=realpathSync(scratch);
    if (!lstatSync(this.scratch).isDirectory() || !outside(this.scratch,this.dir)) {
      throw Error("Keep backup scratch space separate from the archive");
    }
    const pg=env.WEFT_PG_DATA || env.PGDATA;
    if (pg && existsSync(pg)) this.requireSeparate(realpathSync(pg));
    this.key=readFileSync(key);
  }

  requireSeparate(directory:string) {
    const pg=existsSync(directory) ? realpathSync(directory) : directory;
    if (!outside(this.scratch,pg) || !outside(this.keyPath,pg) || !outside(this.dir,pg) || !outside(pg,this.dir)) {
      throw Error("Keep the recovery key, scratch space, PostgreSQL and archives separate");
    }
  }

  path(name:string) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,190}$/.test(name)) throw invalid();
    return join(this.dir,name);
  }

  private open(name:string,consume:(piece:Buffer)=>void) {
    const fd=openSync(this.path(name),READ);
    try {
      const stat=fstatSync(fd);
      const header=exact(fd,16);
      const length=Number(header.readBigUInt64BE(8));
      const wal=name.startsWith("wal-");
      if (!stat.isFile() || !header.subarray(0,8).equals(wal ? WAL_MAGIC : MAGIC) ||
          !Number.isSafeInteger(length) || length<1 ||
          (!wal && stat.size!==16+length+Math.ceil(length/CHUNK)*28)) throw invalid();
      for(let offset=0;offset<length;offset+=CHUNK) {
        const expected=Math.min(CHUNK,length-offset);
        const sizes=wal ? exact(fd,4) : undefined;
        const size=sizes?.readUInt32BE() ?? expected;
        if (size<1 || size>expected+65536) throw invalid();
        const dec=createDecipheriv("aes-256-gcm",this.key,exact(fd,12));
        dec.setAAD(header);
        dec.setAAD(Buffer.from(name+"/"+offset));
        if (sizes) dec.setAAD(sizes);
        const block=dec.update(exact(fd,size));
        dec.setAuthTag(exact(fd,16));
        const sealed=Buffer.concat([block,dec.final()]);
        const plain=wal ? inflateRawSync(sealed,{maxOutputLength:expected}) : sealed;
        if (plain.length!==expected) throw invalid();
        consume(plain);
      }
      if (readSync(fd,Buffer.alloc(1),0,1,null)) throw invalid();
    } catch { throw invalid(); }
    finally { closeSync(fd); }
  }

  /** Digest verified plaintext, including retries after archive_command lost its acknowledgement. */
  digest(name:string) {
    const hash=createHash("sha256");
    this.open(name,chunk=>{hash.update(chunk);});
    return hash.digest("hex");
  }

  save(name:string,file:string|Buffer,replace=false) {
    const source=typeof file==="string" ? openSync(file,READ) : undefined;
    try {
      const size=typeof file==="string" ? fstatSync(source!).size : file.length;
      if (!Number.isSafeInteger(size) || size<1) throw invalid();
      const path=this.path(name);
      const existing=!replace && existsSync(path);
      const hash=createHash("sha256");
      const encode=(fd?:number)=>{
        const header=Buffer.alloc(16);
        const wal=name.startsWith("wal-");
        (wal ? WAL_MAGIC : MAGIC).copy(header);
        header.writeBigUInt64BE(BigInt(size),8);
        if (fd!==undefined) write(fd,header);
        for(let offset=0;offset<size;offset+=CHUNK) {
          const data=typeof file==="string" ? exact(source!,Math.min(CHUNK,size-offset)) : file.subarray(offset,offset+CHUNK);
          hash.update(data);
          if (fd===undefined) continue;
          const nonce=randomBytes(12);
          const enc=createCipheriv("aes-256-gcm",this.key,nonce);
          enc.setAAD(header);
          enc.setAAD(Buffer.from(name+"/"+offset));
          // archive_timeout can switch a mostly empty segment every minute.
          // Compress only WAL and keep memory bounded even on a 1 GiB segment.
          const input=wal ? deflateRawSync(data,{level:4}) : data;
          if (wal) {
            const sizes=Buffer.alloc(4);
            sizes.writeUInt32BE(input.length);
            enc.setAAD(sizes);
            write(fd,sizes);
          }
          write(fd,nonce);
          write(fd,enc.update(input));
          write(fd,enc.final());
          write(fd,enc.getAuthTag());
        }
      };
      if (existing) encode(); else publish(path,encode,replace);
      const digest=hash.digest("hex");
      if (existing && digest!==this.digest(name)) throw Error("Different data already archived at this name");
      return digest;
    } finally { if (source!==undefined) closeSync(source); }
  }

  extract(name:string,file:string) {
    publish(file,fd=>this.open(name,chunk=>write(fd,chunk)));
  }

  json(name:string):unknown {
    if (lstatSync(this.path(name)).size>2<<20) throw invalid();
    const pieces:Buffer[]=[];
    this.open(name,piece=>pieces.push(piece));
    try { return JSON.parse(Buffer.concat(pieces).toString("utf8")); }
    catch { throw invalid(); }
  }

  wal(op:string,file:string,segment:string) {
    if (!WAL.test(segment)) throw invalid();
    const name="wal-"+segment+".wft";
    if (op==="push") this.save(name,file);
    else if (op==="pull") this.extract(name,file);
    else throw invalid();
  }
}

if (import.meta.main) {
  const [op,file,segment]=process.argv.slice(2);
  try {
    if (!op || !file || !segment) throw invalid();
    new Archive().wal(op,file,segment);
  } catch {
    if (op==="push") console.error("WAL archival failed. Check the independent volume, key and existing segment.");
    process.exitCode=1;
  }
}

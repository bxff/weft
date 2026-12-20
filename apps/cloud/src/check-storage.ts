// Compose runs this check in isolation before the relay can create a schema.
// Never open the previous database or write to the mounted volume.
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import { join } from "node:path";
import { postgres } from "./postgres";

function stoppedFile(path: string) {
  // Checkpointed volumes can retain an index and an empty write-ahead log.
  const wal = lstatSync(path+"-wal", { throwIfNoEntry:false });
  const shm = lstatSync(path+"-shm", { throwIfNoEntry:false });
  if (!lstatSync(path).isFile() || wal && (!wal.isFile() || wal.size!==0) || shm && !shm.isFile() ||
      lstatSync(path+"-journal", { throwIfNoEntry:false })) {
    throw Error("Previous storage contains an active journal or an unsafe file");
  }
  const files = lstatSync(path + "-files", { throwIfNoEntry: false });
  if (files && (!files.isDirectory() || readdirSync(path+"-files").length)) {
    throw Error("Previous storage contains unexpected external files");
  }
  return lstatSync(path, {bigint:true});
}

function fileHash(path: string) {
  const before = stoppedFile(path);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const hash = new Bun.CryptoHasher("sha256");
    const buf = Buffer.allocUnsafe(1 << 20);
    let n;
    while ((n=readSync(fd,buf)) > 0) hash.update(buf.subarray(0,n));
    const after = stoppedFile(path);
    const source = fstatSync(fd, {bigint:true});
    if (before.dev !== source.dev || before.ino !== source.ino || before.dev !== after.dev ||
        before.ino !== after.ino || before.size !== after.size || before.ctimeNs !== after.ctimeNs) {
      throw Error("Previous storage changed while hashing");
    }
    return hash.digest("hex");
  } finally { closeSync(fd); }
}

export async function checkStorage(dir: string, address: string) {
  const files = readdirSync(dir);
  if (!files.length) return;
  const refused = () => Error("Previous relay data found. Verify the PostgreSQL deployment and its recovery records before starting.");
  if (!files.includes("weft.db") || files.some(name => !/^weft\.db(?:-wal|-shm|-files)?$/.test(name))) throw refused();
  const sql = postgres(address, 1);
  try {
    if (!(await sql`SELECT to_regclass('public.config') IS NOT NULL AS present`)[0].present) throw refused();
    const [receipt] = await sql`SELECT value FROM config WHERE key='import_receipt'`;
    if (!receipt || JSON.parse(receipt.value)?.source !== fileHash(join(dir, "weft.db"))) throw refused();
  } finally { await sql.close(); }
}

if (import.meta.main) await checkStorage("/previous", process.env.WEFT_DATABASE_URL ?? "");

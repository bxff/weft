// The HTTP service checks the stopped file against the cutover receipt.
// It never opens SQLite or starts the old relay.
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import { isAbsolute } from "node:path";

function stoppedFile(path: string) {
  // SQLite on macOS can leave the SHM index and a zero-length WAL after
  // checkpoint/close. Neither contains committed packets. Never remove them.
  const wal = lstatSync(path+"-wal", { throwIfNoEntry:false });
  const shm = lstatSync(path+"-shm", { throwIfNoEntry:false });
  if (!lstatSync(path).isFile() || wal && (!wal.isFile() || wal.size!==0) || shm && !shm.isFile() ||
      lstatSync(path+"-journal", { throwIfNoEntry:false })) {
    throw Error("Expected a stopped, checkpointed SQLite primary without an active journal");
  }
  const files = lstatSync(path + "-files", { throwIfNoEntry: false });
  if (files && (!files.isDirectory() || readdirSync(path+"-files").length)) {
    throw Error("Unexpected external files. Complete the previous offline migration first.");
  }
  return lstatSync(path, {bigint:true});
}

export function fileHash(path: string) {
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
      throw Error("SQLite source changed while hashing");
    }
    return hash.digest("hex");
  } finally { closeSync(fd); }
}

export function mountedSnapshot(path: string | undefined): string | undefined {
  if (!path) return;
  if (!isAbsolute(path)) throw Error("Set an absolute WEFT_PREVIOUS_SQLITE_PATH");
  if (lstatSync(path, {throwIfNoEntry:false})) return fileHash(path);
  if (["-wal","-shm","-journal","-files"].some(suffix => lstatSync(path+suffix, {throwIfNoEntry:false}))) {
    throw Error("Found SQLite sidecars without the stopped primary. Check the offline import.");
  }
}

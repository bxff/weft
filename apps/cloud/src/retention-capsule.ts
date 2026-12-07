import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { closeSync, fsyncSync, openSync, readSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { requireStorageHeadroom } from "./storage-headroom";

export type Capsule = { id: string; key: string; size: number; digest: string };
export type CapsuleFrame = { kind: number; bytes: Buffer };
export const RETENTION_CAPSULE_STORAGE_KEY = "retention_capsule_storage_id";

const MAX_FRAME = 192 * 1024 * 1024;
export const CAPSULE_HEADER = 1;
export const CAPSULE_ROW = 2;
export const CAPSULE_CHUNK = 3;
export const CAPSULE_BLOB_END = 4;
const CAPSULE_END = 5;

function nonce(index: number): Buffer {
  const value = Buffer.alloc(12);
  value.writeBigUInt64BE(BigInt(index), 4);
  return value;
}

function aad(user: string, doc: string): Buffer {
  return Buffer.from(JSON.stringify(["weft-document-capsule-v1", user, doc]));
}

export function capsulePath(directory: string, id: string): string {
  if (!/^[0-9a-f]{64}$/.test(id)) throw new Error("Invalid cold capsule identifier");
  return join(directory, id);
}

function writeAll(fd: number, bytes: Uint8Array) {
  let offset = 0;
  while (offset < bytes.length) offset += writeSync(fd, bytes, offset, bytes.length - offset);
}

function readAll(fd: number, bytes: Uint8Array, eof = false): boolean {
  let offset = 0;
  while (offset < bytes.length) {
    const count = readSync(fd, bytes, offset, bytes.length - offset, null);
    if (!count && eof && !offset) return false;
    if (!count) throw new Error("Truncated cold capsule");
    offset += count;
  }
  return true;
}

export function writeCapsule(directory: string, user: string, doc: string, frames: Iterable<CapsuleFrame>, reserve = 0): Capsule {
  requireStorageHeadroom(directory, reserve);
  const id = randomBytes(32).toString("hex");
  const key = randomBytes(32);
  const path = capsulePath(directory, id);
  const fd = openSync(path, "wx", 0o600);
  const digest = new Bun.CryptoHasher("sha256");
  let size = 0;
  let index = 0;
  const identity = aad(user, doc);
  try {
    const frame = (kind: number, bytes: Buffer) => {
      if (bytes.length + 1 > MAX_FRAME) throw new Error("Cold capsule record is too large");
      // Four-byte length, one encrypted kind byte, and a sixteen-byte tag.
      requireStorageHeadroom(directory, reserve, bytes.length + 21);
      const cipher = createCipheriv("aes-256-gcm", key, nonce(index++));
      cipher.setAAD(identity);
      const head = Buffer.alloc(4);
      head.writeUInt32BE(bytes.length + 1);
      for (const block of [head, cipher.update(Buffer.from([kind])), cipher.update(bytes), cipher.final(), cipher.getAuthTag()]) {
        writeAll(fd, block);
        digest.update(block);
        size += block.length;
      }
    };
    for (const { kind, bytes } of frames) frame(kind, bytes);
    frame(CAPSULE_END, Buffer.alloc(0));
    fsyncSync(fd);
    const dir = openSync(directory, "r");
    try { fsyncSync(dir); } finally { closeSync(dir); }
    return { id, key: key.toString("hex"), size, digest: digest.digest("hex") };
  } catch (error) {
    rmSync(path, { force: true });
    throw error;
  } finally {
    closeSync(fd);
  }
}

export function* readCapsule(directory: string, user: string, doc: string, capsule: Capsule): Generator<CapsuleFrame> {
  const fd = openSync(capsulePath(directory, capsule.id), "r");
  const key = Buffer.from(capsule.key, "hex");
  const identity = aad(user, doc);
  const hash = new Bun.CryptoHasher("sha256");
  let size = 0;
  let index = 0;
  try {
    for (;;) {
      const header = Buffer.alloc(4);
      readAll(fd, header);
      const length = header.readUInt32BE(0);
      if (length < 1 || length > MAX_FRAME) throw new Error("Invalid cold capsule frame");
      const ciphertext = Buffer.alloc(length);
      const tag = Buffer.alloc(16);
      readAll(fd, ciphertext);
      readAll(fd, tag);
      for (const block of [header, ciphertext, tag]) {
        hash.update(block);
        size += block.length;
      }
      const decipher = createDecipheriv("aes-256-gcm", key, nonce(index++));
      decipher.setAAD(identity);
      decipher.setAuthTag(tag);
      const clear = decipher.update(ciphertext);
      decipher.final();
      const kind = clear[0]!;
      if (kind === CAPSULE_END) {
        if (clear.length !== 1 || readAll(fd, Buffer.alloc(1), true) || size !== capsule.size ||
          hash.digest("hex") !== capsule.digest) throw new Error("Cold capsule integrity mismatch");
        return;
      }
      yield { kind, bytes: clear.subarray(1) };
    }
  } finally {
    closeSync(fd);
  }
}

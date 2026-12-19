// One-time, offline reader only. This is the cfc14857 checksum and chain
// verifier, retained for both the stopped primary and independent cold store.
import { constants, Database } from "bun:sqlite";
import { lstatSync, readFileSync } from "node:fs";
import { fileHash } from "./snapshot-file";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { billingTables, checkAccountTables } from "./legacy-schema";

export function rollbackCopy(path: string, copy: string) {
  const a = lstatSync(path, {bigint:true}), b = lstatSync(copy, {bigint:true});
  if (a.dev === b.dev && a.ino === b.ino || fileHash(path) !== fileHash(copy)) {
    throw Error("Require a matching independent rollback copy of the stopped primary");
  }
  if (lstatSync(join(dirname(path),"encrypted.sha256"), { throwIfNoEntry: false })) {
    throw Error("An old scheduled backup omits access grants. Use the stopped primary.");
  }
}

export function validEnvelope(bytes: Uint8Array) {
  return bytes[0] === 1 ? bytes.length >= 41 : bytes[0] === 2 && bytes.length >= 57;
}

// v1 has no key ID. Each v2 packet authenticates the same 16-byte ID
// until the next rotation. The relay only compares the headers.
const generation = (bytes: Uint8Array) => bytes[0] === 1 ? "01" : hex(bytes.subarray(0, 17));

type Cover = { tip: string; id: string; bytes: Uint8Array };
type Packet = Stored<Identifier> & { user_id: string; seq: number; rotation: Uint8Array | null };
type Cold = { user_id: string; library: Uint8Array; checksum: string; charge: number };
type Identifier = string | Uint8Array;
type Revision<T> = { id: T; branch: T; parent: T };
type Stored<T = string> = Revision<T> & { bytes: Uint8Array; library: T };

export const hex = (id: Identifier) => typeof id === "string" ? id : Buffer.from(id).toString("hex");
const route = (row: Revision<Identifier>) => ({ id: hex(row.id), parent: hex(row.parent), branch: hex(row.branch) });

export class LegacySnapshot {
  private constructor(readonly db: Database, readonly binary: boolean, private path: string, readonly checksum: string) {}

  close() { this.db.close(); }
  [Symbol.dispose]() { this.close(); }

  verify() {
    if (fileHash(this.path) !== this.checksum) throw Error("Source changed during migration");
  }

  static open(path: string) {
    const checksum = fileHash(path);
    const flags = constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI;
    const db = new Database(pathToFileURL(path).href + "?immutable=1", flags);
    try {
      db.exec("PRAGMA trusted_schema=OFF");
      const result = db.query("PRAGMA integrity_check").values();
      if (result.length !== 1 || result[0]?.[0] !== "ok" || db.query("PRAGMA foreign_key_check").get()) {
        throw Error("Source failed SQLite integrity check");
      }
      if (!db.query("SELECT 1 FROM pragma_table_xinfo('device_tokens') WHERE name='inventory_revision' AND hidden=2").get()) {
        throw Error("Expected the encrypted-only SQLite inventory marker");
      }
      checkAccountTables(db);
      const type = db.query<{ type:string },[]>(
        "SELECT type FROM pragma_table_info('encrypted_revisions') WHERE name='library'").get()?.type;
      if (type !== "BLOB" && type !== "TEXT") throw Error("Unknown revision key format");
      return new LegacySnapshot(db, type === "BLOB", path, checksum);
    } catch (error) { db.close(); throw error; }
  }

  verifyArchive() {
    const manifest = join(dirname(this.path), "encrypted.sha256");
    if (!lstatSync(manifest).isFile() || lstatSync(manifest).size !== 64 ||
        this.digest().checksum !== readFileSync(manifest, "utf8")) throw Error("Cold archive checksum mismatch");
  }

  get(key: string) {
    return this.db.query<{ value:string },[string]>("SELECT value FROM config WHERE key=?").get(key)?.value;
  }

  *packets(only?: [string, Identifier]) {
    const cursor = this.db.prepare<Packet,Identifier[]>(
      "SELECT * FROM encrypted_revisions" + (only ? " WHERE user_id=? AND library=?" : "") + " ORDER BY user_id,library,seq");
    try {
      for (const row of cursor.iterate(...only ?? [])) {
        yield { user:row.user_id, seq:row.seq, ...unpack(row) };
      }
    } finally { cursor.finalize(); }
  }

  private key(id: string) {
    return this.binary && id !== "new" ? Buffer.from(id, "hex") : id;
  }

  sequence(user: string, scope: string) {
    return this.db.query<{ n: number }, Identifier[]>(
      "SELECT coalesce(max(seq),0) n FROM encrypted_revisions WHERE user_id=? AND library=?").get(user, this.key(scope))!.n;
  }

  private position(user: string, library: Identifier, id: string) {
    return this.db.query<{ seq: number; branch: Identifier }, Identifier[]>(
      "SELECT seq, branch FROM encrypted_revisions WHERE user_id=? AND library=? AND id=?",
    ).get(user, library, this.key(id));
  }

  digest(only?: [string, Uint8Array], primary = false) {
    const db = this.db;
    let charge = 0;
    const digest = new Bun.CryptoHasher("sha256");
    const tips = new Map<string, string>();
    let active = "01";
    const generations = new Set<string>();
    const key = (value: Identifier) => this.binary ? value instanceof Uint8Array : typeof value === "string";
    let owner: string | undefined, scope: string | undefined, last = 0;
    for (const row of db.query<Packet, Identifier[]>(
      "SELECT * FROM encrypted_revisions" + (only ? " WHERE user_id=? AND library=?" : "") + " ORDER BY user_id, library, seq",
    ).iterate(...only ?? [])) {
      const { user_id: user, seq } = row;
      // SQLite compares TEXT and BLOB differently even for equivalent IDs.
      if (typeof user !== "string" || !key(row.library) || !key(row.branch) || !key(row.id) ||
          (row.parent !== "new" && !key(row.parent)) || !(row.bytes instanceof Uint8Array)) {
        throw new Error("Invalid encrypted revision storage");
      }
      const { library, branch, parent, id, bytes } = unpack(row);
      if (user !== owner || library !== scope) {
        owner = user;
        scope = library;
        last = 0;
        tips.clear();
        active = "01";
        generations.clear();
      }
      const stamp = generation(bytes);
      if (stamp !== active || row.rotation != null) {
        if (!tips.has(library) || branch !== library || stamp === "01" || generations.has(stamp) ||
            !(row.rotation instanceof Uint8Array) || hex(row.rotation) !== stamp) {
          throw new Error("Invalid encrypted key change");
        }
        generations.add(stamp);
        active = stamp;
      }
      const head = tips.get(branch);
      const follows = head ? parent === head : seq === 1 ? parent === "new" :
        (this.position(user, row.library, parent)?.seq ?? Infinity) < seq;
      if (!follows || seq !== last + 1 || !/^[a-f0-9]{32}$/.test(library) || !/^[a-f0-9]{32}$/.test(branch) ||
          (parent !== "new" && !/^[a-f0-9]{64}$/.test(parent)) ||
          !validEnvelope(bytes) || bytes.length > 32 * 1024 * 1024) {
        throw new Error("Invalid encrypted revision history");
      }
      charge += bytes.length + REVISION_OVERHEAD;
      last = seq;
      tips.set(branch, id);
      digest.update(JSON.stringify([user, library, seq, branch, parent, id]));
    }
    if (only && !charge) throw Error("Missing notebook");
    if (!only) {
      if (db.query("SELECT 1 FROM sqlite_schema WHERE name='library_access'").get()) {
        for (const { user, root, tag, envelope } of db.query<{ user: string; root: string; tag: string; envelope: string }, []>(
          "SELECT user_id user,root,tag,envelope FROM library_access ORDER BY user_id").iterate()) {
          if (new Bun.CryptoHasher("sha256").update(envelope).digest("hex") !== tag || !this.sequence(user, root))
            throw new Error("Invalid library access record");
          digest.update(JSON.stringify(["access", user, root, tag]));
        }
      }
      if (db.query("SELECT 1 FROM sqlite_schema WHERE name='encrypted_covers'").get()) {
        for (const row of db.query<Cover & { user_id: string; library: Identifier }, []>(
          "SELECT * FROM encrypted_covers ORDER BY user_id,library").iterate()) {
          if (!intact(row)) throw Error("Encrypted cover failed its integrity check");
          digest.update(JSON.stringify(["cover", row.user_id, hex(row.library), row.tip, row.id]));
        }
      }
      const billing = db.query<{ value: string }, []>("SELECT value FROM config WHERE key='creem_billing_scope'").get();
      if (billing) {
        digest.update(JSON.stringify(["creem", billing.value]));
        for (const table of billingTables) {
          for (const row of db.query(`SELECT * FROM ${table} ORDER BY 1,2,3`).iterate())
            digest.update(JSON.stringify([table, row]));
        }
      }
      if (db.query("SELECT 1 FROM sqlite_schema WHERE name='sync_window'").get()) {
        if (!primary) for (const marker of this.markers()) this.validate(marker);
        for (const row of db.query(`SELECT user_id, hex(library), root, anchor, used, opened, returned, state,
          replica, device, checksum, charge, prefix FROM sync_window ORDER BY user_id,library`).values()) {
          digest.update(JSON.stringify(["window", ...row]));
        }
      }
    }
    return { checksum: digest.digest("hex"), required: this.binary, charge };
  }

  // A restored backup contains all archived scopes. The live database
  // keeps the same receipts and offloads their packets to a verified copy.
  markers(user?: string) {
    // Backups that predate the sync window have no receipts.
    if (!this.db.query("SELECT 1 FROM sqlite_schema WHERE name='sync_window'").get()) return [];
    return this.db.query<Cold, string[]>("SELECT * FROM sync_window WHERE charge IS NOT NULL" +
      (user === undefined ? "" : " AND user_id=?") + " ORDER BY user_id,library")
      .all(...user === undefined ? [] : [user]);
  }

  validate(row: Cold) {
    const { checksum, charge } = this.digest([row.user_id, row.library]);
    if (checksum !== row.checksum || charge !== row.charge) throw Error("Recovery mismatch");
  }

}

export const REVISION_OVERHEAD = 512;

function unpack(row: Stored<Identifier>): Stored {
  const record = { ...route(row), library: hex(row.library), bytes: row.bytes };
  verify(record);
  return record;
}

function intact({ id, bytes }: Pick<Stored, "id" | "bytes">) {
  return bytes instanceof Uint8Array && new Bun.CryptoHasher("sha256").update(bytes).digest("hex") === id;
}

function verify(record: Pick<Stored, "id" | "bytes">) {
  if (!intact(record)) {
    throw new Error("Encrypted revision failed its integrity check");
  }
}

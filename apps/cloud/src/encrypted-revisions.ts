import { constants, Database } from "bun:sqlite";
import { lstatSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { billingTables, checkAccountTables } from "./account-purge-plan";
import { withFullDurability } from "./sqlite-durability";

// One JSON string per writer or private branch. New branches must leave
// room for every reader to submit a complete set of tips in one request.
export const FRONTIER_BYTES = 1024 * 1024;
const MAX_BRANCHES = Math.floor((FRONTIER_BYTES - 1) / 67);
const INLINE_BYTES = 4096;
export const validTips = (tips: unknown): tips is string[] => Array.isArray(tips) &&
  tips.length <= MAX_BRANCHES && tips.every(tip => typeof tip === "string" && /^[a-f0-9]{64}$/.test(tip));

export function validEnvelope(bytes: Uint8Array) {
  return bytes[0] === 1 ? bytes.length >= 41 : bytes[0] === 2 && bytes.length >= 57;
}

// v1 has no key ID. Each v2 packet authenticates the same 16-byte ID
// until the next rotation. The relay only compares the headers.
const generation = (bytes: Uint8Array) => bytes[0] === 1 ? "01" : hex(bytes.subarray(0, 17));

type Cover = { tip: string; id: string; bytes: Uint8Array };
type Packet = Stored<Identifier> & { user_id: string; seq: number; rotation: Uint8Array | null };
export type Recovery = { log: EncryptedRevisions; path: string; verify(): void; close(): void };
type Cold = { user_id: string; library: Uint8Array; checksum: string; charge: number };
export type Admission = (growth: number, scope: string, smallEdits?: boolean) => Response | null;
type Identifier = string | Uint8Array;
type Revision<T> = { id: T; branch: T; parent: T };
type Stored<T = string> = Revision<T> & { bytes: Uint8Array; library: T };

const hex = (id: Identifier) => typeof id === "string" ? id : Buffer.from(id).toString("hex");
const route = (row: Revision<Identifier>) => ({ id: hex(row.id), parent: hex(row.parent), branch: hex(row.branch) });

// One row is the publication, its retry receipt and its position in the feed.
// Branch names, edit records and content dependencies stay inside the envelope.
export class EncryptedRevisions {
  private constructor(private db: Database, readonly binary: boolean) {}

  // Existing previews use TEXT keys. Keep one representation per database
  // so a downgraded relay cannot start a second root under a text key.
  private key(id: string) {
    return this.binary && id !== "new" ? Buffer.from(id, "hex") : id;
  }

  private static requireMarker(db: Database) {
    // The generated column was introduced before enabling WAL. A plaintext
    // inventory cannot have this immutable revision, even in a dual-mode DB.
    if (!db.query("SELECT 1 FROM pragma_table_xinfo('device_tokens') WHERE name='inventory_revision' AND hidden=2").get()) {
      throw new Error("Encrypted sync requires a new database. Use the previous release and offline migration for v1.");
    }
  }

  // Opening SQLite normally can recover a journal or create WAL sidecars,
  // even before our first write. Inspect the main file without doing either.
  static preflight(path: string, matches?: (db: Database) => boolean) {
    const file = lstatSync(path, { throwIfNoEntry: false });
    if (!file) {
      if (["-wal", "-shm", "-journal", "-files"].some(suffix => lstatSync(path + suffix, { throwIfNoEntry: false }))) {
        throw new Error("Missing relay database beside existing storage. Restore it before starting.");
      }
      return;
    }
    if (!file.isFile()) throw new Error("Expected a regular relay database file");
    // Linux SQLite builds can disable URI parsing by default.
    const flags = constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI;
    const db = new Database(pathToFileURL(path).href + "?immutable=1", flags);
    try {
      EncryptedRevisions.requireMarker(db);
      return matches?.(db);
    } finally { db.close(); }
  }

  static open(db: Database, readOnly = false) {
    const fresh = !db.query("SELECT 1 FROM sqlite_schema LIMIT 1").get();
    if (readOnly || !fresh) {
      EncryptedRevisions.requireMarker(db);
      checkAccountTables(db, !readOnly);
    }
    if (!readOnly) withFullDurability(db, () => db.transaction(() => {
      if (fresh) {
        db.exec(`CREATE TABLE device_tokens (
          token TEXT PRIMARY KEY CHECK(token GLOB 'che_*'), id TEXT NOT NULL UNIQUE,
          user_id TEXT NOT NULL, label TEXT NOT NULL, created_at INTEGER NOT NULL,
          last_used_at INTEGER, inventory_revision TEXT AS ('0')
        )`);
      }
      // Keep the packet in a table leaf. A WITHOUT ROWID index spills even
      // small pen edits to individual overflow pages on a 4 KiB database.
      if (fresh) db.exec(`
        CREATE TABLE IF NOT EXISTS encrypted_revisions (
          user_id TEXT NOT NULL, library BLOB NOT NULL CHECK(typeof(library)='blob' AND length(library)=16),
          seq INTEGER NOT NULL,
          branch BLOB NOT NULL CHECK(typeof(branch)='blob' AND length(branch)=16),
          parent BLOB NOT NULL CHECK(parent='new' OR (typeof(parent)='blob' AND length(parent)=32)),
          id BLOB NOT NULL CHECK(typeof(id)='blob' AND length(id)=32), bytes BLOB NOT NULL,
          PRIMARY KEY (user_id, library, seq), UNIQUE (user_id, library, id)
        );
        CREATE INDEX IF NOT EXISTS encrypted_heads ON encrypted_revisions(user_id, library, branch, seq);
      `);
      // Only a key change needs an index entry. Reading even the prefix of
      // the previous packet can load a whole PDF chunk on a cold cache.
      if (!db.query("SELECT 1 FROM pragma_table_info('encrypted_revisions') WHERE name='rotation'").get()) {
        if (!fresh && !db.query("SELECT 1 FROM sqlite_master WHERE name='encrypted_revisions'").get()) {
          throw new Error("Missing encrypted revisions");
        }
        db.exec("ALTER TABLE encrypted_revisions ADD COLUMN rotation BLOB");
      }
      db.exec(`
        CREATE TEMP TABLE IF NOT EXISTS uploads (
          user TEXT, scope TEXT, id TEXT, expires INTEGER, bytes BLOB, released INTEGER DEFAULT 0, PRIMARY KEY(user,scope,id)
        );
        CREATE INDEX IF NOT EXISTS encrypted_rotations ON encrypted_revisions(user_id,library,seq DESC,rotation)
          WHERE rotation IS NOT NULL;
        CREATE TRIGGER IF NOT EXISTS encrypted_key_floor BEFORE INSERT ON encrypted_revisions
          WHEN substr(NEW.bytes,1,1)=x'01' AND EXISTS(SELECT 1 FROM encrypted_revisions
            WHERE user_id=NEW.user_id AND library=NEW.library AND rotation IS NOT NULL)
          BEGIN SELECT RAISE(ABORT, 'Update the encrypted relay'); END;
      `);
    }).immediate());
    const column = db.query<{ type: string }, []>(
      "SELECT type FROM pragma_table_info('encrypted_revisions') WHERE name='library'"
    ).get();
    if (column) {
      if (column.type !== "BLOB" && column.type !== "TEXT") throw new Error("Unknown revision key format");
      return new EncryptedRevisions(db, column.type === "BLOB");
    }
    throw new Error("Missing encrypted revisions");
  }

  // A valid SQLite file can still have a damaged packet or a missing branch.
  // Keep one tip per writer while checking a snapshot. Only a client with
  // the notebook key can check the encrypted contents and merge inputs.
  static backupDigest(db: Database) {
    return EncryptedRevisions.open(db, true).digest();
  }

  digest(only?: [string, Uint8Array], damagedCovers?: [string, Identifier][]) {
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
          if (!intact(row)) {
            if (!damagedCovers) throw new Error("Encrypted cover failed its integrity check");
            damagedCovers.push([row.user_id, row.library]);
            continue;
          }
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
        for (const marker of this.markers()) this.validate(marker);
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

  blocked(user: string, library: string, device?: string) {
    return !!this.db.query(`SELECT 1 FROM sync_window WHERE user_id=? AND library=? AND state!='online'
      AND (state!='returning' OR device IS NOT ?)`).get(user, this.key(library), device ?? "");
  }

  unavailable() {
    return Response.json({ error: "Open this item on your tablet to sync it", reason: "tablet" }, { status: 423 });
  }

  private validate(row: Cold) {
    const { checksum, charge } = this.digest([row.user_id, row.library]);
    if (checksum !== row.checksum || charge !== row.charge) throw Error("Recovery mismatch");
  }

  private *packets(source: Recovery | undefined, row: Cold) {
    if (!source) throw Error("Missing recovery snapshot");
    source.verify();
    source.log.validate(row);
    source.verify();
    // A canceled export must not leave a cached iterator positioned mid-page.
    const cursor = source.log.db.prepare<Packet, Identifier[]>(
      "SELECT * FROM encrypted_revisions WHERE user_id=? AND library=? ORDER BY seq");
    try {
      for (const packet of cursor.iterate(row.user_id, row.library)) yield packet;
      source.verify();
    } finally { cursor.finalize(); }
  }

  copy(source: Recovery | undefined, row: Cold) {
    const put = this.db.query("INSERT INTO encrypted_revisions (user_id,library,seq,branch,parent,id,bytes,rotation) VALUES (?,?,?,?,?,?,?,?)");
    for (const r of this.packets(source, row)) {
      put.run(row.user_id, row.library, r.seq, r.branch, r.parent, r.id, r.bytes, r.rotation);
    }
    this.validate(row);
  }

  // Only reclaim a promoted archive after checking both copies. Deletions
  // have already replayed, so an old recovery file can never add an owner.
  reclaim(source: Recovery) {
    withFullDurability(this.db, () => this.db.transaction(() => {
      for (const row of this.markers()) {
        source.verify();
        source.log.validate(row);
        const pair = [row.user_id, row.library];
        if (this.db.query("SELECT 1 FROM encrypted_revisions WHERE user_id=? AND library=? LIMIT 1").get(...pair)) {
          this.validate(row);
          this.db.run("DELETE FROM encrypted_revisions WHERE user_id=? AND library=?", pair);
        }
      }
      source.verify();
    }).immediate());
  }

  // The window caller rechecks the device and directory while this transaction
  // holds the writer lock. A successful freeze removes every packet or none.
  freeze(source: Recovery, user: string, library: string, replica: string, device: string) {
    if (!this.db.inTransaction || !this.binary) throw Error("Not a window transaction");
    const scope = Buffer.from(library, "hex");
    const { checksum, charge } = this.digest([user, scope]);
    source.verify();
    source.log.validate({ user_id: user, library: scope, checksum, charge });
    const saved = this.db.run(`UPDATE sync_window SET state='tablet', checksum=?, charge=?, replica=?, device=?
      WHERE user_id=? AND library=? AND state='online'`, [checksum, charge, replica, device, user, scope]);
    if (!saved.changes) throw Error("Changed notebook");
    this.db.run("DELETE FROM encrypted_revisions WHERE user_id=? AND library=?", [user, scope]);
    source.verify();
  }

  thaw(source: Recovery | undefined, user: string, library: string, device: string, replica: string, admit: Admission) {
    if (!this.db.inTransaction) throw Error("Not a window transaction");
    const scope = Buffer.from(library, "hex");
    const row = this.db.query<Cold, Identifier[]>(`SELECT * FROM sync_window WHERE user_id=? AND library=?
      AND state IN ('tablet','requested') AND charge IS NOT NULL`).get(user, scope);
    if (row) {
      const refusal = admit(row.charge, library);
      if (refusal) throw refusal;
      this.copy(source, row);
    }
    // Both restores and first uploads stay private to the returning tablet
    // until it has also sent any local edits made while the book was away.
    this.db.run(`UPDATE sync_window SET state='returning', device=?, replica=?, checksum=NULL, charge=NULL,
      returned=CASE WHEN state='returning' THEN returned ELSE ? END
      WHERE user_id=? AND library=? AND state!='online'`, [device, replica, Date.now(), user, scope]);
  }

  syncedSizes(user: string, scopes: string[]) {
    const scope = this.binary ? "unhex(q.value)" : "q.value";
    return this.db.query<{ n: number | null }, string[]>(`
      SELECT CASE WHEN w.state IS NULL OR w.state='online' THEN
        (SELECT sum(length(bytes)+${REVISION_OVERHEAD}) FROM encrypted_revisions WHERE user_id=?1 AND library=${scope})
      END n FROM json_each(?2) q LEFT JOIN sync_window w ON w.user_id=?1 AND w.library=${scope}
      ORDER BY q.key
    `).all(user, JSON.stringify(scopes)).map(row => row.n);
  }

  sequence(user: string, scope: string) {
    return this.db.query<{ n: number }, Identifier[]>(
      "SELECT coalesce(max(seq),0) n FROM encrypted_revisions WHERE user_id=? AND library=?").get(user, this.key(scope))!.n;
  }

  head(user: string, library: string, branch = library) {
    const last = this.db.query<{ id: Identifier }, Identifier[]>(`
      SELECT id FROM encrypted_revisions WHERE user_id=? AND library=? AND branch=? ORDER BY seq DESC LIMIT 1
    `).get(user, this.key(library), this.key(branch));
    return last ? hex(last.id) : undefined;
  }

  // Only an unbranched, current directory can attest a child write. Check
  // after the request body, inside the transaction publishing the packet.
  currentDirectory(user: string, root: string, tip: string) {
    return this.head(user, root) === tip &&
      !this.db.query("SELECT 1 FROM sync_window WHERE user_id=? AND library=?").get(user, this.key(root)) &&
      this.since(user, root, [tip], 0, "probe") !== null;
  }

  private guard(user: string, directory?: string | null) {
    if (directory == null) return null;
    const pair = /^([a-f0-9]{32})\/([a-f0-9]{64})$/.exec(directory);
    if (pair && this.currentDirectory(user, pair[1]!, pair[2]!)) return null;
    return Response.json({ error: "Directory changed" }, { status: 409 });
  }

  anchored(user: string, scope: string, anchor: string) {
    const pin = this.position(user, this.key(scope), anchor);
    return !!pin && hex(pin.branch) === scope;
  }

  private position(user: string, library: Identifier, id: string) {
    return this.db.query<{ seq: number; branch: Identifier }, Identifier[]>(
      "SELECT seq, branch FROM encrypted_revisions WHERE user_id=? AND library=? AND id=?",
    ).get(user, library, this.key(id));
  }

  // Seek once per branch, including branches this reader has never seen.
  // Sequence numbers only order this batch. They never leave the relay.
  since(user: string, library: string, have: string[], inline = 0, mode?: "probe" | "batch" | "packed", before = Number.MAX_SAFE_INTEGER) {
    const scope = this.key(library);
    const probe = mode === "probe";
    return this.db.transaction(() => {
      const known = new Map<string, number>();
      for (const id of have) {
        const tip = this.position(user, scope, id);
        if (!tip || tip.seq >= before) return null;
        const branch = hex(tip.branch);
        if (known.has(branch)) return null;
        known.set(branch, tip.seq);
      }
      const next = this.db.query<{ branch: Identifier }, Identifier[]>(`
        SELECT branch FROM encrypted_revisions WHERE user_id=? AND library=? AND branch>?
        ORDER BY branch LIMIT 1
      `);
      const changes = this.db.query<{ seq: number }, [string, Identifier, Identifier, number, number, number]>(`
        SELECT seq FROM encrypted_revisions WHERE user_id=? AND library=? AND branch=? AND seq>? AND seq<?
        ORDER BY seq LIMIT ?
      `);
      const batch: number[] = [];
      for (let row = next.get(user, scope, ""); row; row = next.get(user, scope, row.branch)) {
        const missing = changes.all(user, scope, row.branch, known.get(hex(row.branch)) ?? 0, batch[127] ?? before, probe ? 1 : 128);
        if (!missing.length) continue;
        // A batch probe only distinguishes current from needs a pull.
        if (probe) return null;
        for (const { seq } of missing) batch.push(seq);
        batch.sort((a, b) => a - b);
        if (batch.length > 128) batch.length = 128;
      }
      if (!batch.length) return [];
      const first = Number.isInteger(inline) && inline > 0 ? batch[inline - 1] ?? null : null;
      // Keep the same 128 × 4 KiB budget. A short binary batch can fit
      // medium-sized edits without issuing one more request per packet.
      const packets: Uint8Array[] = [];
      const limit = mode === "packed" ? Math.min(65536, Math.floor(128 * INLINE_BYTES / batch.length))
        : mode === "batch" ? INLINE_BYTES : 1024;
      const rows = this.db.query<Revision<Identifier> & { bytes: Uint8Array | null }, [number | null, number, string, Identifier, string]>(`
        SELECT id, branch, parent, CASE WHEN seq>=? AND length(bytes)<=? THEN bytes END AS bytes
        FROM encrypted_revisions WHERE user_id=? AND library=? AND seq IN (SELECT value FROM json_each(?)) ORDER BY seq
      `).all(first, limit, user, scope, JSON.stringify(batch)).map(record => {
        const { bytes } = record;
        const row = route(record);
        if (!bytes) return row;
        verify({ id: row.id, bytes });
        if (mode !== "packed") return { ...row, packet: Buffer.from(bytes).toString("base64") };
        packets.push(bytes);
        return { ...row, packet: bytes.length };
      });
      // Zero distinguishes a packed reply from legacy JSON. The lengths
      // in the single header line delimit the ciphertext in receipt order.
      if (packets.length) return Buffer.concat([Buffer.from("\0" + JSON.stringify(rows) + "\n"), ...packets]);
      return rows;
    })();
  }

  read(user: string, library: string, id: string) {
    const row = this.db.query<Stored<Identifier>, Identifier[]>(
      "SELECT library, branch, parent, id, bytes FROM encrypted_revisions WHERE user_id=? AND library=? AND id=?",
    ).get(user, this.key(library), this.key(id));
    return row && unpack(row);
  }

  // Only an initial deferral can account for a missing notebook. Archived
  // books are exported from recovery. Returning packets always travel too.
  exportWindow(user: string) {
    return this.db.query(`SELECT root,lower(hex(library)),anchor,
      CASE WHEN state!='returning' THEN 'tablet' WHEN prefix IS NULL THEN 'returning' ELSE 'initial' END
      FROM sync_window w
      WHERE user_id=? AND (state='returning' OR
        (state IN ('tablet','requested') AND prefix IS NOT NULL AND charge IS NULL
         AND NOT EXISTS (SELECT 1 FROM encrypted_revisions e WHERE e.user_id=w.user_id AND e.library=w.library)))
      ORDER BY library`).values(user) as [string, string, string, string][];
  }

  *export(user: string, source?: Recovery) {
    for (const row of this.db.query<Stored<Identifier>, [string]>(
      "SELECT library, branch, parent, id, bytes FROM encrypted_revisions WHERE user_id=? ORDER BY library, seq",
    ).iterate(user)) {
      yield unpack(row);
    }
    for (const marker of this.markers(user)) {
      for (const row of this.packets(source, marker)) yield unpack(row);
    }
  }

  private generation(user: string, scope: Identifier) {
    const active = this.db.query<{ rotation: Uint8Array }, Identifier[]>(`
      SELECT rotation FROM encrypted_revisions WHERE user_id=? AND library=? AND rotation IS NOT NULL ORDER BY seq DESC LIMIT 1
    `).get(user, scope);
    return active ? hex(active.rotation) : "01";
  }

  // Only the tablet can supply the original image. Keep the last one across
  // edits, but never serve it during a return, even to the returning tablet.
  cover(user: string, library: string, etag: string | null) {
    return this.db.transaction(() => {
      if (this.blocked(user, library)) return this.unavailable();
      const cover = this.db.query<{ id: string; tip: string; bytes: Uint8Array | null }, (Identifier | null)[]>(`
        SELECT tip,id,CASE WHEN '"'||id||'"'=? THEN NULL ELSE bytes END bytes
        FROM encrypted_covers WHERE user_id=? AND library=?
      `).get(etag, user, this.key(library));
      // Evict damaged previews when read so the next tablet probe sees a
      // missing entry without fetching and hashing every blob in a batch.
      if (cover?.bytes && !intact({ id: cover.id, bytes: cover.bytes })) {
        this.db.run("DELETE FROM encrypted_covers WHERE user_id=? AND library=?", [user, this.key(library)]);
        return null;
      }
      return cover;
    })();
  }

  missingCovers(user: string, scopes: string[]) {
    const present = this.db.query("SELECT 1 FROM encrypted_covers WHERE user_id=? AND library=?");
    return scopes.filter(scope => !present.get(user, this.key(scope)) && !this.blocked(user, scope));
  }

  putCover(user: string, library: string, directory: string, { tip, id, bytes }: Cover,
           admit: (own: number, total: number) => Response | null, onlyMissing = false) {
    return this.db.transaction(() => {
      if (this.blocked(user, library)) return this.unavailable();
      const scope = this.key(library);
      if (directory.startsWith(library + "/") || this.guard(user, directory) ||
          this.head(user, library) !== tip || generation(bytes) !== this.generation(user, scope))
        return Response.json({ error: "Notebook changed" }, { status: 409 });
      if (onlyMissing) {
        const current = this.db.query<Pick<Cover, "id" | "bytes">, Identifier[]>(
          "SELECT id,bytes FROM encrypted_covers WHERE user_id=? AND library=?"
        ).get(user, scope);
        if (current && intact(current)) return new Response(null, { status: 412 });
      }
      if (this.db.query("SELECT 1 FROM encrypted_covers WHERE user_id=? AND library=? AND id=? AND tip=? AND bytes=?")
        .get(user, scope, id, tip, bytes)) return null;

      // The cache must fit without displacing an edit. Charge it only
      // against preview admission, never against the notebook usage meter.
      const usage = this.db.query<{ total: number; own: number }, Identifier[]>(`
        SELECT total(length(bytes)+512) total, total(CASE WHEN user_id=? THEN length(bytes)+512 END) own
        FROM encrypted_covers INDEXED BY encrypted_cover_sizes WHERE NOT (user_id=? AND library=?)
      `).get(user, user, scope)!;
      const cost = bytes.length + 512;
      const refusal = admit(usage.own + cost, usage.total + cost);
      if (refusal) return refusal;
      this.db.run("INSERT OR REPLACE INTO encrypted_covers VALUES (?,?,?,?,?)", [user, scope, tip, id, bytes]);
      return null;
    }).immediate();
  }

  // Parts do not enter the feed, backups or usage counter until the
  // directory and the complete notebook commit in the same transaction.
  expireUploads(user?: string) {
    this.db.run("DELETE FROM temp.uploads WHERE expires <= ? OR user = ?", [Date.now(), user ?? null]);
  }

  stage(user: string, library: string, id: string, bytes: Uint8Array, admit: Admission, device?: string, directory?: string | null) {
    return this.db.transaction(() => {
      const result = this.guard(user, directory) ?? this.stagePart(user, library, id, bytes, admit, device);
      // A refusal before commit must also let an unrelated upload claim this space.
      if (result instanceof Response)
        this.db.run("UPDATE temp.uploads SET released=1 WHERE user=? AND scope=?", [user, library]);
      return result;
    }).immediate();
  }

  private stagePart(user: string, library: string, id: string, bytes: Uint8Array, admit: Admission, device?: string) {
    if (this.blocked(user, library, device)) return this.unavailable();
    this.expireUploads();
    const until = Date.now() + 15 * 60_000;
    // A retried packet joins the active upload again. Unrelated refused
    // proposals (including resealed directories) keep their original expiry.
    if (this.position(user, this.key(library), id)) return { id };
    this.db.run("UPDATE temp.uploads SET expires=? WHERE user=? AND scope=? AND released=0", [until, user, library]);
    if (this.db.run("UPDATE temp.uploads SET expires=?, released=0 WHERE user=? AND scope=? AND id=?",
      [until, user, library, id]).changes) return { id };
    const size = bytes.length + REVISION_OVERHEAD;
    // One first save may contain many photos, sources and offline edits.
    // Check its running size against the same quota and reserve as publication.
    // Staging never charges usage. Commit checks the full group again.
    const active = this.db.query<{ n: number }, [string, string]>(
      `SELECT total(length(bytes)+${REVISION_OVERHEAD}) n FROM temp.uploads WHERE user=? AND scope=? AND released=0`
    ).get(user, library)!.n;
    const rejected = admit(active + size, library);
    if (rejected) return rejected;
    // Keep failed proposals available for a direct retry until space is
    // needed. A tablet can always stage its immutable packets again.
    const room = () => {
      const usage = this.db.query<{ total: number; own: number }, [string]>(`
        SELECT total(length(bytes) + ${REVISION_OVERHEAD}) AS total,
               total(CASE WHEN user=? THEN length(bytes) + ${REVISION_OVERHEAD} END) AS own FROM temp.uploads
      `).get(user)!;
      // Allow two full default accounts, with a separate hard bound for unlimited plans.
      return usage.total + size <= 2 * 1024 ** 3 && usage.own + size <= 1024 ** 3;
    };
    if (!room()) {
      this.db.run("DELETE FROM temp.uploads WHERE released=1");
      if (!room()) return Response.json({ error: "Temporary upload space is full", reason: "capacity" }, { status: 503 });
    }
    this.db.run("INSERT INTO temp.uploads(user,scope,id,expires,bytes) VALUES (?,?,?,?,?)", [user, library, id, until, bytes]);
    return { id };
  }

  // The authenticated browser wraps its library key for trusted devices.
  // The relay compares opaque versions. It never gets a key to open them.
  access(user: string): { existing: boolean; root?: string; tag?: string; envelope?: string } {
    const row = this.db.query<{ root: string; tag: string; envelope: string }, [string]>(
      "SELECT root, tag, envelope FROM library_access WHERE user_id=?").get(user);
    if (row) return { ...row, existing: true };
    return { existing: !!this.db.query("SELECT 1 FROM encrypted_revisions WHERE user_id=? LIMIT 1").get(user) };
  }

  // Check every claim, including those missing entirely from an old image.
  // A deletion replay removes the journal but retains its owner fence.
  staleUpgrades(receipts: Map<string, string>, ownerTag: (root: string, user: string) => string) {
    if (!receipts.size) return false;
    const rows = this.db.query<{ user_id: string; library: Identifier }, []>(
      "SELECT DISTINCT user_id,library FROM encrypted_revisions WHERE rotation IS NOT NULL");
    for (const row of rows.iterate()) {
      const root = hex(row.library);
      if (receipts.has(root) && receipts.get(root) === ownerTag(root, row.user_id)) receipts.delete(root);
    }
    if (!receipts.size) return false;
    const deleted = this.db.query<{ user_id: string }, []>("SELECT user_id FROM account_purge_fences");
    for (const { user_id } of deleted.iterate())
      for (const [root, tag] of receipts) if (tag === ownerTag(root, user_id)) receipts.delete(root);
    return receipts.size > 0;
  }

  canUpgrade(user: string, root: string, tip: string) {
    return !this.access(user).root && this.currentDirectory(user, root, tip) &&
      this.sequence(user, root) === 1 &&
      !this.db.query("SELECT 1 FROM encrypted_revisions WHERE user_id=? AND rotation IS NOT NULL").get(user);
  }

  private changeAccess(user: string, input: unknown, records?: Stored[], rotate = false) {
    const { root, before, envelope, anchor } = (input ?? {}) as Record<string, unknown>;
    const invalid = () => Response.json({ error: "Invalid library access" }, { status: 400 });
    if (typeof root !== "string" || !/^[a-f0-9]{32}$/.test(root) || typeof anchor !== "string" || !/^[a-f0-9]{64}$/.test(anchor) ||
        typeof envelope !== "string" || envelope.length > 6 << 20 || !envelope.startsWith('["')) throw invalid();
    let parsed;
    try { parsed = JSON.parse(envelope); } catch { throw invalid(); }
    if (!Array.isArray(parsed) || parsed.length !== 2 || typeof parsed[0] !== "string" ||
        parsed[0].length < 128 || !/^[A-Za-z0-9+/]+={0,2}$/.test(parsed[0]) ||
        !parsed[1] || typeof parsed[1] !== "object" || Array.isArray(parsed[1]) ||
        Object.keys(parsed[1]).length > 128 || !(parsed[1].password || parsed[1].passkey || parsed[1].recovery) ||
        !!parsed[1].password !== !!parsed[1].salt ||
        Object.entries(parsed[1]).some(([id, value]) => typeof value !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(value) ||
          (id === "credential" ? !parsed[1].passkey || value.length > 2048 :
            id === "salt" ? value.length !== 24 || !value.endsWith("==") :
            !/^(password|passkey|recovery|link|[a-f0-9-]{36})$/.test(id) || value.length !== (id === "link" ? 92 : 80))))
      throw invalid();
    const previous = this.access(user);
    const tag = new Bun.CryptoHasher("sha256").update(envelope).digest("hex");
    const directory = records?.at(-1);
    const saved = this.position(user, this.key(root), anchor);
    const conflict = () => Response.json({ error: "Library access changed" }, { status: 409 });
    if (previous.root && previous.root !== root) throw conflict();
    if (directory && (directory.library !== root || directory.branch !== root || directory.id !== anchor ||
        !rotate && (records!.length !== 1 || directory.parent !== "new"))) throw conflict();
    // A verified file can become obsolete while its owner saves a recovery
    // code. New edits are fine, but the previous key cannot follow a rotation.
    if (saved && this.db.query(`SELECT 1 FROM encrypted_revisions
      WHERE user_id=? AND library=? AND rotation IS NOT NULL AND seq>? LIMIT 1`)
      .get(user, this.key(root), saved.seq)) throw conflict();
    if (previous.tag === tag && saved && hex(saved.branch) === root) return;
    if (before !== (previous.tag ?? null) || previous.tag === tag ||
        directory && !rotate && previous.existing || !directory && (!saved || hex(saved.branch) !== root)) throw conflict();
    this.db.run("INSERT OR REPLACE INTO library_access VALUES (?,?,?,?)", [user, root, tag, envelope]);
  }

  enroll(user: string, input: unknown) {
    return withFullDurability(this.db, () => this.db.transaction(() => {
      this.changeAccess(user, input);
      return this.access(user);
    }).immediate(), "at-least-FULL");
  }

  commit(user: string, input: unknown, admit: Admission, rotate = false, device?: string, access?: unknown, directory?: string | null, finishUpgrade?: () => () => void) {
    const invalid = () => Response.json({ error: "Invalid encrypted revisions" }, { status: 400 });
    // A key change covers the entire directory in one transaction.
    // The route bounds its encoded size, including all writer receipts.
    if (!Array.isArray(input) || !input.length) return invalid();
    // A first tablet upload can include offline saves made while the
    // notebook was waiting for a photo. The final row must advance
    // the same directory head used to stage those packets.
    const last = input.at(-1);
    const registration = device && directory && Array.isArray(last) &&
      typeof last[0] === "string" && typeof last[2] === "string" &&
      last[0] === last[1] && directory === last[0] + "/" + last[2];
    const records: Stored[] = [];
    const frontiers = new Map<string, string[]>();
    let staged = 0;
    for (const row of input) {
      if (!Array.isArray(row) || row.length !== (rotate ? 6 : 5) || !row.slice(0, 5).every(v => typeof v === "string")) return invalid();
      const [library, branch, parent, id, packet, tips] = row;
      if (!library || !branch || !parent || !id ||
          !/^[a-f0-9]{32}$/.test(library) || !/^[a-f0-9]{32}$/.test(branch) ||
          parent !== "new" && !/^[a-f0-9]{64}$/.test(parent) || !/^[a-f0-9]{64}$/.test(id)) return invalid();
      if (!rotate && packet === "") {
        staged++;
        records.push({ library, branch, parent, id, bytes: new Uint8Array() });
        continue;
      }
      const bytes = Buffer.from(packet, "base64");
      if (!validEnvelope(bytes) || bytes.length > (rotate ? 32 * 1024 * 1024 : FRONTIER_BYTES) || bytes.toString("base64") !== packet ||
          new Bun.CryptoHasher("sha256").update(bytes).digest("hex") !== id) return invalid();
      if (rotate) {
        if (branch !== library || bytes[0] !== 2 || frontiers.has(library) ||
            !validTips(tips) || !tips.includes(parent)) return invalid();
        frontiers.set(library, tips);
      }
      records.push({ library, branch, parent, id, bytes });
    }
    // A single native save can span many photos. Keep the ordinary batch
    // limits for independent edits, but never split a single writer chain.
    if (!rotate && !registration && (records.length > 128 || staged > 12) &&
        records.some((row, i) => i > 0 && (row.library !== records[i - 1]!.library ||
          row.branch !== records[i - 1]!.branch || row.parent !== records[i - 1]!.id))) return invalid();
    this.publish(user, records, admit, device, directory, rotate ? frontiers : undefined, access, finishUpgrade);
    return records.map(row => row.id);
  }

  append(user: string, record: Stored, admit: Admission, device?: string, directory?: string | null) {
    try {
      this.publish(user, [record], admit, device, directory);
      return { id: record.id, head: this.head(user, record.library, record.branch) };
    } catch (error) {
      if (error instanceof Response) return error;
      throw error;
    }
  }

  private publish(user: string, records: Stored[], admit: Admission, device?: string, directory?: string | null,
                  frontiers?: Map<string, string[]>, access?: unknown, finishUpgrade?: () => () => void) {
    const write = this.db.transaction(() => {
      const changed = this.guard(user, directory);
      if (changed) throw changed;
      if (records.some(row => this.blocked(user, row.library, device))) throw this.unavailable();
      const conflict = () => Response.json({ error: "Branch changed" }, { status: 409 });
      if (frontiers) {
        let known = 0;
        for (const { library, id, bytes } of records) {
          const scope = this.key(library);
          const receipt = this.position(user, scope, id);
          if (receipt) known++;
          // Check the tips immediately before this change, also on a retry.
          // A later ordinary edit cannot stand in for a key change.
          const before = receipt?.seq ?? Number.MAX_SAFE_INTEGER;
          if (this.since(user, library, frontiers.get(library)!, 0, "probe", before) === null ||
              this.db.query(`SELECT 1 FROM encrypted_revisions WHERE user_id=? AND library=?
                AND seq<? AND rotation=? LIMIT 1`).get(user, scope, before, bytes.subarray(0, 17))) throw conflict();
        }
        if (known && known !== records.length) throw conflict();
      }
      // Price each new packet once against committed usage, without
      // loading every staged PDF chunk into memory or charging retries.
      const pending = new Map<string, Stored>();
      const now = Date.now();
      let growth = 0;
      for (const record of records) {
        const { library, branch, parent, id, bytes } = record;
        const key = library + id;
        const prior = pending.get(key) ?? this.read(user, library, id);
        if (prior) {
          if (prior.branch !== branch || prior.parent !== parent) throw conflict();
          continue;
        }
        const size = bytes.length || this.db.query<{ n: number }, [string, string, string, number]>(
          "SELECT length(bytes) n FROM temp.uploads WHERE user=? AND scope=? AND id=? AND expires>?"
        ).get(user, library, id, now)?.n;
        if (!size) throw conflict();
        pending.set(key, record);
        growth += size + REVISION_OVERHEAD;
      }
      if (access !== undefined) this.changeAccess(user, access, records, !!frontiers);
      else if (frontiers) {
        const enrolled = this.access(user);
        if (enrolled.root && records.some(row => row.library === enrolled.root)) throw conflict();
      }
      for (let record of pending.values()) {
        if (!record.bytes.length) {
          const part = this.db.query<{ bytes: Uint8Array }, [string, string, string]>(
            "DELETE FROM temp.uploads WHERE user=? AND scope=? AND id=? RETURNING bytes"
          ).get(user, record.library, record.id)!;
          verify({ bytes: part.bytes, id: record.id });
          record = { ...record, bytes: part.bytes };
        }
        // Check the first new parent before reporting quota. Subsequent
        // parents can depend on rows installed earlier in this transaction.
        const seq = this.nextSequence(user, record, !!frontiers, device);
        if (!seq) throw conflict();
        const { library, branch, parent, id, bytes } = record;
        if (growth) {
          // A paired tablet can flush editor and stock branches together.
          // Price small edits to one existing notebook alike across writers.
          // nextSequence checks each branch's parents inside this transaction.
          const smallEdits = !frontiers && access === undefined && records.length <= 128 &&
            records.every(r => r.library === library && r.parent !== "new" &&
              r.bytes.length > 0 && r.bytes.length <= INLINE_BYTES);
          const refused = admit(growth, library, smallEdits);
          if (refused) throw refused;
          growth = 0;
        }
        const scope = this.key(library);
        this.db.run(`INSERT INTO encrypted_revisions (user_id, library, seq, branch, parent, id, bytes, rotation)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [user, scope, seq, this.key(branch), this.key(parent), this.key(id), bytes, frontiers ? bytes.subarray(0, 17) : null]);
        if (frontiers) this.db.run("DELETE FROM encrypted_covers WHERE user_id=? AND library=?", [user, scope]);
      }
      if (finishUpgrade) {
        // Each scope had a parent and rotation rows are unique. A partial
        // rotation would leave a notebook writable with a transfer key.
        const saved = this.access(user);
        if (!frontiers || !saved.envelope || !JSON.parse(saved.envelope)[1].password ||
            this.db.query<{ n: number }, [string]>("SELECT count(DISTINCT library) n FROM encrypted_revisions WHERE user_id=?")
              .get(user)!.n !== frontiers.size) throw conflict();
        return finishUpgrade();
      }
    });
    try {
      const cleanup = withFullDurability(this.db, () => write.immediate(), "at-least-FULL");
      cleanup?.();
    }
    catch (error) {
      // A rollback restores all staged bytes. Keep them for a direct
      // retry, but let subsequent uploads reclaim them under pressure.
      if (error instanceof Response) {
        for (const { library, id, bytes } of records) if (!bytes.length)
          this.db.run("UPDATE temp.uploads SET released=1 WHERE user=? AND scope=? AND id=?", [user, library, id]);
      }
      throw error;
    }
  }

  private nextSequence(user: string, record: Stored, rotate: boolean, device?: string) {
    const { library, branch, parent, id, bytes } = record;
    const scope = this.key(library);
    const head = this.head(user, library, branch);
    const seq = this.sequence(user, library) + 1;
    // A tablet-only registration pins the complete first save. Large saves
    // start with several parts, all of which precede the directory's anchor.
    if (device && this.db.query(`SELECT 1 FROM sync_window WHERE user_id=? AND library=? AND prefix IS NOT NULL
      AND ? <= json_array_length(prefix) AND (?!=? OR json_extract(prefix, '$[' || ? || ']')!=?)`)
      .get(user, scope, seq, branch, library, seq - 1, id)) return null;
    if (rotate) {
      if (!head) return null;
    } else if (generation(bytes) !== this.generation(user, scope)) {
      throw Response.json({ error: "Notebook key changed" }, { status: seq > 1 ? 409 : 400 });
    }
    // A reader bootstraps on the live branch. Drafts must fork an existing revision.
    if (seq === 1 && branch !== library) return null;
    if (head || seq === 1) {
      if (parent !== (head ?? "new")) return null;
    } else {
      if (!this.position(user, scope, parent)) return null;
      if (seq > MAX_BRANCHES && this.db.query(`
        SELECT DISTINCT branch FROM encrypted_revisions WHERE user_id=? AND library=? LIMIT 1 OFFSET ?
      `).get(user, scope, MAX_BRANCHES - 1)) {
        throw Response.json({ error: "Too many notebook branches" }, { status: 422 });
      }
    }

    return seq;
  }
}

// Account for the fixed IDs, index entries and row overhead, including tiny edits.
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

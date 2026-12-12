import type { Database } from "bun:sqlite";
import { withFullDurability } from "./sqlite-durability";

// One JSON string per writer or private branch. New branches must leave
// room for every reader to submit a complete set of tips in one request.
export const FRONTIER_BYTES = 1024 * 1024;
const MAX_BRANCHES = Math.floor((FRONTIER_BYTES - 1) / 67);

type Admission = (growth: number) => Response | null;
type Identifier = string | Uint8Array;
type Revision<T> = { id: T; branch: T; parent: T };
type Stored<T = string> = Revision<T> & { bytes: Uint8Array; library: T };

const hex = (id: Identifier) => typeof id === "string" ? id : Buffer.from(id).toString("hex");
const route = (row: Revision<Identifier>) => ({ id: hex(row.id), parent: hex(row.parent), branch: hex(row.branch) });

// One row is the publication, its retry receipt and its position in the feed.
// Branch names, edit records and content dependencies stay inside the envelope.
export class EncryptedRevisions {
  private constructor(private db: Database, readonly only: boolean, private binary: boolean) {}

  // Existing previews use TEXT keys. Keep one representation per database
  // so a downgraded relay cannot start a second root under a text key.
  private key(id: string) {
    return this.binary && id !== "new" ? Buffer.from(id, "hex") : id;
  }

  static open(db: Database, mode: boolean | "only", allowOnly: boolean) {
    // Encrypted devices never publish a plaintext inventory. Its revision is
    // immutable. Older relays cannot migrate this generated column to a writable one.
    const only = !!db.query("SELECT 1 FROM pragma_table_xinfo('device_tokens') WHERE name='inventory_revision' AND hidden=2").get();
    if ((only || mode === "only") && !allowOnly) throw new Error("Encrypted-only sync requires exactly one of WEFT_PASSWORD or CLERK_SECRET_KEY");
    if (mode === "only" && !db.query("SELECT 1 FROM pragma_database_list WHERE name='main' AND file<>''").get()) {
      throw new Error("Encrypted-only sync requires a persistent database");
    }
    if (mode && !only) withFullDurability(db, () => db.transaction(() => {
      if (mode === "only") {
        if (db.query("SELECT 1 FROM sqlite_schema LIMIT 1").get()) throw new Error("Encrypted-only sync requires a new database");
        db.exec(`CREATE TABLE device_tokens (
          token TEXT PRIMARY KEY CHECK(token GLOB 'che_*'), id TEXT NOT NULL UNIQUE,
          user_id TEXT NOT NULL, label TEXT NOT NULL, created_at INTEGER NOT NULL,
          last_used_at INTEGER, inventory_revision TEXT AS ('0')
        )`);
      }
      // Keep the packet in a table leaf. A WITHOUT ROWID index spills even
      // small pen edits to individual overflow pages on a 4 KiB database.
      db.exec(`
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
    }).immediate());
    const column = db.query<{ type: string }, []>(
      "SELECT type FROM pragma_table_info('encrypted_revisions') WHERE name='library'"
    ).get();
    if (column) {
      if (column.type !== "BLOB" && column.type !== "TEXT") throw new Error("Unknown revision key format");
      return new EncryptedRevisions(db, only || mode === "only", column.type === "BLOB");
    }
    if (only) throw new Error("Missing encrypted revisions");
  }

  // A valid SQLite file can still have a damaged packet or a missing branch.
  // Keep one tip per writer while checking a snapshot. Only a client with
  // the notebook key can check the encrypted contents and merge inputs.
  static backupDigest(db: Database) {
    const log = EncryptedRevisions.open(db, false, true);
    if (!log) return;
    const digest = new Bun.CryptoHasher("sha256");
    const tips = new Map<string, string>();
    const key = (value: Identifier) => log.binary ? value instanceof Uint8Array : typeof value === "string";
    let owner: string | undefined, scope: string | undefined, last = 0;
    for (const row of db.query<Stored<Identifier> & { user_id: string; seq: number }, []>(
      "SELECT * FROM encrypted_revisions ORDER BY user_id, library, seq",
    ).iterate()) {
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
      }
      const head = tips.get(branch);
      const follows = head ? parent === head : seq === 1 ? parent === "new" :
        (log.position(user, row.library, parent)?.seq ?? Infinity) < seq;
      if (!follows || seq !== last + 1 || !/^[a-f0-9]{32}$/.test(library) || !/^[a-f0-9]{32}$/.test(branch) ||
          (parent !== "new" && !/^[a-f0-9]{64}$/.test(parent)) ||
          bytes.length < 41 || bytes.length > 32 * 1024 * 1024 || bytes[0] !== 1) {
        throw new Error("Invalid encrypted revision history");
      }
      last = seq;
      tips.set(branch, id);
      digest.update(JSON.stringify([user, library, seq, branch, parent, id]));
    }
    return { checksum: digest.digest("hex"), required: log.binary };
  }

  private position(user: string, library: Identifier, id: string) {
    return this.db.query<{ seq: number; branch: Identifier }, Identifier[]>(
      "SELECT seq, branch FROM encrypted_revisions WHERE user_id=? AND library=? AND id=?",
    ).get(user, library, this.key(id));
  }

  // Seek once per branch, including branches this reader has never seen.
  // Sequence numbers only order this batch. They never leave the relay.
  since(user: string, library: string, have: string[], inline = 0, mode?: "probe" | "batch") {
    const scope = this.key(library);
    const probe = mode === "probe";
    return this.db.transaction(() => {
      const known = new Map<string, number>();
      for (const id of have) {
        const tip = this.position(user, scope, id);
        if (!tip) return null;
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
        const missing = changes.all(user, scope, row.branch, known.get(hex(row.branch)) ?? 0, batch[127] ?? Number.MAX_SAFE_INTEGER, probe ? 1 : 128);
        if (!missing.length) continue;
        // A batch probe only distinguishes current from needs a pull.
        if (probe) return null;
        for (const { seq } of missing) batch.push(seq);
        batch.sort((a, b) => a - b);
        if (batch.length > 128) batch.length = 128;
      }
      if (!batch.length) return [];
      const first = Number.isInteger(inline) && inline > 0 ? batch[inline - 1] ?? null : null;
      // The original readers reserve 1 KiB per row. Opt in to 128 × 4 KiB.
      return this.db.query<Revision<Identifier> & { bytes: Uint8Array | null }, [number | null, number, string, Identifier, string]>(`
        SELECT id, branch, parent, CASE WHEN seq>=? AND length(bytes)<=? THEN bytes END AS bytes
        FROM encrypted_revisions WHERE user_id=? AND library=? AND seq IN (SELECT value FROM json_each(?)) ORDER BY seq
      `).all(first, mode === "batch" ? 4096 : 1024, user, scope, JSON.stringify(batch)).map(record => {
        const { bytes } = record;
        const row = route(record);
        if (!bytes) return row;
        verify({ id: row.id, bytes });
        return { ...row, packet: Buffer.from(bytes).toString("base64") };
      });
    })();
  }

  read(user: string, library: string, id: string) {
    const row = this.db.query<Stored<Identifier>, Identifier[]>(
      "SELECT library, branch, parent, id, bytes FROM encrypted_revisions WHERE user_id=? AND library=? AND id=?",
    ).get(user, this.key(library), this.key(id));
    return row && unpack(row);
  }

  *export(user: string) {
    for (const row of this.db.query<Stored<Identifier>, [string]>(
      "SELECT library, branch, parent, id, bytes FROM encrypted_revisions WHERE user_id=? ORDER BY library, seq",
    ).iterate(user)) {
      yield unpack(row);
    }
  }

  commit(user: string, input: unknown, admit: Admission) {
    const invalid = () => Response.json({ error: "Invalid encrypted revisions" }, { status: 400 });
    if (!Array.isArray(input) || !input.length || input.length > 128) return invalid();
    const records: Stored[] = [];
    for (const row of input) {
      if (!Array.isArray(row) || row.length !== 5 || !row.every(v => typeof v === "string")) return invalid();
      const [library, branch, parent, id, packet] = row;
      if (!library || !branch || !parent || !id || !packet ||
          !/^[a-f0-9]{32}$/.test(library) || !/^[a-f0-9]{32}$/.test(branch) ||
          parent !== "new" && !/^[a-f0-9]{64}$/.test(parent) || !/^[a-f0-9]{64}$/.test(id)) return invalid();
      const bytes = Buffer.from(packet, "base64");
      if (bytes.length < 41 || bytes.length > 4096 || bytes[0] !== 1 || bytes.toString("base64") !== packet ||
          new Bun.CryptoHasher("sha256").update(bytes).digest("hex") !== id) return invalid();
      records.push({ library, branch, parent, id, bytes });
    }
    return withFullDurability(this.db, () => this.db.transaction(() => records.map(record => {
      const saved = this.insert(user, record, admit);
      // Roll back the entire group, including any usage charges.
      if (!saved) throw Response.json({ error: "Branch changed" }, { status: 409 });
      if (saved instanceof Response) throw saved;
      return saved.id;
    })).immediate(), "at-least-FULL");
  }

  append(user: string, record: Stored, admit: Admission) {
    return withFullDurability(this.db, () =>
      this.db.transaction(() => this.insert(user, record, admit)).immediate(), "at-least-FULL");
  }

  private insert(user: string, record: Stored, admit: Admission) {
    const { library, branch, parent, id, bytes } = record;
    const scope = this.key(library), writer = this.key(branch);
    const last = this.db.query<{ id: Identifier }, Identifier[]>(`
      SELECT id FROM encrypted_revisions WHERE user_id=? AND library=? AND branch=? ORDER BY seq DESC LIMIT 1
    `).get(user, scope, writer);
    const head = last ? hex(last.id) : undefined;
    const prior = this.read(user, library, id);
    if (prior) return prior.parent === parent && prior.branch === branch ? { id, head } : null;

    const seq = this.db.query<{ next: number }, Identifier[]>(`
      SELECT coalesce(max(seq),0)+1 AS next FROM encrypted_revisions WHERE user_id=? AND library=?
    `).get(user, scope)!.next;
    // A draft starts at an existing revision. Only the first branch creates a root.
    if (head || seq === 1) {
      if (parent !== (head ?? "new")) return null;
    } else {
      if (!this.position(user, scope, parent)) return null;
      if (seq > MAX_BRANCHES && this.db.query(`
        SELECT DISTINCT branch FROM encrypted_revisions WHERE user_id=? AND library=? LIMIT 1 OFFSET ?
      `).get(user, scope, MAX_BRANCHES - 1)) {
        return Response.json({ error: "Too many notebook branches" }, { status: 422 });
      }
    }

    const refusal = admit(bytes.length + REVISION_OVERHEAD);
    if (refusal) return refusal;
    this.db.run(`INSERT INTO encrypted_revisions (user_id, library, seq, branch, parent, id, bytes)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`, [user, scope, seq, writer, this.key(parent), this.key(id), bytes]);
    return { id, head: id };
  }
}

// Account for the fixed IDs, index entries and row overhead, including tiny edits.
export const REVISION_OVERHEAD = 512;

function unpack(row: Stored<Identifier>): Stored {
  const record = { ...route(row), library: hex(row.library), bytes: row.bytes };
  verify(record);
  return record;
}

function verify({ id, bytes }: Pick<Stored, "id" | "bytes">) {
  if (new Bun.CryptoHasher("sha256").update(bytes).digest("hex") !== id) {
    throw new Error("Encrypted revision failed its integrity check");
  }
}

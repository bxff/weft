import type { Database } from "bun:sqlite";
import { withFullDurability } from "./sqlite-durability";

export type Revision = { id: string; branch: string; parent: string };
type Stored = Revision & { bytes: Uint8Array; library: string };

// One row is the publication, its retry receipt and its position in the feed.
// Branch names, edit records and content dependencies stay inside the envelope.
export class EncryptedRevisions {
  constructor(private db: Database, readonly only: boolean) {}

  static open(db: Database, mode: boolean | "only", allowOnly: boolean) {
    // Encrypted devices never publish a plaintext inventory. Its revision is
    // immutable. Older relays cannot migrate this generated column to a writable one.
    const only = !!db.query("SELECT 1 FROM pragma_table_xinfo('device_tokens') WHERE name='inventory_revision' AND hidden=2").get();
    if ((only || mode === "only") && !allowOnly) throw new Error("Encrypted-only sync requires WEFT_PASSWORD");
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
          user_id TEXT NOT NULL, library TEXT NOT NULL, seq INTEGER NOT NULL,
          branch TEXT NOT NULL, parent TEXT NOT NULL, id TEXT NOT NULL, bytes BLOB NOT NULL,
          PRIMARY KEY (user_id, library, seq), UNIQUE (user_id, library, id)
        );
        CREATE INDEX IF NOT EXISTS encrypted_heads ON encrypted_revisions(user_id, library, branch, seq);
      `);
    }).immediate());
    if (db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='encrypted_revisions'").get()) {
      return new EncryptedRevisions(db, only || mode === "only");
    }
    if (only) throw new Error("Missing encrypted revisions");
  }

  private position(user: string, library: string, id: string) {
    return this.db.query<{ seq: number }, string[]>(
      "SELECT seq FROM encrypted_revisions WHERE user_id=? AND library=? AND id=?",
    ).get(user, library, id)?.seq;
  }

  since(user: string, library: string, after: string | null, inline = 0) {
    return this.db.transaction(() => {
      const seq = after === null ? 0 : this.position(user, library, after);
      if (seq === undefined) return null;
      // Cap each batch at 128 KiB of ciphertext before base64 encoding.
      const first = Number.isInteger(inline) && inline > 0 && inline <= 128 ? seq + inline : null;
      return this.db.query<Revision & { bytes: Uint8Array | null }, [number | null, string, string, number]>(`
        SELECT id, branch, parent, CASE WHEN seq>=? AND length(bytes)<=1024 THEN bytes END AS bytes
        FROM encrypted_revisions WHERE user_id=? AND library=? AND seq>? ORDER BY seq LIMIT 128
      `).all(first, user, library, seq).map(({ bytes, ...row }) => {
        if (!bytes) return row;
        verify({ id: row.id, bytes });
        return { ...row, packet: Buffer.from(bytes).toString("base64") };
      });
    })();
  }

  read(user: string, library: string, id: string) {
    const row = this.db.query<Stored, string[]>(
      "SELECT library, branch, parent, id, bytes FROM encrypted_revisions WHERE user_id=? AND library=? AND id=?",
    ).get(user, library, id);
    if (row) verify(row);
    return row;
  }

  *export(user: string) {
    for (const row of this.db.query<Stored, [string]>(
      "SELECT library, branch, parent, id, bytes FROM encrypted_revisions WHERE user_id=? ORDER BY library, seq",
    ).iterate(user)) {
      verify(row);
      yield row;
    }
  }

  append(user: string, record: Stored, admit: (growth: number) => Response | null) {
    const { library, branch, parent, id, bytes } = record;
    return withFullDurability(this.db, () => this.db.transaction(() => {
      const head = this.db.query<{ id: string }, string[]>(`
        SELECT id FROM encrypted_revisions WHERE user_id=? AND library=? AND branch=? ORDER BY seq DESC LIMIT 1
      `).get(user, library, branch)?.id;
      const prior = this.read(user, library, id);
      if (prior) return prior.parent === parent && prior.branch === branch ? { id, head } : null;

      const seq = this.db.query<{ next: number }, string[]>(`
        SELECT coalesce(max(seq),0)+1 AS next FROM encrypted_revisions WHERE user_id=? AND library=?
      `).get(user, library)!.next;
      // A draft starts at an existing revision. Only the first branch creates a root.
      if (head || seq === 1) {
        if (parent !== (head ?? "new")) return null;
      } else if (!this.position(user, library, parent)) return null;

      const refusal = admit(bytes.length + REVISION_OVERHEAD);
      if (refusal) return refusal;
      this.db.run(`INSERT INTO encrypted_revisions (user_id, library, seq, branch, parent, id, bytes)
                   VALUES (?, ?, ?, ?, ?, ?, ?)`, [user, library, seq, branch, parent, id, bytes]);
      return { id, head: id };
    }).immediate(), "at-least-FULL");
  }
}

// Account for the fixed IDs, index entries and row overhead, including tiny edits.
export const REVISION_OVERHEAD = 512;

function verify({ id, bytes }: Pick<Stored, "id" | "bytes">) {
  if (new Bun.CryptoHasher("sha256").update(bytes).digest("hex") !== id) {
    throw new Error("Encrypted revision failed its integrity check");
  }
}

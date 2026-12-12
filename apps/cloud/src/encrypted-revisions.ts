import type { Database } from "bun:sqlite";
import { withFullDurability } from "./sqlite-durability";

// One JSON string per writer or private branch. New branches must leave
// room for every reader to submit a complete set of tips in one request.
export const FRONTIER_BYTES = 1024 * 1024;
const MAX_BRANCHES = Math.floor((FRONTIER_BYTES - 1) / 67);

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
    return this.db.query<{ seq: number; branch: string }, string[]>(
      "SELECT seq, branch FROM encrypted_revisions WHERE user_id=? AND library=? AND id=?",
    ).get(user, library, id);
  }

  // Seek once per branch, including branches this reader has never seen.
  // Sequence numbers only order this batch. They never leave the relay.
  since(user: string, library: string, have: string[], inline = 0, mode?: "probe" | "batch") {
    const probe = mode === "probe";
    return this.db.transaction(() => {
      const known = new Map<string, number>();
      for (const id of have) {
        const tip = this.position(user, library, id);
        if (!tip || known.has(tip.branch)) return null;
        known.set(tip.branch, tip.seq);
      }
      const next = this.db.query<{ branch: string }, string[]>(`
        SELECT branch FROM encrypted_revisions WHERE user_id=? AND library=? AND branch>?
        ORDER BY branch LIMIT 1
      `);
      const changes = this.db.query<{ seq: number }, [string, string, string, number, number, number]>(`
        SELECT seq FROM encrypted_revisions WHERE user_id=? AND library=? AND branch=? AND seq>? AND seq<?
        ORDER BY seq LIMIT ?
      `);
      const batch: number[] = [];
      for (let row = next.get(user, library, ""); row; row = next.get(user, library, row.branch)) {
        const missing = changes.all(user, library, row.branch, known.get(row.branch) ?? 0, batch[127] ?? Number.MAX_SAFE_INTEGER, probe ? 1 : 128);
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
      return this.db.query<Revision & { bytes: Uint8Array | null }, [number | null, number, string, string, string]>(`
        SELECT id, branch, parent, CASE WHEN seq>=? AND length(bytes)<=? THEN bytes END AS bytes
        FROM encrypted_revisions WHERE user_id=? AND library=? AND seq IN (SELECT value FROM json_each(?)) ORDER BY seq
      `).all(first, mode === "batch" ? 4096 : 1024, user, library, JSON.stringify(batch)).map(({ bytes, ...row }) => {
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
      } else {
        if (!this.position(user, library, parent)) return null;
        if (seq > MAX_BRANCHES && this.db.query(`
          SELECT DISTINCT branch FROM encrypted_revisions WHERE user_id=? AND library=? LIMIT 1 OFFSET ?
        `).get(user, library, MAX_BRANCHES - 1)) {
          return Response.json({ error: "Too many notebook branches" }, { status: 422 });
        }
      }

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

/** At-rest storage only. Wire bytes remain the original opaque operation. */
import { Database } from "bun:sqlite";
import { deflateSync, inflateSync } from "node:zlib";
import { withFullDurability } from "./sqlite-durability";
import { ensureUsageTriggers } from "./usage-triggers";

const MIN_BYTES = 256;
const MAX_PACKED_INPUT = 32 * 1024 * 1024;
// Require room for the additional SQLite integer and its row-header cost.
const MIN_SAVED = 16;
const BATCH_ROWS = 128;
const BATCH_RAW_BYTES = MAX_PACKED_INPUT;

export type OpStorageColumn = "op" | "stored_op";
export type StoredOp = { op: Uint8Array; rawLength: number | null };

export function opStorageColumn(db: Database): OpStorageColumn {
  const names = db.query<{ name: string }, []>("PRAGMA table_info(page_ops)").all().map(r => r.name);
  const packed = names.includes("stored_op");
  if ((packed && (!names.includes("op_raw_len") || names.includes("op"))) ||
      (!packed && names.includes("op_raw_len") &&
        db.query("SELECT 1 FROM page_ops WHERE op_raw_len IS NOT NULL LIMIT 1").get())) {
    throw new Error("Unknown operation storage layout");
  }
  return packed ? "stored_op" : "op";
}

export function packOp(column: OpStorageColumn, op: Uint8Array): StoredOp {
  if (column === "stored_op" && op.byteLength >= MIN_BYTES && op.byteLength <= MAX_PACKED_INPUT) {
    const packed = deflateSync(op, { level: 1 });
    if (packed.byteLength + MIN_SAVED <= op.byteLength) {
      return { op: packed, rawLength: op.byteLength };
    }
  }
  return { op, rawLength: null };
}

/** Preserve the pre-existing logical byte limits even in packed layout. */
export function opUsageSize(column: OpStorageColumn, prefix: "" | "NEW." | "OLD." = ""): string {
  return column === "stored_op"
    ? `COALESCE(${prefix}op_raw_len, LENGTH(${prefix}stored_op))` : `LENGTH(${prefix}op)`;
}

function replaceOpUsageTriggers(db: Database, column: OpStorageColumn): void {
  for (const event of ["ai", "ad", "au"]) db.run(`DROP TRIGGER IF EXISTS page_ops_usage_${event}`);
  ensureUsageTriggers(db, "page_ops", "created", opUsageSize(column, "OLD."), opUsageSize(column, "NEW."));
}

export function storedOpSelect(column: OpStorageColumn): string {
  return column === "stored_op" ? "stored_op AS op, op_raw_len AS rawLength" : "op, NULL AS rawLength";
}

export function readStoredOp({ op, rawLength }: StoredOp): Uint8Array {
  if (rawLength === null) return new Uint8Array(op);
  if (!Number.isSafeInteger(rawLength) || rawLength < MIN_BYTES || rawLength > MAX_PACKED_INPUT ||
      op.byteLength + MIN_SAVED > rawLength) throw new Error("Invalid packed operation length");
  // The Node types omit the info:true overload returned by Bun/Node.
  const { buffer, engine } = inflateSync(op, { maxOutputLength: rawLength, info: true }) as unknown as {
    buffer: Uint8Array; engine: { bytesWritten: number };
  };
  if (buffer.byteLength !== rawLength || engine.bytesWritten !== op.byteLength) {
    throw new Error("Packed operation length mismatch");
  }
  return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
}

/** Offline maintenance on an initialized database with every relay stopped.
 * Layout and each row batch commit separately; interrupted work can resume.
 * The renamed column prevents pre-reader binaries from starting on packed data.
 */
export function rewriteOpStorage(dbPath: string, mode: "pack" | "unpack"): { rows: number; payloadBytesSaved: number } {
  if (dbPath === ":memory:") throw new Error("A stopped, file-backed relay database is required");
  const db = new Database(dbPath, { readwrite: true, create: false });
  try {
    return withFullDurability(db, () => {
      let changed = 0, payloadBytesSaved = 0;
      const column = opStorageColumn(db);
      if (column === "op") {
        if (mode === "unpack") return { rows: changed, payloadBytesSaved };
        db.transaction(() => {
          db.run("ALTER TABLE page_ops RENAME COLUMN op TO stored_op");
          if (!db.query("SELECT 1 FROM pragma_table_info('page_ops') WHERE name='op_raw_len'").get()) {
            db.run("ALTER TABLE page_ops ADD COLUMN op_raw_len INTEGER");
          }
          replaceOpUsageTriggers(db, "stored_op");
        }).immediate();
      }
      const filter = mode === "pack" ? `op_raw_len IS NULL AND length(stored_op) BETWEEN ${MIN_BYTES} AND ${MAX_PACKED_INPUT}`
        : "op_raw_len IS NOT NULL";
      const next = db.query<{ seq: number; bytes: number }, [number]>(
        `SELECT seq, ${opUsageSize("stored_op")} AS bytes FROM page_ops WHERE seq>? AND ${filter} ORDER BY seq LIMIT ${BATCH_ROWS}`,
      );
      const read = db.query<StoredOp, [number]>(`SELECT ${storedOpSelect("stored_op")} FROM page_ops WHERE seq=?`);
      const update = db.query("UPDATE page_ops SET stored_op=?, op_raw_len=? WHERE seq=?");
      let cursor = 0;
      const batch = db.transaction(() => {
        const rows = next.all(cursor); // sequence/length metadata only
        let bytes = 0;
        for (const row of rows) {
          if (bytes && bytes + row.bytes > BATCH_RAW_BYTES) break;
          bytes += row.bytes;
          const { seq } = row;
          const original = read.get(seq)!;
          const stored = mode === "pack" ? packOp("stored_op", original.op) : { op: readStoredOp(original), rawLength: null };
          if (mode === "unpack" || stored.rawLength !== null) {
            update.run(stored.op, stored.rawLength, seq);
            changed++;
            payloadBytesSaved += original.op.byteLength - stored.op.byteLength;
          }
          cursor = seq;
        }
        return rows.length;
      });
      while (batch.immediate()) { /* bounded transaction per batch */ }
      if (mode === "unpack") db.transaction(() => {
        if (db.query("SELECT 1 FROM page_ops WHERE op_raw_len IS NOT NULL LIMIT 1").get()) {
          throw new Error("Compressed operations remain; the raw layout is not safe");
        }
        // Leaving the empty nullable column avoids rewriting the whole table.
        db.run("ALTER TABLE page_ops RENAME COLUMN stored_op TO op");
        replaceOpUsageTriggers(db, "op");
      }).immediate();
      return { rows: changed, payloadBytesSaved };
    }, "at-least-FULL");
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  const [mode, path, ...extra] = Bun.argv.slice(2);
  if ((mode !== "pack" && mode !== "unpack") || !path || extra.length) {
    console.error("Usage (stop the relay first): bun apps/cloud/src/op-storage.ts (pack|unpack) /path/to/weft.db");
    process.exit(2);
  }
  console.log(JSON.stringify(rewriteOpStorage(path, mode)));
}

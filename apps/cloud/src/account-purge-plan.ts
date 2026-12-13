import type { Database } from "bun:sqlite";
import { win32 } from "node:path";
import { EncryptedRevisions } from "./encrypted-revisions";

// Dependent delete triggers run before their derived metadata is cleared.
// In particular asset/overlay/snapshot deletes recreate recovery_epochs.
export const ACCOUNT_PURGE_ORDER = [
  "device_tokens", "api_keys", "device_doc_manifests", "device_excluded_present",
  "sync_exclusions", "web_opens", "documents", "failure_reports", "changes",
  "templates", "thumbnails", "overlays", "assets", "page_asset_lineage", "page_asset_observations",
  "pages", "page_floors", "page_ops", "page_snapshots", "page_native_observations", "page_legacy_snapshot_recovery", "files", "user_quotas",
  "recovery_imports", "duplicate_recoveries", "document_imports", "recovery_epochs", "user_usage",
] as const;
// Guarded publications may add these tables even when disabled at runtime.
const RECEIPT_TABLES = {
  page_op_batch_receipts: ["batch_id", "first_seq", "last_seq"],
  page_snapshot_receipts: ["publication_id", "base_seq", "seq", "merged"],
  page_native_branch_receipts: ["capture_id", "op_seq", "snapshot_seq", "merged"],
} as const;
type ReceiptTable = keyof typeof RECEIPT_TABLES;
const RECEIPT_NAMES = Object.keys(RECEIPT_TABLES) as ReceiptTable[];

export function accountReceiptTables(db: Database): ReceiptTable[] {
  return RECEIPT_NAMES.filter(table => {
    const info = db.query<{ type: string; wr: number }, [string]>(
      "SELECT type, wr FROM pragma_table_list WHERE schema='main' AND name=?",
    ).get(table);
    if (!info) return false;
    const [id, ...seqs] = RECEIPT_TABLES[table];
    const expected = ["user_id", "doc", "page", id, "request_hash", ...seqs];
    const columns = db.query<{
      name: string; type: string; pk: number; nn: number; hidden: number; dflt_value: string | null;
    }, [string]>(
      `SELECT name, type, pk, "notnull" AS nn, hidden, dflt_value FROM pragma_table_xinfo(?, 'main') ORDER BY cid`,
    ).all(table);
    if (info.type !== "table" || !info.wr || columns.length !== expected.length || columns.some((col, i) =>
      col.name !== expected[i] || col.type !== (i < 5 ? "TEXT" : "INTEGER") ||
      col.pk !== (i < 4 ? i + 1 : 0) || col.nn !== 1 || col.hidden !== 0 || col.dflt_value !== null
    ) || db.query("SELECT 1 FROM pragma_foreign_key_list(?, 'main')").get(table)) {
      throw new Error("Relay receipt schema changed; review account purge inventory");
    }
    return true;
  });
}

const OPTIONAL_TABLES = ["document_retention", "encrypted_revisions"] as const;
export function optionalAccountTables(db: Database) {
  return OPTIONAL_TABLES.filter(table => db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table));
}

// A relay rolled back after paired sync still owns these rows.
const NATIVE_INK_TABLES = [
  "page_native_ink_origin_receipts", "page_native_ink_origin_seen", "page_native_ink_reanchors",
  "page_native_ink_origin_bases", "page_native_ink_origins",
] as const;
type NativeInkTable = typeof NATIVE_INK_TABLES[number];

export function accountNativeInkTables(db: Database): NativeInkTable[] {
  return NATIVE_INK_TABLES.filter(table => {
    const info = db.query<{ type: string; wr: number; sql: string | null }, [string]>(
      `SELECT type, wr, (SELECT sql FROM main.sqlite_schema WHERE type='table' AND name=entry.name) AS sql
       FROM pragma_table_list AS entry WHERE schema='main' AND name=?`,
    ).get(table);
    if (!info) return false;
    const key = db.query<{ name: string; type: string; nn: number }, [string]>(
      `SELECT name, type, "notnull" AS nn FROM pragma_table_xinfo(?, 'main')
       WHERE pk BETWEEN 1 AND 3 AND hidden=0 ORDER BY pk`,
    ).all(table);
    const names = ["user_id", "doc", "page"];
    if (info.type !== "table" || !info.wr || !info.sql || /\bcollate\b/i.test(info.sql) || key.length !== names.length ||
        key.some((column, i) => column.name !== names[i] || column.type !== "TEXT" || column.nn !== 1) ||
        db.query("SELECT 1 FROM pragma_foreign_key_list(?, 'main')").get(table)) {
      throw new Error("Relay native ink schema changed; review account purge inventory");
    }
    return true;
  });
}

// Older encrypted previews also created the full page schema. Keep those
// tables in the purge inventory until that database has been replaced.
export function hasBlobStore(db: Database) {
  return !EncryptedRevisions.isOnly(db) || !!db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='files'").get();
}

const SEALED_TABLES = ["device_tokens", "api_keys", "encrypted_revisions", "user_quotas", "user_usage"] as const;
const PURGE_TABLES = ["account_purge_fences", "account_purge_files", "account_manual_deletions"];

export function accountTables(db: Database) {
  if (!hasBlobStore(db)) return SEALED_TABLES;
  return [...ACCOUNT_PURGE_ORDER, ...accountReceiptTables(db), ...accountNativeInkTables(db), ...optionalAccountTables(db)];
}

const REQUIRED_TABLES = [...ACCOUNT_PURGE_ORDER, "config"];
const TABLES = new Set<string>([...REQUIRED_TABLES, ...RECEIPT_NAMES, ...NATIVE_INK_TABLES, ...OPTIONAL_TABLES, ...PURGE_TABLES]);

interface RelayAccountPurgePlan {
  rows: ReadonlyArray<{ table: typeof ACCOUNT_PURGE_ORDER[number] | ReceiptTable | NativeInkTable | typeof OPTIONAL_TABLES[number]; count: number }>;
  blobs: ReadonlyArray<{ folder: "" | "snapshots" | "capsules"; name: string }>;
}

/** Read-only account inventory. A plan alone is never authorization to delete.
 * Rebuild it under the write fence when implementing an actual purge worker.
 * Blob keys are relative to this relay's data directory, never stored paths. */
export function planRelayAccountPurge(db: Database, userId: string): RelayAccountPurgePlan {
  if (userId.length === 0) throw new Error("Account ID is required");
  return db.transaction(() => {
    const tables = db.query<{ name: string }, []>(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT GLOB 'sqlite_*'",
    ).all().map(({ name }) => name);
    // Require explicit ownership review for migrations, including tables
    // whose account keys do not happen to be named user_id.
    const legacy = hasBlobStore(db);
    const required = legacy ? REQUIRED_TABLES : [...SEALED_TABLES, "config"];
    const allowed = legacy ? TABLES : new Set([...required, ...PURGE_TABLES]);
    if (required.some(name => !tables.includes(name)) || tables.some(name => !allowed.has(name))) {
      throw new Error("Relay schema changed; review account purge inventory");
    }

    // Run after parent page history so trigger-owned receipts go first, then
    // explicitly sweep orphan receipts whose page stream is already absent.
    const rows = accountTables(db).map(table => ({
      table,
      count: db.query<{ count: number }, [string]>(
        `SELECT COUNT(*) AS count FROM ${table} WHERE user_id = ?`,
      ).get(userId)!.count,
    }));
    if (!legacy) return { rows, blobs: [] };
    const blobs: { folder: "" | "snapshots" | "capsules"; name: string }[] = db.query<{ folder: "" | "snapshots"; path: string }, [string]>(
      `SELECT '' AS folder, path FROM files WHERE user_id = ?1
       UNION ALL SELECT 'snapshots', path FROM page_snapshots WHERE user_id = ?1`,
    ).all(userId).map(({ folder, path }) => {
      const name = win32.basename(path);
      if (name.length !== 64 || /[^0-9a-f]/.test(name)) throw new Error("Invalid stored relay blob name");
      return { folder, name };
    });
    if (db.query("SELECT 1 FROM pragma_table_info('document_retention') WHERE name='capsule_id'").get()) {
      for (const { name } of db.query<{ name: string }, [string]>(
        "SELECT capsule_id AS name FROM document_retention WHERE user_id=? AND capsule_id IS NOT NULL",
      ).iterate(userId)) {
        if (!/^[0-9a-f]{64}$/.test(name)) throw new Error("Invalid queued cold capsule identifier");
        blobs.push({ folder: "capsules", name });
      }
    }
    return { rows, blobs };
  })();
}

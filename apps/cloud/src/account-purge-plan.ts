import type { Database } from "bun:sqlite";

// Revision deletion updates the meter, so remove the meter last.
export const billingTables = ["creem_checkouts", "creem_subscriptions", "creem_invoice_reversals"] as const;
export const accountTables = ["device_tokens", "api_keys", "encrypted_revisions", "sync_window", "library_access", "encrypted_covers", "user_quotas", ...billingTables, "user_usage"] as const;
const required = [...accountTables.filter(name => name !== "sync_window" && name !== "library_access" && name !== "encrypted_covers" && !name.startsWith("creem_")), "config"];
const allowed = new Set([...accountTables, "config", "account_purge_fences", "account_manual_deletions"]);

// Early encrypted-only builds created these unused tables. They can stay in
// a marked database only while empty. Never adopt a mixed library or silently
// omit external files from an export, backup or account deletion.
const emptyTables = new Set([
  "account_purge_files", "device_doc_manifests", "device_excluded_present", "sync_exclusions", "web_opens",
  "documents", "failure_reports", "changes", "templates", "thumbnails", "overlays", "assets",
  "page_asset_lineage", "page_asset_observations", "pages", "page_floors", "page_ops", "page_snapshots",
  "page_native_observations", "page_legacy_snapshot_recovery", "files", "recovery_imports",
  "duplicate_recoveries", "document_imports", "recovery_epochs", "document_retention",
  "page_op_batch_receipts", "page_snapshot_receipts", "page_native_branch_receipts",
  "page_native_ink_origin_receipts", "page_native_ink_origin_seen", "page_native_ink_reanchors",
  "page_native_ink_origin_bases", "page_native_ink_origins",
]);

export function checkAccountTables(db: Database, initializing = false) {
  const tables = db.query<{ name: string }, []>(
    "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*'",
  ).all().map(({ name }) => name);
  // Encrypted snapshots from before billing have no subscription tables.
  // A partially lost ledger must never look like a new Free account.
  if ((billingTables.some(name => tables.includes(name)) || tables.includes("config") &&
      db.query("SELECT 1 FROM config WHERE key='creem_billing_scope'").get()) &&
      billingTables.some(name => !tables.includes(name))) throw Error("Incomplete Creem billing ledger");
  for (const name of tables) {
    if (allowed.has(name)) continue;
    if (!emptyTables.has(name)) throw new Error("Relay schema changed; review account purge inventory");
    if (db.query(`SELECT 1 FROM ${name} LIMIT 1`).get()) {
      throw new Error("Unexpected unencrypted data or external files. Use the previous release and offline migration.");
    }
  }
  if (!initializing && required.some(name => !tables.includes(name))) {
    throw new Error("Relay schema changed; review account purge inventory");
  }
  return accountTables.filter(table => tables.includes(table));
}

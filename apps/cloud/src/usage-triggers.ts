import type { Database } from "bun:sqlite";

/** Inputs are internal table names and SQL size expressions, never user data. */
export function ensureUsageTriggers(
  db: Database, table: string, storageClass: "created" | "sources", oldSize: string, newSize: string,
): void {
  db.run(`CREATE TRIGGER IF NOT EXISTS ${table}_usage_ai AFTER INSERT ON ${table} BEGIN
      INSERT INTO user_usage(user_id, class, bytes) VALUES (NEW.user_id, '${storageClass}', ${newSize})
      ON CONFLICT(user_id, class) DO UPDATE SET bytes = bytes + (${newSize});
    END`);
  db.run(`CREATE TRIGGER IF NOT EXISTS ${table}_usage_ad AFTER DELETE ON ${table} BEGIN
      UPDATE user_usage SET bytes = max(0, bytes - (${oldSize})) WHERE user_id = OLD.user_id AND class = '${storageClass}';
    END`);
  // ON CONFLICT DO UPDATE needs the net delta. INSERT OR REPLACE invokes
  // delete+insert; recursive triggers are enabled on the relay connection.
  db.run(`CREATE TRIGGER IF NOT EXISTS ${table}_usage_au AFTER UPDATE ON ${table} BEGIN
      UPDATE user_usage SET bytes = max(0, bytes - (${oldSize}) + (${newSize})) WHERE user_id = NEW.user_id AND class = '${storageClass}';
    END`);
}

import { SQL } from "bun";
import { join } from "node:path";

/** Keep every connection on the explicit deployment, including private Unix sockets. */
export function postgres(address: string, max = 8): SQL {
  const url = URL.parse(address);
  if (!url || !["postgresql:", "postgres:"].includes(url.protocol) || !url.username || url.pathname.length < 2) {
    throw Error("Set WEFT_DATABASE_URL to an explicit PostgreSQL database");
  }
  const host = url.searchParams.get("host");
  if (host && (!host.startsWith("/") || host.includes("\0"))) throw Error("Expected an absolute PostgreSQL socket directory");
  url.searchParams.delete("host");
  return new SQL(url, {
    // Reserved connections hold the serving and backup advisory locks.
    // A client idle timer would silently drop these during a long physical
    // backup or even on a quiet relay. Owners close their pools explicitly.
    adapter: "postgres", max, connectionTimeout: 5, idleTimeout: 0, maxLifetime: 0,
    ...(host && { path: join(host, ".s.PGSQL." + (url.port || "5432")) }),
    connection: {
      application_name: "weft", synchronous_commit: "on", lock_timeout: "10s",
      statement_timeout: "60s", idle_in_transaction_session_timeout: "90s",
    },
  });
}

export async function checkPostgres(sql: SQL) {
  const [server] = await sql`SELECT current_setting('server_version_num')::int AS version,
    current_setting('fsync') AS fsync, current_setting('full_page_writes') AS full_pages,
    current_setting('synchronous_commit') AS sync`;
  if (server.version < 180000 || server.version >= 190000 || server.fsync !== "on" ||
      server.full_pages !== "on" || server.sync !== "on") {
    throw Error("Weft requires PostgreSQL 18 with fsync, full_page_writes and synchronous_commit enabled");
  }
}

/** Dedicate a single connection to each operation, including a single query.
 * Under contention a pipelined query can wait indefinitely in Bun's pool
 * while other callers reserve transactions. Reuse a caller's transaction
 * when present, so nested checks neither queue nor observe another owner. */
export function withinTransaction<T>(pool: SQL, active: SQL, work: (tx: SQL) => Promise<T>): Promise<T> {
  return active === pool ? pool.begin(work) : work(active);
}

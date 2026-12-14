import type { libraryUpgrades } from "./library-upgrades";
import { constants, Database } from "bun:sqlite";
import { chmodSync, copyFileSync, existsSync, linkSync, realpathSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { EncryptedRevisions, REVISION_OVERHEAD, type Recovery } from "./encrypted-revisions";
import { hasStorageHeadroom, requireStorageHeadroom } from "./storage-headroom";
import { creemLedger } from "./creem-billing";
import { SyncWindow, type WindowBilling } from "./sync-window";
import { BACKUP_SERIES, publishBackup, syncPath, verifyRestoredHistory } from "./backup";
import { guardDeletionLedgerStartup, RESTORE_LEDGER_KEY, RESTORE_WITNESS_KEY, type WitnessSnapshot } from "./offline-restore-ledger";
import { durableAccountWrite, initAccountPurge, isAccountFenced, stageAccountPurge } from "./account-purge";

const binding = (db: Database, key: string) =>
  db.query<{ value: string }, [string]>("SELECT value FROM config WHERE key=?").get(key)?.value;

function encryptedToken(prefix: "che_" | "chs_") {
  return prefix + Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
}

// Keep the short preview shown in Settings. A downgraded relay compares
// raw credentials and cannot recognize this pairing as a plaintext client.
function encryptedVerifier(token: string) {
  return token.slice(0, 12) + new Bun.CryptoHasher("sha256").update(token).digest("hex") + token.slice(-4);
}

export class CloudStore {
  private readonly db: Database;
  private readonly dbPath: string;
  private readonly deletionHolds = new Set<string>();
  private storageReserve = 0;
  readonly encrypted: EncryptedRevisions;
  upgrades: ReturnType<typeof libraryUpgrades>;
  readonly creem: ReturnType<typeof creemLedger>;
  recovery?: Recovery;

  constructor(path = ":memory:") {
    this.dbPath = path === ":memory:" ? path : resolve(path);
    if (this.dbPath !== ":memory:") EncryptedRevisions.preflight(this.dbPath);
    this.db = new Database(this.dbPath);
    try {
      this.encrypted = EncryptedRevisions.open(this.db);
      if (this.dbPath !== ":memory:") {
        // Existing backup and deletion-witness tools expect this mount marker.
        mkdirSync(this.dbPath + "-files", { recursive: true });
        this.db.run("PRAGMA journal_mode = WAL");
        this.db.run("PRAGMA synchronous = NORMAL");
        this.db.run("PRAGMA busy_timeout = 5000");
        this.db.run("PRAGMA cache_size = -64000");
        this.db.run("PRAGMA mmap_size = 268435456");
      }
      this.initAccounts();
      this.creem = creemLedger(this.db);
      initAccountPurge(this.db);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private initAccounts() {
    this.db.run("PRAGMA recursive_triggers = ON");
    this.db.transaction(() => {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS api_keys (
          id TEXT PRIMARY KEY, key TEXT NOT NULL UNIQUE CHECK(key GLOB 'chs_*'),
          user_id TEXT NOT NULL, label TEXT NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS api_keys_user ON api_keys(user_id);
        CREATE TABLE IF NOT EXISTS user_quotas (user_id TEXT NOT NULL PRIMARY KEY, created_bytes INTEGER);
        CREATE TABLE IF NOT EXISTS user_usage (
          user_id TEXT NOT NULL, class TEXT NOT NULL, bytes INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (user_id, class)
        );

        -- Every revision, including encrypted source material, is charged once.
        CREATE TRIGGER IF NOT EXISTS encrypted_revisions_usage_ai AFTER INSERT ON encrypted_revisions BEGIN
          INSERT INTO user_usage(user_id, class, bytes) VALUES (NEW.user_id, 'created', length(NEW.bytes) + ${REVISION_OVERHEAD})
          ON CONFLICT(user_id, class) DO UPDATE SET bytes = bytes + excluded.bytes;
        END;
        CREATE TRIGGER IF NOT EXISTS encrypted_revisions_usage_ad AFTER DELETE ON encrypted_revisions BEGIN
          UPDATE user_usage SET bytes = max(0, bytes - length(OLD.bytes) - ${REVISION_OVERHEAD})
            WHERE user_id = OLD.user_id AND class = 'created';
        END;
        CREATE TRIGGER IF NOT EXISTS encrypted_revisions_usage_au AFTER UPDATE ON encrypted_revisions BEGIN
          UPDATE user_usage SET bytes = max(0, bytes - length(OLD.bytes) + length(NEW.bytes))
            WHERE user_id = NEW.user_id AND class = 'created';
        END;

        DELETE FROM user_usage;
        INSERT INTO user_usage(user_id, class, bytes)
          SELECT user_id, 'created', SUM(length(bytes) + ${REVISION_OVERHEAD})
          FROM encrypted_revisions GROUP BY user_id;
      `);
      this.db.run("INSERT OR IGNORE INTO config(key,value) VALUES (?,?)", [BACKUP_SERIES, crypto.randomUUID()]);
    }).immediate();
  }

  isAccountFenced(userId: string): boolean {
    return this.deletionHolds.has(userId) || isAccountFenced(this.db, userId);
  }

  holdAccountDeletion(userId: string): void {
    this.deletionHolds.add(userId);
  }

  releaseAccountDeletion(userId: string): void {
    this.deletionHolds.delete(userId);
  }

  guardDeletionLedgerStartup(env: NodeJS.ProcessEnv, witness?: WitnessSnapshot): void {
    try {
      guardDeletionLedgerStartup(this.db, this.dbPath, this.dbPath + "-files", env, witness);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  stageAccountPurge(userId: string, providerTag?: string): void {
    this.encrypted.expireUploads(userId);
    stageAccountPurge(this.db, userId, providerTag);
    this.upgrades?.purge(userId);
  }

  // Trust only the explicitly configured, independently restored deployment.
  // Account identity, access and revocation always come from the live store.
  mount(path?: string) {
    if (!path) {
      if (this.encrypted.markers().length) throw Error("Missing recovery snapshot");
      return;
    }
    this.recovery = this.openRecovery(path);
  }

  /** Only called between account exports. A freeze always needs current
   * tablet proof in addition to the independently verified copy. */
  refreshRecovery(archive: string) {
    const prior = this.recovery;
    if (!prior) throw Error("Missing recovery snapshot");
    prior.verify();
    if (prior.path.startsWith(dirname(realpathSync(archive)) + sep)) throw Error("Keep recovery outside backup rotation");
    const parent = dirname(prior.path);
    const backup = join(archive, "weft.db");
    requireStorageHeadroom(parent, this.storageReserve, lstatSync(backup).size);
    const stage = mkdtempSync(join(parent, ".window-"));
    let retainPrevious = false;
    try {
      const file = join(stage, "relay.db");
      copyFileSync(backup, file);
      chmodSync(file, 0o400);
      syncPath(file);
      // Close the trial reader before the rename. SQLite may still use
      // the original path even for a read-only connection.
      this.openRecovery(file, archive).close();
      const rollback = join(stage, "previous.db");
      prior.verify();
      linkSync(prior.path, rollback);
      renameSync(file, prior.path);
      let next;
      try {
        syncPath(parent);
        next = this.openRecovery(prior.path);
      } catch (error) {
        // A second filesystem error must not unlink the previous snapshot.
        retainPrevious = true;
        renameSync(rollback, prior.path);
        retainPrevious = false;
        syncPath(parent);
        throw error;
      }
      // Preserve the handle shared with SyncWindow and its active proofs.
      prior.close();
      Object.assign(prior, next);
    } finally {
      if (!retainPrevious) rmSync(stage, { recursive: true, force: true });
    }
  }

  private openRecovery(path: string, archive?: string): Recovery {
    if (!isAbsolute(path)) throw Error("Expected an absolute path to the recovery snapshot");
    const file = lstatSync(path, { bigint: true });
    const live = statSync(this.dbPath, { bigint: true });
    if (!file.isFile() || file.dev === live.dev && file.ino === live.ino) throw Error("Invalid recovery file");
    const verify = () => {
      const next = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      if (!next?.isFile() || next.dev !== file.dev || next.ino !== file.ino || next.size !== file.size ||
          next.mtimeNs !== file.mtimeNs || ["-wal", "-journal"].some(ext => lstatSync(path + ext, { throwIfNoEntry: false })?.size)) {
        throw Error("Recovery mount changed");
      }
    };
    verify();
    const source = new Database(pathToFileURL(path).href + "?immutable=1", constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI);
    try {
      if (!binding(this.db, RESTORE_LEDGER_KEY) ||
          [RESTORE_LEDGER_KEY, RESTORE_WITNESS_KEY].some(key => binding(source, key) !== binding(this.db, key))) {
        throw Error("Wrong recovery deployment");
      }
      if (archive) {
        if (binding(source, BACKUP_SERIES) !== binding(this.db, BACKUP_SERIES)) throw Error("Wrong backup series");
        verifyRestoredHistory(source, archive);
      }
      const log = EncryptedRevisions.open(source, true);
      const recovery = { log, path: realpathSync(path), verify, close: () => source.close() };
      verify();
      this.encrypted.reclaim(recovery);
      return recovery;
    } catch (error) {
      source.close();
      throw error;
    }
  }

  syncWindow(hosted: boolean, billing?: WindowBilling) {
    return new SyncWindow(this.db, this.encrypted, this.recovery, process.env, hosted, billing);
  }

  close(): void {
    this.recovery?.close();
    this.db.close();
  }

  setStorageHeadroom(reserve: number): void {
    this.storageReserve = reserve;
  }

  hasDatabaseHeadroom(incoming = 0, extraReserve = 0): boolean {
    return this.dbPath === ":memory:" || (
      hasStorageHeadroom(this.dbPath, this.storageReserve + extraReserve, incoming) &&
      hasStorageHeadroom(dirname(this.dbPath), this.storageReserve + extraReserve, incoming)
    );
  }

  manualDeletion(user: string, providerTag: string): { completed: boolean } | null {
    const row = this.db.query<{ completed_at: number | null }, [string, string]>(
      "SELECT completed_at FROM account_manual_deletions WHERE user_id=? AND provider_tag=?",
    ).get(user, providerTag);
    return row ? { completed: row.completed_at !== null } : null;
  }

  dueManualDeletions(providerTag: string, now: number): string[] {
    return this.db.query<{ user_id: string }, [string, number]>(
      "SELECT user_id FROM account_manual_deletions WHERE provider_tag=? AND completed_at IS NULL AND due_at<=? ORDER BY due_at LIMIT 4",
    ).all(providerTag, now).map(({ user_id }) => user_id);
  }

  claimManualDeletion(user: string, providerTag: string, now: number, base: number): boolean {
    // Claim only an explicitly pending, fenced subject. The timed claim keeps
    // concurrent or restarted workers bounded; provider deletion is idempotent.
    return this.db.query<{ attempts: number }, [number, number, string, number, string]>(`
      UPDATE account_manual_deletions
      SET due_at = ?1 + min(3600000, ?2 * (1 << min(attempts, 7))), attempts=attempts+1
      WHERE user_id=?3 AND completed_at IS NULL AND due_at<=?4 AND provider_tag=?5
      AND EXISTS (SELECT 1 FROM account_purge_fences WHERE user_id=?3)
      RETURNING attempts
    `).get(now, base, user, now, providerTag) !== null;
  }

  completeManualDeletion(user: string, providerTag: string): void {
    durableAccountWrite(this.db, () => this.db.run(
      "UPDATE account_manual_deletions SET completed_at=? WHERE user_id=? AND provider_tag=? AND completed_at IS NULL",
      [Date.now(), user, providerTag],
    ));
  }

  usageTotal(user: string): number {
    const row = this.db
      .query(
        "SELECT COALESCE(SUM(bytes), 0) AS total FROM user_usage WHERE user_id=?",
      )
      .get(user) as { total: number };
    return row.total;
  }

  usageAllUsers(): { user: string; bytes: number }[] {
    return this.db
      .query<{ user: string; bytes: number }, []>(
        `SELECT user_id AS user, SUM(bytes) AS bytes FROM user_usage
                 GROUP BY user_id ORDER BY bytes DESC`,
      )
      .all();
  }

  totalUsageBytes(): number {
    const row = this.db
      .query("SELECT COALESCE(SUM(bytes), 0) AS total FROM user_usage")
      .get() as { total: number };
    return row.total;
  }

  /** Null uses the deployment default. Zero explicitly removes the limit. */
  userQuotaOverride(user: string): number | null {
    return this.db.query<{ created_bytes: number | null }, [string]>(
      "SELECT created_bytes FROM user_quotas WHERE user_id=?",
    ).get(user)?.created_bytes ?? null;
  }

  setUserQuota(user: string, bytes: number | null): void {
    if (bytes === null) {
      this.db.run("DELETE FROM user_quotas WHERE user_id=?", [user]);
      return;
    }
    this.db.run(`INSERT INTO user_quotas (user_id, created_bytes) VALUES (?,?)
      ON CONFLICT(user_id) DO UPDATE SET created_bytes=excluded.created_bytes`, [user, bytes]);
  }

  /** A separate read-only connection holds a stable WAL read snapshot
   * without pinning a transaction on the relay's normal writer. */
  openAccountExportSnapshot() {
    const path = this.dbPath;
    if (path === ":memory:") throw new Error("Export snapshot requires a file-backed database");
    const reader = new Database(path, { readonly: true });
    const walSize = () => statSync(path + "-wal", { throwIfNoEntry: false })?.size ?? 0;
    try {
      reader.run("BEGIN");
      // BEGIN is deferred; this read pins the view before the first TAR byte.
      reader.query("SELECT 1 FROM config LIMIT 1").get();
      const initialSize = walSize();
      return {
        revisions: EncryptedRevisions.open(reader, true),
        canContinue: () => walSize() - initialSize < 128 * 1024 * 1024,
        close: () => reader.close(),
      };
    } catch (error) {
      reader.close();
      throw error;
    }
  }

  /**
   * Stable high-entropy secret for signing self-host session JWTs. Generated
   * once and persisted, so it survives restarts and is NEVER derived from the
   * login password (a low-entropy human password must not double as a signing
   * key). An operator can still pin it explicitly via WEFT_JWT_SECRET.
   */
  getOrCreateJwtSecret(): string {
    const row = this.db
      .query("SELECT value FROM config WHERE key=?")
      .get("jwt_secret") as { value: string } | null;
    if (row) return row.value;
    const secret = `${crypto.randomUUID()}${crypto.randomUUID()}`.replaceAll(
      "-",
      "",
    );
    this.db.run("INSERT INTO config (key, value) VALUES (?, ?)", [
      "jwt_secret",
      secret,
    ]);
    return secret;
  }

  mintDeviceToken(userId: string, label: string): string {
    const token = encryptedToken("che_");
    this.db.run(
      "INSERT INTO device_tokens (token, id, user_id, label, created_at) VALUES (?,?,?,?,?)",
      [encryptedVerifier(token), crypto.randomUUID(), userId, label, Date.now()],
    );
    return token;
  }

  mintApiKey(userId: string, label: string) {
    const id = crypto.randomUUID();
    const key = encryptedToken("chs_");
    this.db.run("INSERT INTO api_keys (id, key, user_id, label, created_at) VALUES (?,?,?,?,?)",
      [id, encryptedVerifier(key), userId, label, Date.now()]);
    return { id, key };
  }

  deviceId(token: string) {
    return this.db.query<{ id: string }, [string]>("SELECT id FROM device_tokens WHERE token=?").get(encryptedVerifier(token))?.id;
  }

  // The verifier contains the SHA-256 digest between the two preview fragments.
  hasDeviceGrant(user: string, digest: string) {
    return !!this.db.query("SELECT 1 FROM device_tokens WHERE user_id=? AND substr(token,13,64)=?").get(user, digest);
  }

  userForDeviceToken(token: string) {
    return token.startsWith("che_") ? this.lookup("device_tokens", token) : null;
  }

  userForApiKey(key: string) {
    return key.startsWith("chs_") ? this.lookup("api_keys", key) : null;
  }

  private lookup(table: "device_tokens" | "api_keys", credential: string): string | null {
    const field = table === "device_tokens" ? "token" : "key";
    const verifier = encryptedVerifier(credential);
    const row = this.db.query<{ user_id: string }, [string]>(
      `SELECT user_id FROM ${table} WHERE ${field}=?`,
    ).get(verifier);
    if (!row) return null;
    // Throttle the last-used update to one write per minute.
    const now = Date.now();
    this.db.run(`UPDATE ${table} SET last_used_at=? WHERE ${field}=? AND (last_used_at IS NULL OR last_used_at < ?)`,
      [now, verifier, now - 60_000]);
    return row.user_id;
  }

  /** Existing relay enrollment, without reading raw device credentials. */
  hasPairedDevice(userId: string): boolean {
    return !!this.db.query("SELECT 1 FROM device_tokens WHERE user_id=? LIMIT 1").get(userId);
  }

  pruneStaleDeviceTokens(maxAgeMs = 30 * 24 * 60 * 60 * 1000): number {
    return this.db.run("DELETE FROM device_tokens WHERE COALESCE(last_used_at, created_at) < ?",
      [Date.now() - maxAgeMs]).changes;
  }

  private accessList(user: string, table: "device_tokens" | "api_keys") {
    const field = table === "device_tokens" ? "token" : "key";
    return this.db.query<{
      id: string; label: string; preview: string; createdAt: number; lastUsedAt: number | null;
    }, [string]>(`
      SELECT id, label, created_at AS createdAt, last_used_at AS lastUsedAt,
             substr(${field}, 1, 12) || '…' || substr(${field}, -4) AS preview
      FROM ${table} WHERE user_id=? ORDER BY created_at DESC
    `).all(user);
  }

  listDeviceTokens(user: string) {
    return this.accessList(user, "device_tokens");
  }

  listApiKeys(user: string) {
    return this.accessList(user, "api_keys");
  }

  revokeDeviceToken(userId: string, id: string) {
    return this.db.run("DELETE FROM device_tokens WHERE id=? AND user_id=?", [id, userId]).changes > 0;
  }

  revokeApiKey(userId: string, id: string) {
    return this.db.run("DELETE FROM api_keys WHERE id=? AND user_id=?", [id, userId]).changes > 0;
  }

  backup(destDir: string): string {
    return publishBackup(this.db, destDir, this.storageReserve, this.recovery);
  }

  /** Rotate through an archive whose publication this caller confirmed. */
  pruneBackups(destDir: string, keep: number, published: string): void {
    if (!existsSync(destDir) || !Number.isSafeInteger(keep) || keep < 1) return;
    // A newer archive can be visible before another publisher fsyncs the rename.
    // Do not count it toward retention until that publisher confirms publication.
    const through = basename(published);
    this.recovery?.verify();
    const series = binding(this.db, BACKUP_SERIES);
    if (!series || resolve(destDir, through) !== resolve(published)) return;
    const dirs = readdirSync(destDir, { withFileTypes: true })
      .filter(({ name }) => name <= through && /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-\d{6}$/.test(name))
      .filter(entry => {
        const archive = join(destDir, entry.name);
        const db = join(archive, "weft.db");
        if (!entry.isDirectory() || !lstatSync(db, { throwIfNoEntry: false })?.isFile() ||
            !lstatSync(join(archive, "encrypted.sha256"), { throwIfNoEntry: false })?.isFile() ||
            !lstatSync(join(archive, "files"), { throwIfNoEntry: false })?.isDirectory()) return false;
        if (this.recovery?.path.startsWith(realpathSync(archive) + sep)) return false;
        try { return EncryptedRevisions.preflight(db, capture => binding(capture, BACKUP_SERIES) === series); }
        catch { return false; }
      })
      .map(entry => entry.name)
      .sort();
    if (dirs.at(-1) !== through) return;
    for (const old of dirs.slice(0, Math.max(0, dirs.length - keep))) {
      rmSync(join(destDir, old), { recursive: true, force: true });
    }
  }
}

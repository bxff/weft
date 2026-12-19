import type { SQL } from "bun";
import { lstatSync } from "node:fs";
import { join, isAbsolute } from "node:path";
import { BACKUP_SERIES, config, verifySchema } from "./account-purge";
import { exportPacks, streamProof } from "./packs";
import { legacyPage } from "./legacy-read";
import { verifyStorageUsage } from "./storage-usage";

export type ArchiveFile = { name: string; bytes: number; modified: string };
type Recovery = { id: string; files: ArchiveFile[] };

export function archiveFile(dir: string, name: string): ArchiveFile {
  if (!isAbsolute(dir) || !/^[a-zA-Z0-9._-]+$/.test(name) || name.startsWith(".")) throw Error("Invalid archive location");
  const file = lstatSync(join(dir, name), { bigint: true });
  if (!file.isFile() || file.size <= 0) throw Error("Missing archive");
  return { name, bytes: Number(file.size), modified: file.mtimeNs.toString() };
}

/** The latest independent restore drill, never the existence of a scheduled job,
 * attests which scopes are eligible. Missing or replaced files suspend offload. */
export async function verifiedBackup(tx: SQL, dir: string | undefined, expected?: readonly string[]): Promise<string | null> {
  if (!dir) return null;
  const value = await config(tx, "verified_backup");
  if (!value) return null;
  try {
    const { id, files } = JSON.parse(value) as Recovery;
    if (expected && (files.length !== expected.length || files.some((file, i) => file.name !== expected[i]))) return null;
    if (id && files.length && files.every(({ name, bytes, modified }) => {
      const file = archiveFile(dir, name);
      return file.bytes === bytes && file.modified === modified;
    })) return id;
  } catch { /* A failed volume is never grounds for hiding an online copy. */ }
  return null;
}

/** Only the offline verifier calls this, with an independently restored,
 * isolated PostgreSQL instance. Never copy account information back. */
export async function attestBackup(live: SQL, restored: SQL, files: ArchiveFile[]) {
  await verifySchema(restored);
  const identity = async (sql: SQL) => (await sql`SELECT current_database() db,
    pg_postmaster_start_time()::text started, current_setting('data_directory') path`)[0];
  const source = await identity(live), copy = await identity(restored);
  if (source.db===copy.db && source.started===copy.started && source.path===copy.path) {
    throw Error("Require an independent restore for backup verification");
  }
  const series = await config(restored, BACKUP_SERIES);
  if (!series || await config(live, BACKUP_SERIES) !== series || !files.length) throw Error("Wrong backup series");
  const id = crypto.randomUUID();
  // Keep each previous owner's evidence intact if a later owner's stream
  // fails verification. Stage only opaque proofs in a private session and
  // publish matching live revisions and the archive pointer in one commit.
  const stage = await live.reserve();
  try {
    await stage`CREATE TEMP TABLE pending_proofs(
      user_id text,stream text,revision bigint,proof text,PRIMARY KEY(user_id,stream))`;
    for await (const user of verifiedOwners(restored)) {
      let after = "";
      for (;;) {
        const streams = await restored<{stream:string; revision:string}[]>`SELECT stream,revision FROM pack_streams
          WHERE user_id=${user} AND NOT shared AND revision>0 AND stream>${after} ORDER BY stream LIMIT 256`;
        if (!streams.length) break;
        const rows = [];
        for (const { stream, revision } of streams) {
          rows.push({ user_id: user, stream, revision, proof: await streamProof(restored, user, stream, id) });
          after = stream;
        }
        await stage`INSERT INTO pending_proofs ${stage(rows)}`;
      }
    }
    await stage.begin(async tx => {
      await tx`INSERT INTO recovery_receipts(user_id,stream,revision,backup,proof)
        SELECT p.user_id,p.stream,p.revision,${id},p.proof FROM pending_proofs p
        JOIN pack_streams s USING(user_id,stream,revision)
        ON CONFLICT(user_id,stream) DO UPDATE SET revision=excluded.revision,backup=excluded.backup,proof=excluded.proof`;
      await tx`INSERT INTO config VALUES ('verified_backup',${JSON.stringify({ id, files })})
        ON CONFLICT(key) DO UPDATE SET value=excluded.value`;
    });
  } finally {
    try { await stage`DROP TABLE IF EXISTS pg_temp.pending_proofs`; }
    finally { await stage.release(); }
  }
  return id;
}

async function* verifiedOwners(restored: SQL) {
  await verifyStorageUsage(restored);
  let user = "";
  for (;;) {
    const [owner] = await restored`SELECT user_id FROM accounts WHERE user_id>${user} ORDER BY user_id LIMIT 1`;
    if (!owner) break;
    user = owner.user_id;
    let after: string | null = null;
    do { after = (await legacyPage(restored, user, after)).next; } while (after);
    // Decode and validate every signed save and check object digests, including rollback representations.
    for await (const _entry of exportPacks(restored, user)) { /* streaming verification */ }
    const [check] = await restored`SELECT a.bytes=coalesce((
      SELECT sum(bytes) FROM pack_streams WHERE user_id=${user}),0)-coalesce((
      SELECT sum(charge) FROM sync_window WHERE user_id=${user}),0) AS ok
      FROM accounts a WHERE user_id=${user}`;
    if (!check?.ok) throw Error("Backup usage does not match encrypted data");
    const [legacy] = await restored`SELECT a.legacy_bytes=coalesce((SELECT sum(octet_length(bytes)+512)
      FROM legacy_ciphertext WHERE user_id=${user}),0)-coalesce((
      SELECT sum(charge) FROM legacy_activity WHERE user_id=${user}),0) AS ok FROM accounts a WHERE user_id=${user}`;
    if (!legacy?.ok || (await restored`WITH rows AS (
      SELECT library,seq,parent,row_number() OVER (PARTITION BY library ORDER BY seq) AS n,
        lag(id) OVER (PARTITION BY library,branch ORDER BY seq) prev
      FROM legacy_ciphertext WHERE user_id=${user})
      SELECT 1 FROM rows r WHERE seq<>n OR (seq=1 AND parent<>'new') OR (seq>1 AND
        ((prev IS NOT NULL AND parent<>prev) OR (prev IS NULL AND NOT EXISTS(
          SELECT 1 FROM legacy_ciphertext p WHERE p.user_id=${user} AND p.library=r.library
            AND p.id=r.parent AND p.seq<r.seq)))) LIMIT 1`).length) throw Error("Damaged retained history");
    if ((await restored`SELECT 1 FROM encrypted_covers WHERE user_id=${user} AND sha256(bytes)<>decode(id,'hex')
        UNION ALL SELECT 1 FROM library_access WHERE user_id=${user} AND sha256(convert_to(envelope,'UTF8'))<>decode(tag,'hex')
        LIMIT 1`).length) throw Error("Damaged encrypted cover or account access");
    yield user;
  }
}

/** A valid seed cannot vouch for data written later into the journal. */
export async function verifyReplayedContents(restored: SQL) {
  await verifySchema(restored);
  for await (const _user of verifiedOwners(restored)) { /* bounded streaming validation */ }
}

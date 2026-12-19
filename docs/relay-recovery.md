# PostgreSQL relay cutover and recovery

Use PostgreSQL 18 on one VPS. The Compose image and recovery drill use 18.7. Keep public traffic closed through cutover or recovery. Run commands from the release root with a private, explicitly exported environment. Stop on any failed check. Keep previous deployments isolated. Run a single active relay process on this host. Export tickets, rate limits, quota notifications and pending Free challenges are local to that process.

## Storage and access

The standard Compose build runs PostgreSQL on a private Unix socket. The relay connects as the unprivileged database owner. PostgreSQL archives WAL, and the backup worker creates an encrypted seed followed by six-hour incrementals. No additional hosted service is required. Keep the project name stable. The volumes `cloud-postgres`, `cloud-archive`, `cloud-keys` and `cloud-data` hold the cluster, encrypted archives, recovery key and prior SQLite installation respectively.

**Separate volumes on one disk still share a failure domain.** Put the archive on independent storage or copy the entire published archive to another disk. Retain a separate protected copy of `/keys/recovery.key`. Loss of that 32-byte file makes the archive unreadable. Preserve file names, modes and timestamps. Exclude unfinished `.writing-*` files. Verify the copy before reducing retention.

For a direct installation, use a dedicated cluster without external tablespaces. Enable checksums, `fsync`, `full_page_writes` and synchronous commits. Use local peer authentication, a separate database-owner role for the relay and the non-root cluster owner for physical backup and restore. Set these values in `postgresql.conf` with your actual absolute paths.

```conf
listen_addresses = ''
summarize_wal = on
archive_mode = on
archive_timeout = 60
archive_command = '/usr/local/bin/bun --no-env-file /srv/weft/apps/cloud/src/archive.ts push ''%p'' ''%f'''
```

Set `WEFT_BACKUP_DIR`, `WEFT_BACKUP_KEY_FILE` and `WEFT_PG_DATA` in the PostgreSQL service environment. Use a private archive directory supporting hard links, atomic rename and fsync. Give the cluster owner write access. Where Free is enabled the relay needs only directory traversal and file metadata, for example mode `0710` with a dedicated relay group. Generate the raw key **once** outside both directories with mode `0600`. The relay must never receive that key.

Give the backup process the same paths plus `WEFT_BACKUP_DATABASE_URL`, `WEFT_PG_SERVER_BIN` and `WEFT_PG_CLIENT_BIN`. Point `WEFT_BACKUP_SCRATCH` outside the live cluster and archive at private workspace large enough for the unpacked chain, a reconstructed full image and temporary compressed files. The application needs its own `WEFT_DATABASE_URL`, `WEFT_PG_STORAGE_PATH` on the data filesystem, the archive directory for Free and its existing authentication settings. See [the environment template](../.env.example).

## One cutover of an encrypted SQLite relay

Automatic deployments of the hosted editor and relay pause while the old relay is serving. After the new relay reports protocol 3 and passes the checks below, run **Deploy Weft VPS** and **Deploy Weft Pages** for the same green commit. Keep the previous editor available until then.

1. Rehearse against independent copies first. Count unclaimed libraries and keep their private transfer directory intact. Stop **all** old writers, complete the SQLite checkpoint and keep the stopped primary, its sidecars, cold recovery copy and separate [deletion evidence](account-deletion-recovery.md). Make a second byte-identical rollback copy on another disk. Keep every SQLite file outside the PostgreSQL cluster and WAL archive. Pass `WEFT_PG_DATA` to the importer on a direct installation so it can check this even under an unprivileged database role. Never use a credential-stripped scheduled archive as the primary. This importer accepts only a relay where every library is encrypted.
2. Start only the new PostgreSQL service with continuous archival. Use an empty database that has never served the relay. For Compose, run `docker compose build cloud postgres backup` and `docker compose up -d --wait postgres`. Keep the previous data volume read-only. The default relay refuses a previous SQLite installation until import succeeds.
3. Supply the current ledger, trusted generation and witness settings for an enrolled deployment. Set `WEFT_SQLITE_RECOVERY` to the old independent directory containing `weft.db` if it holds archived histories. Pass the old `WEFT_LIBRARY_UPGRADE_DIR` to the importer if used. If it contains pending transfers or spent receipts, set `WEFT_PENDING_TRANSFER_DIR` to the same private directory at import and every startup. Keep it outside the source tree, PostgreSQL data and archives. Keep the original issuer and `WEFT_LIBRARY_UPGRADE_RELAY`. Only a digest of each transfer file goes into PostgreSQL. Run the importer as the relay role. Set `WEFT_SQLITE_OWNERS` to the account count you verified before stopping writes.

```sh
export WEFT_SQLITE_PRIMARY=/srv/legacy/weft.db
export WEFT_PREVIOUS_SQLITE_PATH=$WEFT_SQLITE_PRIMARY
export WEFT_SQLITE_ROLLBACK=/mnt/rollback/weft.db
export WEFT_SQLITE_OWNERS=1
bun --no-env-file apps/cloud/src/import-sqlite.ts
```

For a password-only Compose installation without cold storage, use the same importer in the cloud image. Mount the independent rollback directory read-only. Choose the original owner count.

```sh
docker compose run --rm --no-deps -v /mnt/rollback:/rollback:ro \
  -e WEFT_SQLITE_PRIMARY=/legacy/weft.db -e WEFT_SQLITE_ROLLBACK=/rollback/weft.db \
  -e WEFT_SQLITE_OWNERS=1 cloud bun --no-env-file src/import-sqlite.ts
```

4. Keep the returned source checksum and counts. Compare owners, credentials, packets, retained bytes and pending tablet entries with the stopped source. Investigate any difference, including independent deletion receipts. The importer validates chains, object hashes, access records and cold copies in one transaction. A missing mandatory archive, damaged packet, unknown inventory, live journal, unaccounted transfer or unexpected owner count aborts the transfer.
5. Remove retired `CLOUD_DB`, `--db`, `WEFT_SYNC_WINDOW_RESTORE`, `WEFT_SYNC_WINDOW_REFRESH` and `WEFT_LIBRARY_UPGRADE_DIR` from the service. Set `WEFT_PREVIOUS_SQLITE_PATH` to the stopped primary for both import and startup on direct deployments. While mounted, the file is hashed on startup and must match the import receipt. Create and verify the PostgreSQL seed below before enabling Free or accepting traffic. Check `/api/health` for protocol 3 and the expected authentication mode.
6. Have each owner sign in on an updated client. Owners claiming a library for the first time must sign in recently and choose a password. The browser converts and rotates every notebook before the relay consumes the transfer file. Keep the independent `.used` receipts, including after a restore. The client reads retained ciphertext through `/api/encrypted/v3/import` and converts locally. Compare the folder tree, latest pages, PDF sources, native handwriting and annotations, forks, earlier saves and pairing permissions. Reconnect the original tablet for deferred books. A pending marker alone cannot recover a missing note. Keep original snapshots until every account and offline device has reconciled. After reconciliation and once `SELECT count(*) FROM accounts WHERE transfer_digest IS NOT NULL` returns zero, set `WEFT_LEGACY_IMPORT=0` on the relay and in the Pages production environment variables for the web build, then restart and redeploy to retire the reader. Keep the receipt directory mounted even after retirement. The relay checks the receipt count and each owner’s rotated root or deletion fence at startup. If both a transfer file and its receipt survive a crash, keep traffic closed and [reconcile the transfer against the verified journal](../tools/migrate/README.md#optional-hosted-password-upgrade) first. Existing records stay intact.

Before new writes, a failed rehearsal can discard **only its fresh target** and retry from the stopped source. After a new write, reopening SQLite would lose it. Recover the PostgreSQL journal instead.

## Backups

For direct installs, run `seed` once and `scheduled` every six hours as the cluster owner. Compose already schedules this. To run a command in Compose, use `docker compose exec -T --user postgres postgres bun --no-env-file /app/apps/cloud/src/backup.ts` followed by the action.

```sh
bun --no-env-file apps/cloud/src/backup.ts seed
bun --no-env-file apps/cloud/src/backup.ts scheduled
bun --no-env-file apps/cloud/src/backup.ts verify
bun --no-env-file apps/cloud/src/backup.ts verify-wal
```

The first scheduled run can create a missing initial seed. Later runs transfer changed blocks, reconstruct the chain locally and boot an isolated copy before issuing verification receipts. A scheduled run combines the chain after 28 incrementals. `incremental` and `combine` are also available separately. No command prunes a published ancestor or WAL segment. Monitor `pg_stat_archiver`, backup logs, free disk, WAL growth and scratch space. Keep every file needed by a retained recovery receipt.

After verifying a backup, run `verify-wal` with the relay online to check the configured archive. It switches WAL, replays the current chain through a new named point on an isolated copy and verifies the recovered data. The result reports the timeline and WAL position. Writers can continue throughout. The check leaves credentials and backup receipts unchanged and discards its copy.

The result covers commits through that point only. It cannot authorize a writable restore or prove that later writes survived a sudden loss of the primary. Verify the off-host copy, deletion evidence and transfer receipts separately. For a planned replacement, follow [Replay before reopening](#replay-before-reopening).

## Manual database service maintenance

The self-host updater replaces the relay and editor. It stops before downtime if a release also changes the database image, archive or backup programs, or the two database service definitions. Use the following procedure only for a release that explicitly supports the current PostgreSQL 18 data, archive and schema formats. For other changes follow that release’s migration instructions.

1. Stage the pinned release and its editor build separately. Check the Compose project name, environment, overrides and every existing volume name. Use the original project and Compose file flags on every command. Close traffic and run `docker compose stop cloud backup` on the current release.
2. Leave PostgreSQL running to capture a verified `scheduled` backup as above. Retain the external archive, independent recovery key and deletion evidence. An in-place update keeps the same primary, so skip sealing.
3. Build all three target images with `docker compose build cloud postgres backup`. Shut PostgreSQL down cleanly. Start only the updated database with `docker compose up -d --wait --no-deps postgres`, using the same data, socket, archive and key volumes. Keep the original volumes intact.
4. Run `verify` and then `scheduled` with the updated backup code. Check WAL archival before starting `docker compose up -d --no-deps backup cloud`. Verify health, authentication, known notebook history and a new sync before reopening. On any failure keep writers stopped and preserve all evidence.

## Replay before reopening

1. Stop the relay, billing jobs and backup worker. Leave the **original PostgreSQL primary and archiver** running. As the cluster owner, run the command below only when replacing the deployment. It rehearses replay through a fresh WAL position on an isolated copy before permanently sealing the primary against relay writes. It checks replay again through the sealed boundary before returning the receipt.

```sh
bun --no-env-file apps/cloud/src/backup.ts seal --offline
```

If the command fails, keep traffic closed. Restore the missing files and retry. For an unrecoverable gap in the archive with an intact original primary, keep all old evidence, check the original key, free space and working WAL archiver, then run `bun --no-env-file apps/cloud/src/backup.ts repair --offline`. This verifies a fresh physical seed on an isolated copy before switching the active chain. It preserves an existing seal. Retry `seal --offline` to obtain a receipt. Never clear the seal manually.

2. Retain the returned receipt ID independently. Wait for all encrypted files, including the final WAL and seal, to reach the recovery volume. Stop and isolate the old cluster. With the original key, database identity, latest independent deletion evidence and a fresh destination outside the primary and archive, run on a compatible PostgreSQL 18 host.

```sh
bun --no-env-file apps/cloud/src/restore-backup.ts --offline \
  --receipt "$RECEIPT_ID" --destination /srv/weft-recovered
```

3. The command authenticates the archive, verifies physical manifests, replays through the named WAL boundary on a private socket, checks deployment identity, applies current deletions and validates signed saves, encrypted objects, legacy checksums, access envelopes and storage counters. It publishes `/srv/weft-recovered/data` only after a clean shutdown. A missing final receipt or WAL blocks publication. If an unexpected loss destroyed the primary and unarchived writes, the tool cannot certify the latest state. Keep the service closed and preserve all disks and peer histories.
4. Point PostgreSQL at the published data directory. Restore trusted service configuration, socket, permissions and continuous archival. Start PostgreSQL privately and create a fresh verified seed for the new series. Rotate any externally supplied `WEFT_JWT_SECRET`. [Reconcile hosted billing and deletions](account-deletion-recovery.md) before reopening.
5. Check health and sign in with the existing login and replayed password, passkey or recovery code. Remembered browser grants, tablet/API credentials and public links are revoked on recovery. Pair devices again and issue fresh keys and links as needed. Preserve each peer’s local store and outgoing queue. Sync missing ranges, confirm pending edits on a second device and verify an offline export before restoring public access.

## Disposable drill

Build the revision client with `sh device/revisions/build.sh`. With Bun and PostgreSQL 18 tools on PATH, run the following without service credentials.

```sh
trial=$(mktemp -d)
bun --no-env-file scripts/restore-drill.ts capture "$trial"
bun --no-env-file scripts/restore-drill.ts verify "$trial"
```

The drill uses two synthetic accounts with equal stream IDs. It decrypts an original PDF, incremental ink and a later WAL-only photo, rejects a stale deletion ledger and verifies the deleted owner stays closed. The [clean-host workflow](../.github/workflows/restore-drill.yml) moves the archive and synthetic external evidence to a separate job.

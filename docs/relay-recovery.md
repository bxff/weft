# PostgreSQL backups and relay recovery

Use PostgreSQL 18 on one VPS. The Compose image and recovery drill use 18.7. Keep public traffic closed during recovery. Run commands from the release root with a private, explicitly exported environment. Stop on any failed check. Keep previous deployments isolated. Run a single active relay process on this host. Export tickets, rate limits, quota notifications and pending Free challenges are local to that process.

## Storage and access

The standard Compose build runs PostgreSQL on a private Unix socket. The relay connects as the unprivileged database owner. PostgreSQL archives WAL, and the backup worker creates an encrypted seed followed by six-hour incrementals. No additional hosted service is required. Keep the project name stable. Compose stores the cluster in `cloud-postgres`, the encrypted archives in `cloud-archive` and the recovery key in `cloud-keys`.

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

The self-host updater replaces the relay and editor. It stops before downtime if the release changes PostgreSQL, archiving, backups or storage checks. Use manual maintenance for these changes and for earlier Compose installations without a completed `check-storage` service. Confirm that the target release supports your current PostgreSQL 18 data, archive and schema formats before proceeding.

1. Stage the pinned release and its editor build separately. Check the Compose project name, environment, overrides and every existing volume name. Use the original project and Compose file flags on every command. Close traffic and run `docker compose stop cloud backup` on the current release.
2. Leave PostgreSQL running to capture a verified `scheduled` backup as above. Retain the external archive, independent recovery key and deletion evidence. An in-place update keeps the same primary, so skip sealing.
3. In the target release, run `docker compose build cloud postgres backup check-storage`. Preserve the original `cloud-data` volume name in addition to the data, socket, archive and key volumes. Check the resolved names with `docker compose config --volumes` and `docker compose config --format json | jq '.volumes | map_values(.name)'` against the original project. Shut PostgreSQL down cleanly, then run `docker compose up -d --wait --no-deps postgres`. Keep all original volumes intact.
4. Run `verify` and then `scheduled` with the updated backup code. Check WAL archival. Run `docker compose up --no-deps --force-recreate --exit-code-from check-storage check-storage`. This checks the previous volume read-only. If it contains data, the stored PostgreSQL receipt must match. Confirm exit code 0 with `docker compose ps --all check-storage` and retain the stopped container so the updater can verify the volume identity. Only then run `docker compose up -d --no-deps backup cloud`. Verify health, authentication, known notebook history and a new sync before reopening. On failure keep writers stopped and preserve all evidence.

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

## Finish one verified encrypted import

Leave `WEFT_VERIFIED_IMPORT` unset until the unlocked client verifies the directory and every original save, attachment and notebook against the accepted signed history. Keep the verification receipt privately. The relay cannot see the encrypted links between old saves and new commitments.

To stop asking new browsers to repeat that one import, set `WEFT_VERIFIED_IMPORT` on the relay to the lowercase SHA-256 hex digest of the UTF-8 bytes of `JSON.stringify(["weft/verified-import/1", series, user, root])`. Compute it privately using the current `backup-series` value from the relay’s `config` table, the authenticated owner ID and the enrolled directory ID. All three are strings. Supply only the digest. After a database recovery, verify the restored history again before issuing a new digest.

Keep the archive reader enabled while other owners have unclaimed libraries or older devices may still have unsent edits. The setting preserves the encrypted archive and previously issued recovery profiles. Unset it to resume browser verification. After either change, recreate the Compose `cloud` container or restart a directly installed relay with the updated environment.

## Disposable drill

Build the revision client with `sh device/revisions/build.sh`. With Bun and PostgreSQL 18 tools on PATH, run the following without service credentials.

```sh
trial=$(mktemp -d)
bun --no-env-file scripts/restore-drill.ts capture "$trial"
bun --no-env-file scripts/restore-drill.ts verify "$trial"
```

The drill uses two synthetic accounts with equal stream IDs. It decrypts an original PDF, incremental ink and a later WAL-only photo, rejects a stale deletion ledger and verifies the deleted owner stays closed. The [clean-host workflow](../.github/workflows/restore-drill.yml) moves the archive and synthetic external evidence to a separate job.

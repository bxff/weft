---
title: Server maintenance
description: Check PostgreSQL backups, recover a relay and update a same-origin installation.
---

[← Self-hosting](/docs/self-hosting)

Run these commands from your Weft checkout. Stop if any check fails. Define both shortcuts in the same shell. Include any extra `-f` files you normally use, in the same order. Keep your Compose project name and Docker context unchanged to reuse the same volumes.

```sh
weft_compose() {
  docker compose -f docker-compose.yml -f docker-compose.selfhost.yml "$@"
}
weft_backup() {
  weft_compose exec -T --user postgres postgres \
    bun --no-env-file /app/apps/cloud/src/backup.ts "$@"
}
```

## Follow a request through Compose

The [same-origin override](https://github.com/bxff/weft/blob/main/docker-compose.selfhost.yml) mounts `apps/web/build` read-only at `/web`. The `cloud` service serves the editor there and handles [encrypted requests](/docs/relay) on the same origin. In the [base Compose file](https://github.com/bxff/weft/blob/main/docker-compose.yml), the host listens on `127.0.0.1:8080`. The optional `tls` profile puts Caddy in front.

| Service | Where it reads or writes |
| --- | --- |
| `cloud` | Connects as `bun` through the `cloud-socket` volume. It mounts the database and archive read-only for storage checks. It has no backup key mount. |
| `postgres` | Stores live data in `cloud-postgres`. PostgreSQL 18 listens only on the Unix socket and [archives WAL](https://github.com/bxff/weft/blob/main/apps/cloud/src/archive.ts) to `cloud-archive`. |
| `backup` | Connects as `postgres` over the socket. It writes to `cloud-archive` and mounts `cloud-keys` read-only. |
| `check-storage` | Checks the previous `cloud-data` volume read-only before the relay starts. If it finds old data without a matching receipt, [the check](https://github.com/bxff/weft/blob/main/apps/cloud/src/check-storage.ts) blocks startup. |

If the site fails to start, use `weft_compose ps --all` and `weft_compose logs --tail 30 check-storage cloud`. A successful one-time check exits with status 0. Keep the same project and volumes while investigating.

## Back up and restore the relay

Compose starts the `backup` service automatically. It takes one full backup, then copies changed blocks every six hours. PostgreSQL continuously archives its write-ahead log (WAL) so you can replay changes made between backups.

![The first increment replaces block B, the second replaces D. Restoring reuses A and C from the seed.](./figures/backup.svg)

Each run rebuilds a private copy and checks the stored history. After 28 incremental backups, a scheduled run combines them into a new full image. Old files remain on disk.

```sh
weft_compose logs --tail 30 backup
weft_backup verify
```

Check that `verified` is `true`. Run `weft_backup scheduled` to take an extra backup. If a job is already running, let it finish first.

The [backup worker](https://github.com/bxff/weft/blob/main/apps/cloud/src/backup.ts) reads the list of images in `current-<series>.wft`. Each `backup-<id>.wft` holds a full image or an increment. To check the WAL since the latest image, run this while the relay stays online.

```sh
weft_backup verify-wal
```

The worker creates a restore point, switches WAL and waits for the corresponding `wal-<segment>.wft`. It replays the chain to that point on a private socket. Look for `verified: true`, the timeline and the log position (`lsn`). This verifies the configured archive through that position. Check the off-host copy separately.

For [Free sync](/docs/library#free-sync), scheduled backups record a proof in `recovery_receipts` for each matching private stream revision. Before moving a synced notebook to tablet-only access, the [relay](https://github.com/bxff/weft/blob/main/apps/cloud/src/sync-window.ts) checks the revision, proof, archive file sizes and timestamps alongside the tablet’s confirmation. The encrypted history stays in PostgreSQL.

- Copy the entire published `/archive` directory from the `postgres` service to independent storage. Preserve names, modes and timestamps. Skip unfinished `.writing-*` files. Keep the WAL and every file required by your recovery receipts.
- Keep a separate protected copy of `/keys/recovery.key` from the same service. Losing that 32-byte file makes the archive unreadable. It can’t replace a library owner’s [personal recovery key](/docs/self-hosting#update-or-back-up-weft).
- Monitor free space, `pg_stat_archiver` and the age of the off-host copy. Allow space for the live database, WAL, the unpacked backup chain and a reconstructed copy. Separate Docker volumes can still share one disk.

### Restore the relay

**Use this procedure only to replace a deployment. Sealing permanently stops writes on the original database.** For a practice run, use the [disposable recovery drill](https://github.com/bxff/weft/blob/main/docs/relay-recovery.md#disposable-drill).

Close public access. Stop the relay, backup worker and any billing jobs. Leave the original PostgreSQL server and its WAL archiver running.

```sh
weft_compose stop cloud backup && weft_backup seal --offline
```

Save the printed receipt ID separately. Wait for the final WAL and seal to reach the recovery disk, then stop and isolate the original database. If sealing fails, keep traffic closed and follow the [repair procedure](https://github.com/bxff/weft/blob/main/docs/relay-recovery.md#replay-before-reopening). If the primary was lost before sealing, preserve all disks and device histories. A backup alone can’t prove that it contains the latest writes and revocations.

On a compatible PostgreSQL 18 host, run the matching release as the non-root database owner. Put the PostgreSQL tools, Bun and `tar` on your path. Set `RECEIPT_ID` to the saved ID. Replace the paths below with your private archive, original key (mode `0600`) and a **new** destination outside the archive and live database. Supply [current deletion evidence](https://github.com/bxff/weft/blob/main/docs/account-deletion-recovery.md) if enrolled.

```sh
export WEFT_BACKUP_DATABASE_URL=postgres://postgres@localhost/weft
export WEFT_BACKUP_DIR=/mnt/weft-archive
export WEFT_BACKUP_KEY_FILE=/srv/weft-keys/recovery.key
NEW_DIRECTORY=/srv/weft-recovered
bun --no-env-file apps/cloud/src/restore-backup.ts --offline \
  --receipt "$RECEIPT_ID" --destination "$NEW_DIRECTORY"
```

The [restore command](https://github.com/bxff/weft/blob/main/apps/cloud/src/restore-backup.ts) opens `seal-<receipt>.wft`, rebuilds the specified chain and replays WAL to the sealed point. It checks the deployment identity and applies recorded deletions. [Verification](https://github.com/bxff/weft/blob/main/apps/cloud/src/backup-proof.ts) checks signed saves, object references, encrypted profile checksums and storage totals for each owner. Only then does the tool shut down the temporary database and publish `$NEW_DIRECTORY/data`.

[Recovery](https://github.com/bxff/weft/blob/main/apps/cloud/src/recovery.ts) starts a new backup series and discards unfinished uploads. It retains library password, passkey and recovery slots. On hosted deployments it also clears paid-through dates and flags billing for reconciliation.

1. Use the published directory as PostgreSQL’s data directory. Restore the original service settings, permissions, private socket and WAL archiving. Start PostgreSQL privately and take a fresh verified seed. Replace any externally supplied `WEFT_JWT_SECRET`. Reconcile hosted billing and deletions before reopening.
2. Check health and sign in again. Use your existing library password, passkey or recovery code. Restoring revokes remembered browser sessions, tablet credentials, API keys and public links.
3. Keep each device’s local history and unsent edits. [Reconnect tablets](/docs/self-hosting#reconnect-a-tablet), replace keys and links as needed, and confirm a recent edit and an earlier save on a second device.

### Account exports

For Clerk, add `WEFT_ACCOUNT_EXPORT=1` to the `cloud` service environment in a Compose override. Set the [matching browser origin and issuer](/docs/self-hosting#separate-accounts-with-clerk) and recreate the service with that override.

Save your library recovery key, then choose **Export** in [Settings](/settings#devices). Check `about.json` for tablet-only notebooks and unfinished uploads. If `complete.json` is missing, download the export again. Use the matching key to [open an export offline](https://github.com/bxff/weft/blob/main/device/revisions/README.md#open-an-account-export-offline). Keep the server backups for full recovery.

## Upgrade a same-origin Compose installation

This helper updates the editor and relay on a standard PostgreSQL installation. At `/api/health`, check for `"encryptedOnly": true`, `"protocol": 3` and `authMode` of `password` or `clerk`.

Sync every device. Start from a clean, full checkout of the running version. Install Bash, Bun, Node.js 22, Rust, Docker Compose v2 and `jq`. Keep the public origin, login mode and build environment unchanged.

For extra Compose files, export `WEFT_COMPOSE_OVERRIDES` with absolute paths in the original order, separated by colons. Set `WEFT_HEALTH_URL` to the full HTTPS URL of `/api/health` to check your proxy too.

Copy the stable `selfhost-vMAJOR.MINOR.PATCH` tag and 40-character commit SHA from the [release notes](https://github.com/bxff/weft/releases). Substitute both in the deployed checkout.

```sh
tag=selfhost-vMAJOR.MINOR.PATCH
commit=FULL_COMMIT_SHA
git fetch origin tag "$tag" &&
  git show "${commit}:scripts/selfhost-upgrade.sh" | bash -s -- "$tag" "$commit"
```

Keep the original `cloud-data` volume name. The `check-storage` service checks this volume read-only before the relay starts. Keep its successful, stopped container so the updater can confirm the volume identity. For an older deployment without that check, follow [manual maintenance](https://github.com/bxff/weft/blob/main/docs/relay-recovery.md#manual-database-service-maintenance) first.

The helper stages the build, checks storage, stops the relay and verifies a new backup with PostgreSQL still running. It keeps the previous image and saves `capture.json`, `release.txt` and the old editor build in `.weft-upgrade/backups/`. The database backup stays in the archive. On success Git stays detached at the pinned release.

- **Before activation**, a failure restarts the old container if needed. Changes to the database, backup services or storage checks require [manual maintenance](https://github.com/bxff/weft/blob/main/docs/relay-recovery.md#manual-database-service-maintenance). The helper stops before downtime for those releases.
- **During activation**, a failure leaves `.weft-upgrade/activation-pending`. Check the running release, preserve new writes and inspect the backup before clearing that marker or a stale lock.

Follow the release notes for custom storage layouts, external deletion ledgers, Caddy and tablet binaries.

## Opt in to compatible self-host updates

After a manual upgrade, check the [update channel](https://github.com/bxff/weft/blob/main/selfhost-updates.json) for a compatible successor.

```sh
bun scripts/selfhost-update-channel.mjs --check
```

If the checker prints a tag and SHA, replace `--check` with `--apply` to install it. For automatic updates, schedule that command during a maintenance window using the same account, checkout and environment. Expect brief downtime. Remove the schedule to opt out.

## Monitor the relay and storage

Run one active relay process. Pairing codes, export tickets and pending sync checks live in that process. Monitor `weft_compose logs cloud`, `http://cloud:8080/api/health` on the Compose network and `/api/health` on your public origin. The optional `uptime` service listens on `127.0.0.1:3001`.

Set limits in the root `.env` and recreate the relay. Reads remain available when uploads pause.

- **Server capacity.** Set `WEFT_CAPACITY_BYTES` to the space budgeted for all accounts. Leave room for PostgreSQL indexes, WAL and backups. At 80%, new accounts can receive HTTP 503 and previews pause. Writes that would exceed 85% receive HTTP 507 with `reason: "capacity"`. A value of `0` disables this budget. The relay also checks free disk space.
- **Account quota.** Each account gets 1 GiB by default. Encrypted history, PDFs, images and save metadata count. Uploads over 256 KiB normally leave 1% of the quota (up to 8 MiB) for smaller saves. Use `WEFT_QUOTA_CREATED_BYTES` to change the default or `0` to remove it.
- **Rate limits.** Each account can send 100 requests per second with a burst of 500. Use `WEFT_RATE_RPS` and `WEFT_RATE_BURST` in a `cloud` environment override to adjust these limits.

### Optional Free sync window

Self-hosted accounts keep their full history online by default. To enable the [50-day window](/docs/library#free-sync) for Clerk accounts, first verify your backups and keep them on independent storage.

In a `cloud` environment override, set `WEFT_FREE_SYNC_WINDOW_ACCOUNTS` to exact Clerk user IDs separated by commas. Set `WEFT_FREE_SYNC_CAP_BYTES` to change the 1 GiB Free cap. Recreate the relay with that override.

A synced notebook stops counting against the active allowance only after the tablet and a verified backup match its history. Its encrypted data still takes disk space. For accounts using the Free window, the combined limit is twice the active allowance. It counts active data, retained history and unexpired uploads. Growth beyond it returns HTTP 507 with `reason: "retained"`. Lowering a limit preserves existing files and exports.

New tablet-only notebooks may wait on the original tablet for their first upload. Removing an account from the list stops new pauses. Keep the original tablet available to bring files back online.

### Check usage and change a quota

Set `WEFT_ADMIN_USERS` to a comma-separated list of Clerk user IDs. On a password relay, setting it to `self` gives everyone who knows the password these controls. Leave it empty to disable them.

Send a signed-in session bearer token and the editor’s `Origin` header. Clerk requires the matching origin and issuer settings. `GET /api/admin/stats` shows storage usage. For a 2 GiB limit, send the following JSON to `PUT /api/admin/quota`. Replace `self` with the target user ID for Clerk. Set `bytes` to `null` to restore the default.

```json
{"userId":"self","class":"created","bytes":2147483648}
```

## Alternative deployments

### Run the relay directly with Bun

Follow [Start the server](/docs/self-hosting#start-the-server) through the editor build. [Configure PostgreSQL 18 and backups](https://github.com/bxff/weft/blob/main/docs/relay-recovery.md#storage-and-access) first. Use a dedicated database owned by the relay’s unprivileged OS user. Replace the socket path and storage path with your local values. Keep the backup key out of the relay’s environment.

```sh
WEFT_DATABASE_URL='postgres://weft@localhost/weft?host=/run/postgresql' \
  WEFT_PG_STORAGE_PATH=/srv/postgresql \
  HOST=127.0.0.1 PORT=8080 CLOUD_STATIC_DIR="$PWD/apps/web/build" \
  bun --env-file=.env apps/cloud/src/server.ts
```

Use a TLS reverse proxy for public access. Omit `CLOUD_STATIC_DIR` if another host serves the editor.

### Deploy the frontend separately

Set `PUBLIC_CLOUD_URL` to the HTTPS relay origin in `apps/web/.env` or the frontend build environment. Set `PUBLIC_TLDRAW_LICENSE_KEY` for the editor domain and `PUBLIC_CLERK_PUBLISHABLE_KEY` for Clerk. Keep passwords, secret keys and device profiles out of the frontend build. Set `WEFT_ACCOUNT_AUTHORIZED_ORIGIN` to the editor origin on the relay.

Run `bun run --cwd apps/web build` and publish `apps/web/build`. Serve `/library` from `/library.html` and keep client routes such as `/login` and `/settings` reachable. Rebuild after changing public settings.

For Cloudflare Pages, set `PUBLIC_CLOUD_URL`, `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_PAGES_PROJECT` before running `bash scripts/deploy-cf.sh`. The script checks that the relay accepts the encrypted client before it publishes. Sign in with Wrangler or supply a token outside Git.

### Build the relay container separately

Start with a configured PostgreSQL 18 server and backup service. This example uses local peer authentication for the container’s `bun` user (UID 1000) and the `weft` database. Adjust the socket path and mount a directory on the data filesystem for disk checks. Export `WEFT_PASSWORD` privately and set `WEFT_ACCOUNT_AUTHORIZED_ORIGIN` to the editor origin.

```sh
docker build --target encrypted-relay -f apps/cloud/Dockerfile -t weft-cloud .
docker run -p 127.0.0.1:8080:8080 \
  -e WEFT_PASSWORD -e WEFT_ACCOUNT_AUTHORIZED_ORIGIN \
  -e 'WEFT_DATABASE_URL=postgres://bun@localhost/weft?host=/var/run/postgresql' \
  -e WEFT_PG_STORAGE_PATH=/storage \
  --mount type=bind,src=/run/postgresql,dst=/var/run/postgresql,readonly \
  --mount type=bind,src=/srv/pg-space,dst=/storage,readonly \
  weft-cloud
```

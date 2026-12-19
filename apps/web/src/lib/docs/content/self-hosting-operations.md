---
title: Server maintenance
description: Move a Weft library to PostgreSQL, check backups, recover a relay and update a same-origin installation.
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

## Move an existing SQLite library

This is a one-time move from an encrypted SQLite relay to an empty PostgreSQL 18 database. Rehearse on copies first. **Keep public access closed during the move.** If you’ve already started a fresh PostgreSQL library, stop here. The importer can’t merge libraries.

1. On the old release, sync every device, finish any library transfers and stop all writers, including `weft_compose stop cloud`. Keep the original database and companion files together. Confirm SQLite finished its checkpoint. Never remove a journal to make a check pass.
2. Keep the stopped primary and make a byte-for-byte rollback copy on another disk. Old scheduled backups omit credentials. If you used archived Free notebooks, transfer claims, a deletion ledger or a witness, follow the [full cutover procedure](https://github.com/bxff/weft/blob/main/docs/relay-recovery.md#one-cutover-of-an-encrypted-sqlite-relay) with that evidence.
3. In the new release, keep the same domain and sign-in settings. [Build the editor](/docs/self-hosting#start-the-server) and stop before the Compose command. Start only PostgreSQL.

```sh
weft_compose build cloud postgres backup &&
  weft_compose up -d --wait postgres
```

For a single password account, the previous `cloud-data` volume appears read-only at `/legacy`. Replace `/mnt/rollback` with the independent copy’s directory. The container’s `bun` user needs read access. For separate accounts, set the exact expected owner count.

```sh
weft_compose run --rm --no-deps -v /mnt/rollback:/rollback:ro \
  -e WEFT_SQLITE_PRIMARY=/legacy/weft.db \
  -e WEFT_SQLITE_ROLLBACK=/rollback/weft.db \
  -e WEFT_SQLITE_OWNERS=1 cloud bun --no-env-file src/import-sqlite.ts
```

Save the source checksum and compare the account, credential, save and pending tablet counts with the stopped relay. Investigate any discrepancy before continuing. Create the first full backup. The relay starts only if verification succeeds.

```sh
weft_backup seed && weft_compose up -d cloud
```

Check `/api/health` for protocol 3 and the original sign-in mode. Each owner should unlock their library with the updated client. Conversion happens on their device. Compare folders, PDFs and annotations, handwriting, drafts and earlier saves. Reconnect the original tablet for any tablet-only notebooks.

Once all owners and offline devices have caught up, set `WEFT_LEGACY_IMPORT=0` in the root `.env`. Run `weft_compose up -d --no-deps --force-recreate cloud` to close the old history reader. Keep the original copies safe.

**You can go back to the stopped source only before the first new write.** After that, [recover PostgreSQL](#restore-the-relay) to preserve new work.

## Back up and restore the relay

Compose starts the `backup` service automatically. It takes one full backup, then copies changed blocks every six hours. PostgreSQL continuously archives its write-ahead log (WAL) so you can replay changes made between backups.

![The first increment replaces block B, the second replaces D. Restoring reuses A and C from the seed.](./figures/backup.svg)

Each run rebuilds a private copy and checks the stored history. After 28 incremental backups, a scheduled run combines them into a new full image. Old files remain on disk.

```sh
weft_compose logs --tail 30 backup
weft_backup verify
```

Check that `verified` is `true`. Run `weft_backup scheduled` to take an extra backup. If a job is already running, let it finish first.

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

The command checks the archive, replays WAL through the receipt, applies deletions and verifies the encrypted history. It publishes `$NEW_DIRECTORY/data` only after all checks pass.

1. Use the published directory as PostgreSQL’s data directory. Restore the original service settings, permissions, private socket and WAL archiving. Start PostgreSQL privately and take a fresh verified seed. Replace any externally supplied `WEFT_JWT_SECRET`. Reconcile hosted billing and deletions before reopening.
2. Check health and sign in again. Use your existing library password, passkey or recovery code. Restoring revokes remembered browser sessions, tablet credentials, API keys and public links.
3. Keep each device’s local history and unsent edits. [Reconnect tablets](/docs/self-hosting#reconnect-a-tablet), replace keys and links as needed, and confirm a recent edit and an earlier save on a second device.

### Account exports

For Clerk, add `WEFT_ACCOUNT_EXPORT=1` to the `cloud` service environment in a Compose override. Set the [matching browser origin and issuer](/docs/self-hosting#separate-accounts-with-clerk) and recreate the service with that override.

Save your library recovery key, then choose **Export** in [Settings](/settings#devices). Check `about.json` for tablet-only notebooks and unfinished uploads. If `complete.json` is missing, download the export again. Use the matching key to [open an export offline](https://github.com/bxff/weft/blob/main/device/revisions/README.md#open-an-account-export-offline). Keep the server backups for full recovery.

## Upgrade a same-origin Compose installation

This helper updates the editor and relay on a standard PostgreSQL installation. At `/api/health`, check for `"encryptedOnly": true`, `"protocol": 3` and `authMode` of `password` or `clerk`. For SQLite, [move your library first](#move-an-existing-sqlite-library).

Sync every device. Start from a clean, full checkout of the running version. Install Bash, Bun, Node.js 22, Rust, Docker Compose v2 and `jq`. Keep the public origin, login mode and build environment unchanged.

For extra Compose files, export `WEFT_COMPOSE_OVERRIDES` with absolute paths in the original order, separated by colons. Set `WEFT_HEALTH_URL` to the full HTTPS URL of `/api/health` to check your proxy too.

Copy the stable `selfhost-vMAJOR.MINOR.PATCH` tag and 40-character commit SHA from the [release notes](https://github.com/bxff/weft/releases). Substitute both in the deployed checkout.

```sh
tag=selfhost-vMAJOR.MINOR.PATCH
commit=FULL_COMMIT_SHA
git fetch origin tag "$tag" &&
  git show "${commit}:scripts/selfhost-upgrade.sh" | bash -s -- "$tag" "$commit"
```

The helper stages the build, stops the relay and verifies a new backup with PostgreSQL still running. It keeps the previous image and saves `capture.json`, `release.txt` and the old editor build in `.weft-upgrade/backups/`. The database backup stays in the archive. On success Git stays detached at the pinned release.

- **Before activation**, a failure restarts the old container if needed. Changes to the database or backup services require [manual maintenance](https://github.com/bxff/weft/blob/main/docs/relay-recovery.md#manual-database-service-maintenance). The helper stops before downtime for those releases.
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

A synced notebook stops counting against the active allowance only after the tablet and a verified backup match its history. Its encrypted data still takes disk space. New tablet-only notebooks may wait on the original tablet for their first upload. Removing an account from the list stops new pauses. Keep the original tablet available to bring files back online.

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

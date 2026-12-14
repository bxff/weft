---
title: Server maintenance
description: Upgrade an encrypted Weft relay, restore a backup and monitor storage.
---

[← Self-hosting](/docs/self-hosting)

## Upgrade a same-origin Compose installation

Check `/api/health` on the running server. The upgrade helper requires `encryptedOnly` to be `true` and the login mode to be `password` or `clerk`. For a v1 or mixed relay, finish syncing on the previous release, stop the old writers and [migrate a closed copy](https://github.com/bxff/weft/tree/main/tools/migrate) to a separate deployment. Keep the old data and backups intact.

For an encrypted installation, sync all browsers and tablets first. Keep the public origin, login mode, Docker context and Compose project name unchanged. Use a clean, full Git checkout of the running version with Bash, Bun, Node.js, Rust, Docker Compose v2 and `jq` installed.

Choose a stable `selfhost-vMAJOR.MINOR.PATCH` tag and its full 40-character commit SHA from the [release notes](https://github.com/bxff/weft/releases). Replace both placeholders below. Run from the deployed checkout.

```sh
tag=selfhost-vMAJOR.MINOR.PATCH
commit=FULL_COMMIT_SHA
git fetch origin tag "$tag" &&
  git show "$commit:scripts/selfhost-upgrade.sh" | bash -s -- "$tag" "$commit"
```

- **Configuration.** Retain your build environment. If you have extra Compose files for `cloud`, export `WEFT_COMPOSE_OVERRIDES` with their absolute paths separated by colons in the original order. To check through your proxy too, export `WEFT_HEALTH_URL` with the full HTTPS URL of `/api/health`.
- **Storage.** Allow space for the build, a temporary copy of `/data` and a verified backup. The helper keeps the previous image. You’ll find the capture, release details and previous web build in `.weft-upgrade/backups/`.
- **Recovery.** Before activation, a failure prompts the helper to restart the old container if it stopped it. Once activation begins, a failure leaves `.weft-upgrade/activation-pending`. Check the running release and preserve any new writes before deciding how to recover. Review the backup and deployment state before clearing a pending marker or a stale lock.

A successful upgrade leaves Git detached at the verified release. The helper handles the documented named `/data` volume and `/web` bind mount. Follow the release notes for other layouts, external deletion ledgers, Caddy and tablet binaries.

## Opt in to compatible self-host updates

Run a manual upgrade first. In the deployment checkout, check whether the [update channel](https://github.com/bxff/weft/blob/main/selfhost-updates.json) lists a compatible successor for the current commit.

```sh
bun scripts/selfhost-update-channel.mjs --check
```

The checker prints the next tag and SHA when it finds a match. Replace `--check` with `--apply` to install it. For automatic updates, schedule that command in a maintenance window with the same account, checkout and environment used for manual upgrades. Expect an interruption during the switch. Remove the schedule to opt out.

## Back up and restore the relay

Keep the recovery key for each library in a separate private location. The relay stores encrypted history. A server backup alone cannot open a notebook.

Set `WEFT_BACKUP_DIR` to a writable directory on separate storage. For Compose, add an override file such as `backups.yml` in the checkout. Replace the source path with an existing directory writable by the container’s `bun` user. Use a fresh directory for this deployment.

```yaml
services:
  cloud:
    environment:
      WEFT_BACKUP_DIR: /backup
    volumes:
      - /mnt/weft-backups:/backup
```

```sh
docker compose -f docker-compose.yml -f docker-compose.selfhost.yml \
  -f backups.yml up -d cloud
```

Include the override on future starts and upgrades. The relay takes a snapshot at startup and every 60 minutes, keeping 24 by default. A restored database starts its own set of backups. Review older sets separately before removing them. Set positive values for `WEFT_BACKUP_INTERVAL_MIN` and `WEFT_BACKUP_KEEP` in the same override to change these defaults.

Copy each finished timestamped directory off-host, including `weft.db`, `encrypted.sha256` and `files/`. The relay checks the encrypted revisions before publishing each capture. The files directory can be empty. Skip `.incomplete-` directories. Monitor free space and the age of the newest off-host copy.

### Restore a capture

Before a planned restore, make sure each owner has a matching key file or tablet profile. Passwords and recovery codes alone won’t open a restored library.

Stop the relay and keep public access closed. Scheduled and upgrade backups use the same format. Choose the timestamped folder containing `encrypted.sha256` and `weft.db`. Starting the database directly could restore access you’ve since revoked.

Set `CAPTURE` to that folder and `NEW_DIRECTORY` to a path that doesn’t exist. Run the restore from the repository root. It verifies the encrypted history and leaves the original backup untouched.

**Standard Compose install** (no deletion ledger)

```sh
bun --no-env-file apps/cloud/src/restore-backup.ts --offline --no-ledger \
  --archive "$CAPTURE" --destination "$NEW_DIRECTORY"
```

Mount the restored directory at `/data` with write access. It contains `weft.db` and `weft.db-files/`.

**With a deletion witness**, follow [hosted recovery](https://github.com/bxff/weft/blob/main/docs/account-deletion-recovery.md).

**With a standalone deletion ledger**, obtain the current ledger, deployment identity and trusted minimum generation independently of the capture. Export the three deletion settings below.

```sh
bun --no-env-file apps/cloud/src/restore-backup.ts --offline \
  --archive "$CAPTURE" --destination "$NEW_DIRECTORY" \
  --ledger "$WEFT_DELETION_LEDGER_PATH" --deployment "$WEFT_DELETION_DEPLOYMENT" \
  --minimum-generation "$WEFT_DELETION_MIN_GENERATION"
```

Ledger recovery replays subsequent deletions. Point `CLOUD_DB` at the restored `relay.db` and retain the ledger settings at startup.

**Before reopening access**

The restore command resets passwords for encrypted libraries, passkeys, recovery codes, browser access, tablet pairings and API keys. A backup can predate a revocation. If you set `WEFT_JWT_SECRET` yourself, replace it before starting the restored relay.

Check `/api/health`, then open **Settings** in a browser you used before the restore. Sign in again if prompted. Signing out first removes the key from that browser. Choose **Use this browser’s key** if available, or **Recover from a file** and select a matching `.weft-key` or tablet profile (`tablet.json` or `updated-tablet.json`). A file that requires a newer revision than the backup will fail verification. Use a more recent backup in that case. Set up a new Weft password and check a known page, image and earlier save. Pair your tablets again and replace your scripts’ API keys.

### Account exports

For Clerk accounts, set `WEFT_ACCOUNT_EXPORT=1` in the relay environment with the matching browser origin and Clerk issuer from [the setup guide](/docs/self-hosting#separate-accounts-with-clerk). The download contains that account’s encrypted revision history. Download the archive from [Access](/settings/keys). If `complete.json` is missing, download it again. Use each library’s recovery key to [open an export offline](https://github.com/bxff/weft/blob/main/device/revisions/README.md#open-an-account-export-offline). Keep taking server backups for full deployment recovery.

## Monitor the relay and storage

Self-hosted libraries keep their full history by default. At the storage limit, uploads pause and reads still work.

- **Health.** Check `docker compose logs cloud` and monitor `http://cloud:8080/api/health` from the Compose network and `/api/health` on the public origin. The optional `uptime` service listens on `127.0.0.1:3001`.
- **Capacity.** Set `WEFT_CAPACITY_BYTES` to the space available for all accounts. From 80% usage, new accounts can receive HTTP 503. Writes that would exceed 85% receive HTTP 507 with `reason: "capacity"`. Reads remain available. To expand storage, stop the relay, copy the full data directory, remount it and update the limit.
- **Quota.** Each account gets 1 GiB by default. All revisions count, including PDFs, images and handwriting. Weft counts the encrypted bytes plus 512 bytes per revision. Uploads over 256 KiB leave 1% of the quota (up to 8 MiB) for smaller saves. Set `WEFT_QUOTA_CREATED_BYTES` to change the default or `0` to remove the per-account limit.
- **Rate limits.** Each account can send 100 requests per second with a burst of 500. Set `WEFT_RATE_RPS` and `WEFT_RATE_BURST` in a Compose override to adjust these limits.

### Optional Free sync window

The [50-day window](/docs/library#free-sync) requires Clerk accounts and an independent restore. Leave it off if your only copy is the live database.

1. Restore a verified backup from the same deployment with its deletion ledger. Keep that restored database read-only on independent storage, outside backup rotation. Set `WEFT_SYNC_WINDOW_RESTORE` to its absolute path inside the relay container.
2. Set `WEFT_FREE_SYNC_WINDOW_ACCOUNTS` to the exact Clerk user IDs, separated by commas. Set `WEFT_FREE_SYNC_CAP_BYTES` to change the default 1 GiB cap. A lower account quota still applies.
3. Restart the relay. An item can leave active storage only once the tablet and the restore match its full encrypted history. A newer save needs a newer backup.

To update the copy by hand, stop the relay and mount a fresh verified restore that includes every archived item. For automatic updates, set `WEFT_SYNC_WINDOW_REFRESH=1` with `WEFT_BACKUP_DIR`. Mount the recovery file’s directory as a separate writable volume. The relay verifies a new read-only copy after each backup and switches files between account exports.

Removing an account from the list stops new removals. Keep the restore mounted until all its files are back in active storage.

### Check usage and change a quota

Set `WEFT_ADMIN_USERS` to a comma-separated list of Clerk user IDs. On a password relay, setting it to `self` gives everyone who knows the password these controls. Leave it empty to disable them.

Send a signed-in session bearer token and the editor’s `Origin` header. Clerk requires the matching origin and issuer settings. `GET /api/admin/stats` shows storage usage. For a 2 GiB limit, send the following JSON to `PUT /api/admin/quota`. Replace `self` with the target user ID for Clerk. Set `bytes` to `null` to restore the default.

```json
{"userId":"self","class":"created","bytes":2147483648}
```

## Alternative deployments

### Run the relay directly with Bun

Follow [Start the server](/docs/self-hosting#start-the-server) through the editor build. Choose a fresh, private data directory and start the relay from the repository root.

```sh
HOST=127.0.0.1 PORT=8080 CLOUD_DB=/path/to/weft.db \
  CLOUD_STATIC_DIR="$PWD/apps/web/build" \
  bun --env-file=.env apps/cloud/src/server.ts
```

Use a TLS reverse proxy for public access. Omit `CLOUD_STATIC_DIR` if another host serves the editor.

### Deploy the frontend separately

Set `PUBLIC_CLOUD_URL` to the HTTPS relay origin in `apps/web/.env` or the frontend build environment. Set `PUBLIC_TLDRAW_LICENSE_KEY` for the editor domain and `PUBLIC_CLERK_PUBLISHABLE_KEY` for Clerk. Keep passwords, secret keys and device profiles out of the frontend build. Set `WEFT_ACCOUNT_AUTHORIZED_ORIGIN` to the editor origin on the relay.

Run `bun run --cwd apps/web build` and publish `apps/web/build`. Serve `/library` from `/library.html` and keep client routes such as `/login` and `/settings/keys` reachable. Rebuild after changing public settings.

For Cloudflare Pages, set `PUBLIC_CLOUD_URL`, `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_PAGES_PROJECT` before running `bash scripts/deploy-cf.sh`. The script checks that the relay accepts the encrypted client before it publishes. Sign in with Wrangler or supply a token outside Git.

### Build the relay container separately

Run from the repository root. Export `WEFT_PASSWORD` privately and set `WEFT_ACCOUNT_AUTHORIZED_ORIGIN` to the editor origin.

```sh
docker build -f apps/cloud/Dockerfile -t weft-cloud .
docker run -p 127.0.0.1:8080:8080 \
  -e WEFT_PASSWORD -e WEFT_ACCOUNT_AUTHORIZED_ORIGIN \
  -v weft-data:/data weft-cloud
```

Use a new volume name if `weft-data` already belongs to another deployment.

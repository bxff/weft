---
title: Server maintenance
description: Upgrade an encrypted Weft relay, restore a backup and monitor storage.
---

[← Self-hosting](/docs/self-hosting)

## Upgrade a same-origin Compose installation

At `/api/health`, check that `encryptedOnly` is `true` and the login mode is `password` or `clerk`.

Sync every device. Keep the public origin, login mode, Docker context and Compose project name unchanged. Start from a clean, full checkout of the running version. Install Bash, Bun, Node.js, Rust, Docker Compose v2 and `jq`.

Copy the stable `selfhost-vMAJOR.MINOR.PATCH` tag and its 40-character commit SHA from the [release notes](https://github.com/bxff/weft/releases). Substitute both in the deployed checkout.

```sh
tag=selfhost-vMAJOR.MINOR.PATCH
commit=FULL_COMMIT_SHA
git fetch origin tag "$tag" &&
  git show "$commit:scripts/selfhost-upgrade.sh" | bash -s -- "$tag" "$commit"
```

Keep the build environment unchanged. For extra `cloud` Compose files, export `WEFT_COMPOSE_OVERRIDES` with their absolute paths in the original order, separated by colons. Set `WEFT_HEALTH_URL` to the full HTTPS URL of `/api/health` to check your proxy too.

Allow space for the build, a temporary copy of `/data` and a verified backup. The helper keeps the previous image. It saves the capture, release details and old web build in `.weft-upgrade/backups/`.

If the upgrade fails before activation, the helper restarts the old container if needed. After activation starts, a failure leaves `.weft-upgrade/activation-pending`. Check the running release, preserve new writes and inspect the backup before clearing that marker or a stale lock.

A successful upgrade leaves Git detached at the verified release. The helper handles the documented named `/data` volume and `/web` bind mount. Follow the release notes for other layouts, external deletion ledgers, Caddy and tablet binaries.

## Opt in to compatible self-host updates

Run a manual upgrade first. In the deployment checkout, check whether the [update channel](https://github.com/bxff/weft/blob/main/selfhost-updates.json) lists a compatible successor for the current commit.

```sh
bun scripts/selfhost-update-channel.mjs --check
```

If the checker prints a tag and SHA, replace `--check` with `--apply` to install it. For automatic updates, schedule that command during a maintenance window using the same account, checkout and environment. Expect brief downtime. Remove the schedule to opt out.

## Back up and restore the relay

Store each library’s recovery key separately. The server backup contains encrypted history and can’t open a notebook on its own.

Set `WEFT_BACKUP_DIR` to a fresh directory on separate storage. For Compose, save this override as `backups.yml`. Replace the host path with an existing directory writable by the container’s `bun` user.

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

Include the override on future starts and upgrades. By default the relay takes a snapshot at startup and every 60 minutes, keeping 24. To change these defaults, set positive values for `WEFT_BACKUP_INTERVAL_MIN` and `WEFT_BACKUP_KEEP`. A restored database starts a new set. Review older sets before deleting them.

The relay checks encrypted revisions before publishing a snapshot. Copy each finished timestamped directory off-host, including `weft.db`, `encrypted.sha256` and `files/` (sometimes empty). Skip `.incomplete-` directories. Monitor free space and the age of the newest off-host copy.

### Restore a capture

**Stop the relay and keep public access closed.** Starting a backup directly could restore revoked access. For scheduled and upgrade backups, choose the folder containing `encrypted.sha256` and `weft.db`.

- **Rolling back a working server?** Export `CLOUD_DB` with the path to the stopped primary’s `weft.db` as seen by the restore command. Keep its SQLite sidecars and `weft.db-files/` together. For the same backup series and library key, owners can sign in on a new device with their current password, passkey or recovery code.
- **Lost the server?** Unset `CLOUD_DB`. Never point it at an older copy. An old backup can’t tell which passwords or codes an owner has replaced.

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

Replace `WEFT_JWT_SECRET` if you set it yourself. Check `/api/health` and sign in again.

If the primary was lost or the library key changed, choose **Use this browser’s key** on a browser that remembers the library. Don’t sign out first. Or choose **Recover from a file** with a matching `.weft-key` or tablet profile and set a new password. If the file requires a later revision, restore a newer backup.

Check a known page, image and earlier save. All restores clear remembered browsers, one-time links, tablet pairings and API keys. [Reconnect tablets](/docs/self-hosting#reconnect-a-tablet) and replace API keys in your scripts.

### Account exports

For Clerk, set `WEFT_ACCOUNT_EXPORT=1` with the [matching browser origin and issuer](/docs/self-hosting#separate-accounts-with-clerk). Download the encrypted history from [Settings](/settings#devices). If `complete.json` is missing, download it again. Use the matching key to [open an export offline](https://github.com/bxff/weft/blob/main/device/revisions/README.md#open-an-account-export-offline). Keep server backups for full recovery.

## Monitor the relay and storage

Self-hosted libraries keep their full history by default. At the limit, you can keep reading while uploads wait.

- **Health.** Check `docker compose logs cloud` and monitor `http://cloud:8080/api/health` from the Compose network and `/api/health` on the public origin. The optional `uptime` service listens on `127.0.0.1:3001`.
- **Capacity.** Set `WEFT_CAPACITY_BYTES` to the space available for all accounts. From 80% usage, new accounts can receive HTTP 503. Writes that would exceed 85% receive HTTP 507 with `reason: "capacity"`. Reads remain available. To expand storage, stop the relay, copy the full data directory, remount it and update the limit.
- **Quota.** Each account gets 1 GiB by default. All revisions count, including PDFs, images and handwriting. Weft counts the encrypted bytes plus 512 bytes per revision. Uploads over 256 KiB leave 1% of the quota (up to 8 MiB) for smaller saves. Set `WEFT_QUOTA_CREATED_BYTES` to change the default or `0` to remove the per-account limit.
- **Rate limits.** Each account can send 100 requests per second with a burst of 500. Set `WEFT_RATE_RPS` and `WEFT_RATE_BURST` in a Compose override to adjust these limits.

### Optional Free sync window

Enable the [50-day window](/docs/library#free-sync) only with Clerk accounts and a verified restore on independent storage.

1. Restore a verified backup from the same deployment with its deletion ledger. Keep that restored database read-only on independent storage, outside backup rotation. Set `WEFT_SYNC_WINDOW_RESTORE` to its absolute path inside the relay container.
2. Set `WEFT_FREE_SYNC_WINDOW_ACCOUNTS` to the exact Clerk user IDs, separated by commas. Set `WEFT_FREE_SYNC_CAP_BYTES` to change the default 1 GiB cap. A lower account quota still applies.
3. Restart the relay. An item can leave active storage only once the tablet and the restore match its full encrypted history. A newer save needs a newer backup.

To update the copy by hand, stop the relay and mount a fresh verified restore that includes every archived item. For automatic updates, set `WEFT_SYNC_WINDOW_REFRESH=1` with `WEFT_BACKUP_DIR`. Mount the recovery file’s directory as a separate writable volume. The relay verifies a new read-only copy after each backup and switches files between account exports.

Removing an account from the list stops further archiving. Keep the restore mounted until all its files return to active storage.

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

Run `bun run --cwd apps/web build` and publish `apps/web/build`. Serve `/library` from `/library.html` and keep client routes such as `/login` and `/settings` reachable. Rebuild after changing public settings.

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

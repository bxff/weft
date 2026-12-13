---
title: Server maintenance
description: Update, back up, and monitor a self-hosted Weft server.
---

[← Self-hosting](/docs/self-hosting)

## Upgrade a same-origin Compose installation

Choose a stable `selfhost-vMAJOR.MINOR.PATCH` tag and its full commit SHA from the [release notes](https://github.com/bxff/weft/releases). Use the checkout and Docker context that started `cloud`. The checkout must match the version you’re running, including before your first managed upgrade.

This command upgrades an encrypted relay. If you used Weft before recovery keys, keep your current relay running and [migrate a copy of your data](https://github.com/bxff/weft/tree/main/tools/migrate) first. A direct Compose rebuild skips this check.

Run the helper from the verified release in your existing checkout.

```sh
tag=selfhost-vMAJOR.MINOR.PATCH
commit=FULL_COMMIT_SHA
git fetch origin tag "$tag"
git show "$commit:scripts/selfhost-upgrade.sh" | bash -s -- "$tag" "$commit"
```

The helper needs a full Git clone, Bash, Bun, [Rust](https://rustup.rs/), Docker Compose v2 and `jq`. If your checkout predates it, get the script from the exact target release and run `bash /path/to/selfhost-upgrade.sh …` from the existing deployment checkout.

- **Compose.** Reuse your `COMPOSE_PROJECT_NAME` and build environment. Set `WEFT_COMPOSE_OVERRIDES` to the same extra Compose files for `cloud`, using absolute paths separated by colons in the original order. Set `WEFT_HEALTH_URL` if you want a health check through your proxy.
- **Before restarting.** Let browser tabs finish syncing when the release notes require it. Leave enough disk space for a build and a copy of `/data`. The helper preserves your environment files. Keep the public URL and login mode the same.
- **Recovery.** The relay stays offline while the helper copies `/data` and checks SQLite. It records the previous image, web build, and data under `.weft-upgrade/backups/`. Review retained copies and images as they accumulate.

A failure before activation restarts the previous container. A failure during activation leaves a marker and the backup for review. Inspect the running version and data before clearing either marker. Restoring automatically could overwrite new writes.

The helper leaves Git detached at the verified release. It updates the standard same-origin source build with a named `/data` volume. Use the release notes for Caddy, tablet binaries, external deletion ledgers, and other deployment layouts.

## Opt in to compatible self-host updates

Run a manual upgrade first to give the running image a verified revision label. The checker looks up your installed commit in Weft’s public upgrade channel. It sends no notebooks, device IDs, or credentials.

```sh
bun scripts/selfhost-update-channel.mjs --check
```

If there’s a match, the checker prints the next tag and full SHA. Use `--apply` to install it. Run from the same checkout, account, and Compose environment you use for manual upgrades, including any TLS or release profiles and public editor keys.

To run updates during a maintenance window, add a timer to the Compose operator’s account. Adjust the paths and time for your server.

```cron
17 3 * * * cd /srv/weft && PATH="$HOME/.cargo/bin:/usr/local/bin:$PATH" bun scripts/selfhost-update-channel.mjs --apply
```

Expect a brief interruption during an update. Remove the timer to opt out. If staging, backup, or readiness fails, check the output and preserve the database before retrying. Use a manual upgrade for custom deployments or changes that need review.

### Publish an eligible upgrade

1. Publish a protected `selfhost-vMAJOR.MINOR.PATCH` tag and release notes. Keep tablet releases as the default release selection.
2. Test the actual upgrade from each predecessor with `WEFT_UPGRADE_FROM=<old SHA> bash scripts/test-selfhost-upgrade.sh`. Verify the data directory, paired tablet, and queued browser edits. Exclude upgrades that change the sync protocol or require a data migration or new settings.
3. Add one `{"from":"<old SHA>","tag":"<tag>","commit":"<new SHA>"}` entry per predecessor in a reviewed PR. Use full SHAs. The updater verifies the tag before building. [Update channel](https://github.com/bxff/weft/blob/main/selfhost-updates.json)

## Back up and restore the relay

Mount a separate volume and point `WEFT_BACKUP_DIR` at it. Each capture includes `weft.db` and its matching `files/` tree. The default is one capture every 60 minutes (`WEFT_BACKUP_INTERVAL_MIN`), keeping the latest 24 (`WEFT_BACKUP_KEEP`).

Copy finished captures off-host to an independent provider or server. SQLite replication omits the files tree. Monitor free space on both volumes and the age of the newest capture at the off-host destination.

### Restore a capture

Stop the old primary and restore to a fresh directory. For a relay using a deletion ledger, fetch the current ledger and trusted minimum generation from outside the backup.

```sh
bun apps/cloud/src/restore-backup.ts --offline \
  --archive "$CAPTURE" --destination "$NEW_DIRECTORY" \
  --ledger "$WEFT_DELETION_LEDGER_PATH" --deployment "$WEFT_DELETION_DEPLOYMENT" \
  --minimum-generation "$WEFT_DELETION_MIN_GENERATION"
```

The command applies later deletions before writing `relay.db` and `relay.db-files/`. Keep the ledger configuration at startup. A capture from before enrollment requires separate handling. Without a ledger, copy `weft.db` and `files/` into the new directory as `relay.db` and `relay.db-files/`.

Open a restored notebook and verify its files before pointing clients at the replacement relay.

### Keep browser and tablet photos recoverable

Deploy the relay before the frontend when a release introduces durable browser image saves. [Image rollout and rollback](https://github.com/bxff/weft/blob/main/docs/image-publication-rollout.md)

If an old tablet and the relay have different images under the same filename, keep both copies. Import the tablet copy as a new image and check both notebooks. For an unresolved browser photo save, keep the browser’s site data and check the notebook before importing the image again.

## Monitor the relay and storage

- **Health.** Check `docker compose logs cloud`. Monitor `http://cloud:8080/api/health` from the Compose network and your public HTTPS origin. The optional `uptime` service listens on `127.0.0.1:3001`.
- **Capacity.** Set `WEFT_CAPACITY_BYTES` to the usable space for user data. At 80%, new accounts receive HTTP 503. At 85%, writes that grow storage receive HTTP 507 with `reason: "capacity"`. Reads and writes that reuse stored data still work. To move to a larger volume, stop the relay, copy the full data directory, remount it, and update the capacity setting before restarting.
- **Quota.** Each account gets 1 GiB by default. Set `WEFT_QUOTA_CREATED_BYTES` to change it or `0` to remove the limit. The encrypted relay counts each save’s size plus 512 bytes. PDFs and handwriting share the same quota.
- **Rate limits.** Each account can send 100 requests per second with a burst of 500. Set `WEFT_RATE_RPS` and `WEFT_RATE_BURST` in your Compose override to change these limits.

### Check usage and change a quota

Set `WEFT_ADMIN_USERS` to a comma-separated list of Clerk user IDs. With a shared password, setting it to `self` gives everyone who knows the password access to these controls. Leave it unset to keep them off.

Send a signed-in session token and the web app’s `Origin`. For Clerk, configure `WEFT_ACCOUNT_AUTHORIZED_ORIGIN` and `WEFT_ACCOUNT_PROVIDER_ISSUER` in [the environment file](https://github.com/bxff/weft/blob/main/.env.example).

`GET /api/admin/stats` shows storage use. To give one account 2 GiB, send this body to `PUT /api/admin/quota`. Set `bytes` to `null` to restore the default.

```json
{"userId":"self","class":"created","bytes":2147483648}
```

## Alternative deployments

### Run the relay directly with Bun

Run `bun install --frozen-lockfile` from the repo root. Copy `.env.example` to `.env`, clear `CLERK_SECRET_KEY`, and set `WEFT_PASSWORD`. Leave `PUBLIC_CLERK_PUBLISHABLE_KEY` empty in the web build.

For PDF import, install Python 3.10+ with venv support, then run `bash scripts/setup-pdf-parser.sh`. The Docker image already includes the parser.

```sh
HOST=127.0.0.1 PORT=8080 CLOUD_DB=/path/to/weft.db bun --env-file=.env apps/cloud/src/server.ts
```

Set `CLOUD_STATIC_DIR` to an absolute path to the built `apps/web/build`
directory if the relay should also serve the frontend. Use a TLS reverse
proxy for public access rather than exposing the plaintext relay port.
For Docker in this mode, use the [same-origin setup](/docs/self-hosting#start-the-server).

### Deploy the frontend separately

Set these variables in `apps/web/.env` or in the frontend build environment. Do not put relay secrets such as `WEFT_PASSWORD` or `CLERK_SECRET_KEY` there:

- `PUBLIC_CLOUD_URL`: the public relay origin, e.g. `https://cloud.weft.example.com`.
- `PUBLIC_CLERK_PUBLISHABLE_KEY`: the publishable key if you use Clerk.
- `PUBLIC_TLDRAW_LICENSE_KEY`: a valid SDK key for the editor domain.

With Bun and Rust installed, run `bun run --cwd apps/web build` from the repository root. Publish `apps/web/build` on a static host. Configure the host to serve the SPA
shell for client routes such as `/app/…`. See the [Vercel configuration](https://github.com/bxff/weft/blob/main/vercel.json) for an example. Changes to the public web settings require a new deployment.

For Cloudflare Pages, configure your own project and domain. Set
`PUBLIC_CLOUD_URL`, `CLOUDFLARE_ACCOUNT_ID`, and `CLOUDFLARE_PAGES_PROJECT`
in the environment before running `scripts/deploy-cf.sh`. Use local Wrangler
authentication or a secret supplied outside Git.

### Build the relay container separately

Build from the **repo root** (workspace packages live in `packages/*`):

```sh
docker build -f apps/cloud/Dockerfile -t weft-cloud .
docker run -p 127.0.0.1:8080:8080 \
  -e CLERK_SECRET_KEY=sk_live_... \
  -v weft-data:/data \
  weft-cloud
```

Then set the web app's `PUBLIC_CLOUD_URL` to this server's public origin.

## Optional tablet recovery checkpoints

Set `WEFT_TABLET_RECOVERY=1` in `weft.service` and restart the daemon to enable checkpoint capture. Both the tablet and relay need recovery support. The backfill skips pages with missing or conflicting resources.

The tablet stores checkpoints under `/home/root/weft/recovery-v1`. They can include native pages, editable browser shapes, and images. The unencrypted store allows up to 256 MiB across link identities and defers new captures when full. Checkpoints remain after disabling capture, changing the link, or deleting relay data. To remove them, stop the daemon and delete the recovery directory.

The stock USB backup covers native documents only. Before a factory reset, let sync finish and leave the tablet idle. Use SSH to copy `/home/root/weft/recovery-v1` and the matching native notebook files from `/home/root/.local/share/remarkable/xochitl` to your computer. Keep the original notebook IDs for `restore-notebook`.

### Recover editable shapes on an existing tablet duplicate

The tablet’s Duplicate action creates a new notebook ID. Use **Recover shapes** in the Library to copy editable browser shapes from the original. Moving a notebook between folders keeps its ID and shapes.

1. Sync both notebooks. Keep the duplicate closed in the browser and idle on the tablet until recovery finishes.
2. In the duplicate’s menu, choose **Recover shapes**. Select the original and review the source page revisions. If several match, check the names and notebook IDs.
3. Choose **Copy editable shapes**. Native files stay in place, and later tablet edits sync normally.

Both notebooks must have 1–32 blank-template pages with unique byte-for-byte matches and complete source checkpoints. The limit is 16 MiB per notebook. This procedure excludes pages with images or assets and destinations that already have browser state. For restoring an original into an empty account, use `weft restore-notebook` with its original notebook ID.

For the CLI, set `WEFT_RESTORE_API_KEY` to a key for the [HTTP API](/docs/api#connect) and preview the mapping by ID.

```sh
weft restore-duplicate --cloud "$CLOUD" --source "$SOURCE_UUID" --target "$DUPLICATE_UUID" --dry-run
```

Replace `--dry-run` with `--checkpoint DIGEST` to apply the reviewed mapping. The relay applies all pages only if the digest still matches. If the connection drops, repeat with the same digest to confirm.

---
title: Self-hosting operations
description: Upgrade, monitor, back up, and recover your own Weft relay.
---

These instructions cover an existing Weft deployment. For a first installation, follow [Self-hosting](/docs/self-hosting).

## Upgrade a same-origin Compose installation

Self-hosted Weft does not check for or install updates by default. Check the
[releases](https://github.com/bxff/weft/releases), read the notes for your
starting version, and use the listed stable `selfhost-vMAJOR.MINOR.PATCH` tag
and **full commit SHA**. For the setup above, run this from the same checkout
and Docker context you used to start `cloud`. Before your first managed upgrade, make sure your
checkout matches the code currently serving traffic:

```sh
bash scripts/selfhost-upgrade.sh selfhost-vMAJOR.MINOR.PATCH FULL_COMMIT_SHA
```

If your checkout predates the helper, obtain `scripts/selfhost-upgrade.sh`
from the exact release you intend to deploy. Run it with `bash /path/to/selfhost-upgrade.sh …`
**from your existing deployment checkout**, while Git still points at the version you are running.
You need a full Git clone, Bash, Bun, Docker Compose v2, and `jq`. The helper keeps Git detached at the verified release
after it switches. Use the same `COMPOSE_PROJECT_NAME` and environment on
subsequent runs. Set `WEFT_COMPOSE_OVERRIDES` to any additional Compose files
used for `cloud` (absolute paths separated by colons, in the same order).
`WEFT_HEALTH_URL` optionally adds a health check through your own proxy. The
helper does not update Caddy, the other services, or tablet binaries.

The helper builds the editor and relay from that commit before taking the
current relay offline. It keeps your root `.env` and existing browser env
files, including your own tldraw and Clerk settings. Keep the same public URL
and login mode so browsers and tablets continue talking to the same relay.
For releases that require it, notify users and let their browser tabs finish syncing before the restart. The backup only contains data that reached the relay.

The relay stays offline while the helper copies its entire `/data` volume,
including SQLite and notebook files, and checks the copied database. Keep
space for that copy and the new build on the host. The previous image tag,
web build, and data are recorded under `.weft-upgrade/backups/`. Backups and
retained images accumulate: monitor usage and remove older verified copies
and their local image tags deliberately. A failure before
activation restarts the previous container. A failure during activation leaves a marker and the backup for operator review. Inspect the running version and data before clearing a lock or pending marker. An automatic restore could overwrite new writes or a migrated database.

This path targets the standard same-origin source build using a named
`/data` volume. Upgrade other layouts, externally managed deletion ledgers,
and standalone web/relay deployments separately with the release notes.

## Opt in to compatible self-host updates

Weft checks the update channel only when you run the checker or set up a timer. Use the manual upgrade for custom deployments and changes that need operator review.

The optional channel is an allowlist of **specific upgrade paths**. The updater reads it from the public Weft GitHub repository. Each entry identifies the exact installed commit, next release tag, and target commit. A check sends a request for the public channel file without including notebooks, device IDs, or credentials.

From your existing managed Compose checkout:

```sh
bun scripts/selfhost-update-channel.mjs --check
```

This prints an eligible tag and commit when an update is available. Without a matching entry it prints nothing. Run the command with `--apply` to install, or set up a timer during a maintenance window. Use the same account, checkout,
Compose settings and build environment as for a manual upgrade, including
any applicable TLS/release profiles or public editor keys. Run one manual upgrade first so that the running image has a verified revision label. For example, add this to the Compose operator's
crontab, adjusting the paths and local maintenance time:

```cron
17 3 * * * cd /srv/weft && /usr/local/bin/bun scripts/selfhost-update-channel.mjs --apply
```

Run the timer on the host with the Compose operator’s account. To opt out, remove the timer. Expect a
brief connection interruption during the update.

If staging, backup, or readiness fails, check the command's output before
retrying. Preserve the current database and check the release notes for fixes that require a manual upgrade.

### Publish an eligible upgrade

1. Create a protected `selfhost-vMAJOR.MINOR.PATCH` tag and a GitHub release
   describing the build and changes. Keep the repository’s default release selection for tablet releases.
2. Exercise the actual old-to-new Compose upgrade for **each** source commit
   you plan to allow. The CI smoke can be run against another supported
   predecessor with `WEFT_UPGRADE_FROM=<old SHA> bash scripts/test-selfhost-upgrade.sh`
   from the checked-out candidate. Check that the data directory, paired
   device, and queued browser edits survive. Do not list any path that requires a data
   migration or new settings, or changes the device/browser sync protocol.
3. Review a PR to add `{"from":"<old SHA>","tag":"<tag>","commit":"<new SHA>"}`
   to the channel file. Use full commit SHAs and at most one next step per source commit. The updater checks the tag against the selected SHA before it builds. [selfhost-updates.json](https://github.com/bxff/weft/blob/main/selfhost-updates.json)

## Back up and restore the relay

Set `WEFT_BACKUP_DIR` to a separate mounted volume. Every
`WEFT_BACKUP_INTERVAL_MIN` (default 60), the relay publishes a directory with
`weft.db` and its matching `files/` tree, including native snapshots and
source documents. It keeps the last `WEFT_BACKUP_KEEP` captures (default 24).
Copy completed capture directories to an independent host or provider to
survive loss of the primary host. SQLite or WAL replication alone omits the
external files. A VPS snapshot kept by the same provider has the same
provider failure risk.

For a relay enrolled in the deletion ledger, stop the old primary and
restore into a new directory on the replacement host. Fetch the current
ledger and trusted minimum generation from outside the archive. For example:

```sh
bun apps/cloud/src/restore-backup.ts --offline \
  --archive "$CAPTURE" --destination "$NEW_DIRECTORY" \
  --ledger "$WEFT_DELETION_LEDGER_PATH" --deployment "$WEFT_DELETION_DEPLOYMENT" \
  --minimum-generation "$WEFT_DELETION_MIN_GENERATION"
```

The command replays later deletions before it publishes `relay.db` and its
matching `relay.db-files/`. Keep the ledger configuration at relay startup.
For an unenrolled backup, restore both `weft.db` and `files/` together in a
new directory as `relay.db` and `relay.db-files/`. An archive that predates
ledger enrollment requires separate handling before use in an enrolled
deployment. Verify a restored notebook and its external files before routing
clients to the new primary.

Monitor available space on both the data and backup mounts. Check the age
of the newest successfully transferred off-host capture at its destination.
The relay's storage quota and local rotation do not measure this transfer.

For releases that introduce durable saves for browser images, deploy the relay before the frontend. Consult the [image rollout and rollback notes](https://github.com/bxff/weft/blob/main/docs/image-publication-rollout.md).

If an older tablet has different bytes for an existing image filename, keep a separate copy of the tablet image from its backup and of the image on the relay. Import the tablet copy as a new image to give it a new filename. Keep both copies until you have checked both notebooks. If a browser photo save is unresolved, keep its browser site data and check the notebook before re-adding the photo.

## Monitor the relay and storage

Run `docker compose logs cloud` to inspect relay errors. The optional `uptime` Compose service is available on `127.0.0.1:3001`. Add monitors for `http://cloud:8080/api/health` from within the Compose network and for your public HTTPS origin. Opt-in sync diagnostics are stored in the relay’s `failure_reports` table.

Set `WEFT_CAPACITY_BYTES` to the portion of the data volume provisioned for user data. At 80% of that limit, new accounts are refused with HTTP 503. At 85%, writes that grow storage return HTTP 507 with `reason: "capacity"`. Reads and writes that reuse existing data remain available. Set `WEFT_ADMIN_USERS` to the comma-separated account IDs authorized for `/api/admin/stats` and `/api/admin/quota`.

The default created-data quota is 1 GiB per user (`WEFT_QUOTA_CREATED_BYTES`). The default source-file quota is 3 GiB (`WEFT_QUOTA_SOURCES_BYTES`). Set either value to `0` for unlimited in that class. To change one account’s limit, send `PUT /api/admin/quota` with an authorized account and `userId`, `class` (`created` or `sources`), and `bytes`. A `null` value restores the default. [Storage limits](/docs/library#storage-limits)

The relay rate limit defaults to 100 requests per second per user with a burst of 500 (`WEFT_RATE_RPS` and `WEFT_RATE_BURST`). To use optional relay settings in Docker, pass them in the `cloud` service environment through a Compose override. The example environment file lists the supported settings. [.env.example](https://github.com/bxff/weft/blob/main/.env.example)

Keep the data on a dedicated volume and monitor free space on both the data and backup volumes. When expanding by moving to a new volume, stop the relay, copy the whole data directory, remount it, and start the relay. Update the configured capacity to match.

## Alternative deployments

### Run the relay directly with Bun

From the repo root, run `bun install --frozen-lockfile`. For PDF import, install Python 3.10+ with venv support and run `bash scripts/setup-pdf-parser.sh`. The Docker image includes the parser. Copy `.env.example` to `.env`, clear the example `CLERK_SECRET_KEY`, and set a strong `WEFT_PASSWORD`. Leave `PUBLIC_CLERK_PUBLISHABLE_KEY` empty in the web build.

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

From the repo root, run `bun run --cwd apps/web build` and publish
`apps/web/build` on a static host. Configure the host to serve the SPA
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

Normal tablet sync does not write recovery checkpoints. To capture editable
checkpoints on a tablet you control, set `WEFT_TABLET_RECOVERY=1` in the
`weft.service` environment and restart the daemon. Both the tablet and relay
need recovery support. Backfill proceeds in batches and a page with a missing
or conflicting resource is not reported as protected.

Checkpoints under `/home/root/weft/recovery-v1` can contain the full native
page, editable browser overlay, and image data. This local copy is not
encrypted by Weft. The daemon allows up to 256 MiB across all link identities
and defers additional capture rather than evicting existing checkpoints.
Local checkpoints remain after you disable capture, change the link, or delete data from the relay.
To remove them, stop the daemon and delete the recovery directory. Ordinary notebook and sync state use separate directories. Keep a separate backup as well.

### Recover editable shapes on an existing tablet duplicate

Tablet Duplicate creates a separate notebook and does not automatically copy
its editable Weft state. A folder move retains the original notebook identity
and its overlay. This process covers whole notebook duplicates.

In the Library, choose **Recover shapes** on the duplicate before opening it
in the browser. Weft checks for source notebooks with matching native pages.
Select the original, review its current page revisions and choose **Copy editable
shapes**. If several originals match, use the notebook names and IDs to identify
the one whose current shapes you want. The `restore-duplicate` command below
provides the same preview and copy by notebook ID.

Wait for both
notebooks to finish syncing and keep the duplicate closed in the browser and
idle on the tablet until recovery completes. The relay can check only edits
and assets it has received. Tablet edits that arrive later still use regular
sync. Both notebooks must have
1–32 blank-template pages, with an unambiguous byte-for-byte match for every
page. Recovery supports up to 16 MiB per notebook and requires complete
source checkpoints. Pages with images, assets, or existing destination
browser state already on the relay are outside this recovery flow. The preview uses
the source's current relay checkpoints. Identical native bytes can represent
several different browser overlays, so confirm these are the source revisions
you want. To restore the original notebook from saved tablet checkpoints into
an empty account, use `weft restore-notebook` with the original notebook ID.

Set `WEFT_RESTORE_API_KEY` to an API key for the account containing both
notebooks. Pass their IDs explicitly and preview which pages and source
revisions the relay will use.

```sh
weft restore-duplicate --cloud "$CLOUD" --source "$SOURCE_UUID" --target "$DUPLICATE_UUID" --dry-run
```

Review the mapping, then repeat the command with `--checkpoint DIGEST` in place
of `--dry-run`. The relay applies the whole mapping only if it still matches
that digest. Neither notebook's native bytes are replaced. If the relay
connection drops during apply, repeat the command with the same digest for
confirmation.

### Experimental append from an isolated native page

Staged native publication is disabled by default. Enable it only on an
isolated test relay with disposable notebooks by setting
`WEFT_EXPERIMENTAL_NATIVE_BRANCH=1` in the relay process environment and
restarting it. With Compose, pass the setting in a `cloud.environment`
deployment override. A disabled relay refuses the upload with HTTP 403
and `native-branch-disabled`. Ordinary tablet sync is unaffected.

Use `rmsyncd --publish-native-branch capture.json --cloud-config cloud.json`
to append new strokes from a separately edited copy of one page. Use the
existing link configuration for the relay account that owns the page. Keep
the configuration private.

Before editing the copy, use the paired device credential to request
`GET /api/documents/{doc}/pages/{page}/native-branch-v2`. Save the original
`.rm` bytes, `x-rm-revision`, and `x-weft-snapshot-authority` from the same
response. Read the publication head from that route and verify that the
authority still matches the base. Put the original and edited files
alongside the manifest in a separate directory outside the live notebook
store. Use real copies and simple filenames. Each file can be up to 32 MiB.
If the live store is at a custom location, pass it with `--xochitl-dir` so
the command can exclude it.

Use these fields in the manifest's `capture` object.

| Field | Value |
| --- | --- |
| `doc`, `page` | The target notebook and page IDs. |
| `baseRevision` | The exact revision recorded with the original file. |
| `head` | The relay's current page revision, read before publication. It must be an `ops:…+…` revision. |
| `baseFile`, `branchFile` | The two filenames beside the manifest. |
| `baseSha256`, `branchSha256` | Lowercase SHA-256 digests of the two files. |

Edits to existing strokes, layers, text, or images require a different
workflow. The relay refuses unsupported captures and new requests based on
a changed head.
The command prints the accepted revision and capture digest on success.
If the reply is lost, retry the original manifest and files with the same
device link. The relay returns the original acceptance even if newer edits
have changed the page. To see what is on the page now, read its current
revision. If the relay refuses the request because the head changed, keep
both files and inspect the relay page before preparing a new capture.

Wrap the capture fields and the recorded destination in the version 2 manifest.

```json
{
  "version": 2,
  "destination": {
    "url": "https://relay.example.org",
    "deviceSha256": "SHA-256 of the exact link token, without a newline",
    "authority": "x-weft-snapshot-authority recorded with the base"
  },
  "capture": { "doc": "…", "page": "…", "head": "…", "baseRevision": "…", "baseFile": "…", "branchFile": "…", "baseSha256": "…", "branchSha256": "…" }
}
```

Use the same `rmsyncd` command and a relay that supports the v2 route. A changed
link, unsupported route, or changed relay authority holds the capture. After a
restart, the exact original request can recover a retained acceptance. If the
relay has no matching acceptance, keep both files for review. The unversioned
manifest can recover an exact legacy acceptance. An otherwise eligible first
publication using it returns HTTP 422 with `native-authority-required`. Keep
the captured files and use the version 2 procedure to record a verified
destination before editing another copy.

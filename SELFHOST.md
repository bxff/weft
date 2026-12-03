# Self-hosting weft

weft splits into two deployable halves plus the tablet daemon:

| Piece              | What it is                                              | Where it runs            |
| ------------------ | ------------------------------------------------------- | ------------------------ |
| **web** (`apps/web`)   | SvelteKit static SPA + prerendered docs                 | **Static host** (e.g. Cloudflare Pages or Vercel)      |
| **cloud** (`apps/cloud`) | Bun store: `bun:sqlite` + WebSockets, device-protocol API | **Bun** directly or in Docker |
| **rmsyncd** (`device/`)  | Rust sync daemon                                        | the reMarkable tablet (shipped separately, not deployed by this infra) |
| **GlitchTip**      | self-hosted, Sentry-compatible error telemetry          | **Docker** (optional telemetry Compose file)  |

## Operating it: what to look at

Three screens answer "is everything working":

1. **Uptime dashboard** — `uptime-kuma` on `127.0.0.1:3001` (ssh tunnel in).
   Add monitors for `http://cloud:8080/api/health`, your public origin and
   GlitchTip; it gives uptime history and alerting (email/webhook) for free.
2. **Errors** — the reporters speak the standard Sentry protocol, so pick
   the sink that fits your ops appetite:
   - **Recommended (zero extra ops):** a hosted Sentry free-tier project —
     set `CLOUD_SENTRY_DSN` for Compose or `SENTRY_DSN` for direct Bun, and
     `PUBLIC_SENTRY_DSN` for the web build.
   - **Fully self-hosted:** use the optional GlitchTip Compose file in step 2.
   Either way: the cloud reports route crashes + process failures, the web
   reports uncaught browser errors, and the sync engine's redacted failure
   reports land in the cloud's `failure_reports` table regardless of sink.
3. **Usage counters** — `GET /api/admin/stats` (admin users only): request /
   429 / 507 counters, per-user storage, doc counts.

To offer tablet updates from your own relay, set `WEFT_DAEMON_RELEASE` and,
if needed, `WEFT_DAEMON_RELEASE_ARMV7` to the corresponding binaries.

## HTTPS: use your tunnel or Caddy

If you use Cloudflare Tunnel for your relay, you can leave the optional
Caddy profile disabled.

For a standalone server without a tunnel, the Compose stack includes **Caddy**: set `WEFT_DOMAIN` in `.env`, point
the domain's DNS at the VPS, open ports 80/443, and run
`docker compose --profile tls up --build -d`.
Caddy fetches and renews Let's Encrypt certificates automatically and proxies
everything — WebSockets included — to the cloud container. The store's own
port 8080 binds to loopback only, so the plaintext API is never on the
internet; local dev and ssh tunnels keep working unchanged.

Rate limiting is application-level and already on by default: per-user token
buckets on every `/api` route (`WEFT_RATE_RPS`/`WEFT_RATE_BURST`, 100/500),
a per-IP bucket on `/api/login`, per-route body caps, per-user storage quotas
and a global capacity watermark. A proxy-level per-IP limit is optional
hardening, not a prerequisite.

## Same-origin Docker quickstart

Serve the editor and relay from your own server without Clerk or hosted Weft.
Use this from a fresh checkout:

1. Run `cp .env.example .env`. Set a strong `WEFT_PASSWORD` in the root
   `.env` and leave `CLERK_SECRET_KEY` empty. Everyone with this password
   shares one library; use it only with people you trust.
2. Leave `PUBLIC_CLOUD_URL` and `PUBLIC_CLERK_PUBLISHABLE_KEY` empty in
   `apps/web/.env` or your shell's build environment. The root `.env` is
   for Compose; it does not configure the browser build. For the editor on a
   public domain, set your own `PUBLIC_TLDRAW_LICENSE_KEY` in
   `apps/web/.env` or export it before building. The SDK may send tldraw a
   license-usage request that includes the current editor URL and license
   status. That request is not required to load the editor.
3. Build and start:
   ```sh
   bun install --frozen-lockfile
   bun run --cwd apps/web build
   docker compose -f docker-compose.yml -f docker-compose.selfhost.yml up --build -d cloud
   ```
   Open <http://localhost:8080/login> to try the browser app. A tablet cannot
   reach the relay using that URL. For tablet pairing, serve Weft at an
   HTTPS address the tablet can reach. To use Caddy, set `WEFT_DOMAIN` in
   the root `.env`, point DNS at your server, open ports 80 and 443, then run:
   ```sh
   docker compose -f docker-compose.yml -f docker-compose.selfhost.yml --profile tls up --build -d cloud caddy
   ```
   Open `https://<your-domain>/install` to generate the setup command.
   If you use your own TLS proxy instead, forward HTTP and WebSockets to
   `127.0.0.1:8080`.

For separate user accounts instead of a shared library, bring your own Clerk
instance: clear `WEFT_PASSWORD` and set `CLERK_SECRET_KEY` in the root
`.env`. Set the matching `PUBLIC_CLERK_PUBLISHABLE_KEY` in
`apps/web/.env` or export it before rebuilding. Leave `PUBLIC_CLOUD_URL`
empty for same-origin hosting. Clerk is optional and not self-hosted.

The images and packages come from their public registries when building from
scratch. The app serves its fonts and editor icons from your deployment.
The tldraw SDK may fetch translations from its own CDN for non-English
locales. The public Noto fonts are the default; the optional
deployment-specific native font profile is not a dependency. Weft's own
error reporting stays off unless you configure it.

## Upgrade a same-origin Compose installation

Self-hosted Weft does not check for or install updates by default. Check the
[releases](https://github.com/bxff/weft/releases), read the notes for your
starting version, and use the listed stable `selfhost-vMAJOR.MINOR.PATCH` tag
and **full commit SHA**. For the setup above, run this from the same checkout
and Docker context you used to start `cloud`. Before your first managed upgrade, make sure your
checkout matches the code currently serving traffic:

```sh
bash scripts/selfhost-upgrade.sh <release-tag> <full-commit-sha>
```

If your checkout predates the helper, obtain `scripts/selfhost-upgrade.sh`
from the exact release you intend to deploy. Run it with `bash /path/to/selfhost-upgrade.sh …`
**from your existing deployment checkout**; don't change that checkout to a
new release before running it. A full Git clone, Bash, Bun, Docker Compose v2,
and `jq` are required. The helper keeps Git detached at the verified release
after it switches. Use the same `COMPOSE_PROJECT_NAME` and environment on
subsequent runs. Set `WEFT_COMPOSE_OVERRIDES` to any additional Compose files
used for `cloud` (absolute paths separated by colons, in the same order).
`WEFT_HEALTH_URL` optionally adds a health check through your own proxy. The
helper does not update Caddy, the other services, or tablet binaries.

The helper builds the editor and relay from that commit before taking the
current relay offline. It keeps your root `.env` and existing browser env
files, including your own tldraw and Clerk settings. Keep the same public URL
and login mode so browsers and tablets continue talking to the same relay.
Tell other users before restarting and let tabs finish syncing for upgrades
whose notes call for it; a server backup cannot recover unsent browser edits.

The relay stays offline while the helper copies its entire `/data` volume,
including SQLite and notebook files, and checks the copied database. Keep
space for that copy and the new build on the host. The previous image tag,
web build, and data are recorded under `.weft-upgrade/backups/`. Backups and
retained images accumulate: monitor usage and remove older verified copies
and their local image tags deliberately. A failure before
activation restarts the previous container. A failure during activation
leaves a marker and the backup for operator review. The helper never restores
over data automatically: a new version may already have migrated the database
or accepted writes. Keep independent backups and do not remove an upgrade lock
or pending marker until you have checked the running version and its data.

This path targets the standard same-origin source build using a named
`/data` volume. Upgrade other layouts, externally managed deletion ledgers,
and standalone web/relay deployments separately with the release notes.

If you want unattended updates, see [the opt-in update channel](SELFHOST_UPDATE_CHANNEL.md).
It can install only publisher-approved exact transitions. First run one
manual upgrade so the running image has a verifiable revision label.

## 1. Run the relay

The relay needs persistent SQLite storage and a process that can keep
WebSocket connections open. The supplied Docker Compose configuration supports
Clerk or a shared password. For Clerk, copy the example environment and set
`CLERK_SECRET_KEY` before starting:

```sh
cp .env.example .env
docker compose up --build cloud
```

The relay listens on <http://localhost:8080>. SQLite persists in the
`cloud-data` volume at `/data/weft.db`. Starting Compose without the
`cloud` target also starts Uptime Kuma. Caddy and GlitchTip are opt-in.

### Password-based self-hosting with Bun

From the repo root, run `bun install --frozen-lockfile`. For PDF import, install Python 3.10+ with venv support and run `bash scripts/setup-pdf-parser.sh`. The Docker image includes the parser. Copy `.env.example` to `.env`, clear the example `CLERK_SECRET_KEY`, and set a strong `WEFT_PASSWORD`. Leave `PUBLIC_CLERK_PUBLISHABLE_KEY` empty in the web build.

```sh
HOST=127.0.0.1 PORT=8080 CLOUD_DB=/path/to/weft.db bun --env-file=.env apps/cloud/src/server.ts
```

Set `CLOUD_STATIC_DIR` to an absolute path to the built `apps/web/build`
directory if the relay should also serve the frontend. Use a TLS reverse
proxy for public access rather than exposing the plaintext relay port.
For Docker in this mode, use the same-origin quickstart above.

## 2. Get a GlitchTip DSN and wire it in

1. Set `GLITCHTIP_POSTGRES_PASSWORD` and `GLITCHTIP_SECRET_KEY` (use hex strings
   from `openssl rand -hex 32`), then run
   the command below and open <http://localhost:8000>. Keep using both
   files for telemetry operations. Include `--profile tls` if you also
   use Caddy.
   ```sh
   docker compose -f docker-compose.yml -f docker-compose.telemetry.yml up -d
   ```
2. Register the first account with the local service. Organization creation
   is initially enabled. After creating your organization, set
   `GLITCHTIP_OPEN_REGISTRATION=False` and rerun the Compose command to
   disable creation of additional organizations. This is not a sign-up gate.
3. Create an **Organization** → **Project** (one for the cloud server, one for
   the web app if you want them separated). Each project gives you a **DSN**.
4. Feed the DSNs back in:
   - Cloud server: set `CLOUD_SENTRY_DSN=<server-project-dsn>` in `.env`, then
     recreate the relay with `up -d cloud`. With direct Bun, set
     `SENTRY_DSN` instead and restart the relay.
   - Web app: set `PUBLIC_SENTRY_DSN=<web-project-dsn>` in the web build environment (it's a public, browser-safe DSN baked into the static bundle).

GlitchTip is published on loopback only. Set `GLITCHTIP_DOMAIN` to the
origin that your browser and relay can reach (via your proxy if needed);
it is used in emails and generated DSNs. This file targets fresh installs.
For an existing GlitchTip database, back up and follow the
[GlitchTip 7 upgrade notes](https://glitchtip.com/blog/2026-11-09-glitchtip-7-0-release/#for-self-hosted-users)
before starting it. Do not delete your existing volumes.

---

## 3. Deploy the static web app

Set these variables in `apps/web/.env` or in the frontend build environment. Do not put relay secrets such as `WEFT_PASSWORD` or `CLERK_SECRET_KEY` there:

- `PUBLIC_CLOUD_URL`: the public relay origin, e.g. `https://cloud.weft.example.com`.
- `PUBLIC_CLERK_PUBLISHABLE_KEY`: the publishable key if you use Clerk.
- `PUBLIC_TLDRAW_LICENSE_KEY`: a valid SDK key for the editor domain.
- `PUBLIC_SENTRY_DSN`: optional browser telemetry.

From the repo root, run `bun run --cwd apps/web build` and publish
`apps/web/build` on a static host. Configure the host to serve the SPA
shell for client routes such as `/app/…`. `vercel.json` provides one
example. Changes to the public web settings require a new deployment.

For Cloudflare Pages, configure your own project and domain. Set
`PUBLIC_CLOUD_URL`, `CLOUDFLARE_ACCOUNT_ID`, and `CLOUDFLARE_PAGES_PROJECT`
in the environment before running `scripts/deploy-cf.sh`. Use local Wrangler
authentication or a secret supplied outside Git.

### Install the tablet

Open `/install` on your deployment, sign in, and generate a token. The setup
command targets your configured relay. The packaged installer downloads the
tablet binary from that relay, so it returns 404 if you have not configured
one. It will not fall back to the hosted Weft relay.

You can instead build and install from a local checkout. For Paper Pro, use
the release build's target and disable legacy unsigned self-updates:

```sh
cd device
cargo zigbuild --locked --no-default-features --release --target aarch64-unknown-linux-musl
cd ..
bun apps/cli/src/cli.ts setup --host root@10.11.99.1 --cloud https://weft.example.com --token '<TOKEN>'
```

This requires Rust with the target installed, Zig, and `cargo-zigbuild`.
Use the token from your own setup page. The source installer finds the build
in `device/target` and does not download a binary. See the
[tablet installer guide](device/installer/README.md) for setup and safeguards.

Update your relay before installing a tablet daemon that uses conditional image
uploads. If the relay is older, existing images remain readable and the daemon
keeps new or changed image files on the tablet until it can upload them safely.

To use the packaged setup command for a Paper Pro, serve a trusted aarch64
`rmsyncd` binary you built or verified yourself. After the build above, run:

```sh
export WEFT_AARCH64_RELEASE="$PWD/device/target/aarch64-unknown-linux-musl/release/rmsyncd"
docker compose -f docker-compose.yml -f docker-compose.selfhost.yml \
  -f docker-compose.release.yml --profile tls up --build -d cloud caddy
```

This mounts that file read-only; it does not sign the binary or enable
self-updates in builds made with `--no-default-features`. If your own proxy
supplies HTTPS, omit `--profile tls` and `caddy`. For rM1/rM2, build the
`armv7-unknown-linux-musleabihf` target and add a corresponding read-only
mount and `WEFT_DAEMON_RELEASE_ARMV7` in your own override. No binary is
served by default.

## 4. Deploy the cloud server (production)

Build from the **repo root** (workspace packages live in `packages/*`):

```sh
docker build -f apps/cloud/Dockerfile -t weft-cloud .
docker run -p 127.0.0.1:8080:8080 \
  -e CLERK_SECRET_KEY=sk_live_... \
  -e SENTRY_DSN=... \
  -v weft-data:/data \
  weft-cloud
```

Then set the web app's `PUBLIC_CLOUD_URL` to this server's public origin.

> **Workspace-in-Docker note:** the cloud imports `@weft/*` packages that
> export raw TypeScript (no build step), so the Dockerfile copies the whole
> workspace and runs them directly with Bun. That's why the build **must** use
> the repo root as its context — `docker-compose.yml` already sets
> `context: .` for you.

## 5. Ops runbook: storage, capacity, backup (#57)

Use the [dry-run storage comparison](docs/retention-shadow.md) to compare a
captured library without changing quota or retention.

These variables are read by the relay process. The supplied Compose file does
not forward the optional quota, rate-limit, or backup variables. Add them to
the `cloud` service environment in an override file, and mount a backup
volume if you enable backups. In direct Bun mode, the relay reads them from
the environment or the env file you explicitly pass.

### Layout: put the data dir on its own volume

Mount a dedicated volume and point
the container's `/data` at it. Even if that volume hits 100%, the OS, SSH,
and the process keep running — disk-full degrades into HTTP errors, never
an outage.

### Capacity protection (set these on a public deploy)

```bash
WEFT_CAPACITY_BYTES=<bytes provisioned for user data>  # e.g. 200 GB of a 256 GB volume
WEFT_ADMIN_USERS=<user id>[,<user id>…]                # enables /api/admin/* for those users
```

At 80% of capacity new accounts are refused (503); at 85% all
storage-growing writes answer 507 `reason:"capacity"` while reads and
existing sync keep working. `GET /api/admin/stats` (admins only) reports the
used fraction, per-user storage, and refusal counters.

### Per-user quotas (two classes)

```bash
WEFT_QUOTA_CREATED_BYTES=1073741824   # notes/ink/history — default 1 GiB, 0 = unlimited
WEFT_QUOTA_SOURCES_BYTES=3221225472   # PDF/EPUB source files — default 3 GiB, 0 = unlimited
```

Notes always sync; a full sources budget just leaves the coldest PDFs
tablet-only (they upload when the user opens them again). Give one user
more space without a redeploy:

```bash
curl -X PUT "$CLOUD/api/admin/quota" \
  -H "authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"userId":"user_…","class":"sources","bytes":10737418240}'   # bytes null = back to default
```

Add a cron disk alert at 70% so you act before users ever see a 503:

```bash
# /etc/cron.hourly/weft-disk-alert
use=$(df --output=pcent /data | tail -1 | tr -dc 0-9)
[ "$use" -ge 70 ] && echo "weft data volume at ${use}%" | mail -s "weft disk" you@example.com
```

### Expanding storage (the whole "scaling" story)

1. Attach or grow a block-storage volume through your hosting provider.
2. Stop the container, `rsync -a /data/ /newdata/`, remount, start.
3. Raise `WEFT_CAPACITY_BYTES`.

Blobs are plain files and the DB is one SQLite file, so this is the entire
procedure. There is no application-level storage tiering to operate.

### Back up and restore the relay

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

For durable browser image saves, upgrade the relay before the browser. See the
[rollout and rollback notes](docs/image-publication-rollout.md). The new browser
saves the original photo and its intended placement locally before sending
either. To recover interrupted photo uploads, open the browser over HTTPS
or at localhost. Remote plaintext browser sessions still upload photos
through the original path. If Weft cannot confirm an image save, check the
notebook before re-adding it. Do not clear browser site data while an image save is unresolved.

Older browsers and tablets can still create images, retry identical bytes and
replace images saved through the legacy route after this upgrade or in a
database that predates guarded image publication. Later relay databases did
not record how each filename was uploaded. Those existing images, guarded
browser placements and conditional tablet uploads require a matching
predecessor for replacement.

If an older tablet already contains different bytes for a protected filename,
copy `<doc>/<page>/<filename>` from its xochitl backup to a separate folder.
Save a second copy of the relay image using an authorized
`GET /api/documents/<doc>/pages/<page>/assets/<filename>`. Import the saved
tablet image into a separate notebook in the browser as a new image. The relay
version stays in the original notebook and the tablet edit gets a new filename.
Keep the separate files until you have checked both notebooks.

### Optional tablet recovery checkpoints

Normal tablet sync does not write recovery checkpoints. To capture editable
checkpoints on a tablet you control, set `WEFT_TABLET_RECOVERY=1` in the
`weft.service` environment and restart the daemon. Both the tablet and relay
need recovery support. Backfill proceeds in batches and a page with a missing
or conflicting resource is not reported as protected.

Checkpoints under `/home/root/weft/recovery-v1` can contain the full native
page, editable browser overlay, and image data. This local copy is not
encrypted by Weft. The daemon allows up to 256 MiB across all link identities
and defers additional capture rather than evicting existing checkpoints.
Disabling capture, changing the link, or deleting data from the relay does
not delete local backups. To remove them, stop the daemon and delete the
recovery directory deliberately; ordinary notebook and sync state are
separate. Recovery is supplementary, not a replacement for a separate backup.

#### Recover editable shapes on an existing tablet duplicate

Tablet Duplicate creates a separate notebook and does not automatically copy
its editable Weft state. A folder move retains the original notebook identity
and its overlay. This process covers whole notebook duplicates.

In the library, choose **recover shapes…** on the duplicate before opening it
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

#### Experimental append from an isolated native page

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

### Explicit GitHub release install

Once a stable tablet release is published, opt in from a computer with a
trusted, signed-in GitHub CLI:

```sh
bunx @bxff/weft setup --release tablet-vMAJOR.MINOR.PATCH --no-auto-reinstall
```

This checks the exact binary's GitHub provenance, architecture, release tag
and source commit before uploading it. Verified installs use the manual
rollback path and reject older releases or changes to a previously installed
version's source or binary. The first verified install establishes the
version floor; legacy deployments have no verified version receipt. Plain
`setup` still uses the existing source/relay install path.

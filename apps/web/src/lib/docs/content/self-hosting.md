---
title: Self-hosting
description: Run the encrypted Weft editor and relay on one server, set up sign-in and connect a tablet.
---

You can run Weft on one server. Docker Compose starts the editor and sync server (the relay), PostgreSQL 18 and a backup service. The database uses a private socket. Your browser and tablet encrypt each save and sync only the parts they’re missing. The relay can see when and how much you sync, but it can’t read your pages.

**Already running Weft with SQLite?** [Move your existing library](/docs/self-hosting-operations#move-an-existing-sqlite-library) before you start this release.

You’ll use two passwords.

- `WEFT_PASSWORD` signs you in to the server. Everyone who knows it shares one account. For separate accounts, use [Clerk](#separate-accounts-with-clerk).
- Your **Weft password** unlocks your notes on your device. Pick a different password when you first open Library. The server can’t reset it.

Decide on the final HTTPS address before you create a library. Your keys and tablet profiles are tied to that address.

## Start the server

Install Git, Bun, Node.js 22, [Rust with rustup](https://rustup.rs/) and Docker with Compose v2. The first editor build installs the WebAssembly tools.

```sh
git clone https://github.com/bxff/weft.git
cd weft
cp .env.example .env
```

1. In the root `.env`, set a strong `WEFT_PASSWORD` and leave `CLERK_SECRET_KEY` empty. Keep this file private.
2. Leave `PUBLIC_CLOUD_URL` and `PUBLIC_CLERK_PUBLISHABLE_KEY` empty in `apps/web/.env` and the build environment. For a public domain, set `PUBLIC_TLDRAW_LICENSE_KEY` to a [tldraw license](https://tldraw.dev/community/license) for that domain.
3. From the repository root, build the editor and start the relay.

```sh
bun install --frozen-lockfile
bun run --cwd apps/web build
docker compose -f docker-compose.yml \
  -f docker-compose.selfhost.yml \
  up --build -d cloud
```

On the server, open [the health check](http://localhost:8080/api/health). Look for `"encryptedOnly": true`, `"protocol": 3` and `"authMode": "password"`. Only the server itself can reach port 8080.

Check the backup logs for `verified` set to `true`. Follow the [storage instructions](/docs/self-hosting-operations#back-up-and-restore-the-relay) to keep the archive and its key safe if the server fails.

```sh
docker compose -f docker-compose.yml -f docker-compose.selfhost.yml logs backup
```

## Pair a tablet

If you already run a reverse proxy, serve your domain over HTTPS and forward requests to `127.0.0.1:8080` with the original `Host` header.

To use the included Caddy proxy instead, point your domain at this server, set `WEFT_DOMAIN` to the hostname in `.env`, and open ports 80 and 443. Then run

```sh
docker compose -f docker-compose.yml \
  -f docker-compose.selfhost.yml \
  --profile tls up -d cloud caddy
```

1. Open `/login` on your domain. Sign in with the server password, then set your Weft password. Choose **Settings → Get recovery code** and store the code privately.
2. For a new or reset tablet, sign in on the computer connected to it. You can use your Weft password without your previous tablet or browser.
3. **Enabling Developer Mode erases a Paper Pro.** Follow `/install` on your server to [back up your files](https://github.com/bxff/weft/blob/main/apps/cli/BACKUP.md) and run the USB restore check. **Stop if the backup or the pre-reset check fails.** The guide also covers USB and SSH.
4. [Build the tablet companion](#build-the-tablet-companion) on the computer you’ll connect over USB.

## Build the tablet companion

Install Zig and `cargo-zigbuild` on the computer connected to the tablet. For Paper Pro, run these commands in your checkout.

```sh
rustup target add aarch64-unknown-linux-musl
(cd device && cargo zigbuild --locked --release --target aarch64-unknown-linux-musl)
```

For reMarkable 1 or 2 (experimental), use `armv7-unknown-linux-musleabihf` in both commands and add `--experimental-rm2` to `setup`.

## Install an encrypted profile

If you use paired sync, [switch to Weft alone](/docs/paired-sync#return-to-weft-alone) before installing a profile or updating the companion. Connect over USB. Replace the example address with your Weft site. Open the private link from your terminal on this computer, sign in and choose **Connect tablet**. Each tablet gets its own credential. Choose **Save tablet profile** if you want a private copy for reconnecting that tablet later.

```sh
bun apps/cli/src/cli.ts setup --connect https://your-domain.example --no-auto-reinstall
bun apps/cli/src/cli.ts doctor
```

If your browser blocks the local connection, choose **Save tablet profile**. You can also get a file from **Settings → Add tablet**. Replace `--connect https://your-domain.example` with `--profile ~/Downloads/tablet.json` using the exact file name. Keep it private. It gives access to your notes.

Keep the tablet online until `doctor` reports that offline history is ready. You can then resume paired sync. To update the companion, rebuild it and rerun `setup` without `--connect` or `--profile` to keep its keys and history.

## Reconnect a tablet

If your tablet lost access, keep its history. In **Settings → Advanced recovery → Reconnect tablet**, select the last profile you installed. Choose **Save tablet profile**, then [install `updated-tablet.json`](#install-an-updated-profile) on that same tablet. Offline edits sync when it reconnects.

If you ran `weft uninstall`, the tablet still has its profile and history. Run `weft setup` again.

Run `setup --connect` with your site address for a new tablet or if you erased Weft’s files. Weft compares any notebooks still on the tablet with the versions on the relay. Only a backup can bring back a file you erased before it synced.

## Update or back up Weft

Keep two kinds of keys safe.

- The server creates `/keys/recovery.key` for the PostgreSQL backup. Store a copy separately from the encrypted archive.
- Each library owner should sync every device, then choose **Settings → Advanced recovery → Save recovery key**. The `.weft-key` file lets you open a matching account export offline. Keep it separate from the export.

Set up [backups and restore](/docs/self-hosting-operations#back-up-and-restore-the-relay) before your first [manual upgrade](/docs/self-hosting-operations#upgrade-a-same-origin-compose-installation). You can then [enable automatic updates](/docs/self-hosting-operations#opt-in-to-compatible-self-host-updates).

## Separate accounts with Clerk

For individual accounts, leave `WEFT_PASSWORD` empty in the root `.env`. Set these values so the relay can verify account changes and admin requests.

| Setting | Value |
| --- | --- |
| `CLERK_SECRET_KEY` | Clerk secret key |
| `WEFT_ACCOUNT_AUTHORIZED_ORIGIN` | Exact HTTPS origin of the editor |
| `WEFT_ACCOUNT_PROVIDER_ISSUER` | Clerk issuer |

Set the matching `PUBLIC_CLERK_PUBLISHABLE_KEY` in `apps/web/.env` or the build environment. Leave `PUBLIC_CLOUD_URL` empty for same-origin hosting. Rebuild and start the server as above. Switching sign-in methods does not transfer libraries between accounts.

Clerk is an external service. The deployment serves its own fonts and editor icons. The tldraw SDK may send a license-usage request or fetch translations for non-English locales.

For a relay without Docker or a separately hosted frontend, see [alternative deployments](/docs/self-hosting-operations#alternative-deployments).

## Change your recovery key

If you’re replacing a tablet, let it finish syncing if you can. [Revoke its access](/settings#devices) before you use **Request sync** on the replacement. Files that never left the original tablet need that tablet or a backup.

A key change needs every notebook online at once. Resume paused files under **Settings → Storage & sync**. Open missing files on the tablet and keep it connected. Raise the relay storage limit if the library won’t fit. Until then, the current key stays in use.

1. Finish syncing every device. If you use [paired sync](/docs/paired-sync#return-to-weft-alone), switch to Weft alone.
2. Choose **Settings → Advanced recovery → Change library key**. Save the new recovery code.
3. Choose **Save new key**, then **Choose key and switch**. Select the new file. Keep both keys until Weft confirms the change.

The change closes public links and disables old tablet credentials and API keys. Use the new recovery code on your other browsers. Set up your password or passkey again and replace any API keys or links you still need.

For each tablet, choose **Settings → Advanced recovery → Update tablet profile**, select its last installed profile and choose **Save updated profile**.

## Install an updated profile

Use the new `updated-tablet.json` on the tablet it belongs to. If your browser renamed the file, change the command to match. Connect over USB. If you use paired sync, [switch to Weft alone](/docs/paired-sync#return-to-weft-alone) first.

Setup replaces your sync settings. This command sets a 500 ms save delay and disables automatic reinstall after firmware updates. For a custom delay, add `--store-timeout` and the delay in milliseconds. Omit `--no-auto-reinstall` only if you already used automatic reinstall with a source build and have no separate firmware guard.

```sh
bun apps/cli/src/cli.ts setup --profile ~/Downloads/updated-tablet.json --no-auto-reinstall
bun apps/cli/src/cli.ts doctor
```

Keep the tablet online until offline history is ready. The new key opens earlier versions in the current library. Keep the matching key for each older backup or export you still need.

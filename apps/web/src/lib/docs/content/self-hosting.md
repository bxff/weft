---
title: Self-hosting
description: Run the encrypted Weft editor and relay on one server, set up sign-in and connect a tablet.
---

Docker Compose serves the editor and relay at one address. Everyone who knows the server password shares one account. Choose a different password to [open your notes](/docs#open-your-notes-on-another-device). The server sees the login password.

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

Check [localhost:8080/api/health](http://localhost:8080/api/health) on the server. Look for `"encryptedOnly": true` and `"authMode": "password"`. Port 8080 listens on loopback.

## Pair a tablet

Choose the final HTTPS address before creating a library. Keys and tablet profiles are tied to that address.

- For the included Caddy proxy, point your domain at the server. Set `WEFT_DOMAIN` to the hostname in the root `.env`, open ports 80 and 443 and run the command below.
- For your own proxy, terminate HTTPS and forward requests to `127.0.0.1:8080`.

```sh
docker compose -f docker-compose.yml \
  -f docker-compose.selfhost.yml \
  --profile tls up -d cloud caddy
```

1. On your domain, open `/login` and sign in. Choose a Weft password.
2. For a new or reset tablet, use the same account and Weft password on the computer connected to it.
3. [Back up your files](https://github.com/bxff/weft/blob/main/apps/cli/BACKUP.md) before enabling Developer Mode on Paper Pro. Enabling it erases the tablet. Follow `/install` on your domain for USB and SSH setup.
4. [Build the tablet companion](#build-the-tablet-companion) on your computer and run setup.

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

If access expires, choose **Settings → Advanced recovery → Reconnect tablet**. Select that tablet’s last profile and choose **Save tablet profile**. [Install `updated-tablet.json`](#install-an-updated-profile) on the same tablet. Weft keeps the history and sends offline edits.

If you ran `weft uninstall`, the tablet still has its profile and history. Run `weft setup` to use them again.

Use **Add tablet** for a new device or after erasing Weft’s files. Weft compares the remaining native documents with saved versions on the relay. You need a backup for anything that never synced.

## Update or back up Weft

The `cloud-data` volume holds the database. Before each backup, sync your devices and choose **Settings → Advanced recovery → Save recovery key**. Store the key separately. It can verify saves up to that point.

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

Use the new recovery code on your other browsers. Set up your password or passkey again. For each tablet, choose **Settings → Advanced recovery → Update tablet profile**, select its last installed profile and choose **Save updated profile**.

## Install an updated profile

Use the new `updated-tablet.json` on the tablet it belongs to. If your browser renamed the file, change the command to match. Connect over USB. If you use paired sync, [switch to Weft alone](/docs/paired-sync#return-to-weft-alone) first.

Setup replaces your sync settings. This command sets a 500 ms save delay and disables automatic reinstall after firmware updates. For a custom delay, add `--store-timeout` and the delay in milliseconds. Omit `--no-auto-reinstall` only if you already used automatic reinstall with a source build and have no separate firmware guard.

```sh
bun apps/cli/src/cli.ts setup --profile ~/Downloads/updated-tablet.json --no-auto-reinstall
bun apps/cli/src/cli.ts doctor
```

Keep the tablet online until offline history is ready. The new key opens earlier versions in the current library. Keep the matching key for each older backup or export you still need.

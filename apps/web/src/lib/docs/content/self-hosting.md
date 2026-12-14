---
title: Self-hosting
description: Run the encrypted Weft editor and relay on one server, set up sign-in and connect a tablet.
---

Docker Compose serves the editor and relay at one address. Everyone with the shared server password uses the same account. Choose a separate Weft password to [open your encrypted notes](/docs#open-your-notes-on-another-device). The server receives the login password, so never reuse it for your notes.

**Moving from an older installation?** If your relay stored readable notebooks, finish syncing every browser and tablet with the previous release. Follow the [offline migration guide](https://github.com/bxff/weft/tree/main/tools/migrate) before switching. Use a separate checkout, a new Compose project name and fresh storage for the encrypted relay. The relay refuses a v1 database. Keep the old backup and tablet files until you verify the import.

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

Set up the final HTTPS address **before creating a library**. Weft binds keys and tablet profiles to the relay origin.

- **Included Caddy proxy.** Point your domain at the server, set `WEFT_DOMAIN` to the hostname in the root `.env`, open ports 80 and 443 and run the command below.
- **Your own proxy.** Terminate HTTPS and forward requests to `127.0.0.1:8080`.

```sh
docker compose -f docker-compose.yml \
  -f docker-compose.selfhost.yml \
  --profile tls up -d cloud caddy
```

1. On your domain, open `/login` and sign in. Choose a Weft password. If you imported an existing library, go to **Settings → Recover from a file** and choose its `.weft-key` file.
2. Choose **Settings → Add tablet** and **Save tablet profile**. Create a separate profile for each tablet. Keep the original `tablet.json` private. It contains the library key and a device credential.
3. [Back up your files](https://github.com/bxff/weft/blob/main/apps/cli/BACKUP.md) before enabling Developer Mode on Paper Pro. Enabling it erases the tablet. Follow `/install` on your domain for USB and SSH setup.
4. [Build the tablet companion](#build-the-tablet-companion) on your computer and install the profile.

## Build the tablet companion

On the computer connected to the tablet, install Zig and `cargo-zigbuild`. For Paper Pro, run these commands in the same Weft checkout.

```sh
rustup target add aarch64-unknown-linux-musl
(cd device && cargo zigbuild --locked --release --target aarch64-unknown-linux-musl)
```

For reMarkable 1 or 2, substitute `armv7-unknown-linux-musleabihf` in both commands and add `--experimental-rm2` to `setup` below. Support for these tablets is experimental.

## Install an encrypted profile

If you use paired sync, [switch to Weft alone](/docs/paired-sync#return-to-weft-alone) before installing a profile or updating the companion. Connect over USB. For a v1 migration, use the [migration setup command](https://github.com/bxff/weft/tree/main/tools/migrate#switch-an-existing-tablet) instead.

```sh
bun apps/cli/src/cli.ts setup --profile ~/Downloads/tablet.json --no-auto-reinstall
bun apps/cli/src/cli.ts doctor
```

Keep the tablet online until `doctor` reports that offline history is ready. You can then resume paired sync. To update the companion, rebuild it and rerun `setup` without `--profile` to keep its keys and history.

## Reconnect a tablet

If tablet access expires, open **Settings → Advanced recovery → Reconnect tablet**. Choose the last profile you installed on that tablet, then **Save tablet profile**. [Install the new `updated-tablet.json`](#install-an-updated-profile) on the same device. Weft keeps its history and sends any offline edits.

If you ran `weft uninstall`, the tablet still has its profile and history. Run `weft setup` to use them again.

Choose **Add tablet** for a different tablet or if you erased Weft’s files and kept only the native documents. Weft checks each notebook against its saved versions. It can recover history that reached the relay. Edits that existed only in the erased files need a backup.

## Update or back up Weft

The `cloud-data` volume holds the relay database. Before each backup, sync your devices and choose **Settings → Advanced recovery → Save recovery key**. Store the matching key separately. After a restore, use that file to check for the saves it records. It can’t tell you whether later edits are missing. Set up [backups and restore](/docs/self-hosting-operations#back-up-and-restore-the-relay) before your first [manual upgrade](/docs/self-hosting-operations#upgrade-a-same-origin-compose-installation). You can also use [opt-in automatic updates](/docs/self-hosting-operations#opt-in-to-compatible-self-host-updates).

## Separate accounts with Clerk

For a new deployment with individual accounts, leave `WEFT_PASSWORD` empty. Set `CLERK_SECRET_KEY` in the root `.env`, `WEFT_ACCOUNT_AUTHORIZED_ORIGIN` to the exact HTTPS origin of the editor and `WEFT_ACCOUNT_PROVIDER_ISSUER` to the Clerk issuer. These last two settings let the relay verify the owner for key changes and admin actions.

Set the matching `PUBLIC_CLERK_PUBLISHABLE_KEY` in `apps/web/.env` or the build environment. Leave `PUBLIC_CLOUD_URL` empty for same-origin hosting. Rebuild and start the server as above. Switching sign-in methods does not transfer libraries between accounts.

Clerk is an external service. The deployment serves its own fonts and editor icons. The tldraw SDK may send a license-usage request or fetch translations for non-English locales.

For a relay without Docker or a separately hosted frontend, see [alternative deployments](/docs/self-hosting-operations#alternative-deployments).

## Change your recovery key

If you lost a tablet, [revoke its access](/settings/keys) first. A replacement tablet can bring back an archived notebook with **Request sync**. If the file never left the missing tablet, you’ll need that tablet or a backup.

All notebooks must be online together for a key change. In **Settings → Storage & sync**, resume paused files. Open missing files on the tablet and keep it connected. If the library won’t fit, increase the storage limit on your relay. Until all files are ready, Weft keeps the current key.

Finish syncing each device. If you use [paired sync](/docs/paired-sync#return-to-weft-alone), switch to Weft alone first. In **Library**, choose **Settings → Advanced recovery → Change library key**. Save the new recovery code. Choose **Save new key**, then **Choose key and switch** and select the new file. Keep both keys until Weft confirms the change.

Use the new recovery code in your other browsers. Set up your password or passkey again in Settings. For each tablet, choose **Settings → Advanced recovery → Update tablet profile**, select the last profile you installed on that device and choose **Save updated profile**.

## Install an updated profile

After reconnecting a tablet or changing the library key, use the newly downloaded `updated-tablet.json` on that same tablet. If your browser added a number to the filename, use the actual path below. Connect over USB and [switch to Weft alone](/docs/paired-sync#return-to-weft-alone) if you use paired sync.

Setup replaces the tablet’s sync settings. The command below uses a 500 ms stroke save delay and disables automatic reinstall after firmware updates. To keep a custom delay, add `--store-timeout` followed by your previous value in milliseconds. Omit `--no-auto-reinstall` only if you already used automatic reinstall with a source build and the tablet has no separate firmware guard.

```sh
bun apps/cli/src/cli.ts setup --profile ~/Downloads/updated-tablet.json --no-auto-reinstall
bun apps/cli/src/cli.ts doctor
```

Keep the tablet online until offline history is ready. The new key opens earlier versions in the current library. Keep the matching key for each older backup or export you still need.

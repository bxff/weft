---
title: Self-hosting
description: Run the Weft editor and relay on your server with Docker Compose, then connect your tablet.
---

Docker Compose runs the editor and sync relay at one address. With a shared password, everyone uses the same library. Use Clerk if each person needs a separate account.

## Start the server

Install Git, Bun, Node.js 22 LTS, [Rust](https://rustup.rs/) and Docker with Compose. The first build sets up the WebAssembly tools.

```sh
git clone https://github.com/bxff/weft.git
cd weft
cp .env.example .env
```

1. In the root `.env`, set a strong `WEFT_PASSWORD` and leave `CLERK_SECRET_KEY` empty.
2. Leave `PUBLIC_CLOUD_URL` and `PUBLIC_CLERK_PUBLISHABLE_KEY` empty in `apps/web/.env` or your build environment. For a public domain, set `PUBLIC_TLDRAW_LICENSE_KEY` to a key issued for that domain. [tldraw license](https://tldraw.dev/community/license)
3. Build the editor and start the relay from the repository root.

```sh
bun install --frozen-lockfile
bun run --cwd apps/web build
docker compose -f docker-compose.yml \
  -f docker-compose.selfhost.yml \
  up --build -d cloud
```

On the server, open [localhost:8080/login](http://localhost:8080/login) and sign in. Port 8080 listens on loopback. From another computer, use an SSH tunnel or the HTTPS setup below.

## Pair a tablet

The tablet needs a reachable HTTPS address.

- **Included Caddy proxy.** Point a domain at the server, set `WEFT_DOMAIN` in the root `.env`, and open ports 80 and 443. Run the command below.
- **Your own proxy.** Forward HTTP and WebSocket traffic to `127.0.0.1:8080`.

```sh
docker compose -f docker-compose.yml \
  -f docker-compose.selfhost.yml \
  --profile tls up -d cloud caddy
```

1. [Build the tablet companion](#build-the-tablet-companion) on the computer you’ll use for setup.
2. Open [Setup](/install) on your domain. Create a library, save its recovery key and download a separate profile for each tablet.
3. Connect over USB and run the command in Setup.

## Update or back up Weft

The `cloud-data` volume holds your database and notebook files. Weft stays on the installed version until you update it.

- Install a specific release with a [manual upgrade](/docs/self-hosting-operations#upgrade-a-same-origin-compose-installation).
- Check for compatible releases with [opt-in automatic updates](/docs/self-hosting-operations#opt-in-to-compatible-self-host-updates).
- Set up [backups and restore](/docs/self-hosting-operations#back-up-and-restore-the-relay).

Self-hosted notebooks stay available regardless of when you last opened them. You can try the hosted policy on a test account. [50-day window setup](https://github.com/bxff/weft/blob/main/docs/free-sync-window.md)

## Separate accounts with Clerk

Clear `WEFT_PASSWORD` and set `CLERK_SECRET_KEY` in the root `.env`. Set the matching `PUBLIC_CLERK_PUBLISHABLE_KEY` in `apps/web/.env` or the build environment. Rebuild the editor and restart the relay. Leave `PUBLIC_CLOUD_URL` empty for a same-origin installation.

Clerk is an external service. The deployment serves its own fonts and editor icons. Source builds use Noto fonts by default. The tldraw SDK may send a license-usage request or fetch translations for non-English locales.

## Build the tablet companion

For Paper Pro, install Rust with the `aarch64-unknown-linux-musl` target, Zig, and `cargo-zigbuild`. Build from the Weft checkout.

```sh
cd device
cargo zigbuild --locked --release --target aarch64-unknown-linux-musl
cd ..
```

For reMarkable 1 or 2, use the `armv7-unknown-linux-musleabihf` target instead. Support for these tablets is experimental.

Connect over USB. Run the command from your [setup page](/install) in the repository root.

## Install an encrypted profile

For an existing installation without a recovery key, [import the library](https://github.com/bxff/weft/tree/main/tools/migrate) before switching. For a new installation, follow [Setup](/install). [Back up your files](https://github.com/bxff/weft/blob/main/apps/cli/BACKUP.md) before enabling Developer Mode on Paper Pro. It erases the tablet.

Run the command from your Weft checkout. Use the path to the profile you just downloaded.

```sh
bun apps/cli/src/cli.ts setup --profile ~/Downloads/tablet.json --no-auto-reinstall
```

To update the companion, rebuild it and run the command again without `--profile`. This keeps the tablet’s existing keys and history.

For a relay without Docker or a separately hosted frontend, see [alternative deployments](/docs/self-hosting-operations#alternative-deployments).

## Change your recovery key

In **My files**, choose **Manage keys → Change recovery key**. Save the new file, then select it when Weft asks. Keep both files until Weft confirms the change.

Use the new key to open the library in each browser. Back up each tablet’s original `tablet.json`. Choose **Manage keys → Update tablet profile**, select the original file and save the updated copy. Install it on the same tablet.

```sh
bun apps/cli/src/cli.ts setup --profile ~/Downloads/updated-tablet.json --no-auto-reinstall
```

Keep the tablet online until `weft doctor` reports that offline history is ready. You can keep writing while Weft checks the new key. Until that check finishes, the tablet saves your notebook but Weft may miss intermediate versions.

The new key opens earlier versions too. The old key can still open earlier copies. If you lost a device, revoke its access in **Settings → Access**.

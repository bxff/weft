---
title: Self-hosting
description: Run the Weft editor and relay on your own server, pair a tablet, and check for updates.
---

This setup serves the editor and relay at one address. Everyone who signs in with the shared password uses the same library. You can also configure Clerk for separate accounts. [Separate accounts with Clerk](#separate-accounts-with-clerk)

## Start the server

Install Git, Bun, Node.js 22 LTS, and Docker with Compose on the server. Clone Weft and copy the example configuration.

```sh
git clone https://github.com/bxff/weft.git
cd weft
cp .env.example .env
```

Set a strong `WEFT_PASSWORD` in the root `.env` and leave `CLERK_SECRET_KEY` empty. The browser build reads `apps/web/.env` or your shell environment. Leave `PUBLIC_CLOUD_URL` and `PUBLIC_CLERK_PUBLISHABLE_KEY` empty so the browser uses your relay. For a public domain, set `PUBLIC_TLDRAW_LICENSE_KEY` there to a [tldraw key](https://tldraw.dev/community/license) for that domain.

```sh
bun install --frozen-lockfile
bun run --cwd apps/web build
docker compose -f docker-compose.yml -f docker-compose.selfhost.yml up --build -d cloud
```

Open `http://localhost:8080/login` on the server and sign in with your password. Port 8080 listens on loopback. To reach a remote server from your browser, use an SSH tunnel or set up HTTPS below. The relay keeps the database and notebook files in the `cloud-data` Docker volume. [How to back up the relay](/docs/self-hosting-operations#back-up-and-restore-the-relay).

Self-hosted notebooks stay available regardless of when you last opened them. To try the hosted Free policy on a test account, see the [50-day window setup](https://github.com/bxff/weft/blob/main/docs/free-sync-window.md).

## Pair a tablet

The tablet needs an HTTPS address it can reach. To use the included Caddy proxy, point a domain at the server, set `WEFT_DOMAIN` in the root `.env`, and open ports 80 and 443. Start Caddy alongside the relay.

```sh
docker compose -f docker-compose.yml -f docker-compose.selfhost.yml --profile tls up -d cloud caddy
```

If you already have a reverse proxy, forward HTTP and WebSocket traffic to `127.0.0.1:8080`.

The setup CLI downloads the tablet companion from your relay. Follow the [tablet build and install instructions](#build-the-tablet-companion) to supply the binary for your model or install it from source.

Open `/install` on your own domain, sign in, and generate a pairing token. Follow the steps from the computer connected to your tablet. The setup command uses your relay and can download the companion once you configure it for your tablet model.

## Update or back up Weft

Weft stays on the version you installed. The operations guide covers [manual upgrades](/docs/self-hosting-operations#upgrade-a-same-origin-compose-installation), [opt-in automatic updates](/docs/self-hosting-operations#opt-in-to-compatible-self-host-updates), and [backups and restore](/docs/self-hosting-operations#back-up-and-restore-the-relay).

## Separate accounts with Clerk

The shared-password setup gives everyone the same library. For separate accounts, use your own Clerk instance. Clear `WEFT_PASSWORD` and set `CLERK_SECRET_KEY` in the root `.env`. Set the matching `PUBLIC_CLERK_PUBLISHABLE_KEY` in `apps/web/.env` or the build environment, then rebuild the frontend and restart the relay. Leave `PUBLIC_CLOUD_URL` empty when the relay serves the editor at the same origin. Clerk is an external service.

The app serves its fonts and editor icons from your deployment. Source builds use public Noto fonts by default. The tldraw SDK may send a license-usage request or fetch translations for non-English locales.

## Build the tablet companion

You can build and install from a local checkout. For Paper Pro, use
the release build's target and disable legacy unsigned self-updates:

```sh
cd device
cargo zigbuild --locked --no-default-features --release --target aarch64-unknown-linux-musl
cd ..
bun apps/cli/src/cli.ts setup --host root@10.11.99.1 --cloud https://weft.example.com --token '<TOKEN>'
```

This requires Rust with the target installed, Zig, and `cargo-zigbuild`.
Use the token from your own setup page. The source installer uses the build in `device/target`. [Tablet installer guide](https://github.com/bxff/weft/blob/main/device/installer/README.md)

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

This mounts the binary read-only. Builds made with `--no-default-features` use manual companion updates. If your own proxy
supplies HTTPS, omit `--profile tls` and `caddy`. For rM1/rM2, build the
`armv7-unknown-linux-musleabihf` target and add a corresponding read-only
mount and `WEFT_DAEMON_RELEASE_ARMV7` in your own override. The relay needs a configured binary for each model it serves.

For Bun without Docker or for separate static and relay deployments, see [Alternative deployments](/docs/self-hosting-operations#alternative-deployments).

---
title: Self-hosting
description: Run the Weft editor and relay on your own server, pair a tablet, and check for updates.
---

This setup serves the editor and relay at one address. Everyone who signs in with the shared password uses the same library. For separate accounts, see the [Clerk configuration](https://github.com/bxff/weft/blob/main/SELFHOST.md#same-origin-docker-quickstart).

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

Open `http://localhost:8080/login` on the server and sign in with your password. Port 8080 listens on loopback. To reach a remote server from your browser, use an SSH tunnel or set up HTTPS below. The relay keeps the database and notebook files in the `cloud-data` Docker volume. [How to back up the relay](https://github.com/bxff/weft/blob/main/SELFHOST.md#back-up-and-restore-the-relay).

Self-hosted notebooks stay available regardless of when you last opened them. To try the hosted Free policy on a test account, see the [50-day window setup](https://github.com/bxff/weft/blob/main/docs/free-sync-window.md).

## Pair a tablet

The tablet needs an HTTPS address it can reach. To use the included Caddy proxy, point a domain at the server, set `WEFT_DOMAIN` in the root `.env`, and open ports 80 and 443. Start Caddy alongside the relay.

```sh
docker compose -f docker-compose.yml -f docker-compose.selfhost.yml --profile tls up -d cloud caddy
```

If you already have a reverse proxy, forward HTTP and WebSocket traffic to `127.0.0.1:8080`.

The setup CLI downloads the tablet companion from your relay. Follow the [tablet build and install instructions](https://github.com/bxff/weft/blob/main/SELFHOST.md#install-the-tablet) to supply the binary for your model or install it from source.

Open `/install` on your own domain. Follow the steps there from the computer connected to your tablet. If you built the companion from source, use the pairing token from that same page.

## Update Weft

Self-hosted installations stay on the version you installed. For a manual upgrade, follow the [Compose upgrade guide](https://github.com/bxff/weft/blob/main/SELFHOST.md#upgrade-a-same-origin-compose-installation) with the `selfhost-v…` tag and full commit SHA from the release notes. The upgrade helper backs up the relay data before switching versions.

From a managed Compose checkout, this checks the [opt-in update channel](https://github.com/bxff/weft/blob/main/SELFHOST_UPDATE_CHANNEL.md).

```sh
bun scripts/selfhost-update-channel.mjs --check
```

The command prints a tag and commit if the channel has an upgrade for your exact revision. Otherwise it prints nothing.

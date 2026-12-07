---
title: Self-hosting
description: Run the Weft editor and relay on your own server, pair a tablet, and check for updates.
---

This setup serves the editor and relay at one address. Everyone who signs in with the shared password uses the same library. For separate accounts, see the [Clerk configuration](https://github.com/bxff/weft/blob/main/SELFHOST.md#same-origin-docker-quickstart).

## Start the server

Install Git, Bun, Node.js 22 LTS, and Docker with Compose on the server. Then clone Weft:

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

Open `http://localhost:8080/login` on the server and sign in with your password. Port 8080 listens on loopback. To reach a remote server from your browser, use an SSH tunnel or set up HTTPS below. The relay keeps the database and notebook files in the `cloud-data` Docker volume. See [relay backups](https://github.com/bxff/weft/blob/main/SELFHOST.md#back-up-and-restore-the-relay) before storing your only copy there.

## Pair a tablet

The tablet needs an HTTPS address it can reach. To use the included Caddy proxy, point a domain at the server, set `WEFT_DOMAIN` in the root `.env`, and open ports 80 and 443. Then run:

```sh
docker compose -f docker-compose.yml -f docker-compose.selfhost.yml --profile tls up -d cloud caddy
```

If you already have a reverse proxy, forward HTTP and WebSocket traffic to `127.0.0.1:8080`.

The setup CLI downloads the tablet companion from your relay. Follow the [tablet build and install instructions](https://github.com/bxff/weft/blob/main/SELFHOST.md#install-the-tablet) to supply the binary for your model or install it from source. On a Paper Pro, [back up your notebooks](https://github.com/bxff/weft/blob/main/apps/cli/BACKUP.md) before enabling Developer Mode, which erases the tablet.

Visit `/install` on your own domain, sign in, and generate the pairing command. Run the packaged installer on the computer connected to the tablet by USB. That computer needs Bun and OpenSSH. For a source build, use the token from that page with the source installer. After setup, leave the tablet awake on Wi-Fi and open `/library` on your server to check the first sync.

## Update Weft

Self-hosted installations stay on the version you installed. For a manual upgrade, follow the [Compose upgrade guide](https://github.com/bxff/weft/blob/main/SELFHOST.md#upgrade-a-same-origin-compose-installation) with the `selfhost-v…` tag and full commit SHA from the release notes. The upgrade helper backs up the relay data before switching versions.

From a managed Compose checkout, you can also check the [opt-in update channel](https://github.com/bxff/weft/blob/main/SELFHOST_UPDATE_CHANNEL.md):

```sh
bun scripts/selfhost-update-channel.mjs --check
```

If the channel lists an upgrade from your exact revision, the command prints its tag and commit. Otherwise it exits without output.

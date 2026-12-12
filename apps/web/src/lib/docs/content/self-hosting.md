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

1. Make a companion binary available for your tablet model. [Tablet build and install instructions](#build-the-tablet-companion)
2. Open `/install` on your domain, sign in, and generate a pairing token.
3. Follow Setup from the computer connected to your tablet.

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
cargo zigbuild --locked --no-default-features --release --target aarch64-unknown-linux-musl
cd ..
```

Run this from the repository root to serve the binary through your relay. The packaged CLI can then download it.

```sh
export WEFT_AARCH64_RELEASE="$PWD/device/target/aarch64-unknown-linux-musl/release/rmsyncd"
docker compose -f docker-compose.yml \
  -f docker-compose.selfhost.yml \
  -f docker-compose.release.yml \
  --profile tls up --build -d cloud caddy
```

The mount is read-only. If your own proxy handles HTTPS, omit `--profile tls` and `caddy`. For reMarkable 1 or 2, build `armv7-unknown-linux-musleabihf` and add a read-only mount and `WEFT_DAEMON_RELEASE_ARMV7` in a Compose override.

To install from your checkout instead, use the token from your own setup page.

```sh
bun apps/cli/src/cli.ts setup --host root@10.11.99.1 --cloud https://weft.example.com --token '<TOKEN>'
```

Builds made with `--no-default-features` use manual companion updates. Update your relay before installing a companion that uses conditional image uploads. An older relay can still serve existing images. The tablet keeps new or changed images locally until it can upload them safely. [Tablet installer guide](https://github.com/bxff/weft/blob/main/device/installer/README.md)

For a relay without Docker or a separately hosted frontend, see [alternative deployments](/docs/self-hosting-operations#alternative-deployments).

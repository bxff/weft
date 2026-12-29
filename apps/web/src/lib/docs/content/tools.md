---
title: Packages and tablet tools
description: Work with native pages, back up tablet files and install a companion release.
---

## npm packages

For whole notebooks and their history, use the [Rust SDK](/docs/rust) or [local HTTP API](/docs/api). The npm packages below work with individual pages or a tablet connected over USB.

### Read and write a .rm page

Install [`@bxff/rm-format`](https://www.npmjs.com/package/@bxff/rm-format) with `npm install @bxff/rm-format`. Save the following as `copy.mjs` beside a reMarkable v6 page called `page.rm`. Run `node copy.mjs` to print the layer names and write a separate copy.

```js
import { readFile, writeFile } from 'node:fs/promises'
import { RmDocument } from '@bxff/rm-format'

const bytes = await readFile('page.rm')
const page = RmDocument.parse(bytes, { strictFraming: true })
console.log(page.layers().map(layer => layer.label))
await writeFile('copy.rm', page.serialize(), { flag: 'wx' })
```

The copy keeps the page’s native records. Store any linked images and the original PDF separately. The [codec guide](https://github.com/bxff/weft/tree/main/packages/rm-format) covers text edits, photos and older pages.

### Build Try Weft

[Try Weft for macOS](/docs/mac) runs on localhost. To look around without creating drafts or sending pages, pass `--read-only`.

```sh
curl -fsSL https://weft.page/mac.sh | sh -s -- --read-only
```

If `weft --help` lists `mac`, you can also run `weft mac --read-only`. Add `--no-open` to print the private link instead of opening a browser. Avoid sharing that link.

For development, [download the source](https://github.com/bxff/weft/archive/refs/heads/main.zip) and unzip it. The checkout needs [Bun](https://bun.sh/), [Rust with rustup](https://rustup.rs/) and [Node.js](https://nodejs.org/) 22.12 or later. From the root of the checkout, run the following commands.

```sh
bun install --frozen-lockfile
sh device/revisions/build.sh
bun run --cwd apps/cli build
node apps/cli/dist/cli.js mac
```

The local server reads the desktop app’s downloaded files and writes drafts. A second local server on a different port supplies the bundled editor in an isolated frame. Neither server needs an internet connection. The frame receives just the selected page, its editable shapes and any rendered PDF background. The file list, full PDF and local access token stay with the local server and its tab. Only the local toolbar can send a page to the desktop app.

### Back up over USB

Use [`@bxff/weft`](https://www.npmjs.com/package/@bxff/weft) for native USB backups. Run `bunx @bxff/weft@0.1.19` for commands or `bunx @bxff/weft@0.1.19 restore --help` for restore options.

Turn on the USB web interface on your tablet. Choose a new backup folder.

```sh
bunx @bxff/weft@0.1.19 backup --output "$HOME/reMarkable backup"
```

Before a factory reset, follow the [USB setup guide](/install#backup) to compare the backup with your tablet. **Stop if the check fails.** USB can back up a file too large to put back. The entire upload, including the compressed `.rmdoc` and multipart headers, must fit below 100,000,000 bytes. Duplicate folder paths can also prevent a restore.

Keep the tablet connected and close the USB library tab before running this check.

```sh
bunx @bxff/weft@0.1.19 restore --before-reset --input "$HOME/reMarkable backup"
```

After a reset, recreate the original folders on the tablet and restore from the verified backup.

```sh
bunx @bxff/weft@0.1.19 restore --input "$HOME/reMarkable backup"
```

See [Restore and check your notebooks](/install#restore) for folder options. For another backup, use a new folder. [Repeat a USB backup](https://github.com/bxff/weft/blob/main/apps/cli/BACKUP.md#repeat-a-usb-backup) explains how to reuse unchanged data on supported drives.

## Tablet tools

The optional [`weft-tablet` helper](https://github.com/bxff/weft/tree/main/tools/weft-tablet#install-over-wi-fi) can capture the tablet’s screen, send a gesture or export a PDF. Weft sync works without it. Setup, companion updates, firmware repair and `weft uninstall` leave it alone.

On Paper Pro, [back up the tablet before enabling Developer Mode](/install). That change erases the tablet. Use an awake tablet with a trusted Wi-Fi SSH connection, key authentication and a verified host key. Replace `192.0.2.11` with your Wi-Fi address or use an SSH alias. This tool refuses the USB address.

On macOS or Linux, install Rust with rustup, Zig, `cargo-zigbuild` and OpenSSH. Run the installer from the checkout. It builds the command for your computer and sends the Paper Pro helper directly to the tablet over SSH. This works without a Weft account or relay.

```sh
export WEFT_TABLET_HOST=root@192.0.2.11
./tools/weft-tablet/install.sh
weft-tablet status
weft-tablet doctor
weft-tablet screenshot before.png
```

Add `--rm2` for the experimental reMarkable 2 build. Once the Rust target and crates are cached, `--offline` builds without downloading anything. Keep the tablet connected to Wi-Fi. The [manual steps](https://github.com/bxff/weft/tree/main/tools/weft-tablet#manual-build) show how to check SSH first.

The last line of `doctor` shows the helper version. Check the screenshot before sending a real gesture. On a disposable page, try `weft-tablet tap 0.5 0.5`, then `weft-tablet screenshot after.png`. `0.5 0.5` taps the center. Coordinates are fractions measured from the top left of the screenshot.

After a firmware update, check `weft-tablet doctor` again. The helper can remain under `/home/root`. To update it, repeat the install steps. To remove it, run `weft-tablet uninstall`, check that `doctor` reports `missing`, then run `cargo uninstall weft-tablet` on the computer. See [removal instructions](https://github.com/bxff/weft/tree/main/tools/weft-tablet#update-or-remove-the-helper) if you also use private relay services.

Generate a native ink fixture with [`weft-notebook make-rm`](https://github.com/bxff/weft/tree/main/tools/weft-tablet). To create an encrypted notebook or edit text, use the [local HTTP API](/docs/api).

## Connect an agent

The [local MCP server](/docs/mcp) lets an agent inspect a page and preview changes to ink and browser shapes. It starts read-only. To keep the tools focused on one notebook, set `WEFT_DOCUMENT_ID` to its ID. You can also [call the tools from a shell](/docs/mcp#use-the-cli).

With write access to the whole library, an agent can [create folders and notebooks](https://github.com/bxff/weft/blob/main/apps/cli/MCP.md#create-a-folder-or-notebook), rename items, move them and pin them. It can also move items to Weft Trash, list them and [restore eligible items](https://github.com/bxff/weft/blob/main/apps/cli/MCP.md#undo-a-move-to-trash). Use the tablet to restore items from the tablet’s own Trash or to delete anything permanently.

The [move command](https://github.com/bxff/weft/blob/main/apps/cli/MCP.md#move-an-item) checks the original folder and directory revision before saving. If a reply gets lost, list the items again to see where the file ended up.

The underlying API key still gives access to the whole library. Keep it outside your agent’s workspace. Your MCP client may send readable text or images to its model provider.

## Install a verified tablet release

Install Bun, Node.js 22.2 or later, OpenSSH and a recent [GitHub CLI](https://cli.github.com/). You don’t need to sign in to GitHub. The installer uses GitHub’s attestations to verify the tablet binary, its source commit and the release tag. It checks the processor architecture and journal format before switching services.

Follow [tablet setup](/install) for the backup, reset and SSH instructions. On a **new or reset tablet**, run this command from Terminal. If you host Weft yourself, replace `https://weft.page` with your site’s address. For reMarkable 1 or 2, add `--experimental-rm2` after `setup` in the command below.

```sh
bunx @bxff/weft@0.1.19 setup --connect https://weft.page --release tablet-v0.3.22 --no-auto-reinstall
```

Open the private link on this computer, unlock Library and choose **Connect tablet**. If your browser blocks the connection, save the tablet profile and replace `--connect https://weft.page` with `--profile ~/Downloads/tablet.json`.

Standard setup requires `--no-auto-reinstall` for verified releases. It checks the saved installation receipt and rejects older versions or a changed build of the same version. After a firmware update, run `bunx @bxff/weft@0.1.19 doctor` over USB and reinstall if needed.

## Update an encrypted tablet

Save and close your notebooks. Connect over USB, leave Developer Mode on and keep the existing libraries, profile and history. Skip the factory reset. Use the same release on all tablets and reload the browser after updating.

Version 0.3.21 fixes a sync stall caused by a stray formatting mark in typed text. If a new notebook is missing an image, other notebooks can keep syncing while Weft waits for the original file.

### Paper Pro with paired sync running

Run this command once. It restarts the Weft service and keeps your pairing and save delay. There’s no need to switch to Weft alone or upload a new profile.

```sh
bunx @bxff/weft@0.1.19 setup --update-paired --release tablet-v0.3.22 --no-auto-reinstall
```

After an interrupted sync, leave the tablet awake and connected while Weft checks both copies. A large library can take several minutes. Run `bunx @bxff/weft@0.1.19 doctor` to check progress. Keep both copies if a notebook still needs attention.

If setup cannot verify the active pairing, keep both libraries and the original `paired.json`. Check [paired sync](/docs/paired-sync) before switching modes.

### Weft alone

Standard setup restarts the tablet editor. On reMarkable 1 or 2, add `--experimental-rm2` after `setup`. If you changed the save delay, pass `--store-timeout` again with your value in milliseconds. It defaults to 500.

```sh
bunx @bxff/weft@0.1.19 setup --release tablet-v0.3.22 --no-auto-reinstall
bunx @bxff/weft@0.1.19 doctor
```

Keep the tablet online until the offline history check finishes. If access expired, [reconnect the same tablet](/docs/self-hosting#reconnect-a-tablet) and add `--profile ~/Downloads/updated-tablet.json` to the update command.

On Paper Pro, if you switched off paired sync, resume it with the same release and the original paired profile. Repeat any custom `--store-timeout` here too.

```sh
bunx @bxff/weft@0.1.19 setup --paired-profile paired.json --release tablet-v0.3.22 --no-auto-reinstall
```

## Uninstall and reconnect

On a standard installation, close the notebook on the tablet, let pending changes sync and [back up the native files](#back-up-over-usb). Over USB, run `bunx @bxff/weft@0.1.19 uninstall`. Check that reMarkable sync resumes. The installer stops if it detects a [paired installation](/docs/paired-sync#return-to-weft-alone). Switching to Weft alone keeps both libraries on disk, so uninstall stays blocked.

**Keep `/home/root/weft`.** Uninstall leaves your native notebooks, Weft profile, local history, pending edits and any verified release receipt on the tablet. To reinstall with a verified release, [repeat the update commands](#update-an-encrypted-tablet) without `--connect`. For a local build, choose **Reinstall Weft** and use the same companion options. If access expired, [refresh the existing tablet profile](/docs/self-hosting#reconnect-a-tablet).

**If only reMarkable Connect files remain**, let them finish downloading and back them up. With no Weft state left, [connect as a new tablet](#install-a-verified-tablet-release) to the same Weft library. Weft compares native files with its signed revisions. A matching notebook can recover its editable shapes and History from Weft. If a file is incomplete, keep both copies while sync catches up. A duplicate with a new ID needs [Recover shapes](/docs/library#recover-shapes-on-a-duplicate).

Native files alone cannot recreate Weft’s editable shapes or history. Only a backup can recover edits erased before they reached either service. Check the notebook and its History in Weft before discarding any backup.

## Build from source

To try automatic reinstall after firmware updates, use a source build. Install Bun, OpenSSH, Rust, Zig and `cargo-zigbuild`. [Build the companion for your model](/docs/self-hosting#build-the-tablet-companion), then run setup from the root of that same checkout. For a **new or reset tablet**, run the following command.

```sh
bun apps/cli/src/cli.ts setup --connect https://weft.page
```

For an **existing encrypted tablet**, run `bun apps/cli/src/cli.ts setup` to keep its current profile. Add `--no-auto-reinstall` if you already have a separate firmware guard. You can set a custom save delay on either installation path with `--store-timeout 900` for 900 ms. The default is 500 ms.

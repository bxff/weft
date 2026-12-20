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

### Back up over USB

Use [`@bxff/weft`](https://www.npmjs.com/package/@bxff/weft) for native USB backups. Run `bunx @bxff/weft@0.1.10` for commands or `bunx @bxff/weft@0.1.10 restore --help` for restore options.

Turn on the USB web interface on your tablet. Choose a new backup folder.

```sh
bunx @bxff/weft@0.1.10 backup --output "$HOME/reMarkable backup"
```

Before a factory reset, follow the [USB setup guide](/install#backup) to compare the backup with your tablet. **Stop if the check fails.** USB can back up a file too large to put back. The entire upload, including the compressed `.rmdoc` and multipart headers, must fit below 100,000,000 bytes. Duplicate folder paths can also prevent a restore.

Keep the tablet connected and close the USB library tab before running this check.

```sh
bunx @bxff/weft@0.1.10 restore --before-reset --input "$HOME/reMarkable backup"
```

After a reset, recreate the original folders on the tablet and restore from the verified backup.

```sh
bunx @bxff/weft@0.1.10 restore --input "$HOME/reMarkable backup"
```

See [Restore and check your notebooks](/install#restore) for folder options. For another backup, use a new folder. [Repeat a USB backup](https://github.com/bxff/weft/blob/main/apps/cli/BACKUP.md#repeat-a-usb-backup) explains how to reuse unchanged data on supported drives.

## Tablet tools

Use [`weft-tablet`](https://github.com/bxff/weft/tree/main/tools/weft-tablet#build) over SSH to draw, tap or export a PDF. To compare the screen before and after a tap, run these commands.

```sh
weft-tablet wake
weft-tablet screenshot before.png
weft-tablet tap 0.5 0.5
weft-tablet screenshot after.png
```

`0.5 0.5` taps the center. Coordinates are fractions measured from the top left of the screenshot.

- Run `weft-tablet doctor` for the model, software version, and input devices. On the tablet, see **Settings → General → Software** for its version.
- Generate a native ink fixture with [`weft-notebook make-rm`](https://github.com/bxff/weft/tree/main/tools/weft-tablet). To create an encrypted notebook or edit text, use the [local HTTP API](/docs/api).

## Connect an agent

The [local MCP server](https://github.com/bxff/weft/blob/main/apps/cli/MCP.md) lets an agent inspect a page and preview changes to ink and browser shapes. It starts read-only. To keep the tools focused on one notebook, set `WEFT_DOCUMENT_ID` to its ID.

The underlying API key still gives access to the whole library. Keep it outside your agent’s workspace. Your MCP client may send readable text or images to its model provider.

## Install a verified tablet release

Install Bun, Node.js 22.2 or later, OpenSSH and a recent [GitHub CLI](https://cli.github.com/). Sign in to GitHub.com with `gh auth login`. The installer uses GitHub’s attestations to verify the tablet binary, its source commit and the release tag. It checks the processor architecture and journal format before switching services.

Follow [tablet setup](/install) for the backup, reset and SSH instructions. On a **new or reset tablet**, run this command from Terminal. If you host Weft yourself, replace `https://weft.page` with your site’s address. For reMarkable 1 or 2, add `--experimental-rm2` after `setup` in every install or update command.

```sh
bunx @bxff/weft@0.1.10 setup --connect https://weft.page --release tablet-v0.3.5 --no-auto-reinstall
```

Open the private link on this computer, unlock Library and choose **Connect tablet**. If your browser blocks the connection, save the tablet profile and replace `--connect https://weft.page` with `--profile ~/Downloads/tablet.json`.

Verified releases require `--no-auto-reinstall`. The installer rejects older verified releases and changed copies of the same release. After a firmware update, run `bunx @bxff/weft@0.1.10 doctor` over USB and reinstall if needed.

## Update an encrypted tablet

Use the same release for both sync modes. Version 0.3.1 can read the earlier local history. After it converts a page restored by an older tablet, downgrading can leave that tablet unable to open its local history.

**Keep the existing profile and history.** Leave Developer Mode on and skip the factory reset. Connect over USB. If you use [paired sync](/docs/paired-sync#return-to-weft-alone), switch to Weft alone first with `bunx @bxff/weft@0.1.10 setup --weft-only`.

To update the companion, run these commands without `--connect` or `--profile`.

```sh
bunx @bxff/weft@0.1.10 setup --release tablet-v0.3.5 --no-auto-reinstall
bunx @bxff/weft@0.1.10 doctor
```

Keep the tablet online until the offline history check finishes. If access expired, [reconnect the same tablet](/docs/self-hosting#reconnect-a-tablet) and add `--profile ~/Downloads/updated-tablet.json` to the update command.

If you switched off paired sync, resume it with the same release and the original paired profile.

```sh
bunx @bxff/weft@0.1.10 setup --paired-profile paired.json --release tablet-v0.3.5 --no-auto-reinstall
```

## Build from source

To try automatic reinstall after firmware updates, use a source build. Install Bun, OpenSSH, Rust, Zig and `cargo-zigbuild`. [Build the companion for your model](/docs/self-hosting#build-the-tablet-companion), then run setup from the root of that same checkout. For a **new or reset tablet**, run the following command.

```sh
bun apps/cli/src/cli.ts setup --connect https://weft.page
```

For an **existing encrypted tablet**, run `bun apps/cli/src/cli.ts setup` to keep its current profile. Add `--no-auto-reinstall` if you already have a separate firmware guard. You can set a custom save delay on either installation path with `--store-timeout 900` for 900 ms. The default is 500 ms.

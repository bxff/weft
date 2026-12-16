---
title: Packages and tablet tools
description: Work with native pages, back up tablet files and install a companion release.
---

## npm packages

<a id="read-and-write-a-rm-page"></a>
[`@bxff/rm-format`](https://www.npmjs.com/package/@bxff/rm-format) reads and writes standalone reMarkable v6 pages. Install it with `npm install @bxff/rm-format` and [try the Node.js example](https://github.com/bxff/weft/tree/main/packages/rm-format). For whole notebooks and their history, use the [encrypted SDK](/docs/api#sdk).

Use [`@bxff/weft`](https://www.npmjs.com/package/@bxff/weft) for native USB backups. Run `bunx @bxff/weft` for commands or `bunx @bxff/weft restore --help` for restore options.

Turn on the USB web interface on your tablet. Choose a new backup folder.

```sh
bunx @bxff/weft backup --output "$HOME/reMarkable backup"
```

Before a factory reset, follow the [USB setup guide](/install#backup) to compare the backup with your tablet. **Stop if the check fails.** USB can back up a file too large to put back. The entire upload, including the compressed `.rmdoc` and multipart headers, must fit below 100,000,000 bytes. Duplicate folder paths can also prevent a restore.

After a reset, recreate the original folders on the tablet and restore from the verified backup.

```sh
bunx @bxff/weft restore --input "$HOME/reMarkable backup"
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

## Install a verified tablet release

Use an authenticated GitHub CLI and a stable release that supports encrypted profiles. In your checkout, replace the tag and use your Weft site address. Follow [tablet setup](/install) to connect the tablet.

```sh
bun apps/cli/src/cli.ts setup --connect https://weft.page \
  --release tablet-vMAJOR.MINOR.PATCH --no-auto-reinstall
```

The installer verifies the binary’s GitHub provenance, architecture, tag and source commit. After the first verified install, it rejects older releases and altered copies of a release. Rollback is manual.

For a local build, [build the companion](/docs/self-hosting#build-the-tablet-companion) and [install your profile](/docs/self-hosting#install-an-encrypted-profile).

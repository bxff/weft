---
title: Packages and tablet tools
description: Work with native pages, back up tablet files and install a companion release.
---

## npm packages

<a id="read-and-write-a-rm-page"></a>
[`@bxff/rm-format`](https://www.npmjs.com/package/@bxff/rm-format) reads and writes standalone reMarkable v6 pages. Install it with `npm install @bxff/rm-format` and [try the Node.js example](https://github.com/bxff/weft/tree/main/packages/rm-format). For whole notebooks and their history, use the [encrypted SDK](/docs/api#sdk).

[`@bxff/weft`](https://www.npmjs.com/package/@bxff/weft) backs up or restores native tablet notebooks over USB. Run `bunx @bxff/weft` to list commands, or `bunx @bxff/weft restore --help` to see the restore options.

Turn on the tablet’s USB web interface before backing up. Choose a new output folder.

```sh
bunx @bxff/weft backup --output "$HOME/reMarkable backup"
```

Before a factory reset, follow the [USB setup guide](/install#backup). It checks that the backup matches the tablet and flags files or folders USB restore can’t handle. After a reset, recreate the folders on the tablet and restore from the same backup.

```sh
bunx @bxff/weft restore --input "$HOME/reMarkable backup"
```

See [Restore and check your notebooks](/install#restore) for USB setup and folder options.

## Tablet tools

[`weft-tablet`](https://github.com/bxff/weft/tree/main/tools/weft-tablet#build) gives developers and coding agents a way to test on a real reMarkable over SSH. You can draw with the pen, tap a control or export a PDF. Here’s how to check what changed after a tap.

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

From the source checkout, use an authenticated GitHub CLI and a stable tablet release that supports encrypted profiles. Replace the example tag and path with your release and [tablet profile](/install).

```sh
bun apps/cli/src/cli.ts setup --profile ~/Downloads/tablet.json \
  --release tablet-vMAJOR.MINOR.PATCH --no-auto-reinstall
```

The installer checks the binary’s GitHub provenance, architecture, tag, and source commit before uploading it. The first verified install sets a version floor. Later installs reject older releases and changes to a version’s source or binary. Verified installs use manual rollback.

For a local build, [build the companion](/docs/self-hosting#build-the-tablet-companion) and [install your profile](/docs/self-hosting#install-an-encrypted-profile).

---
title: Packages and tablet tools
description: Use Weft’s npm packages or give a coding agent access to a physical reMarkable for testing.
---

## npm packages

<a id="read-and-write-a-rm-page"></a>
[`@bxff/rm-format`](https://www.npmjs.com/package/@bxff/rm-format) reads and writes reMarkable v6 pages. Install it with `npm install @bxff/rm-format`. [Node.js example](https://github.com/bxff/weft/tree/main/packages/rm-format)

[`@bxff/weft`](https://www.npmjs.com/package/@bxff/weft) installs Weft and backs up or restores native tablet notebooks over USB. Run `bunx @bxff/weft` to list commands, or `bunx @bxff/weft restore --help` to see the restore options.

Turn on the tablet’s USB web interface before backing up. Choose a new output folder.

```sh
bunx @bxff/weft backup --output "$HOME/reMarkable backup"
```

Follow the [USB backup steps](/install#backup) before enabling Developer Mode. After a reset, restore from the same folder.

```sh
bunx @bxff/weft restore --input "$HOME/reMarkable backup"
```

See [Restore and check your notebooks](/install#restore) for USB setup and folder options.

## Tablet tools

Build [`weft-tablet`](https://github.com/bxff/weft/tree/main/tools/weft-tablet#build) and set up SSH to your test tablet. Then use it to see the screen before and after a tap.

```sh
weft-tablet wake
weft-tablet screenshot before.png
weft-tablet tap 0.5 0.5
weft-tablet screenshot after.png
```

`0.5 0.5` taps the center. Coordinates are fractions measured from the top left of the screenshot.

- Run `weft-tablet doctor` for the model, software version, and input devices. On the tablet, see **Settings → General → Software** for its version.
- Create a scratch notebook or edit its text with [`weft-notebook`](https://github.com/bxff/weft/tree/main/tools/weft-tablet#notebook-fixtures-and-pdf-comparison). After it syncs, pass the notebook ID to `weft-tablet export-pdf` to get the tablet’s PDF.

## Install a verified tablet release

Use a stable tablet release tag from a computer with an authenticated GitHub CLI.

```sh
bunx @bxff/weft setup --release tablet-vMAJOR.MINOR.PATCH --no-auto-reinstall
```

The installer checks the binary’s GitHub provenance, architecture, tag, and source commit before uploading it. The first verified install sets a version floor. Later installs reject older releases and changes to a version’s source or binary. Verified installs use manual rollback.

To [build from source](/docs/self-hosting#build-the-tablet-companion), run `bun apps/cli/src/cli.ts setup` from the checkout after building the companion.

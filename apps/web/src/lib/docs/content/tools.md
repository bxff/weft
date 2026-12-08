---
title: Packages and tablet tools
description: Use Weft’s npm packages or give a coding agent access to a physical reMarkable for testing.
---

## Tablet tools

A coding agent can use [`weft-tablet`](https://github.com/bxff/weft/tree/main/tools/weft-tablet#build) to test the reMarkable’s own interface. Once you’ve built the tool and set up SSH to a test tablet, the agent can capture the screen, tap a control, and check the next screenshot.

```sh
weft-tablet wake
weft-tablet screenshot before.png
weft-tablet tap 0.5 0.5
weft-tablet screenshot after.png
```

Here `0.5 0.5` taps the center. Coordinates are fractions of the screenshot measured from the top left.

Run `weft-tablet doctor` to see the tablet model, software version, and available input devices. On the tablet, check the installed version under **Settings → General → Software**.

Use [`weft-notebook`](https://github.com/bxff/weft/tree/main/tools/weft-tablet#notebook-fixtures-and-pdf-comparison) to create a scratch notebook or edit its text through the [HTTP API](/docs/api). After the tablet syncs, pass the ID returned by `weft-notebook create` to `weft-tablet export-pdf` to export the PDF rendered by the tablet.

## npm packages

<a id="read-and-write-a-rm-page"></a>
[`@bxff/rm-format`](https://www.npmjs.com/package/@bxff/rm-format) reads and writes reMarkable v6 pages in JavaScript. Install it with `npm install @bxff/rm-format`. The [Node.js example](https://github.com/bxff/weft/tree/main/packages/rm-format) reads the layers from a page and writes a copy.

[`@bxff/weft`](https://www.npmjs.com/package/@bxff/weft) is the published setup CLI. The USB backup tool is available from the [current source checkout](https://github.com/bxff/weft). With the tablet’s USB web interface enabled, run `bun install` in the checkout, then `bun apps/cli/src/desktop.ts` for the backup wizard. See the [setup guide](/install#backup) for the terminal workflow.

## Install a verified tablet release

Once a stable tablet release is published, opt in from a computer with a
trusted, signed-in GitHub CLI:

```sh
bunx @bxff/weft setup --release tablet-vMAJOR.MINOR.PATCH --no-auto-reinstall
```

This checks the exact binary's GitHub provenance, architecture, release tag
and source commit before uploading it. Verified installs use the manual
rollback path and reject older releases or changes to a previously installed
version's source or binary. The first verified install establishes the
version floor; legacy deployments have no verified version receipt. Use plain `setup` for a source build or a binary supplied by your relay.

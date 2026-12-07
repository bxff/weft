---
title: Packages and tablet tools
description: Use Weft’s npm packages or give a coding agent access to a physical reMarkable for testing.
---

## Tablet tools

[`weft-tablet`](https://github.com/bxff/weft/tree/main/tools/weft-tablet) lets a coding agent test against the tablet’s own UI. Build the tool and set up SSH to a private test tablet using the instructions in its README. To inspect the screen from your computer:

```sh
weft-tablet wake
weft-tablet screenshot before.png
```

The agent can use that image to choose where to tap or draw. Coordinates run from 0 to 1, starting at the top left. For example, to tap the center and see what changed:

```sh
weft-tablet tap 0.5 0.5
weft-tablet screenshot after.png
```

Run `weft-tablet doctor` to see the tablet model, software version, and available input devices. On the tablet, check the installed version under **Settings → General → Software**.

Use [`weft-notebook`](https://github.com/bxff/weft/tree/main/tools/weft-tablet#notebook-fixtures-and-pdf-comparison) to create a scratch notebook or edit its text through the [HTTP API](/docs/api). After the tablet syncs, pass the ID returned by `weft-notebook create` to `weft-tablet export-pdf` to export the PDF rendered by the tablet.

## npm packages

<a id="read-and-write-a-rm-page"></a>
[`@bxff/rm-format`](https://www.npmjs.com/package/@bxff/rm-format) is the JavaScript codec for a single reMarkable v6 page. Install it with `npm install @bxff/rm-format`. Pass the page bytes to `RmDocument.parse(bytes)` to inspect layers, strokes, or typed text. Call `serialize()` on the document to write the page back. [Node.js file example](https://github.com/bxff/weft/tree/main/packages/rm-format)

[`@bxff/weft`](https://www.npmjs.com/package/@bxff/weft) is the backup and setup CLI. With the tablet’s USB web interface enabled, run `bunx @bxff/weft backup --dry-run` to list the notebooks available for backup. For installation, the [setup page](/install) generates a pairing command for your account.

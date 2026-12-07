---
title: Developer tools
description: The reMarkable page codec, tablet setup CLI, and tools for testing on a physical tablet.
---

## Read and write a .rm page

A reMarkable v6 `.rm` file holds one page. The [`@bxff/rm-format` codec](https://www.npmjs.com/package/@bxff/rm-format) reads and writes those bytes in Node.js or a browser.

```sh
npm install @bxff/rm-format
```

```js
import { readFile, writeFile } from 'node:fs/promises'
import { RmDocument } from '@bxff/rm-format'

const page = RmDocument.parse(await readFile('page.rm'))
console.log(page.layers().map(layer => layer.label))
await writeFile('copy.rm', page.serialize())
```

Use the [HTTP API](/docs/api) for notebook names, browser overlays, and linked files.

## Tablet tools

[`@bxff/weft`](https://www.npmjs.com/package/@bxff/weft) backs up notebooks over USB and installs the tablet companion. The [setup page](/install) gives you the pairing command.

With SSH access to a private test tablet, a coding agent can use [`weft-tablet`](https://github.com/bxff/weft/tree/main/tools/weft-tablet) to see and control the reMarkable screen. It can take a screenshot, tap a button or draw a stroke, then capture the result. The `weft-notebook` command creates and edits test notebooks through the HTTP API.

## CI and releases

The web app and relay deploy after [CI](https://github.com/bxff/weft/actions/workflows/ci.yml) passes on `main`.

To release the codec, bump the version in `packages/rm-format/package.json`, update `bun.lock`, and merge to `main`. The [release workflow](https://github.com/bxff/weft/actions/workflows/release-codec.yml) publishes the new version to npm.

---
title: Developer tools
description: Work with native page files, test on a tablet, and release the page codec.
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

Notebook names, browser overlays, and linked files are stored separately. Use the [HTTP API](/docs/api) to fetch them or edit a notebook on the relay.

## Tablet tools

Use [`@bxff/weft`](https://www.npmjs.com/package/@bxff/weft) to back up notebooks over USB, install the tablet companion, or check its connection. The [setup guide](/install) has the pairing command for your tablet.

On a private test tablet, use `weft-tablet` to take screenshots, send touch and pen input, or export a PDF. The companion `weft-notebook` command creates test notebooks and edits them through the HTTP API. See the [tablet tools README](https://github.com/bxff/weft/tree/main/tools/weft-tablet) for build and setup instructions.

## CI and releases

[CI](https://github.com/bxff/weft/actions/workflows/ci.yml) tests the web app, relay, and tablet daemon. It also runs the editor in Chromium. When a push to `main` passes CI, GitHub Actions deploys the web app and relay.

To release the codec, bump the version in `packages/rm-format/package.json`, update `bun.lock`, and merge to `main`. The [publish workflow](https://github.com/bxff/weft/actions/workflows/release-codec.yml) checks npm on every push to `main`. For a new version, it tests the tarball, attaches it to a GitHub release, and publishes it to npm through trusted publishing.

If a release fails, rerun it in GitHub Actions. You can also run **Publish the page codec** manually on `main`.

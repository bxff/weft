# @weft/rm-format

Read and write a reMarkable v6 page in Node.js or a browser. The codec has no runtime dependencies. It accepts bytes and leaves file access to the caller.

```sh
npm install https://github.com/bxff/weft/releases/download/rm-format-v0.0.1/weft-rm-format-0.0.1.tgz
```

```js
import { readFile, writeFile } from 'node:fs/promises'
import { RmDocument } from '@weft/rm-format'

const page = RmDocument.parse(await readFile('page.rm'))
console.log(page.layers().map(layer => layer.label))
await writeFile('copy.rm', page.serialize())
```

Use `RmDocument.empty(crypto.randomUUID())` to start a page. The root export includes the block reader and writer, scene types, and native text helpers. TypeScript declarations ship with the package.

A notebook can contain multiple pages, browser shape data, images, and a source PDF or EPUB. Use the [relay API](https://weft.page/docs/api) to access those parts.

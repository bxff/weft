# @bxff/rm-format

Read and write a single reMarkable v6 `.rm` page in Node.js or a browser. The codec takes bytes and has no runtime dependencies.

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

For a blank page, use `RmDocument.empty(crypto.randomUUID())`. The package also exports the block reader and writer, scene types, and native text helpers, with TypeScript declarations.

Use the [HTTP API](https://weft.page/docs/api) to list a notebook’s pages, fetch its images and browser shapes, or download the PDF beneath its handwriting.

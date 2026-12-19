# @bxff/rm-format

Read, edit and serialize a reMarkable page in Node.js, a browser or a module worker. The package includes the Rust codec as WebAssembly. It runs synchronously and makes no network requests.

```sh
npm install @bxff/rm-format
```

```js
import { readFile, writeFile } from 'node:fs/promises'
import { RmDocument } from '@bxff/rm-format'

const page = RmDocument.parse(await readFile('page.rm'), { strictFraming: true })
console.log(page.layers().map(layer => layer.label))
await writeFile('copy.rm', page.serialize())
```

For a blank page, use `RmDocument.empty(crypto.randomUUID())`. Keep the same author UUID for later edits. A page can assign that UUID a different numeric slot after it is saved on the tablet.

The Paper Pro 3.29 tool names for three wire IDs differ from historical SDK names. The SDK keeps the original `Pen` values so existing code still writes the same bytes. Use the corresponding `PaperProPen` constant when choosing these tools by name.

| Native tool | ID | Historical SDK name |
| --- | --- | --- |
| `PaperProPen.MECHANICAL_PENCIL_2` | 13 | `Pen.PENCIL_2` |
| `PaperProPen.PENCIL_2` | 14 | `Pen.BALLPOINT_2` |
| `PaperProPen.BALLPOINT_2` | 15 | `Pen.MECHANICAL_PENCIL_2` |

## Reading pages

The default reader follows the Paper Pro 3.29 block version limits. Use `{ reader: '3.26' }` to check compatibility with the earlier reader. An unsupported required block fails the entire read. Optional unknown blocks, opaque values and header extensions retain their bytes. Use `strictFraming: true` for imports and archive checks. The default editor recovery mode accepts an incomplete final header.

`page.serialize()` writes a v6 page. Image and PDF files live separately. Keep those resources alongside the page. The [HTTP API](https://weft.page/docs/api) lists a notebook’s pages and retrieves images, browser shapes and the PDF beneath its handwriting.

The scene tree resolves competing placements of the same moved stroke or image. When several native text records describe one column, `page.rootTextBlock` and `page.tree().rootText` show the assembled column. Use `insertText`, `deleteText`, `insertFormatCode` or `setParagraphStyle` to save a text change. This consolidates the column while keeping its native character IDs. Reading and drawing leave the physical text records in `page.blocks` intact. If their ranges or origins cannot be reconciled, requesting the column throws and the original blocks remain available.

## Image placements

Use `imageCorners(image.vertices, image.indices)` before editing a photo. The four returned indices identify the top left, top right, bottom right and bottom left texture corners, even when the image is rotated or reflected. A `null` result means the placement falls outside the editable Paper Pro 3.29 rectangle format. Preserve the original blocks and asset. Fractional texture coordinates can make a photo disappear on the tablet. Crop the bitmap before adding it.

A drag keeps the first placement ID. Read it with `imageMoveOrigin(block.extraValueData)`, falling back to `block.itemId` for the first drag. Use `withImageMoveOrigin(block.extraValueData, firstId)` on the replacement. A duplicate starts a separate lineage. Pass `null` instead of `firstId` to remove the link and preserve later fields.

## Older notebooks

Versions 3–5 need a conversion author. Use the source page dimensions when converting handwriting on a PDF. The default canvas measures 1404 × 1872, or 1872 × 1404 with `landscape: true`.

```js
const legacy = { authorUuid: editingAuthorUuid, width: 612, height: 792 }
const page = RmDocument.parse(oldPageBytes, { legacy, strictFraming: true })
const converted = page.serialize()
```

Keep the original bytes. Save and reuse the converted page across clients so each copy shares one migration ID. Passing `legacy` on a v6 read preserves the existing migration.

For an original combined `.lines` document, `splitLines(bytes)` returns an array of v5 pages in document order. It throws if any page is incomplete.

## Upgrading from 0.0.4

Version 0.1.0 removes the TypeScript text mergers (`mergeRootTextInto` and `mergeLegacyRootTextInto`), their helpers (`rootTextUnresolvedMergeSlots`, `verifyOpaqueRootText`, `rootTextStateKey`) and the types `RootTextLineage` and `RootTextMergeLineage`.

Standalone page editing still works. Weft merges entire pages in Rust through its [encrypted notebook SDK](https://weft.page/docs/api#sdk). If you call a retired helper, pin `@bxff/rm-format@0.0.4` until you can switch to notebook synchronization.

## WebAssembly

The first codec operation instantiates the bundled module. Browsers with a restrictive content security policy need WebAssembly compilation enabled through `'wasm-unsafe-eval'` in `script-src`.

When developing in the Weft repository, install Cargo and the `wasm32-unknown-unknown` Rust target. Fetch the pinned math dependency once with `cargo fetch --locked --manifest-path packages/rm-format/Cargo.toml`. After editing the shared Rust sources, rebuild offline with `node packages/rm-format/build-wasm.mjs`. Packaging checks that the generated module is current.

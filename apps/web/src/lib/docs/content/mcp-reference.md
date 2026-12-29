---
title: MCP reference
description: Inputs, output and access modes for every Weft MCP tool, native ink operation and tldraw command.
---

See [all 24 tools and their access requirements](/docs/mcp#available-tools) or [connect an agent](/docs/mcp#connect-your-client). The examples use Weft CLI 0.1.22.

For an MCP client, use the [agent guide](/mcp/agent.md), [tool schemas](/mcp/tools.json) and [brush settings](/mcp/brushes.json). The schemas show the tools available with write access to the whole library. Call `tools/list` to see which ones your connection offers.

## Access modes

| Command | Access |
| --- | --- |
| `weft mcp` | Run a local stdio server. Read, render and preview. |
| `weft mcp --write` | Also edit and organise pages. Without a document limit, manage files, folders and Trash. |
| `weft tool` | Print the read-only shell tools and their input schemas. |
| `weft tool --write` | Print shell schemas including writes. No remembered previews. |

Add a tool name to either `weft tool` command to call it with JSON on stdin. Use `-h` or `--help` for usage. Listing schemas and calling `weft tool get_brushes` need no connection.

`WEFT_RELAY` is the relay origin. `WEFT_API_KEY_FILE` is a private file path. `WEFT_DOCUMENT_ID` restricts the server to one document UUID. Omit the variable for library access. Creating, moving and restoring items or listing Trash requires `--write` with no document limit. The key itself retains access to the entire library.

## Library

- **`list_documents`** accepts optional `query` (case-insensitive name substring, up to 256 characters), `offset` and `limit`. Each result has `document`, `name`, `kind` and `pinned`. Check `availability` before opening. Unscoped results include `parent`. With write access to the whole library you also get `directoryRevision`.
- **`list_pages`** takes `document` and optional `revision`, `offset` and `limit`. Returns page IDs and names in reading order, plus the current notebook revision.
- **`create_folder`** and **`create_notebook`** take a trimmed `name` of 1–128 UTF-16 code units and return `document`. Omit `parent` to create in My files. To create inside a folder, pass its ID as `parent` together with `directoryRevision` from the same listing. Check for an existing copy before retrying.
- **`rename_item`** takes `document`, `directoryRevision` and a trimmed `name` of 1–128 UTF-16 code units.
- **`set_pinned`** takes `document`, `directoryRevision` and `pinned` (true or false). Check the current `pinned` value in `list_documents`. Get a fresh listing after each change.
- **`move_item`** takes `document`, `from`, `parent` and `directoryRevision`. Pass the item's current parent as `from` and the existing destination folder as `parent`. Use `""` for the root. You can move a notebook, PDF or folder. You can’t move a folder into itself or one of its subfolders. Get a fresh listing between moves.
- **`move_items`** moves up to 127 items from the same folder in one transaction. Pass an array of distinct IDs as `documents` together with `from`, `parent` and `directoryRevision`. If one item has moved since you checked, Weft rejects the whole batch. Refresh the listing before you retry.

- **`move_to_trash`** takes `document`, its current parent as `from`, and `directoryRevision` from `list_documents`. A folder hides its contents. Weft keeps the history and leaves the originals on the tablet.
- **`list_trash`** takes optional `offset` and `limit`. Returns the top-level items in Weft Trash, their `restorable` flags and the current `directoryRevision`. Restorable items include their original `parent`. Check it when two files have the same name. Restore a folder before looking for items you trashed separately inside it.
- **`restore_item`** takes a restorable `document` and `directoryRevision` from `list_trash`. Returns the original `parent`. If the tablet moved an item to Trash, restore it there. No tool permanently deletes files.

For example, find the test notebook and its destination with `list_documents`. If it currently lives at the root, send this to `move_item` after substituting the returned values.

```json
{
  "document": "TEST_NOTEBOOK_UUID",
  "from": "",
  "parent": "TESTING_FOLDER_UUID",
  "directoryRevision": "DIRECTORY_REVISION"
}
```

For several files, call `move_items` once. Replace `"document": "TEST_NOTEBOOK_UUID"` with `"documents": ["FIRST_UUID", "SECOND_UUID"]` and keep the same folder fields.

A successful move confirms the new folder in Weft. The tablet still has to receive it. If you also use the reMarkable desktop app, it gets changes through reMarkable Cloud. Check the individual file’s sync status there if the folders differ.

## Organise pages

Only notebooks support `add_page` and `move_page`. PDF and EPUB pages keep their original order.

Start with `list_pages`. Pass the notebook’s `document` and current `revision` to each write. Each result contains the affected `page` ID and the revision to use next. Positions use page IDs so you can work with a long notebook without sending its entire page list.

- **`add_page`** appends a blank page. To insert it at the beginning, pass `"after": null`. To insert it after a particular page, set `after` to that page’s ID.
- **`move_page`** takes `page` and `after`. Choose another page in this document as the anchor, or use null for the first position.
- **`rename_page`** takes `page` and a trimmed `name` of 1–256 UTF-16 code units. The name appears in `list_pages`. Typed text on the page stays intact.

If a reply is lost, check the order and names in `list_pages` before retrying. A successful insert creates a new page ID.

## Read a page

Page calls use the `document` and `page` UUIDs. Add `revision` to a read to check that the current notebook still matches. Weft rejects the read if another save has arrived. Use `page_history` to list earlier versions. Revisions are 64 lowercase hexadecimal characters.

For paginated results, `offset` starts at 0. The default `limit` is 50, with a range of 1–200. Pass `next` as the next offset until it is null. Keep the same revision while paging.

- **`read_page`** returns geometry, template, layers, warnings and separate paginated `strokes` and `shapes`. Add `strokeId` to get one native stroke and its paginated samples. Both modes accept `offset` and `limit`. Check `editable` before changing anything.
- **`read_text`** returns native typed text and the revision. For handwriting, use `render_ink`. For a tldraw label, inspect `shapes.items[].fields.text`.
- **`render_ink`** returns a PNG of visible native ink and metadata. Check `warnings`, `omitted` and `complete`. An apparently blank area can contain a PDF, an image, a template or typed text.
- **`page_history`** accepts `offset` and `limit`. Versions are newest first. The first entry at offset zero is current.
- **`get_brushes`** takes `{}`. It returns the [native pens, colours, dynamics and limits](/mcp/brushes.json) without opening a page.

To inspect a previous version, pass an earlier ID from `page_history` as `source` to `read_page`, `read_text` or `render_ink`. Use the same document and page. The optional input `revision` still checks the current notebook. The returned `revision` identifies the version you inspected. Read the current page again before making changes. Only `restore_page` writes the older contents back.

An optional `viewport` on `render_ink` and `preview_ops` takes `x` and `y` for the native top-left corner, `width` and `height` of 32–1600 pixels each, and `scale` of 0.05–3 pixels per native unit. X increases rightward and Y downward. Use `geometry.bounds` because X can be negative. A crop only changes what you see. It does not limit an edit.

## Preview and save

Every call below requires `document`, `page` and the current `revision`. Use the revision returned by a successful write for the next read. An edit anywhere in the notebook can invalidate it.

- **`preview_ops`** takes `ops` and optional `viewport`. Returns an image, warnings and a summary without saving. A writable MCP connection also returns `previewId`.
- **`apply_preview`** takes `previewId` and saves that exact plan. Use the latest successful preview on the same writable MCP connection, once. A reconnect, another preview or a save attempt can invalidate it.
- **`apply_ops`** takes `ops` and saves directly in one batch. Check the returned `revision`, `created`, `moved`, `shapes` and `removedShapes`. A moved stroke can get a new ID.
- **`replace_text`** takes the complete new `text`, up to 32,768 UTF-16 units. Read the current text first. Omitting a paragraph removes it.
- **`restore_page`** takes `source`, an earlier version ID from `page_history`. It replaces the whole page, including ink, text and objects. Confirm the version first.

Try this `preview_ops` input on a blank page. Substitute real IDs and a revision first. The line is native ink. The caption stays editable as text in Weft.

```json
{
  "document": "DOCUMENT_UUID",
  "page": "PAGE_UUID",
  "revision": "CURRENT_REVISION",
  "ops": [
    {"type":"add_layer","name":"Study"},
    {
      "type":"draw","layer":"$new","brush":"fineliner",
      "color":"black","thicknessScale":2,"pressure":0.7,
      "strokes":[{"points":[[-220,300],[0,180],[220,300]]}]
    },
    {
      "type":"create_shape","kind":"text","layer":"$new",
      "x":-100,"y":340,"font":"draw","text":"Roof"
    }
  ]
}
```

For shell use, save the completed request as `edit.json`. Check the returned warnings and base64 `png` before running the last command. MCP clients receive the image separately.

```sh
weft tool preview_ops < edit.json > preview.json
node -e 'const p=require("./preview.json"); console.log(p.warnings); require("node:fs").writeFileSync("preview.png",Buffer.from(p.png,"base64"))'
weft tool --write apply_ops < edit.json
```

For repeated edits use one MCP connection. Each shell process starts a new writer, which can exhaust the notebook’s writer limit. After a conflict or lost reply, inspect the latest page or directory before retrying. The original save may have succeeded.

## Native ink and layers

Each `ops` array accepts 1–32 operations, both before and after expansion. A failed operation cancels the batch. Pass one of the following values as `type`.

- **`add_layer`** takes a trimmed `name` of 1–128 UTF-16 code units. Add one layer per batch. Refer to it as `"$new"` in subsequent operations.
- **`visibility`** takes `layer` and a boolean `visible`. Change visibility separately from editing that layer.
- **`draw`** takes `layer`, `brush`, `color`, `thicknessScale` and `strokes`. Supply pressure and any pen-specific inputs below.
- **`raw`** takes `layer` and `strokes`. Each stroke carries its own pen and exact native samples.
- **`move`** takes `ids`, `dx` and `dy`. At least one delta must be nonzero.
- **`erase`** takes `ids` and removes whole editable native strokes.

Use a visible, editable layer for new marks. Move or erase up to 256 marks, once each. Use IDs from the latest read. Keep coordinates and deltas in ±100,000 native units. A batch can add 128 native strokes, with up to 4,096 samples per stroke and 16,384 in total, including samples generated from curves.

## Pen controls

For `draw`, set `thicknessScale` above 0 and at most 10. Set `pressure` from 0 to 1. Use `points` with at least two vertices or `start` and `cubics`. Each cubic is an array of two control pairs and one endpoint. Vertices can be `[x,y]` or objects with `x`, `y` and pen inputs.

| Brush | Extra input |
| --- | --- |
| `fineliner`, `ballpoint`, `mechanicalPencil`, `highlighter`, `shader` | None |
| `pencil`, `marker` | `tiltX` and `tiltY` in radians, each from −π/2 to π/2 |
| `paintbrush` | Both tilts and positive `zoom` |
| `calligraphy` | Both tilts, boolean `rightHandMode` and `rotationDegrees` from −360 to 360 |

Set `pressure`, `speed`, `tiltX` and `tiltY` on the drawing, a stroke or individual vertices. Supply endpoint values or a shared default. Speed is derived from distance unless supplied directly (0–16,383.75). Use positive `speedScale` to scale derived speed.

To vary a channel by distance, use `pressureProfile`, `speedProfile`, `tiltXProfile` or `tiltYProfile` on the stroke. Give increasing `[fraction,value]` pairs from 0 to 1. Choose a profile or per-vertex values for each channel. For example, `[[0,0.2],[0.5,1],[1,0.2]]` peaks halfway along a path.

Native colours are `black`, `gray`, `white`, `blue`, `red`, `yellow`, `green`, `pink`, `cyan`, `magenta`, `brightGreen`, `brightYellow`, `grayOverlap` and `custom`. Custom colours require unsigned 32-bit `argb` on the draw operation or each raw stroke. For `draw`, choose a highlighter colour other than black. Existing black highlighter marks appear yellow.

For `raw`, copy `brush`, `color`, `thicknessScale` and `startingLength` from the source stroke. Use zero starting length for a new stroke. Every point requires `x`, `y`, `width`, `speed`, `direction` and `pressure`. Width and speed are unsigned 16-bit integers. Width is in quarter units. Direction and pressure are bytes. Weft preserves repeated positions and assigns new IDs.

## Editable shapes

Use `type` for these three direct edits. Weft saves the object together with its tablet strokes. Edit the object as a whole. Never erase individual strokes belonging to its projection.

- **`create_shape`** takes `layer`, `kind`, `x` and `y`. Choose `geo`, `text`, `note`, `line`, `arrow`, `draw` or `highlight`.
- **`update_shape`** takes `shapeId` and fields to change. Supplying `points` replaces the whole path.
- **`delete_shape`** takes `shapeId`.

Use a saved object marked `editable` only once in direct edits. Keep it out of canvas commands in the same batch. If projection cannot be reproduced, edit the original in the browser.

Shared fields include `rotation` in radians (±2π), `color` and `size` (`s`, `m`, `l` or `xl`). Geometry uses `geo`, `w` and `h`. Dimensions range from 8 to 2,500. Text, notes, geometry and arrows accept plain `text` up to 512 characters and `font` of `draw`, `mono`, `sans` or `serif`. Text also accepts `w`. Geometry supports `fill`. Geometry, lines and arrows accept `dash`.

Lines, drawings and highlights use 2–512 local `points` relative to the origin, each axis within ±2,500. Arrows take exactly two endpoints. Shape colours differ from pen colours, including `grey` instead of `gray`. See [all style and geometry values](/mcp/tools.json) under `preview_ops → ops → create_shape`.

## Canvas commands

Use `op` for these commands inside the same `ops` array. Give a new object an optional temporary `id` and a `layer`. Specify the layer if several are editable. A reference can be a saved editable `shapeId`, an earlier temporary name, `{"created":0}` for the first canvas creation or `{"created":"last"}`.

| Command | Inputs |
| --- | --- |
| `add` | `kind` of `box`, `ellipse`, `note`, `label` or `shape` with `geo`. Supply a position. Optional dimensions, text and style. |
| `place` | `subject` and placement. Can also change dimensions, text or style. |
| `rename` | `target` and `text`. |
| `resize` | `target` and `w` or `h`. Optional `anchor` of `center` or `top-left`. |
| `duplicate` | `subject` and `at`. Optionally replace text or choose a layer. |
| `restyle` | `targets` and supported `color`, `size`, `font`, `fill` or `dash`. |
| `remove` | `targets` containing unchanged saved objects. |
| `path` | 2–256 absolute `{x,y}` points. Optional colour, size and dash. |
| `label` | `target` as `{"point":{"x":0,"y":0}}` and `text`. Optional colour and size. |
| `connect` | `from` and `to` as point objects. Optional text, colour, size and dash. The arrow ends stay fixed when objects move. |

Place an object at `{"x":20,"y":100}` using `at`, or use `target` and `relation`. Choose `left_of`, `right_of`, `above` or `below` with optional `gap` (0–10,000) and `align` (`start`, `center` or `end`). For `centered_on` omit gap and alignment. Relative placement and centre resizing require unrotated geometry with explicit width and height.

Here is a complete `ops` array. The second box follows the first by 80 page units.

```json
[
  {"type":"add_layer","name":"Flow"},
  {"op":"add","id":"in","kind":"box","layer":"$new","at":{"x":-280,"y":200},"w":240,"h":120,"text":"Sensor"},
  {"op":"add","id":"out","kind":"box","layer":"$new","target":"in","relation":"right_of","gap":80,"w":240,"h":120,"text":"Display"},
  {"op":"connect","layer":"$new","from":{"point":{"x":-40,"y":260}},"to":{"point":{"x":40,"y":260}}}
]
```

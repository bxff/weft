# Draw in Weft with your own agent

Weft runs a local MCP server over stdio. It reads and saves encrypted notebooks through the same SDK as the browser. You can close the editor. Your agent can work with editable pen strokes and tldraw objects without running scripts in Weft.

## ChatGPT desktop

The [Weft desktop plugin](./chatgpt/README.md) reads one notebook using the same local server. It requires a private configuration file and never accepts a write flag. To build the ZIP from a checkout, install Bun, Rust, Node.js 22.2 or newer and `zip`, then run these commands at the repository root.

```sh
bun install --frozen-lockfile
sh device/revisions/build.sh
bun run --cwd apps/cli build:chatgpt
```

Extract `apps/cli/dist/weft-chatgpt.zip` and follow its README. Keep your API key and configuration outside the extracted directory. You can exercise the packaged server with `bun test apps/cli/test/chatgpt.test.ts` using the repository’s PostgreSQL test setup and `unzip`.

## Connect

To run the installed CLI, use `weft tool get_brushes`. To build from this repository, use Bun, Rust and Node 22.2 or newer.

```sh
bun install --frozen-lockfile
sh device/revisions/build.sh
bun run --cwd apps/cli build
node apps/cli/dist/cli.js tool get_brushes
```

The last command works offline. To open a notebook, choose **Settings → Devices and API keys → Create API key → Save as file**. Keep the file outside your agent’s workspace. Use the relay address associated with the key.

```sh
export WEFT_RELAY=https://your-relay.example
export WEFT_API_KEY_FILE=/absolute/path/to/weft-api-key
chmod 600 "$WEFT_API_KEY_FILE"
printf '%s\n' '{"query":"Sketch"}' | node apps/cli/dist/cli.js tool list_documents
```

Copy the document UUID into your MCP client’s local server configuration. Replace all example values. If your client can’t find Node, use its absolute path.

```json
{
  "mcpServers": {
    "weft": {
      "command": "node",
      "args": ["/absolute/path/to/weft/apps/cli/dist/cli.js", "mcp"],
      "env": {
        "WEFT_RELAY": "https://your-relay.example",
        "WEFT_API_KEY_FILE": "/absolute/path/to/weft-api-key",
        "WEFT_DOCUMENT_ID": "DOCUMENT_UUID"
      }
    }
  }
}
```

**Access is read-only by default.** Omitting `WEFT_DOCUMENT_ID` exposes your visible synced library to the tools. The underlying key always has library-wide access. Your client may send decrypted text or images to its model provider.

Try this request on a spare notebook.

> Inspect page one. Find a clear space and preview a small robot holding a pencil on a new layer. Use a blue marker for shadows and thin black outlines. Show me the preview before saving.

Add `"--write"` after `"mcp"` in the arguments to enable page edits, page organisation and restore. An unrestricted writer can also create notebooks and folders, rename, move or pin items, list Trash and restore items. Keep confirmation enabled in your client. A writer can save directly without previewing.

## Create a folder or notebook

Call `create_folder` with `{"name":"Fieldwork"}`. Use the returned `document` as the parent of a notebook or subfolder. Read `list_documents` again after every change.

```json
{"name":"Day 1","parent":"FOLDER_ID","directoryRevision":"DIRECTORY_REVISION"}
```

Pass that input to `create_notebook` or `create_folder` with the IDs from the listing. Omit both IDs to create at the root. If a reply gets lost, check the listing before trying again.

## Organise pages

Only notebooks support `add_page` and `move_page`. PDF and EPUB pages keep their original order.

Run `list_pages` to get the notebook revision and page IDs. Every page change needs `--write`, the `document` ID and the current `revision`. Use the revision returned by each change for the next call.

| Tool | Additional inputs |
| --- | --- |
| `add_page` | Omit `after` to append a blank page. Pass a page ID to insert after it, or null to insert at the beginning. Returns the new `page` ID. |
| `move_page` | Set `page` to the page to move. Set `after` to another page ID in the same document or null to move to the front. |
| `rename_page` | Supply `page` and a trimmed `name` of 1–256 UTF-16 code units. This changes the name in the page list. |

After a lost reply, list the pages before trying again. A successful insert creates a new ID.

## Inspect a version before restoring it

Call `page_history`. Its first entry at offset zero is current. Choose an earlier ID from the same page and use it as `source` in `read_text`, `read_page` or `render_ink`. The optional `revision` input still checks the current notebook. The response identifies the version you inspected. None of these reads changes the notebook.

Use a fresh current revision for edits. Confirm the whole-page change before passing the earlier ID to `restore_page`.

## Rename or pin an item

An unrestricted writer can use `rename_item` with a trimmed `name` of 1–128 UTF-16 code units, or `set_pinned` with `pinned` set to true or false. Both require `document` and `directoryRevision` from the same `list_documents` result. Refresh that listing after each change to check the current name and pin state.

## Move an item

Run `list_documents` with an unrestricted writer. Choose a notebook, PDF or folder and a destination folder from the same listing.

| `move_item` input | Where to get it |
| --- | --- |
| `document` | The item’s ID |
| `from` | The item’s current `parent` |
| `parent` | The destination folder’s ID |
| `directoryRevision` | The value at the top of the listing |

The root folder uses `""`. Moving a folder carries its children. A folder can’t move inside itself or one of its children.

If the directory changes or the connection drops, list the items again. The move may already have landed. Check both folders before sending a new request.

## Undo a move to Trash

Use `move_to_trash` with the same `document`, `from` and `directoryRevision` as a move. Omit the destination. Weft keeps the original on the tablet and the full notebook history. A folder hides its children.

Run `list_trash`. Use the original `parent` to distinguish files with the same name. Pass a restorable item's `document` and the returned `directoryRevision` to `restore_item`. If you trashed an item before its parent, restore the folder first, then list Trash again. Restore items trashed on a tablet from that tablet. There is no permanent delete tool.

## Draw a stroke

1. Use `list_documents`, then `list_pages` to find a page. Call `read_page` for its current revision, geometry, layers and marks. Pass the revision again when paging with `next` as the new `offset`.
2. Call `render_ink` and check the warnings. It shows supported visible ink using Weft’s Paper Pro renderer. A blank area can contain native text, a template, a PDF, an image or nested marks. Read typed notes separately with `read_text`.
3. Call `get_brushes` for the palette and required inputs for each pen. Send the following example to `preview_ops`, replacing the three placeholders.

```json
{
  "document": "DOCUMENT_UUID",
  "page": "PAGE_UUID",
  "revision": "CURRENT_REVISION",
  "ops": [
    { "type": "add_layer", "name": "Study" },
    {
      "type": "draw", "layer": "$new", "brush": "pencil", "color": "blue",
      "thicknessScale": 2, "tiltX": 0.65, "tiltY": 0,
      "strokes": [{
        "start": [40, 200],
        "cubics": [[[95, 65], [240, 65], [295, 200]]],
        "pressureProfile": [[0, 0.15], [0.5, 0.9], [1, 0.15]]
      }]
    },
    {
      "type": "draw", "layer": "$new", "brush": "fineliner",
      "color": "black", "thicknessScale": 1, "pressure": 0.7,
      "strokes": [{ "points": [[40, 214], [295, 214]] }]
    }
  ]
}
```

4. Review the image. In a writable MCP connection, call `apply_preview` with the same `document`, `page`, `revision` and the returned `previewId`. Only the latest successful preview stays in that process. The ID works once. A new connection needs a new preview.

Every drawing batch produces at most one save. The response includes the revision, created stroke IDs and replacement IDs for moved strokes. Treat layer and mark IDs as opaque. The tablet can renumber local author slots when writers join.

Writes target the original notebook on the V3 relay. The relay checks the exact notebook revision when it accepts the save. Any intervening save can invalidate a preview, even an edit to another page. Weft discards rejected proposals. Read the page again after a conflict or a lost response. A missing response can mean the save already succeeded.

## Controls

- **Position** uses native page units, x right and y down. Follow `geometry.bounds` for the editor’s estimated paper area. For a detail view pass `viewport` to `render_ink` or `preview_ops` with native top-left `x`, `y`, pixel `width`, `height`, and pixels per unit in `scale`. The crop affects only the preview. Saving applies every operation.
- **Path** accepts `points` or a `start` and connected `cubics`. Each cubic contains two control pairs and an endpoint. Weft samples the path and calculates direction.
- **Pen inputs** include `brush`, `color`, `thicknessScale` and pressure from 0 to 1. Set pressure once on `draw` for all its strokes, or specify it per stroke. You can vary pressure, speed and either tilt axis on individual vertices and cubic endpoints. For example, replace `[50, 30]` with `{"x":50,"y":30,"pressure":0.7,"speed":2}`.
- **Profiles** vary an input by distance along the path. Use `pressureProfile`, `speedProfile`, `tiltXProfile` or `tiltYProfile` with increasing distance fractions from 0 to 1. A stroke profile supersedes the group value. For each input, choose a profile or individual values on that stroke. With individual values, either supply both endpoints or provide a shared value to fill missing endpoints.
- **Edits** use `move` with `ids`, `dx`, `dy`, or `erase` with `ids` for whole editable native marks. Use `visibility` with `layer` and `visible` separately from editing that layer.
- **Limits** per batch are 32 operations, one new layer, 128 new native strokes, 4,096 samples per stroke and 16,384 total, before and after expansion. Move or erase up to 256 marks once each.
- **Recovery** uses `page_history` and `restore_page` with the current revision and an earlier ID as `source`. This restores the entire page, including other edits since that save. `replace_text` takes the entire revised native text.

## Let the pen calculate width

For a pencil line that starts light, gets heavier and tapers off, add this operation after `add_layer`. Here the agent supplies pressure at three points. Weft derives width, speed and direction. Use `raw` if you already know the exact output widths.

```json
{
  "type": "draw", "layer": "$new", "brush": "pencil",
  "color": "black", "thicknessScale": 2, "tiltX": 0.65, "tiltY": 0,
  "strokes": [{
    "points": [
      {"x": 0, "y": 100, "pressure": 0.1},
      {"x": 50, "y": 130, "pressure": 0.9, "tiltX": 0.85},
      {"x": 100, "y": 100, "pressure": 0.1}
    ]
  }]
}
```

Weft calculates speed from the distance between successive samples. You can multiply that distance by `speedScale` or supply speed directly from 0 to 16383.75 before the pen filters it. Changing sample spacing can affect the result. Tilt uses radians. Each stroke starts with fresh pen state.

| Brush | Native tool ID | Additional inputs | How the pen responds |
| --- | --- | --- | --- |
| `paintbrush` | 12 | `tiltX`, `tiltY`, `zoom` | Faster motion reduces effective pressure. |
| `mechanicalPencil` | 13 | None | Pressure is remapped while width stays fixed. |
| `pencil` | 14 | `tiltX`, `tiltY` | Blends 80% of the previous stored pressure with 20% of the current input. Tilt broadens the mark. |
| `ballpoint` | 15 | None | Pressure widens the line above a threshold. |
| `marker` | 16 | `tiltX`, `tiltY` | Pressure changes width as the pen tilts. |
| `fineliner` | 17 | None | Thickness sets width independently of pressure. |
| `highlighter` | 18 | None | Thickness sets width independently of pressure. |
| `calligraphy` | 21 | `tiltX`, `tiltY`, `rightHandMode`, `rotationDegrees` | Direction relative to the nib and pressure determine width. |
| `shader` | 23 | None | Pressure widens the mark and speed is smoothed. |

For SDK callers, the legacy `Pen` enum retains its original numeric assignments for compatibility. Use `PaperProPen.MECHANICAL_PENCIL_2`, `PaperProPen.PENCIL_2` and `PaperProPen.BALLPOINT_2` for the Paper Pro 3.29 names of IDs 13, 14 and 15. The fallback renderer’s historical style names describe drawing formulas only.

The [pen model](./src/pen-dynamics.ts) takes normalized pressure and a sampled path. Physical pens also respond to sensor calibration and the tablet can simplify strokes. A drawing can therefore differ from marks made directly on the tablet. Pressure has no universal mapping to grain.

## Copy native samples with `raw`

Use `raw` to replay a supported v2 stroke or supply a precise sequence of output samples. Read it with `read_page` and `strokeId`, collecting all `items` at the same revision. Copy `brush`, `color`, `thicknessScale` and `startingLength` from `stroke`. Put the items in `points`. For a new line set `startingLength` to zero.

```json
{
  "type": "raw", "layer": "$new",
  "strokes": [{
    "brush": "fineliner", "color": "black", "thicknessScale": 2, "startingLength": 0,
    "points": [
      {"x": 20, "y": 40, "width": 16, "speed": 0, "direction": 0, "pressure": 170},
      {"x": 24, "y": 40, "width": 16, "speed": 16, "direction": 0, "pressure": 178}
    ]
  }]
}
```

Each point requires all six fields. Coordinates use float32 page units. Width and speed are unsigned 16-bit integers. A stored width of 16 means four page units. Direction and pressure are bytes. Weft preserves sample order, including repeated positions. It creates new item IDs and does no resampling or brush calculations. Legacy floating samples and opaque file extensions are outside this interface.

For a custom tablet color, copy both `"color":"custom"` and the unsigned 32-bit `argb` value. Place them on the `draw` operation or on each custom `raw` stroke. For example, opaque blue is `4278190335` (0xFF0000FF).

## Edit tldraw objects

For diagrams, pass these operations to `preview_ops`. This example puts two editable boxes on a new layer. The second box starts 80 page units to the right of the first. The arrow joins two fixed points. Moving a box later leaves the arrow in place.

```json
[
  {"type":"add_layer","name":"Flow"},
  {"op":"add","layer":"$new","id":"sensor","kind":"box","at":{"x":20,"y":200},"w":240,"h":120,"text":"Sensor"},
  {"op":"add","layer":"$new","id":"screen","kind":"box","target":"sensor","relation":"right_of","gap":80,"w":240,"h":120,"text":"Display"},
  {"op":"restyle","targets":["sensor","screen"],"color":"blue"},
  {"op":"connect","layer":"$new","from":{"point":{"x":260,"y":260}},"to":{"point":{"x":340,"y":260}}}
]
```

Each `id` is a temporary name for this batch. You can also use `{"created":"last"}` or `{"created":0}` for the latest or first object created by an `op` command. For saved objects use the editable `shapeId` from `read_page`. Specify the layer when several are visible and editable. Duplicates inherit the source layer unless you specify another.

| Command | What to send |
| --- | --- |
| `add` | A `kind` of `box`, `ellipse`, `shape` with `geo`, `label` or `note` and a position. |
| `place` | A `subject` and either `at` or a `target` with `relation`. You can also change style or text. |
| `rename`, `resize` | A `target` and new `text` or dimensions (`w`, `h`). Use `anchor: "center"` to keep the center fixed. |
| `duplicate` | A `subject` and `at`. Optionally replace the text. Copies require reproducible styling. |
| `restyle`, `remove` | A list of `targets`. Supply style fields for `restyle`. Remove unchanged saved objects or cancel eligible creations in this batch. |
| `path` | A list of `{x,y}` page points for an open polyline. |
| `label`, `connect` | Supply a `target` and `text` for labels or `from` and `to` for straight arrows. Each endpoint takes `{"point":{"x":0,"y":0}}`. |

Relative placement and center resizing need unrotated geometry with explicit width and height. Use `above`, `below`, `left_of` or `right_of` with optional `gap` and `align` (`start`, `center` or `end`), or use `centered_on` alone. Positions are resolved in order. Repeated edits to one object produce one projection. Both the input and expanded batch must fit the 32-operation limit. A failed command cancels the entire batch.

To discard the second box before saving, append `{"op":"remove","targets":["screen"]}` to the same batch. The first box and the fixed arrow remain. You can cancel a new object until you use it as a relative placement target or a duplicate source. In this example, removing `sensor` would fail because it determines the position of `screen`. A canceled name and creation slot stay reserved. If you cancel the latest creation, `{"created":"last"}` still refers to that removed object until the next creation.

All drafts must pass normal layer, geometry, font and sample limits. If you cancel every creation and make no other changes, the receipt has empty change lists and the original revision. No page history entry is added. Layer changes and native pen strokes in the batch still take effect. To remove an object saved in an earlier batch, use its current editable `shapeId`.

### Direct shape edits

Use `create_shape` for objects you want to select and move in the browser. Weft saves the object and its tablet strokes together. These operations can share a batch with native ink.

```json
[
  {"type":"add_layer","name":"Diagram"},
  {"type":"create_shape","layer":"$new","kind":"geo","geo":"rectangle","x":20,"y":200,"w":320,"h":160,"text":"Sensor"},
  {"type":"create_shape","layer":"$new","kind":"arrow","x":360,"y":280,"points":[[0,0],[180,0]]}
]
```

Positions and dimensions use native page units. Paths are relative to the object’s origin. Rotation uses radians. `line`, `draw` and `highlight` take a list of points. `arrow` takes two endpoints. `text` and `note` take plain text. Labels on `geo` and `arrow` also support plain text.

Read `shapes` from `read_page`. For an editable shape, send `{"type":"update_shape","shapeId":"SHAPE_ID","text":"Camera"}` or `{"type":"delete_shape","shapeId":"SHAPE_ID"}`. Use at most one direct edit per object in a batch and keep that object out of the `op` commands. Never erase its projected strokes individually. If Weft cannot reproduce the saved strokes, the object stays read-only. This can happen with browser text wrapping, bindings, unsupported styles or tablet edits.

The CLI lays out plain labels using the bundled fonts and rejects missing glyphs. The browser measures the rendered text, so wrapping and glyph positions can differ. Confirm the preview before writing. Use the browser to edit groups, grouped pen strokes, bound arrows and their targets.

## Run the same batch in a shell

For repeated edits, keep `weft mcp --write` running or reuse an SDK client. Each `weft tool --write` process starts a new writer, so a script that starts one process per stroke can exhaust the notebook’s writer limit.

Save the full example under Draw a stroke as `edit.json`. Separate CLI invocations share no preview state. Review the PNG and warnings before sending the same file to `apply_ops`.

```sh
node apps/cli/dist/cli.js tool preview_ops < edit.json > preview.json
node -e 'const {png,warnings}=require("./preview.json"); console.log(warnings); require("node:fs").writeFileSync("preview.png", Buffer.from(png, "base64"))'
node apps/cli/dist/cli.js tool --write apply_ops < edit.json
```

Run `node apps/cli/dist/cli.js tool --write` without a tool name to inspect all CLI input schemas offline.

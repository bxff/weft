# Draw in Weft with your own agent

Weft runs a local MCP server over stdio. It reads and saves encrypted notebooks through the same SDK as the browser. You can close the editor. Your agent can work with editable pen strokes without running scripts in Weft.

## Connect

Build from the repository root with Bun, Rust and Node 22.2 or newer.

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

Add `"--write"` after `"mcp"` in the arguments to enable saves, text replacement and whole-page restore. An unrestricted writer can also create a notebook. Keep confirmation enabled in your client. A writer can save directly without previewing.

## Draw a stroke

1. Use `list_documents`, then `list_pages` to find a page. Call `read_page` for its current revision, geometry, layers and marks. Pass the revision again when paging with `next` as the new `offset`.
2. Call `render_ink` and check the warnings. It shows supported visible ink using Weft’s Paper Pro renderer. A blank area can contain native text, a template, a PDF, an image or nested marks. Read typed notes separately with `read_text`.
3. Call `get_brushes` for the palette, default widths and pressure support. Send the following example to `preview_ops`, replacing the three placeholders.

```json
{
  "document": "DOCUMENT_UUID",
  "page": "PAGE_UUID",
  "revision": "CURRENT_REVISION",
  "ops": [
    { "type": "add_layer", "name": "Study" },
    {
      "type": "draw", "layer": "$new", "brush": "pencil", "color": "blue",
      "strokes": [{
        "start": [40, 200],
        "cubics": [[[95, 65], [240, 65], [295, 200]]],
        "pressureProfile": [[0, 0.15], [0.5, 0.9], [1, 0.15]],
        "widthProfile": [[0, 1], [0.5, 7], [1, 1]]
      }]
    },
    {
      "type": "draw", "layer": "$new", "brush": "fineliner",
      "strokes": [{ "points": [[40, 214], [295, 214]] }]
    }
  ]
}
```

4. Review the image. In a writable MCP connection, call `apply_preview` with the same `document`, `page`, `revision` and the returned `previewId`. Only the latest successful preview stays in that process. The ID works once. A new connection needs a new preview.

Every drawing batch produces at most one save. The response includes the revision, created stroke IDs and replacement IDs for moved strokes. After a conflict or lost response, read the page again before doing anything else. A missing response can mean the save already succeeded.

## Controls

- **Position** uses native page units, x right and y down. Follow `geometry.bounds` for the editor’s estimated paper area. For a detail view pass `viewport` to `render_ink` or `preview_ops` with native top-left `x`, `y`, pixel `width`, `height`, and pixels per unit in `scale`. The crop affects only the preview. Saving applies every operation.
- **Path** takes a list of points or a start and connected cubic segments. Each segment has two control points and an endpoint. Weft samples the curves, calculates direction and uses a steady speed.
- **Pressure** ranges from 0 to 1 for pencil, ballpoint, mechanical pencil, paintbrush and shader. It controls brush response, not a fixed opacity. Use `pressure` for constant force or `pressureProfile` for variation. All nine pens support `width` in quarter-unit increments. A `widthProfile` replaces that width. Profiles use distance along the stroke from 0 to 1.
- **Exact samples** use `type: "raw"` and a layer. Each stroke has its own brush, width and points. Copy supported samples from `read_page` with `strokeId`. Each point accepts x, y, width, pressure and direction bytes, and 16-bit speed. Raw points bypass resampling. Coordinates are stored as float32 and widths round to quarter units.
- **Edits** use `move` with `ids`, `dx`, `dy`, or `erase` with `ids`. Only whole editable native marks can change. Browser objects and their projected strokes stay protected. Use `visibility` with `layer` and `visible` separately from editing that layer.
- **Limits** per batch are 32 operations, one new layer, 128 new strokes, 4,096 samples per stroke and 16,384 total, before and after expansion. Move or erase up to 256 marks once each.
- **Recovery** uses `page_history` and `restore_page` with the current revision and an earlier ID as `source`. This restores the entire page, including other edits since that save. `replace_text` takes the entire revised native text.

## Run the same batch in a shell

Save the example as `edit.json`. Separate CLI invocations share no preview state. Review the PNG and warnings before sending the same file to `apply_ops`.

```sh
node apps/cli/dist/cli.js tool preview_ops < edit.json > preview.json
node -e 'const {png,warnings}=require("./preview.json"); console.log(warnings); require("node:fs").writeFileSync("preview.png", Buffer.from(png, "base64"))'
node apps/cli/dist/cli.js tool --write apply_ops < edit.json
```

Run `node apps/cli/dist/cli.js tool --write` without a tool name to inspect all CLI input schemas offline.

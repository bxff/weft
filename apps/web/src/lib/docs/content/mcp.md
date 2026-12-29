---
title: Connect an agent
description: Connect an MCP client to Weft, preview a drawing, and choose what your agent can change.
---

Use the Model Context Protocol (MCP) to let an agent work in your reMarkable notebooks. Weft runs an MCP server on your computer. It opens encrypted notebooks locally, so you can close the browser while the agent works.

Connecting an agent is optional. Start with one notebook and preview a drawing before you allow writes. You can give your client the [agent guide](/mcp/agent.md) or [use the CLI](#use-the-cli) from a terminal or script.

For computer use on a reMarkable, developers can install [`weft-tablet`](/docs/tools#tablet-tools) separately. As on a desktop, the agent sees the screen and acts on the open app. It can tap, swipe, pinch to zoom and draw with the pen. MCP and `weft tool` alone don’t give an agent control of the screen.

## Available tools

Weft starts with eight read tools. Use `--write` to add seven page tools. A writer with access to the whole library gets nine more tools for organising files and folders, including Trash.

| Tool | What the agent can do | Access |
| --- | --- | --- |
| [`list_documents`](/docs/mcp-reference#library) | Find notebooks, PDFs and folders by name. | Read |
| [`list_pages`](/docs/mcp-reference#library) | List a notebook’s pages in reading order. | Read |
| [`read_page`](/docs/mcp-reference#read-a-page) | Inspect layers, pen strokes and editable objects. | Read |
| [`read_text`](/docs/mcp-reference#read-a-page) | Get the typed text on a page. | Read |
| [`render_ink`](/docs/mcp-reference#read-a-page) | See the handwriting and drawings on a page or in a selected area. | Read |
| [`get_brushes`](/docs/mcp-reference#pen-controls) | Look up pens, colours and pressure settings. | Read |
| [`preview_ops`](/docs/mcp-reference#preview-and-save) | Show how an edit would look without saving it. | Read |
| [`page_history`](/docs/mcp-reference#read-a-page) | List earlier versions of a page, newest first. | Read |
| [`add_page`](/docs/mcp-reference#organise-pages) | Insert a blank notebook page or append one at the end. | Write |
| [`move_page`](/docs/mcp-reference#organise-pages) | Move a page within its notebook. | Write |
| [`rename_page`](/docs/mcp-reference#organise-pages) | Change a page’s name without touching its contents. | Write |
| [`apply_preview`](/docs/mcp-reference#preview-and-save) | Save the last drawing preview from this MCP connection. | Write |
| [`apply_ops`](/docs/mcp-reference#preview-and-save) | Save drawings, shapes and layer changes directly. | Write |
| [`replace_text`](/docs/mcp-reference#preview-and-save) | Replace all typed text on a page. | Write |
| [`restore_page`](/docs/mcp-reference#preview-and-save) | Restore a whole page from an earlier save. | Write |
| [`create_notebook`](/docs/mcp-reference#library) | Create a blank notebook in My files or a folder. | Library write |
| [`create_folder`](/docs/mcp-reference#library) | Create a folder, including a subfolder. | Library write |
| [`move_item`](/docs/mcp-reference#library) | Move a file or folder within the library. | Library write |
| [`move_items`](/docs/mcp-reference#library) | Move up to 127 files and folders together. | Library write |
| [`move_to_trash`](/docs/mcp-reference#library) | Move a file or folder to Weft Trash. | Library write |
| [`list_trash`](/docs/mcp-reference#library) | See which items can be restored. | Library write |
| [`restore_item`](/docs/mcp-reference#library) | Put an item back in its original folder. | Library write |
| [`rename_item`](/docs/mcp-reference#library) | Rename a notebook, PDF or folder. | Library write |
| [`set_pinned`](/docs/mcp-reference#library) | Pin an item or unpin it. | Library write |

The [MCP reference](/docs/mcp-reference) lists each tool’s inputs. For the edits you can combine in a single preview or save, see [native ink and layers](/docs/mcp-reference#native-ink-and-layers), [editable shapes](/docs/mcp-reference#editable-shapes) and [canvas commands](/docs/mcp-reference#canvas-commands).

## Try it without a notebook

The examples use macOS or Linux and [Node.js](https://nodejs.org/) 22.2 or later. Install [`@bxff/weft`](https://www.npmjs.com/package/@bxff/weft) and list the pens. This command works offline once you’ve installed Weft.

```sh
npm install --global @bxff/weft@0.1.22
weft tool get_brushes
```

If you see a list starting with `fineliner`, the CLI is ready. You can also run `npx -y @bxff/weft@0.1.22 tool get_brushes` without a global install.

## Choose a notebook

1. Make a blank notebook called **Sketchbook** and let it sync.
2. In [Settings → Devices and API keys](/settings#devices), name your agent. Choose **Create API key**, then **Save as file**.
3. Keep the file outside your agent’s workspace. Use its path below. For [self-hosting](/docs/self-hosting), replace the hosted address with your own relay’s HTTPS origin.

```sh
export WEFT_RELAY=https://api.weft.page
export WEFT_API_KEY_FILE="$HOME/Downloads/weft-api-key"
chmod 600 "$WEFT_API_KEY_FILE"
printf '%s\n' '{"query":"Sketchbook"}' | weft tool list_documents
```

Find Sketchbook in `items` and copy its `document` value. If two notebooks have the same name, check which folder each one belongs to.

**Anyone with this file can read and edit your library**, even if you configure the server to show the agent just one notebook. Keep the file out of chat and source control. Your client may send decrypted text and images to its model provider.

## Use the CLI

Run `weft tool` to list the available tools and their inputs. Add a tool name and pass JSON on standard input. For example, use the ID you copied above to list the pages in Sketchbook.

```sh
export WEFT_DOCUMENT_ID="NOTEBOOK_UUID"
printf '{"document":"%s"}\n' "$WEFT_DOCUMENT_ID" | weft tool list_pages
```

The CLI supports 23 of the 24 tools. Only `apply_preview` needs a running MCP connection to remember the preview. In a shell, [preview and save the same edit](/docs/mcp-reference#preview-and-save) by passing the same file to `preview_ops` and then to `weft tool --write apply_ops`.

## Connect your client

Choose a local **stdio** server in your MCP client. Set the command to `weft` and the argument to `mcp`. If your client accepts JSON, use this configuration. Replace the two placeholders with an absolute file path and the notebook ID. Desktop apps may need the absolute path to `weft` as well.

```json
{
  "mcpServers": {
    "weft": {
      "command": "weft",
      "args": ["mcp"],
      "env": {
        "WEFT_RELAY": "https://api.weft.page",
        "WEFT_API_KEY_FILE": "/absolute/path/to/weft-api-key",
        "WEFT_DOCUMENT_ID": "NOTEBOOK_UUID"
      }
    }
  }
}
```

Restart the connection. Ask your agent to list the notebooks it can see. Only Sketchbook should appear. The default connection can read and preview. It cannot save.

## Preview a drawing

> Draw me a ginkgo leaf on the first page of Sketchbook. Use a new layer. Show me a preview before saving.

A client that supports images can show the preview in chat. You can ask for changes or stop here. Open the notebook to check that the page is still blank.

The image shows visible ink. Typed text, images, templates and PDF backgrounds can be missing. Ask the agent to check the warnings before drawing over an existing page.

## Save and keep editing

To enable writes, change the arguments to `["mcp", "--write"]` and reconnect. Keep tool confirmations enabled. Ask the agent to preview again in the new connection. If you like the result, ask it to save that exact preview.

With `--write`, the agent can save without previewing. Weft checks the notebook revision on every save. If you changed another page in the meantime, ask the agent to read the notebook again and make a fresh preview.

Open Sketchbook on your reMarkable. Try selecting a line and moving it. For an editable label in the browser, ask for a tldraw text object. Weft keeps the text and sends the tablet its pen marks.

To keep the first drawing intact, try another page.

> Add a blank page after the leaf and call it “Studies”. Move it to the front of Sketchbook.

Before restoring a page, you can ask the agent to show you the ink and typed text from an earlier version. Opening that preview leaves your current work in place.

## Move notebooks into a folder

Remove `WEFT_DOCUMENT_ID` and reconnect only if the agent should see the whole synced library. With `--write`, it can create folders and notebooks, move items, inspect Trash and restore items. Ask it to show the proposed changes first. Moving a folder to Trash hides its contents in Weft. The originals stay on the tablet.

> Find the notebooks with “test” in their names. Show me their current folders and which ones you’d move into Testing. Wait for me to choose.

If the folder is missing, create it with `create_folder` and refresh the listing before moving anything. If a move fails or you lose the reply, check where the item ended up before repeating it. The [command reference](/docs/mcp-reference#library) explains how Weft checks the directory.

## Troubleshooting

- **No tools appear.** Run `weft mcp --help` in a terminal. Check the path to the executable, key file permissions and the relay address. Stdio clients start the process themselves.
- **A notebook is unavailable.** Open it on the tablet, wait for sync and refresh the listing.
- **A tool is missing.** Check the [access modes](/docs/mcp-reference#access-modes). A one-off shell command cannot save a remembered preview.
- **The wrong text changed.** Native typed text and text objects are separate. Use `read_text` for typed text and `read_page` to find objects. Check page history before restoring anything.
- **Disconnect.** Remove the server from your client and revoke its key in settings. Revoking access does not erase copies a client already saved.

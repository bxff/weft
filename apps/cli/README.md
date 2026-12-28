# @bxff/weft

Use `weft` to back up a reMarkable over USB, set up tablet sync or work with notebooks from a terminal or an MCP client.

With Node.js 22.2 or later on macOS or Linux, try these commands in a terminal.

```sh
npm install --global @bxff/weft
weft --help
weft tool get_brushes
```

The last command prints the pens, colours and pressure settings as JSON. It works offline without a tablet or a Weft account.

- [Back up your tablet](https://weft.page/docs/tools#back-up-over-usb) before [setting up sync](https://weft.page/install). Enabling Developer Mode erases a Paper Pro.
- [Connect an agent or use the CLI](https://weft.page/docs/mcp) to read a page, preview an edit and save it. Notebook access starts read-only.
- To read or write a single `.rm` page in JavaScript, use [`@bxff/rm-format`](https://www.npmjs.com/package/@bxff/rm-format).

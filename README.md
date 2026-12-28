<p>
  <a href="https://weft.page/"><img src="./apps/web/static/weft.svg" alt="Weft" width="72" height="72"></a>
</p>

[Weft](https://weft.page/) is a browser editor for reMarkable notebooks and annotated PDFs. It uses [tldraw](https://tldraw.dev). You can import a file or connect your tablet to sync edits both ways.

Your browser and tablet encrypt your notes before they reach the relay. The standard tablet install pauses reMarkable Cloud. On Paper Pro, experimental [paired sync](https://weft.page/docs/paired-sync) keeps it on and sends a readable copy to reMarkable.

- [Open Weft](https://weft.page/library) or [start with a PDF or notebook](https://weft.page/docs).
- [Try Weft for macOS](./apps/web/src/lib/docs/content/mac.md) with notes from the reMarkable desktop app. No tablet installation required.
- [Back up your tablet over USB](./apps/cli/BACKUP.md) before [setup](https://weft.page/install). Enabling Developer Mode erases the Paper Pro.

## Developers

- Work with notebooks through the [Rust SDK](https://weft.page/docs/rust) or [local HTTP API](https://weft.page/docs/api). Read and write individual pages with [`@bxff/rm-format`](./packages/rm-format).
- [Connect your own agent](./apps/cli/MCP.md) to preview and edit native ink and tldraw objects through the local MCP server.
- [Generate and replay edit histories](./docs/history-batches.md) to check native ink, merges and checkpoint recovery offline.
- [Host Weft yourself](https://weft.page/docs/self-hosting), follow [a save through sync](https://weft.page/docs/sync) or read the [engineering blog](https://weft.page/blog).

Weft’s source is under the [MIT License](./LICENSE).

<p>
  <a href="https://weft.page/"><img src="./apps/web/static/weft.svg" alt="Weft" width="72" height="72"></a>
</p>

[Weft](https://weft.page/) is a browser editor for reMarkable notebooks and annotated PDFs. It uses [tldraw](https://tldraw.dev). You can import a file or connect your tablet to sync edits both ways.

Your browser and tablet encrypt your notes before they reach the relay. The standard tablet install pauses reMarkable Cloud. On Paper Pro, experimental [paired sync](./apps/web/src/lib/docs/content/paired-sync.md) keeps it on and sends a readable copy to reMarkable.

- [Open Weft](https://weft.page/library), see [how sync works](./apps/web/src/lib/docs/content/sync.md) or [host it yourself](./apps/web/src/lib/docs/content/self-hosting.md).
- [Back up your tablet over USB](./apps/cli/BACKUP.md) before [setup](https://weft.page/install). Enabling Developer Mode erases the Paper Pro.
- [Connect a script](./apps/web/src/lib/docs/content/api.md) or read and write individual pages with [`@bxff/rm-format`](./packages/rm-format).
- [Connect your own agent](./apps/cli/MCP.md) to preview and edit native ink and tldraw objects through the local MCP server.

Weft’s source is under the [MIT License](./LICENSE).

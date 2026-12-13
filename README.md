<p>
  <a href="https://weft.page/"><img src="./apps/web/static/weft.svg" alt="Weft" width="72" height="72"></a>
</p>

Edit reMarkable notebooks in [tldraw](https://tldraw.dev). Draw on the tablet, make changes in your browser and pick up where you left off on either device.

- [Try Weft locally](./device/revisions/README.md#try-it-locally) or [host your own relay](./apps/web/src/lib/docs/content/self-hosting.md).
- [Back up your tablet over USB](./apps/cli/BACKUP.md) before [setup](https://weft.page/install). Enabling Developer Mode erases the Paper Pro.
- [Connect a script](./apps/web/src/lib/docs/content/api.md) or work with individual pages using [`@bxff/rm-format`](./packages/rm-format).

This preview encrypts notebooks on your devices. Save a passkey or recovery code when you sign in. Optional [paired sync](./apps/web/src/lib/docs/content/paired-sync.md) also sends a readable copy to reMarkable Cloud.

**Upgrading an existing relay?** [Import a backup](./tools/migrate/README.md) into a new database. Use the browser, relay and tablet companion from the same checkout.

Weft’s source is under the [MIT License](./LICENSE).

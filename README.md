# weft

Weft syncs your reMarkable notebooks with [tldraw](https://tldraw.dev) in the browser.
Write on either one. Your edits sync back in the tablet’s [native `.rm` format](https://weft.page/docs/tools#read-and-write-a-rm-page).

[Set up a tablet](https://weft.page/install) · [Self-host Weft](./SELFHOST.md) · [HTTP API](https://weft.page/docs/api) · [Developer tools](https://weft.page/docs/tools)

On a Paper Pro, turning on Developer Mode erases the tablet. [Back up your notebooks over USB](./apps/cli/BACKUP.md) first.

```sh
bun install
bash scripts/setup-pdf-parser.sh  # PDF import and tests require Python 3.10+ with venv
bun run dev                      # http://localhost:5173
bun run test
```

Weft’s source is under the [MIT License](./LICENSE). A public web deployment needs a [tldraw license key](https://tldraw.dev/community/license) for its domain.
The browser uses [Noto fonts](./apps/web/static/licenses/noto.txt), so text can wrap differently on the tablet.

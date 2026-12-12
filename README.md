# weft

Weft syncs edits between your reMarkable tablet and [tldraw](https://tldraw.dev) in the browser
using the tablet’s [native `.rm` format](https://weft.page/docs/tools#npm-packages).

[Set up a tablet](https://weft.page/install) · [Self-host Weft](https://weft.page/docs/self-hosting) · [HTTP API](https://weft.page/docs/api) · [Packages and tablet tools](https://weft.page/docs/tools)

On a Paper Pro, turning on Developer Mode erases the tablet. [Back up your notebooks over USB](./apps/cli/BACKUP.md) first.

To run Weft locally, install [Bun](https://bun.sh) and [Rust](https://rustup.rs/).

```sh
bun install
bash scripts/setup-pdf-parser.sh  # PDF import and tests require Python 3.10+ with venv
bun run dev                      # http://localhost:5173
bun run test
```

Weft’s source is under the [MIT License](./LICENSE). A public web deployment needs a [tldraw license key](https://tldraw.dev/community/license) for its domain.
Weft follows the tablet’s text layout and line breaks. The browser uses native font metrics when a font profile is available, with [Noto fonts](./apps/web/static/licenses/noto.txt) as the open-source fallback.

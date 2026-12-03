# weft

Open, local-first sync between a reMarkable tablet and [tldraw](https://tldraw.dev)
in the browser. Draw on paper, see it in the browser; edit in the browser, watch
it appear in e-ink, in the tablet's own `.rm` format.

```bash
bun install
bash scripts/setup-pdf-parser.sh  # Python 3.10+ with venv, for PDF import and its tests
bun run dev     # web app at http://localhost:5173 (docs at /docs)
bun run test    # workspace, web, relay, and installer tests
```

See [self-hosting](./SELFHOST.md) for the relay, web app, and tablet setup.
Before enabling Developer Mode on a Paper Pro, [back up your notebooks over USB](./apps/cli/BACKUP.md).

Weft source is under the [MIT License](./LICENSE). The tldraw SDK uses its
[own license](https://tldraw.dev/community/license); a public web deployment
needs a valid key for its domain.

The browser uses the bundled open Noto fonts for tablet text; line wrapping
can differ from the tablet. Font notices are in [the bundled licenses](./apps/web/static/licenses).

## Notebook integrations

[Use the HTTP API](https://weft.page/docs/api) to create notebooks, edit text, and read page history.
The [page codec](./packages/rm-format) reads and writes native v6 pages in JavaScript.

To release a version, bump the codec version, merge to main, and run **Publish
the page codec**. The workflow publishes the tested npm tarball to GitHub
Releases and prints the installation command in the release notes.

For registry distribution, first publish the built package from an npm
account with access to the scope. Run `npm run build:package --workspace
@weft/rm-format` followed by `npm publish ./packages/rm-format/dist/npm
--access public`. In the package’s npm settings, add `bxff/weft` and
`release-codec.yml` as a trusted publisher with **Allow npm publish**.
Select **Also publish to npm** on subsequent runs.

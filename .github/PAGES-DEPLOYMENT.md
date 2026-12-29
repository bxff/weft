# Deploy the hosted frontend

For maintainers of a Cloudflare Pages Direct Upload project. This job only
deploys static frontend assets, without a Pages Worker. The browser sends
encrypted notebook updates directly to the configured relay.

After verifying the encrypted relay and matching editor, set the repository
variable `WEFT_ENCRYPTED_HOSTING` to `true` once. This enables automatic
deployments for both Pages and the VPS. Manual runs also check the live
relay protocol before replacing either service.

Set up a GitHub Actions environment named `pages-production`, restricted to the
`main` branch. Use a dedicated Cloudflare API token with Cloudflare Pages edit
access limited to the relevant Cloudflare account. Do not use a personal
Wrangler OAuth session or an account-wide global API key in Actions.

| Environment setting | Type | Meaning |
| --- | --- | --- |
| `CLOUDFLARE_ACCOUNT_ID` | Variable | Pages account ID |
| `CLOUDFLARE_PAGES_PROJECT` | Variable | Name of the existing Direct Upload project |
| `CLOUDFLARE_PAGES_PRODUCTION_BRANCH` | Variable | Production branch shown in **Pages → Settings**, not necessarily the GitHub branch |
| `PUBLIC_CLOUD_URL` | Variable | Public relay origin |
| `PUBLIC_CLERK_PUBLISHABLE_KEY` | Variable | Browser-facing Clerk key, never the Clerk secret key |
| `PUBLIC_TLDRAW_LICENSE_KEY` | Secret | Public SDK key for Weft, including the website and the Mac companion |
| `CLOUDFLARE_API_TOKEN` | Secret | Dedicated Pages deployment token, used only for the upload |

The existing Pages project can keep its production branch name even if
the GitHub repo uses `main`. If the Pages setting changes, update the
environment variable before the next deploy.

With automatic deployments enabled, each green push to `main` deploys.
Pull requests and failed CI runs do not deploy. The workflow checks out the
exact tested commit and checks that it is still the current head of `main`
before uploading.

Confirm in the Pages dashboard that the new deployment is marked Production
and that the custom domain still serves the app. Roll back only to a Pages
build compatible with the running relay. After the first encrypted
deployment, the previous plaintext client cannot open the library.

## Try Weft for macOS

The [Mac companion](https://weft.page/docs/mac) runs on localhost. The Pages
build publishes the complete companion ZIP and its launch script at
`/mac.sh`. Keep `/mac-editor` available for older installations. The launch script
names the ZIP by its SHA-256 and verifies the download before unpacking it.
It uses the pinned Apple silicon or Intel Node.js archive, verifies its
checksum and checks the publisher signature. A runtime update needs both
official archive hashes and a launch check on macOS.

The launcher opens two temporary loopback ports. The library port handles
local files and drafts. The editor port serves static files from the
installed bundle, including the fonts, translations and WebAssembly. A
fresh browser can open a downloaded notebook with the network off.

The website and the Mac companion use Weft’s public [tldraw SDK
key](https://tldraw.dev/sdk-features/license-key). Both production jobs
read `PUBLIC_TLDRAW_LICENSE_KEY` from `pages-production`. The Mac build
receives it explicitly as `WEFT_MAC_TLDRAW_LICENSE_KEY` so that a local
development build never picks up a website key by accident. The editor
runs the SDK’s own validation. The library and launcher have no key.

Keep the [license terms](https://github.com/tldraw/tldraw/blob/v5.7.0/LICENSE.md)
in `apps/web/static/licenses/tldraw.md` in sync with the pinned SDK. The
ZIP and npm package include that file. For a self-hosted redistribution,
check the agreement for the intended use. The SDK’s localhost behavior
alone does not grant a production license.

To stage the homepage and command together from the repository root, run
`PUBLIC_WEFT_MAC_PREVIEW=http://localhost:5280 bun run --cwd apps/web build`
and serve `apps/web/build` on loopback port 5280 with clean HTML URLs.
Use the command shown on the staged homepage. The production job refuses
an installer that names a local site. The deployment check also validates
the ZIP checksum before upload.

Test the browser flow on disposable files after a web build with
`npm run test:mac --workspace @bxff/weft`. Set `WEFT_MAC_BROWSER=webkit`
to exercise the WebKit path. The test serves the built editor on one
origin and the library on another, then exercises offline drafts.

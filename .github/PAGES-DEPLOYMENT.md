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
| `PUBLIC_WEFT_MAC_RELEASE` | Optional variable | Tested Mac release tag and both archive digests. Leave empty to build from source. |
| `PUBLIC_TLDRAW_LICENSE_KEY` | Secret | tldraw key licensed for the production hostname; included in the client build |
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


## Choose a Mac installer

The homepage and [Mac guide](https://weft.page/docs/mac) both use
`https://weft.page/mac.sh`. Without a release, the script downloads the
pinned source archive, checks its SHA-256 and builds it on the reader’s Mac.
When changing the app, update the commit and digest in
`apps/web/src/routes/mac.sh/installer.sh` and the corresponding source link
in `apps/web/src/lib/docs/content/tools.md`. Test the command in a fresh
account before deploying. An existing installation opens without rebuilding.

To offer a prebuilt app, first confirm [tldraw licensing](https://tldraw.dev/community/license)
for the local editor. Its build uses `PUBLIC_WEFT_MAC_TLDRAW_LICENSE_KEY`.
Sign the app with Developer ID, notarize it and verify it on a clean Mac for
each architecture. Check the bundle ID is `page.weft.preview`. Put
`Try Weft.app` at the root of each ZIP and calculate the SHA-256 of the
finished archives.

Publish both ZIPs on the same GitHub release in `bxff/weft`, named
`Try-Weft-arm64-<sha256>.zip` and `Try-Weft-x86_64-<sha256>.zip`. Set
`PUBLIC_WEFT_MAC_RELEASE` to `mac-vX.Y.Z:<arm64-sha256>:<x86_64-sha256>`
using the release tag and lowercase hex digests in that order. A failed
download, checksum, signature or Gatekeeper check stops installation.

For a private test on the build Mac, run the following from the checkout.

```sh
sh apps/cli/mac/try.sh --build-only
sh apps/cli/mac/preview-site.sh 5280 /tmp/weft-mac-preview
```

Choose an unused output directory and serve it only on the loopback interface
at port 5280. The ad-hoc signed app is for that Mac alone. Never upload
this directory to Pages or a release. Branch preview artifacts omit the
installer and link to the production origin.

# Private editor preview

The old per-PR Pages workflow is retired. Adding the `preview` label does
nothing. The maintainer-only workflow uses one fixed slot at
`https://preview.weft.page` and is disabled by default.

## Before enabling the slot

1. Use a separate Cloudflare account and a Direct Upload `weft-review` Pages
   project on the `review` production branch. Publish a harmless canary first.
   Protect the bare `weft-review.pages.dev` hostname and all deployment aliases with
   Cloudflare Access. Do not attach a custom domain directly to Pages.
2. Protect `preview.weft.page` with the same Access team. Route `/api/*` and
   `/ws` to a disposable same-origin relay using password sign-in and no Clerk.
   Route other paths to Pages and reject service-worker script requests. Use no
   production accounts, keys, or notebook data in the preview.
3. Verify that signed-out browser requests to the preview, relay, and Pages
   aliases challenge for Access. While signed in, test a disposable notebook
   edit, then sign in from a fresh browser context and reopen it to confirm the
   edit was saved to the relay.
4. Create a `pages-preview` GitHub environment limited to `main` with a
   required maintainer reviewer. Put the Pages Edit token scoped to the preview
   account in its `WEFT_PREVIEW_CF_API_TOKEN` secret. In that environment set
   `WEFT_PREVIEW_CF_ACCOUNT_ID`, `WEFT_PRODUCTION_CF_ACCOUNT_ID`,
   `WEFT_PREVIEW_ACCESS_TEAM_HOST`, and, only after the checks above,
   `WEFT_PREVIEW_INGRESS_VERIFIED=true`. Add the public preview-host-only
   `PUBLIC_TLDRAW_PREVIEW_LICENSE_KEY` repository variable. Set the repository
   variable `WEFT_PREVIEW_ENABLED=true` only once the whole slot is ready.

## Review a PR

Use **Preview Weft editor** in GitHub Actions from `main`. Pick an open PR
from a branch in this repository, enter its exact head SHA, and make sure its
CI passed against current `main`. After approval, the run summary links to the
fixed slot. The next successful preview replaces it. Do not enter credentials
or notebook data from the live service on this slot.

If you still use a legacy deployment, verify that both its `pr-N` alias and
its immutable deployment URL require sign-in. Remove unused deployments from
Cloudflare Pages.

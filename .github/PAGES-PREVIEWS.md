# Private branch previews

Weft retired its GitHub Actions workflow for private Pages previews. The
`preview` label is now historical.

Existing preview deployments and their access policies are managed in
Cloudflare Pages. For previews you still use, verify that both the
`pr-N.<project>.pages.dev` alias and the immutable deployment URL require sign-in.
Remove obsolete preview deployments in Cloudflare Pages.

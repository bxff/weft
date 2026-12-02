# Experimental guarded browser save authority

Keep the relay opt-in and `PUBLIC_GUARDED_SAVES` off in production.

`PUBLIC_CLERK_SCOPED_NOTEBOOKS=1` enables a separate staging pilot for Clerk notebooks.
With `PUBLIC_GUARDED_SAVES=0`, the editor opens the selected account's journal and
continues using ordinary relay writes. Self-host password and development sessions
use their existing journal. The pilot leaves legacy browser records in their original
storage and keeps the selected account and relay fixed until the notebook reopens.
Use a fresh pilot browser profile if that notebook still has unsent legacy drafts.
Ordinary checkpoints lack the relay authority marker that the scoped cache sweep
requires. The sweep retains them under storage pressure, so keep pilot use to a
limited set of notebooks.

The pilot keeps a local recovery copy when an eligible ordinary snapshot save is
interrupted. The sync panel downloads the exact page snapshot as a
`.weft-snapshot` file. These copies may already have reached the relay. They
remain local even after a cloud rewind and downloading them leaves the relay
alone. Recovery covers newly authored, asset-free text and layer snapshots in
the selected account's scoped journal. An eligible save requires strict IndexedDB
durability before it can leave the browser.

To review a downloaded draft as a separate notebook, extract its native `.rm`
page from the repository root with Bun, then import the resulting file in Files.
Choose a new output filename. The command uses exclusive local file creation.

```sh
bun -e '
    import { writeFile } from "node:fs/promises";
    import { decodeSnapshot } from "./packages/sync-engine/src/snapshot.ts";
    const [input, output] = process.argv.slice(1);
    if (!input || !output) throw new Error("Supply the draft and a new .rm filename");
    const { rm } = decodeSnapshot(await Bun.file(input).bytes());
    await writeFile(output, rm, { flag: "wx" });
' ./local-draft.weft-snapshot ./recovered-page.rm
```

To check the pilot with the synthetic browser fixture, build the app with those two
settings and run `node node_modules/@playwright/test/cli.js test e2e/scoped-ordinary-notebook.spec.ts`
with the same settings. Set `WEFT_SCOPED_NOTEBOOK_OLD_RELAY` to an installed older
Weft checkout to run the Clerk save case against that relay.

- The relay has one in-memory `snapshotAuthority` per process. Native image placement and guarded browser saves share that value, not two separately generated epochs. The extra `x-weft-guarded-save` response header signals generic guarded support; image support alone is not enough.
- A publication remains bound to the scoped account, notebook, page, process authority, original request ID, and exact bytes. A new process can confirm an older request only if the corresponding exact receipt survived. It cannot create or advance history with an unknown old request, even when a restored checkpoint has the same numeric sequence.
- Pausing guarded admission stops advertising the capability and blocks fresh guarded writes. A browser with a retained exact receipt can still establish the matching checkpoint and tail, then retire its saved request. A clean editor can keep reading that same verified relay while new guarded drafts stay local.
- With `WEFT_ENABLE_GUARDED_SAVES=1`, set `WEFT_GUARDED_SAVES_ACCOUNT` on a shared relay to the exact authenticated account ID. Only that account sees the `x-weft-guarded-save` header and can start new guarded writes. The public health response omits the capability in this mode. Replacing or removing the account's admission leaves its exact receipts readable. Unsetting the filter restores relay-wide admission if the relay switch is still on.
- The local guarded checkpoint and unsent edit queue record the authority that actually supplied the edited view. A browser can still read using an older relay without generic guarded support. Its queued text is not sent through the unguarded endpoint or silently rebased after restore. A held draft is not marked synced; recovery is local to its original account and relay.
- This is not a rollout or migration solution. Already-open pre-guard browsers still run the old queue-retirement code and can lose a pending native edit before their first rejected write. Existing unstamped drafts remain held. The sync panel can download the exact committed outbox for the current page and account. The JSON preserves the saved bytes for manual recovery. Legacy migration, rollback, tab cutover, and real hosted/device verification remain separate.

## Two-build rollout check

The manual Chromium fixture uses two real production builds and their real service workers.
It starts an in-memory synthetic relay on loopback. It does not open a production account,
change service-worker activation, reload the old tabs, or delete browser storage.

From the repository root, build a pre-guard commit and the checked-out guarded draft:

```sh
build_local() {
    PUBLIC_CLOUD_URL= PUBLIC_CLERK_PUBLISHABLE_KEY= PUBLIC_TLDRAW_LICENSE_KEY= \
        PUBLIC_SENTRY_DSN= PUBLIC_WEFT_PAGES_ORIGIN= PUBLIC_GUARDED_SAVES="$1" \
        bun run --cwd apps/web build
}

old=$(mktemp -d)/weft-old
git worktree add --detach "$old" b02ec4f
(cd "$old" && bun install --frozen-lockfile && build_local 0)
bun install --frozen-lockfile
build_local 1
WEFT_ROLLOUT_OLD_BUILD="$old/apps/web/build" \
    node node_modules/@playwright/test/cli.js test -c scripts/guarded-rollout.config.ts
```

Use an installed Chromium and keep the build environment free of production credentials.
The checked fixture uses synthetic account authorization and explicitly sets the relay flag
only in its local child process.

| Case | Observed |
| --- | --- |
| Self-host relay, two old tabs and a direct same-profile notebook opening | The new worker downloaded and waited. The deep link still ran the old bundle: the relay returned 404 to the worker-forwarded HTML request (`navigate` mode, `empty` destination), and the old worker supplied its shell. A clean profile got the new bundle. |
| Pages-style network SPA fallback, two old tabs and a new same-profile tab | The new tab ran the new app and sent a guarded POST even though the new worker was still waiting. Both old tabs kept their original JavaScript and old PUT protocol; with PUT still accepted their drafts arrived once, including the offline tab after reconnect. This is a local Pages-style control, not a live Pages check. |
| Both builds editing plain text on the same page | The relay folded in a delayed legacy PUT after a guarded save. In the opposite order, the guarded write received a real stale-base response, re-read and published a new request. In both orders each insertion survived once and both tabs converged. This is not a claim about conflicting formatting, device writes or provider transitions. |
| Premature legacy cutoff (fixture-injected 409) | Both old tabs removed their IndexedDB drafts before the local checkpoint write and before attempting the network write. At that cut both cache and relay still had the original bytes. Without an interruption the typed text went into the old cache, but neither tab retried it after rejection; both later reported synced with unchanged relay bytes. |

The fixture identifies the loaded JavaScript entry and actual request method/path,
not the worker's state alone. Use the same measurements on any staging deployment.

## No-forced-reload release sequence

1. Rehearse the upgrade on an isolated staging origin/relay and fresh test account.
   Keep legacy writes available. Check the actual shell and write protocol, including a
   direct self-host deep link, before treating new tab opens as an upgrade signal.
2. Before sharing the relay with a pilot account, set its exact account ID on the relay.
   The editor should decide which journal to use before it mounts. Verify a non-pilot
   account cannot submit a fresh guarded request.
   Start with fresh pilot accounts; existing accounts need a path for their legacy drafts.
3. Release the same receipt protocol to the allowed accounts, leaving legacy PUTs and
   operation writes available while old sessions drain, including returning offline tabs.
   Do not force a reload, clear storage, or reject the first old write to retire a client.
4. On pause or rollback, stop admitting **new** guarded writes but keep exact-receipt
   lookups for requests already sent. Do not translate or resend an ambiguous frozen
   request to the legacy route. In the original selected account, make held drafts
   reviewable and copyable/exportable before allowing an explicit reapply to a new base.

The browser switch is still build-wide. Use a separate staging browser build to give the pilot
access without holding new drafts for other accounts. The two-build test uses an unscoped
isolated relay. The account admission test covers the scope on a shared relay with two
synthetic accounts. Existing-account recovery and migration still need a release path.

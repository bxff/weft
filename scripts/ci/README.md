# Reviewed Air fast feedback (disabled pending enrollment)

This is supplemental feedback for **public Weft source**, not a self-hosted
runner registered on the public repository. The separate status is
`weft/air-reviewed-fast`. It covers the reviewed `web-and-cloud` and
`tablet-tools` profiles only; it is not the complete `ci` workflow,
not a release attestation, and cannot satisfy or replace production
deployment checks.

## Trust and local execution

The owner must explicitly review and admit the exact 40-character Git commit in
the workstation's owner-only `trusted-commits.txt` and prepare a clean, detached
checkout under `workspaces/<sha>`. Being the author or merging a PR is not
automatic admission. The controller refuses forks, moved internal refs, changed or unreviewed
PR heads/bases, tracked local edits, unexpected untracked/ignored files, dotenv files or broken/escaping links, changed CI workflow/runner plan hashes,
unexpected stages, and invalid result footers. Native macOS execution is **not
a hostile-code sandbox**, even with clean environment and HOME; never run an
untrusted public contribution natively. Public forks and all other ordinary
CI remain GitHub-hosted.

The existing reviewed local profile runner and exact toolchains are reused,
not installed or downloaded by this controller. This version pins the wrapper
whose actual roots are `$HOME/Services/weft-ci-audit` and
`$HOME/Services/local-ci`. Both must be owner-private real directories;
optional `WEFT_AIR_CI_ROOT`/`WEFT_AIR_CI_LOCK_ROOT` overrides must match
these exact roots, never redirect admission or locking to another tree.
A different installation requires a separately reviewed wrapper plan.

```sh
python3 -B scripts/ci/run-reviewed-air-fast.py \
  --sha "$REVIEWED_HEAD_SHA" --ref "$INTERNAL_BRANCH" --pr "$PR_NUMBER" \
  --base-sha "$REVIEWED_BASE_SHA" --check-only
```

Without `--check-only` the two actual profiles run sequentially through the
same bounded controller (shared exclusive lock, existing native resource
checks). The report records the tested head (not a simulated merge commit), explicitly reviewed current PR base, complete profile stage results,
real process exits and per-log digests. It cannot include private log contents,
paths, arbitrary links or production credentials. The controller rechecks
the public PR/ref and workflow before writing a private canonical report.

## Hosted reporter

The owner-dispatched reporter executes only trusted code from the public
default branch. It never checks out or executes the candidate. It accepts a
bounded canonical manifest and a dedicated SSH signature, verifies the
enrolled public key and exact report scope, checks the current public commit,
internal PR head/base or branch ref, and rejects stale/replayed completion
times. Status writes are serialized and restricted to the signed head SHA
and fixed fast-feedback context. The status target is the public hosted
reporter run, not an unpublished local or private repository link.

**No real signer is enrolled by this change.** The reporter fails closed
without `scripts/ci/air-trusted-signers`. A separately authorized dedicated
signing key/public-key enrollment and owner review of the workstation are
prerequisites. It must not reuse a personal SSH/login key or expose a
GitHub write token to candidate code. The optional `--sign` action checks
current reviewed public enrollment and verifies its own signature;
it never creates a key or dispatches a workflow.

A future keyless design may instead verify a short-lived GitHub-issued
identity and an audience bound to a report digest, issued by a trusted hosted
attestation job after the local run. It must independently authenticate the
controller workflow, source and exact result, and avoid passing private
repository metadata or bearer credentials as public workflow inputs.
That is not implemented or asserted here.

## Verification and eventual routing

```sh
python3 -B scripts/ci/test-verify-air-fast-status.py
python3 -B scripts/ci/test-air-fast-controller.py
```

Synthetic signature tests use a disposable fixture-only key that is deleted;
there is no enrolled signer. The automatic deployment checks, Cloudflare
Pages/VPS rollout, preview publication, release builds/signing and actual
hosted artifact attestations remain unchanged. Only after a complete local
equivalent test matrix passes with exact coverage and verified provenance
may reviewed owner-PR checks be considered for replacing duplicated hosted
PR testing. Do not skip hosted main CI, unreviewed/fork CI or release gates.

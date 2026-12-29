# How four text columns stopped a library

The tablet kept reporting that it was awake. The edited notebook never appeared. In the two minutes before the repair, one tablet logged 69 failed attempts to sync its paired library. A successful heartbeat told us the process was alive. It said nothing about the last notebook it had actually delivered.

## The first failure

The first repeated `Encrypted paired sync pending: unsupported` on tablet v0.3.18 happened at 18:25:38 UTC on 27 December 2026, just after a stock sync batch ended. It predated the server restart. In a disposable replay of the affected journal, four pages in one 64-page notebook stopped installation. The signed save was present. There was no disagreement report to clear.

A drawing can contain a column of typed text. The following is a reduced [442-byte page](../fixtures/format-origin.rm). Each pair identifies the writer and its counter.

```text
text "AB"             (1,14) through (1,15)
├── open a style      (2,300)   after (1,14) and before (1,15)
└── close the style   (2,301)   after (1,301) with no right neighbour
```

The closing mark refers to a different writer. Its missing left neighbour has the same counter as the mark itself. A one-byte change makes that counter 300. Both versions are useful tests. A reader that treats every missing reference as a future dependency gets one wrong. A reader that ignores every missing reference gets the other wrong.

The earlier text reader (`0d5c950d`) handled the right-side case but missed this left-side one. The recorded native writer omits a mark that could never have followed its stated neighbour. Weft now accounts for both directions. It keeps the original page bytes and the evidence needed to re-evaluate references when another writer arrives. A save, a later erasure and a restore must all agree on what was visible. Simply dropping a row at import loses that evidence.

## Why unrelated notebooks waited

The import path (`05a16a5f`) can keep an original page even if it can't yet rebuild every dependency. The paired worker must account for unsaved changes in the stock directory before handing it back. The original handoff (`4ee016ac`, `9ed3ac7a`, `9bbfef11`) treated failure to install a **first** copy much like an existing, potentially edited page that couldn't be captured. A later exception for a reader upgrade and the receipt retry logic covered different cases. Repeating the same inventory could run into the same error again before any other notebook got a turn.

The worker now distinguishes a confirmed first copy waiting for a page or image dependency. It pins the absence of the stock document, checks the writer and journal, and rechecks the inventory at handoff. Other notebooks may finish while that one waits. A newly arrived stock file, an interrupted installation or unaccounted local edits change that decision. Never delete the journal or advance an installation receipt to make an error disappear.

An unrelated incomplete photo import also caused registration to report `operation would block`. It was already missing five files before the four text columns arrived. Retrying an unchanged inventory cannot supply those files. A changed inventory or a real edit can wake the worker immediately. Idle retries back off.

## What happens to older saves

A checkpoint is a shortcut to a verified set of saves. Restoring an older version is a new edit. Restoring a version cannot supply a missing predecessor inside an old checkpoint.

1. Authenticate the checkpoint and its selection. Resume a compatible one directly.
2. When an earlier writer reduced away evidence now needed for a move, erasure, photo, sidecar or text column, retain the signed selection. Rebuild from the original signed saves. Check that they cover the selection, including publications and dependencies.
3. Replace only the derived checkpoint, conditional on the same remote head and checkpoint. If either changed, re-read the new state. An incomplete or unauthenticated replay cannot publish a replacement.
4. If the tablet already installed the earlier rendering, prove it from the old receipt and history before replacing it. A genuine new pen stroke counts as a new save. A change in rendering rules alone does not.

Two tablets can rebuild the same old checkpoint at the same time. The first replacement wins. The other tablet gets a 412 because the checkpoint changed, even though the signed saves are identical. After a restart that tablet can have all the saves and receive no change notification. In that case, a page that needs the newer representation gets an idle inventory check. A verified checkpoint or an explicitly empty inventory ends the check. The tablet never needs a new pen stroke to trigger it.

The [restart test](../device/revisions/src/relay/checkpoint.rs) reopens an acknowledged journal without any network exchange. The [two-writer test](../device/revisions/companion.test.ts) makes the other writer publish first, restarts the tablet, checks that it reads the winning manifest, then sends a new stroke and verifies the page on disk. The signed saves must remain intact throughout.

The [release fixtures](../fixtures/checkpoint-legacy/README.md) include the original packages so both paths are reproducible. A peer that no longer has the required originals must obtain them before rebuilding. Changing a digest to accept the page would hide this failure.

The same signed inputs once produced 637 bytes on one release and 604 on another. The comparison now carries a rules version. A peer using older rules cannot start or clear a disagreement under the new rules. An existing hold survives a restart until a compatible comparison verifies the result. A malformed report can't be cancelled by a matching report. The signed save format did not change.

## What the tests used to miss

The original edit generator chose from an editor's legal pen and layer operations. No amount of time spent on those choices can put an unmatched style mark in a text column. Even a successful isolated page test says nothing about the next notebook in the queue. The [raw column generator](history-batches.md#native-text-and-independent-saves) changes the native references directly. Seed 2 on the earlier reader reduces to the example above.

| Check | Evidence required |
| --- | --- |
| [Native reader](../device/revisions/src/ink/native/tests/histories/columns.rs) | Original and returned pages, repeated native saves, both merge orders and late edits |
| [Browser](../e2e/editor-bindings.spec.ts) | Text and linked shapes survive another edit, a save and a fresh open |
| [Checkpoint upgrade](../device/revisions/obsolete-checkpoint.test.ts) | Signed replay, interrupted replacement, peer changes and a concurrent publisher |
| [Stopped worker](../device/rmsyncd/src/encrypted/library/mirror/rounds/upgrade.rs) | A clean older page adds no phantom save. A later pen survives |
| [Neighbouring book](../device/rmsyncd/src/encrypted/library/mirror/rounds/neighbor.rs) | A healthy notebook actually reaches disk, the waiting one completes after its dependency arrives |

These tests use different inputs. The batch runner records which checks actually ran. Replaying archived native outputs in CI tests compatibility with those pages. It cannot establish what a future firmware version will do. For a release, also check the installed version, the time of the last successful delivery, files on disk, the index and a real reload. A green build does not upgrade a tablet.

### How much did the generator exercise?

LLVM branch coverage on one instrumented build of the revisions library showed the difference. Each row uses the same executable and fresh counters. The last row also includes focused tests that deliberately reject bad inputs.

| Tests run | Text ordering | Text reader and layout | Page materialization |
| --- | ---: | ---: | ---: |
| Ordinary histories (32 seeds) | 2 / 174 | 1 / 472 | 56 / 128 |
| Ordinary histories plus 96 generated columns | 75 / 174 | 76 / 472 | 69 / 128 |
| Full revisions library suite | 112 / 174 | 315 / 472 | 110 / 128 |

To repeat the measurement, build the library tests on Rust nightly with `RUSTFLAGS="-C instrument-coverage -Zcoverage-options=branch"`. Run the same executable with `ordinary_edit_histories`, then with both `ordinary_edit_histories native_record_histories`, then without filters. Use a separate `LLVM_PROFILE_FILE` directory per run and merge each set with the matching toolchain’s `llvm-profdata`. In `llvm-cov report --show-branch-summary` inspect `ink/native/text/order.rs`, `ink/native/text.rs` and `ink/native/changes/materialize.rs`. Compiler changes can change the denominators.

Branch counts tell us which decisions ran. They don't say whether a test would have noticed a missing stroke. We also checked that the old reader failed the reduced case, that independent saves produced the expected text and pens, and that the second client got the whole notebook. Multiple simultaneous broken references, unknown future block semantics and the time a physical screen takes to repaint still require separate evidence.

## Why a busy stock worker could remain stuck

The isolated service started on a backlog of thousands of small files. At 60 seconds it reported 3.42 MB transferred out of 10.74 MB. At 90 seconds the supervisor stopped it. The old code used one deadline for the entire batch and treated the requested SIGTERM before confirmation as an unverified shutdown. It set a permanent failure flag and returned from the task that should have scheduled the next scan. Retrying a page upload could never clear that flag.

Two questions need different answers. Did the process stop writing? Did the batch finish successfully? An interrupted transfer can answer yes to the first and no to the second.

* [Watch the private owner](../device/rmsyncd/src/paired/batch.rs) while waiting for its reply. Drain early signals so the reply can get through. Check receive order before counting a completion. New progress extends the idle deadline. An alternating pair of old reports cannot keep a stalled writer alive.
* [Verify shutdown](../device/rmsyncd/src/stock_worker.rs) of the child and bus. Check for inherited writer handles. A forced kill, unknown exit, failed reap or outstanding writer cannot authorize a handoff.
* [Start observation again](../device/rmsyncd/src/paired.rs) after an interrupted, verified stop. Forget the old scan and baseline. Recheck both roots and the private files. A temporary validation failure can be retried on the ordinary poll. Require a fresh capture under current credentials. A successful batch and a durable index are required before writing into the private copy. No notebook, page or save receipt is cleared.

The earlier tests checked exit codes with no running supervisor. The [new tests](../device/rmsyncd/src/paired/batch_tests.rs) use a private D-Bus, disposable directories and real child processes. No tablet or account is required. On Linux with dbus-daemon installed, run

```sh
WEFT_REQUIRE_DBUS=1 cargo test --manifest-path device/Cargo.toml --locked -p rmsyncd --bin rmsyncd paired:: stock_worker::
```

These tests check the handoff and the actual signal stream. They do not simulate the vendor’s cloud or establish that a specific remote upload completed. Confirm delivery separately by comparing the receiving page to the expected signed result.

## A pen save during an interrupted install

Writing a page and recording that the write succeeded take two steps. In between, reMarkable can reopen the page, save new ink and update the index. The old resume code recognized a byte-for-byte append. A normal editor save can also update a page counter, repack erased strokes or omit an old blank. That was enough to leave two otherwise readable notebooks waiting for a receipt.

The [recovery check](../device/revisions/src/ink/native/changes/restore/physical/rewrite.rs) reads the signed incoming page, the previous file and the editor's save. It requires the same layers, images and author identities. It checks the occupied stroke IDs even inside compact erasures. A new stroke must use a fresh clock. An existing stroke can disappear only with an explicit erasure. If the editor omitted an old blank, replaying the new strokes with the blank retained must reproduce the entire checkpoint. A changed pen bound to an editable shape cannot pass this check.

The new strokes must give the same checkpoint from either starting file. This matters when both files look alike and the interrupted write left no evidence of which copy the editor opened. The check also compares drawing order. A swap is allowed only for supported pens whose padded strokes are disjoint. If the check runs out of work budget, sees an unknown pen in a swap or finds overlapping ink, it keeps the receipt pending.

A stock update to the reading position can arrive in the meantime. We check each intervening catalogue and the current page and overlay. A changed page, asset, paper or restore invalidates the proof. After the file checks, the worker records the original delivery and captures the new ink through the normal save path. It never edits an old save. A second restart must produce zero additional saves.

The [worker regression](../device/rmsyncd/src/encrypted/worker/tests/installation/crash/index.rs) stops a child process on each side of the index update, changes the page counter and writes more recorded pen input. It starts a new worker, checks the file and index, confirms the save and repeats the restart twice. [Native tests](../device/revisions/src/ink/native/tests/rewrite.rs) also cover a missing live pen, a clock reused in a gap, a shortened image erasure and a changed paper setting.

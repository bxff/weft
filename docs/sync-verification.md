# Where a save can get stuck

Read [When an exception makes every save more expensive](common-path-costs.md) alongside these checks. A correct result can still take minutes if every small edit repeats the work of a full import or recovery.

A browser label once reached the relay with every stroke intact. The tablet had newer handwriting, but its `.tree` file still named an older version of the page. The installer wouldn't replace a page it couldn't account for. Replaying the page merge a million times would have missed the failure. The first test ended before the installer ran.

Four tests ask different questions about a save. They use separate fixtures.

1. **Saved locally.** Close the writing tab. A second tab must be able to find the edit in IndexedDB.
2. **Received.** Start a client with no browser cache. Verify the signed ranges it can actually read from the relay. A missing acknowledgement can cause a retry. It can't create a second save.
3. **Installed.** Read the page from disk. Compare its SHA-256 digest with the entry in the tablet's index, then check the reload signal for that document. A crash between any two of these steps must be recoverable.
4. **Still editable.** Add a pen stroke on the tablet. Reopen the notebook on both browsers. Check the pen and the original label. Counting shapes alone misses a label that has turned into loose ink.

The [round trip](../e2e/tablet-delivery.e2e.ts) runs Chromium, a disposable PostgreSQL relay and the release companion on the same machine. It puts an unrelated digest in the index first. That must hold the update without a reload. Once the index identifies a verified earlier page, the same delivery must finish. A private D-Bus listener counts reloads. Seeing the signal proves what Weft sent. Checking what appeared on an e-ink display needs a tablet.

Two details matter when restarting. A `documentFinished` signal can leave the process before the final disk checks and the receipt commit. The clean restart test waits for that commit. The crash tests stop before it. And a notebook that already has everything can get a matching reply to `/changes` and skip the individual exchange entirely. Requiring a transfer made two of twelve runs of seed 3 time out with matching files and an empty queue.

With `--sync-timings`, the local health probe reports `reloadReceipts` after a notified restore or delivery commits. It increments `bookChecks` once per successful notebook exchange or batch that confirms at least one active notebook. Empty polls, directory-only checks and failed requests don't qualify. Each test starts a relay containing just one book. After a restart it requires a fresh capture and a successful check, explicit zeroes for the pending counts and no extra reload.

See [how four text columns stopped a library](paired-sync-recovery.md) for the separate failure during a first installation and the checks needed when upgrading an existing tablet.

## Regression cases

A test that starts with a page ready for delivery skips the wait for a private download. Seed 0 of the [stopped handoff test](history-batches.md#the-stopped-worker) exposed a second error there. A neighboring file could change after capture while its filename and the original notification stayed the same. The last check now covers the bytes recorded for partial downloads and the names and file identities observed on disk. A separate test replaces the incoming sidecar just before cleanup. The replacement must still exist after the scan. A marked PDF over the size limit must also appear in the pending and oversized totals.

| Failure | What the test changes | What must remain true |
| --- | --- | --- |
| [Interrupted import](../device/revisions/import-flow.test.ts) | Pause at 8, 22 or 49 notebooks, lose a batch acknowledgement, restart with a partially populated destination. | Resume from verified receipts. Compare every imported notebook after reopening. Grouping a long history keeps all signed receipts. |
| [Two moves and an erase](../device/revisions/src/ink/native/tests/histories/overlap.rs) | Return a page on which the losing placement is still visible. Repeat with new handwriting and restart at different saves. | All orders preserve the new stroke. A hidden placement stays hidden after the winner is erased. |
| [One ID with two positions](../device/revisions/src/ink/native/tests/checkpoints.rs) | Reuse a hidden pen or photo ID with different coordinates. Compare full replay and checkpoint recovery. | Both hold the disputed placement until a real erase covers it. |
| [Gaps in the relay](../apps/cloud/test/packs.test.ts) | Interleave writers, omit a range, fill the gap, resend uploads and hit the storage limit. | A high sequence number cannot cover the hole. A retry costs no extra bytes. A rejected upload changes neither inventory nor usage. |
| [Branch edits](../device/revisions/scene.test.ts) | Edit Main and a branch, bring in changes twice, publish, reopen from a checkpoint. | Both writers' contributions match an independent list of strokes. Repeating the publication leaves the same page. |
| [Multiple tabs](../e2e/browser-watch.spec.ts) | Save offline, close the editing tab, lose a response, reconnect and open another profile. | Count committed outbox writes, check unique save positions, then read the edits from the new profile. |
| [A browser shows an older page](../e2e/browser-watch.spec.ts) | Reopen a cached notebook. Delay a reply across a new edit, fail the directory read on wake, or let a single notification time out. Also hold the pointer down through a failed notebook read. | An old response can’t mark the visible page as synced. The other browser’s label must appear without another edit or a manual sync. |
| [Sync after a folder goes to Trash](../e2e/browser-watch.spec.ts) | Edit offline. In a second browser, move the containing folder to Trash. Reconnect and click Sync while the directory check is in flight. | Check the directory again before uploading. The first browser keeps the edit locally and sends no notebook save. |
| [A receipt arrives under the pen](../e2e/browser-watch.spec.ts) | Turn off Web Locks, hold a successful upload response, press on the canvas and release the response. Keep pointing through the next check. | The writer waits until release to confirm sync. An independent browser must read the same label from the relay. |
| [Part of a label is erased](../e2e/editor-bindings.spec.ts) | Erase a suffix or an interior stroke and try rebuilding the text. | Compare surviving ink and the editable shape after reopening. A damaged interior can't silently become intact text. |
| [A pen save interrupts a rename](../device/rmsyncd/src/encrypted/worker/tests.rs) | Write the page after the scan. Drop the next file notification. | Discard the stale read. The worker must wake within two seconds, then save both the rename and the new ink. |
| [Paste while a save is pending](../e2e/editor.spec.ts) | Paste strokes into another notebook and drag them before the first write finishes. In a separate test, undo, redo and reopen. | Check the final position and paint order after reopening. |
| [Older index and newer ink](../device/rmsyncd/src/encrypted/worker/tests/installation.rs) | Change which file was last installed, the indexed ancestor, later pens and a rename. | Recognize a proven ancestor only. Keep new ink, reject an unrelated index and finish the receipt after reload. |
| [Old index after an editor upgrade](../device/rmsyncd/src/encrypted/worker/tests/installation/crash/index.rs) | Add an orientation field, change the page load count and coalesce final erases. Change the digest or size, or repeat a path. Then restore the earlier index. | Require a byte-for-byte match to the indexed predecessor and proof of the installed page. Update only its digest. A second restart must be silent. |
| [Paired restart with a local backup](../device/rmsyncd/src/encrypted/library/mirror/rounds.rs) | Delay confirmation of pen edits. Replace a neighboring partial download and reopen both journals. | Only the incomplete neighbor remains queued. Compare the page, native stroke bytes and both journals over two quiet scans. Verify the stock index stays untouched. |
| [A Mac PDF gains tablet note sheets](history-batches.md#a-restart-with-two-writers) | Cross eight layouts with five delivery schedules for an old page list, including the original Mac list two saves later. Keep the same printed pages or add a first or second note. Write on the original page in that save or after restart. | Verify both on-disk copies and receipts for every page, PDF index, template and stroke. Preserve the cover and PDF bytes. Two quiet scans must leave the files and journals unchanged. |
| [An unverified PDF change](../device/revisions/src/catalogue.rs) | Change a printed background, cover, page identity or register. Try an [unverified source or catalogue](../device/revisions/tests/disk.rs) during a resumed installation. | Refuse to apply the changed input or discard an unverified sibling. |
| [A private download never finishes](../device/rmsyncd/src/encrypted/library/mirror.rs) | Leave an empty `.dirty` beside a private download, restart and then vary the marker and the files that arrived. | Preserve one save per unchanged book. Never publish incomplete pages. A marker replacement, a link, a live editor or a lock still blocks the handoff. |
| [The temporary index vanishes](../device/rmsyncd/src/store.rs) | Replace the index, replace the page or lose the staged index during refresh. | Keep the receipt open. Retry after the files settle. A missing temporary file must never count as a page that had no index entry. |
| [Process dies during installation](../device/rmsyncd/src/encrypted/worker/tests/installation/crash.rs) | Exit the worker at a file boundary, add pen strokes and start a new worker. | Reopen the journal from disk. Compare ordered stroke payloads, layers and index. A second restart can't append the strokes again. |
| [Reload fails](../device/rmsyncd/src/encrypted/worker/tests/installation.rs) | Disconnect the private bus after the files are written. Reconnect after restart. | Keep the outstanding delivery. Retry the reload for that page without rewriting the files. |
| [An erase has two encodings](../device/revisions/src/ink/native/changes/restore/physical.rs) | Spell the same deleted range as one run or several. Add a pen with its default timestamp. | The earlier page and both views must account for the same drawing. A reused identity, detached layer, stale proof or changed placement must fail. |
| [A deleted photo leaves a marker](../device/revisions/src/log.rs) | Vary the filename, marker bytes, page references and the last signed PNG. | Only a recognized empty marker with no live reference can be local metadata. A conflicting image stays visible as pending. |
| [A second browser edit never arrives](../device/revisions/tests/disk.rs) | Enroll two copies at different times. Add an older offline save between them. Advance both installed views and the receipt, then reopen. | The original registration of each copy must still resolve to its own set of saves. The next edit must install on both copies. |
| [An immediate restart reports a busy journal](../device/revisions/src/journal/storage.rs) | Keep a duplicate directory handle alive as the last journal owner exits. | Keep the lock while any owner is active and release it when the last owner finishes. |
| [An insertion changes position](../packages/rm-format/test/typed-page-flow.ts) | Insert `XY` between `A` and `B`. Erase `X` and reopen the page. | The page reads `AYB`. Replaying signed saves in reverse must give the same result. Check every character ID, including both clocks of a deleted emoji. |
| [A page the reader cannot edit](../device/revisions/src/ink/native/tests.rs) | Append a pen on a page containing old, unsupported erase records. Send an unchanged copy, then a different edit from a second writer. | Keep each signed original. An unchanged retry creates no save. Two incompatible revisions must remain recoverable without installing either over the other. |
| [Old text and new ink](../device/revisions/src/ink/native/tests/checkpoints/retained.rs) | Move an insertion between the two UTF-16 units of one character or count a supplementary character as one clock. Add pens offline, erase one and change author slots. | Preserve the original text and every earlier save. Compare the surviving pens after each delivery order and after reopening the checkpoint. |
| [Erases past the clock limit](../device/revisions/src/ink/native/tests/checkpoints/retained.rs) | A legacy file extends a chain of empty erase records past the 48-bit limit. Change the preceding record, reuse a clock or alter the text. | Preserve the original records. Never wrap a clock, infer a new deletion or use the narrow pen merge for an unrelated rewrite. |
| [A bound arrow changes layers](../e2e/editor-bindings.spec.ts) | Reopen with another layer selected, move one box and reopen again. | Both endpoints stay attached. The browser and the downloaded page agree about the order of overlapping strokes. |
| [Free rotation](../device/revisions/rotation-flow.test.ts) | Compare one millisecond before the cutoff and the cutoff itself. Lose an acknowledgement and expire a return proof. | A new open invalidates the old survey. An offline draft survives reopening and a fresh profile sees one copy of the edit. |
| [Folder moved to Trash](../e2e/library-bulk-move.spec.ts) | Hold the response after confirmation. Reject the first write and drop the second response after a real commit. | The card leaves immediately. A rejection restores the subtree. Readback confirms a lost reply without another write. |
| [Partial tablet reports](../e2e/tablet-sync.spec.ts) | Send counts, a scan without counts, a transient error and an access denial. | Keep the last numbers labeled and scoped to one device. Drop them on denial. A partial inventory never claims completion. |
| [Opening a large PDF](../device/revisions/history.test.ts) | Replay a multi-part file, switch revisions and withhold a required part. | The first matching read reuses the verified bytes once. A different selection or failed save cannot supply those bytes. A checkpoint holds references only. |
| [Reopening from a checkpoint](../e2e/browser-stream.spec.ts) | Start without the save bodies. Roll the relay back one save or give it a checkpoint newer than the inventory. Repeat offline with a draft. | A signed checkpoint proves what its author saw. Confirm that the relay still has those ranges before reporting success or dropping the local PDF. Keep the draft. |
| [Local storage fills](../e2e/storage.spec.ts) | Abort the first write after a deletion with a quota error. Try a cover, an idle notebook and a disk that stays full. | Retry the write once before evicting another notebook. If the write still won’t fit, refill the verified copies. |
| [Offline PDF access](../e2e/offline-shell.spec.ts) | Limit Chromium to 7 MiB. Open two 3 MiB files, revisit one offline, import a third and interrupt the first verification. | The revisited file and the new file open offline. Download the older file on demand. |
| [Replace the PDF while it opens](../device/revisions/initial-paper.test.ts) | Finish reading the previous paper after a replacement arrives. Cancel another read after its first step. | The newer PDF stays selected. A canceled read exposes no partial file and advances no writer. |
| [Two sheet sizes on one page](../apps/cli/test/scene.test.ts) | Reverse the classic and Paper Pro size records. Neither has an edit time. | Both files must use the Paper Pro sheet. |
| [A missing thumbnail](../e2e/covers.spec.ts) | Drop a size or tag lookup. Interrupt an upload before or after commit, or return 429 or 503. Vary whether the four notebooks are on screen. | A fresh profile gets the same decoded RGBA pixels from encrypted previews alone. No notebook read, edit or sync renewal. A lost acknowledgement must not cause a second upload. |
| [An ambiguous cache entry after an upgrade](../e2e/covers.spec.ts) | Start from an encrypted tag without pixels. Withhold the inventory, omit the stream, then confirm the current tag. Fail a second book’s size lookup. | No old pixels appear before confirmation. An eligible preview can upload without the other book. The old preview and checkpoint share one download allowance. |
| [A costly cover](../e2e/covers.spec.ts) | Supply a checkpoint, add a photo on another page, then withdraw the checkpoint. Open a sheet with 21 photos twice. | The grid neither fetches the unrelated photo nor replays all the original saves. An unchanged refusal is cached until a preview arrives. |
| [A notebook nobody opened](../e2e/covers.spec.ts) | Prepare four covers in the first browser. Start a clean second browser. Corrupt a preview in a separate run, switch folders mid-refresh and keep two nested notes unavailable. | Read the same pixels without downloading book history, use a verified page if a small preview is damaged and never offer a hidden or superseded sheet. |
| [A cover arrives late](../e2e/covers.spec.ts) | Hold one distant read. In a separate test, open the library in a second browser before the preview arrives. | Other covers keep loading. The second browser can fetch the preview without reading the source PDF. |
| [A slow cover](../e2e/covers.spec.ts) | Hold image encoding while the library renders a local preview. Inspect the browser’s shared locks and compare with opening an editor. | A background cover lets another tab reclaim the cached file. An open editor still protects it. |
| [A duplicate uses the same paper](../e2e/editor.spec.ts) | Duplicate a PDF, open the copy and choose Original history. | Verify the original reader’s copy even when both PDFs have the same hash. |
| [PDF cover cancellation](../e2e/covers.spec.ts) | Hold the first worker request while replacing the paper, then wake the library. Interrupt a foreground open and retry it. | A cancelled task releases the preview slot. The editor doesn't compete with a second render of the same file. |

A warm browser used to pass the rollback test because it kept every signed receipt. A browser that started at a checkpoint had no individual receipts to check. An empty relay response could then look complete. Try a clean profile first. Then queue an edit offline, close the tab and reconnect. The second tab must detect the rollback and keep the edit queued.

Two checks came from reviewing the tests themselves. A checkpoint taken **before** the photo marker can hide proof of the earlier PNG. The browser must fetch the signed originals before classifying that marker. Adding an author to a page can also give an old timestamp a different meaning. Comparing the old stroke bytes alone misses this change.

The text generator keeps a list of characters independent of Weft. One prior test erased a character in a single run. It missed the case where a deletion splits a run that was itself inserted between two existing characters. Only the final piece keeps the right neighbor. Weft now checks the order of the whole sequence after a split, including erased characters. The test prints the seed and the length of the first failing prefix.

## Check how long a stroke waits

Start two notebooks with confirmed receipts. Restart the companion, let the first remote save commit and refuse that notebook’s inventory reads. Edit the healthy notebook while the first is still behind. The [companion test](../device/revisions/companion.test.ts) checks that the healthy page reaches disk through a waiting request. Restore the first connection and add another stroke to the recovered notebook while its neighbour is quiet. A separate client must see the original and both edits in the recovered notebook, and the original and one edit in the healthy notebook.

The [relay tests](../apps/cloud/test/change-wait.test.ts) also commit during the initial read, revoke a device during the wait, fill the listener budget and check the number of database reads while idle. The wake-up cannot stand in for a verified receipt. Record the time of the original file write, the end of the relay append, the first changed file on the receiving device and equality of the two verified pages separately. A sender can still be writing its normalized page when the receiving page first appears.

## A retry can pass for the wrong reason

The [pen workload](../device/rmsyncd/tests/pen_workload.rs) waits for six separate saves, then writes the same page 40 times in quick succession. In one run the final page matched perfectly, yet the daemon had marked the notebook pending. A later write could wake it up and hide the delay.

The [smaller test](../device/rmsyncd/src/encrypted/worker/tests.rs) starts with a rename. Weft scans the notebook and sees only the name change. Before it finishes, xochitl saves new ink. The final check catches the change. Now stop writing. Without another notification, the old worker could wait for a maintenance scan or a two-minute retry. The test gives the worker two seconds to wake, then checks its journal. Both the new name and the exact page bytes must be there.

## Why the second edit matters

The first delivery worked. Both browsers could read the new pen stroke. Then someone edited the label again and restarted the companion. The second edit stayed on the relay.

A tablet joins a notebook at a particular set of saves. Weft kept that set’s fingerprint. Once the installed page and relay receipt had both advanced, the journal no longer had the ranges behind the fingerprint. The next startup couldn’t prove that the original registration included the notebook. It stopped before reading the new page.

The [encrypted journal](../device/revisions/src/journal.rs) now keeps those original ranges separately. For an older journal, it looks for the exact fingerprint among the inventories it can prove, including each prefix of the saved append order. It records a match on the first open. A later save with an earlier clock still belongs to the later inventory. If the evidence is missing, the registration stays pending. Substituting the latest inventory would incorrectly authorize changes the tablet had never installed.

The [browser test](../e2e/tablet-delivery.e2e.ts) covers four cases. The first reload in each row is the original browser edit after the stale index is repaired.

| Pen author in the sorted table | Save on the tablet | Reloads before editing the label again |
| --- | --- | ---: |
| First | Append pen | 2 |
| Last | Append pen | 1 |
| First | Append pen and reopen | 2 |
| Last | Append pen and reopen | 2 |

Sorting a new author first changes the slot numbers in the file. Opening the page also advances the editor’s local load counter. Weft keeps the signed counter when merging a pen, so even the last author can require a reload. The test predicts the whole file, checks every pen and compares it with both the browser export and the tablet index. It waits for the signal before stopping the process.

In the last two cases a fresh browser edits the same text shape. The third startup has to install that edit and send one reload. A fourth startup must scan the file, run a relay exchange and stay quiet. The activity counters show the worker ran. The page, index and browser exports establish what it delivered.

## Why the page and the index need separate checks

In a saved copy, the page matched the signed delivery, but the editor’s index still named an earlier file. We reproduced the mismatch by adding an orientation field and joining adjacent erase ranges. Repeating the delivery left the old digest in place.

Weft now uses the sealed local observation to reconstruct one possible earlier encoding in memory. Its length and SHA-256 digest must match the original index entry. The signed page must also account for the strokes, movements and erases. The installer rechecks both files under the existing locks, writes the digest and requests a reload. An unrelated entry or a newer pen save invalidates the proof. The reconstructed page never goes to disk.

## Which older drawings can still accept ink

A character such as 🌱 occupies two UTF-16 positions. Some early text runs allocated one. Moving the next character to make the numbers line up would also move the targets of later edits. Weft keeps that column byte for byte. It can still combine independent strokes on the page and replay a witnessed pen erase. If two writers replaced the column differently, both signed versions remain in History.

Update each reader before opening a merged page of this kind. An older reader can still recover individual versions from the signed saves. It can reject a checkpoint containing the new combined drawing.

## What if xochitl saves different bytes?

Open a page and save it without drawing. Even that can increment `PageInfo`. A whole-file hash tells us the file changed. What Weft does next depends on the comparison.

| Question | Decision |
| --- | --- |
| Did the editor make an edit? | [Capture](../device/revisions/src/journal/capture.rs) compares against the writer’s last physical copy. It keeps the exact observation. A different numbering of authors can produce an empty edit after resolving their UUIDs. Missing ink alone does not prove an erase. |
| Can the installer acknowledge this delivery? | [Delivery](../device/rmsyncd/src/encrypted/delivery.rs) checks the exact target and the recorded predecessor. Matching visible strokes cannot clear the receipt. Unexpected bytes require another observation. See the index check above. |
| Did two clients replay the same saves? | [Agreement](../device/revisions/src/log/agreement.rs) compares the same signed selection under the same rules. It checks the exact ink files and the reconstructed state, including evidence of moves and erasures that can be absent from a standalone page. Equal state with different bytes is accepted here. |
| What if the states differ? | The [browser](../device/revisions/stream.ts) protects the local copy and replays original saves without the checkpoint. The [tablet](../device/revisions/src/relay/agreement.rs) rechecks its journal. Persistent disagreement holds installation. The relay cannot decide which drawing is right. |

A [checkpoint that fails validation](../device/revisions/src/log/checkpoint.rs) can be skipped. Rebuilding the page needs the original saves, which may require a connection.

### What a checkpoint remembers about a move

The exported page can show only one placement. Weft writes a deletion for the other one. That tells the tablet what to draw but loses the coordinates of the hidden placement. If a later save assigns different coordinates to that same ID, replaying the original edits catches the disagreement. An older checkpoint could miss it.

New checkpoints keep the displaced pen or photo record alongside the drawing. On reload Weft checks its author, links, layer and the winning move, then compares incoming records as it would during replay. A real erase settles a dispute about coordinates. The deletion Weft generated for display cannot.

After a real erase, a checkpoint drops the coordinates but remembers whether the ID belonged to an original mark or a move. For a move it remembers the previous ID too. A tablet that first saw an empty spot has no such evidence. It can still accept an earlier drawing when it arrives. A later report that assigns a known ID to a different original is held for review, just as it would be during a full replay. Weft rebuilds older summaries that lack this evidence from the signed saves.

The signed checkpoint covers those extra bytes. The state hash used by prior saves still covers the projected page and its original move evidence. That hash alone can't tell whether two hidden coordinate sets match. [Replay the returned pages](history-batches.md#two-moves-of-the-same-stroke) to check the difference.

## When both readers agree and the tablet disagrees

An edit that changes only ink can leave the same wrong text in every browser. We check the saved records and the displayed letters separately. Run both commands from the repository root after building the revision bindings.

```sh
bun test device/revisions/scene.test.ts -t 'neighbouring text runs|either side of an archived'
bun scripts/compare-format-exports.ts
```

The first command checks ink, original text, author identity, neighbours and erasures through both save orders, checkpoint restart, the Mac merge and the tablet handoff. It also compares the original 272 formatting examples with the tablet exports before and after drawing.

The second command compares **all 312** original pages with archived Paper Pro output. It prints each discrepancy and exits unsuccessfully if any remain. The fixtures contain synthetic page bytes and the exported characters. The low two bits after a character represent bold and italic.

At the time of the investigation, 18 of the [40 additional pages](../fixtures/format-neighbours.json.gz) disagreed before anyone added ink. The references came from two exports of pages 121–160. Both exports showed the same letters and styles.

* On 14 pages a literal refers to a later clock. For example, the tablet exported C while Weft displayed BC. Dropping every such character can hide text. The original Weft writer could merge A with ABC and produce a B that points to C. Dropping B would leave AC.
* On four pages, a formatting boundary falls inside two adjacent runs. Page 131 shows bold BC on the tablet and only bold B in the browser. Joining the letters at open fixed the first view in an experiment. After a pen save the style changed again. A correction must survive the saved order and the guest projection too.

The normal replay test requires all 40 pages to keep their original records, displayed text and both pen strokes. It cannot establish visual parity. Keep the comparison against the exports when changing how the reader interprets these files.

## Run the checks

Start with the [SDK setup](../device/revisions/README.md#try-it-locally). Use disposable databases and browser profiles. For the browser tests, build the site with `bun run --cwd apps/web build` and install Chromium with `bunx playwright install chromium`. Put `dbus-daemon` and `dbus-monitor` on the path. Run from the repository root.

```sh
python3 -B scripts/history-batches.py "$HOME/.cache/weft/delivery" --release --seed 0 --count 360
bun test --timeout 180000 device/revisions/import-flow.test.ts device/revisions/scene.test.ts
bun test --timeout 180000 apps/cloud/test/packs.test.ts device/revisions/rotation-flow.test.ts
cargo build --manifest-path device/Cargo.toml --locked --release -p rmsyncd
bunx playwright test --config=playwright.delivery.config.ts --workers=1
bunx playwright test e2e/browser-watch.spec.ts e2e/editor-bindings.spec.ts --workers=1
```

[History batches](history-batches.md) explains the seed ranges, resume file, shrinking and optional comparison against a separate reader. The other tests use short default runs in CI. To repeat one flow, set `WEFT_FLOW_SEED`. Set `WEFT_FLOW_CASES` to run up to 512 consecutive cases. Label tests use `WEFT_BINDING_SEED` and `WEFT_BINDING_CASES`.

```sh
WEFT_FLOW_SEED=0 bun test -t 'typed page keeps' packages/rm-format/test/text-edit.test.ts device/revisions/scene.test.ts
WEFT_FLOW_SEED=8 bunx playwright test e2e/browser-watch.spec.ts --grep 'tab handoff seed' --workers=1
WEFT_BINDING_SEED=320 bunx playwright test e2e/editor-bindings.spec.ts --grep 'binding history seed' --workers=1
```

### Measure live delivery

Run each direction through Chromium, the relay, PostgreSQL and the release daemon with a disposable library and a private D-Bus. The first stroke uses loopback. Later strokes default to a 20 ms round trip per relay connection and 5 Mbit/s. Each active TCP connection gets its own bandwidth budget in each direction. A deliberate disconnection has a separate recovery timer.

```sh
bunx playwright test --config=playwright.delivery.config.ts --workers=1 --grep 'live latency|large paste'
bun test apps/cli/test/mcp.test.ts
WEFT_TEST_RTT_MS=150 WEFT_TEST_KBPS=5000 WEFT_TEST_STRICT_LATENCY=1 \
  bunx playwright test --config=playwright.delivery.config.ts --workers=1 --grep 'large paste'
```

- Browser to tablet starts at pointer release or the paste shortcut and ends at the native reload signal. Verify the installed strokes too. An actual tablet display can take longer to refresh.
- Tablet to browser starts at atomic replacement of the native page. It ends after the browser shows the expected shape count and has two animation frames to paint. Compare the exported strokes with the native page. This excludes time spent on the pen gesture and firmware save.
- The clipboard case pastes 748 editable paths, moves them four times and reports append and object upload bytes separately. Use `WEFT_TEST_STRICT_LATENCY=1` to require each large gesture to meet the 500 ms goal. Test that goal separately from fidelity on slower links. At 5 Mbit/s a 1 MB upload alone needs at least 1.6 s.
- MCP timings cover the complete tool call through its response, including its relay round trips. Check the receiving device separately.

### Drawing compatibility before release

This draft changes the shared v3 writer. Ship the [reader](https://github.com/bxff/weft/pull/632) first. Verify the browser, installed and offline clients, CLI and MCP tools, tablet companion, self-hosted builds and independent recovery readers before releasing the writer. A relay that accepts the signed envelope cannot prove that those clients understand the encrypted body. Keep the writer out of production until that prerequisite is met.

Use a disposable library and unmodified builds for this release check.

1. In `fd63c60d` (before drawing support), save a small edit and a chunked edit. Keep another edit pending offline. Preserve the browser profile and the signed archive.
2. Open the archive with `397bd000` (reader first) and the candidate. Compare the original receipts, native strokes and editable shapes. Use the candidate to paste and move the 748-stroke drawing. Check one encrypted object and the same object ID on each move. Reopen from an empty cache with `397bd000` and verify both versions, including undo.
3. Use a separate pre-reader copy to confirm it cannot decode the compact edit. Upgrade the offline profile in place before reconnecting. Verify the queued edit and the drawing both arrive once. Restore from the signed archive and its objects with a compatible recovery reader. A rollback must keep at least the drawing reader.
4. Check the packaged Mac app offline with its matching engine and SDK license. Local Try Weft drafts and native desktop files have their own format. Opening those files does not exercise the encrypted relay path.

### Reproduce a busy hosted directory

Use the web build and Chromium above, with PostgreSQL 18 and its backup tools available. The [hosted replay](../e2e/hosted-contention.ts) creates a private relay, a synthetic Free account and a fresh browser. It reopens a cached blank page after a second writer adds ink. Cases 0 and 9 race the opened-date commit. Case 9 also advances the directory nine times during policy checks. Browser CI runs one case per shard on shards 2 through 5.

```sh
bun --no-env-file e2e/hosted-contention.ts 0
bun --no-env-file e2e/hosted-contention.ts 9
bun --no-env-file e2e/hosted-contention.ts --visit-races
bun --no-env-file e2e/hosted-contention.ts --stalled-probe
bun --no-env-file test --timeout 180000 ./device/revisions/refresh.test.ts
bunx playwright test e2e/browser-watch.spec.ts e2e/library-reliability.spec.ts --workers=1
```

In `--visit-races`, a second writer changes the notebook twice while a hidden tab tries to confirm a visit. The relay rejects both stale proofs with 409. The local proxy then returns one 503. The fourth attempt must confirm the original visit time while the tab stays hidden.

In `--stalled-probe`, a second writer advances the directory seven times. The first foreground read stalls until its deadline. The next pass gives pending work a turn, but all three policy requests conflict. The fifth conflict must trigger a fresh read. The screen must show the new stroke beside a locally typed label while its signed save stays in the outbox. After policy succeeds, the relay should accept the save exactly once and the outbox should clear. A fresh SDK reader checks the live label and the original stroke’s pen, color and coordinates.

The browser suites also hold the foreground inventory across a deadline, then verify a separate browser can read a previously closed notebook’s offline edit while that hold remains. They cover a hidden tab through four rejected activity commits and a visible tab that misses a live event. A new page save should wake only the affected editor. Moving its parent folder to Trash should prompt a directory check even if the page is unchanged, without extra checks in the notifying or hidden tabs.

The replay adds 55 ms to each browser request for encrypted data, excluding event streams. Its final JSON shows elapsed milliseconds from reopening to the cached canvas, visible ink and the sync notice. The stalled case samples the screen where the stroke crosses the page, since the label can put the stroke above the ink canvas. It records response codes and counts requests through 850 ms of quiet. It checks requests as they arrive to catch any upload or visit started before policy succeeds, including a late reply. Check the accepted visit time and all concurrent folders, and make sure the busy run shows the new stroke before the last rejected policy check. To compare with the original failure, copy the script into a checkout of `5682543d` after building it and add `--baseline` to cases 0 and 9. That build also submits one stale visit.

### Running a local page reader

CI changes the load counter in a generated file to exercise the extra reload. To check an actual editor save, set `WEFT_TEST_PAGE_READER` to the absolute path of a trusted offline adapter. It receives one generated v6 page on standard input and writes one complete v6 page to standard output after one load and no merge. It gets an empty environment. The [wrapper](../e2e/page-resave.ts) limits output to 4 MiB and runtime to 15 seconds. A reader that echoes its input fails.

```sh
export WEFT_TEST_PAGE_READER=/absolute/path/to/reader
bunx playwright test --config=playwright.delivery.config.ts --workers=1 --grep resaved
WEFT_BINDING_SEED=512 WEFT_BINDING_CASES=32 bunx playwright test \
  e2e/editor-bindings.spec.ts --grep 'binding history seed' --workers=1
```

The first command checks the exact author table, scene information and load count observed on Paper Pro 3.29.1-1831. The second passes generated glyph erasures through the reader before the tablet fixture signs them. A changed reader version needs its own comparison. The repository contains no firmware.

### Reproduce a browser delivery failure

Run the browser suite against a disposable relay as above. These 16 schedules cover two visibility states, two inventory failures and four upload outcomes. A single seed selects one schedule. Each case uses two clean browser profiles. Run the private handoff generator [separately](history-batches.md#the-stopped-worker).

```sh
WEFT_FLOW_CASES=16 bunx playwright test e2e/covers.spec.ts --workers=1 -g 'cover handoff seed'
```

## When a check fails

Record the commit, build, seed and first step where the observations differ. Keep the original input private. Reduce it to the smallest public example that fails on the previous build. Run the example with the fix, then interrupt the retry and open the result again. A retry that clears a warning by dropping a stroke is a failure.

A matching byte digest proves two files are identical. It can't tell you whether both were built incorrectly. Compare with the intended drawing, the editor's bindings and, when available, an independent native reader. A process exit tests a restart with the filesystem still running. It doesn't simulate power loss, firmware changes, display refresh or pen latency.

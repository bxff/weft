# Test page edits and interrupted tablet installs

Each seed generates a page history and a native text column, reopens an interrupted installation, stops a real worker during a separate installation, changes files during a private sync handoff and restarts a paired library. The six cases use the same seed and different inputs. The tests use temporary notebooks, a loopback relay and a private D-Bus session. They never connect to your tablet. See [where a save can get stuck](sync-verification.md) for the browser, relay and tablet round trip.

Run from the repository root on Linux or macOS with Python 3.10+, Cargo and `dbus-daemon` on your path. Run `cargo fetch --locked --manifest-path device/Cargo.toml` once. The batch runner builds both test executables offline. Add `--release` for longer runs.

## Start and resume

Check seeds 340 through 342, then continue from 343 for up to a minute.

```sh
run="$HOME/.cache/weft/histories"
python3 scripts/history-batches.py "$run" --seed 340 --count 3
python3 scripts/history-batches.py "$run" --seconds 60
```

To run continuously, leave off both limits. Stop with Ctrl-C. Repeat the command to resume.

```sh
python3 scripts/history-batches.py "$run"
```

- Use a dedicated directory for each run. A new directory starts at a random unsigned 64-bit seed unless you specify `--seed`. After the largest seed the next batch starts at zero.
- `--batch-size` accepts 1 through 512 histories and defaults to 32. Smaller batches save progress more often. Each batch uses a temporary directory that the runner removes on success, failure, deadline or interrupt.
- `--count` limits histories in this invocation. `--seconds` limits elapsed time after the build. With both, the first limit wins. The timer can stop a batch partway through, so only previously confirmed batches count.
- Each successful batch prints a JSON line with its range, edit count, cumulative history, install, process exit, handoff and paired restart counts, export digest and whether a comparator ran. The digest identifies the exact exported JSONL bytes.

The runner locks the directory and atomically saves the pending range in `progress.json` before starting work. It advances `next` only after verifying the exported seeds in order, the edit and native record counts, the install, worker exit, handoff and paired restart results for the same range and any requested comparison. A missing `installs`, `exits`, `handoffs` or `pairedRestarts` counter starts at zero. Resuming an old run gives no credit for tests it didn't run. A failed check exits nonzero. An interrupted batch stays pending. Use the printed retry command to run just that batch again. Changing the batch size affects subsequent batches, and `--count` must cover the pending range.

For a single seed in a new directory, use `--seed 340 --count 1`. On a Rust disagreement the generator also removes edits while preserving valid selections and the same failure. To replay its reduced example directly, use the printed `WEFT_HISTORY_REPLAY` value with `cargo test --offline --locked --manifest-path device/Cargo.toml -p weft-revisions --no-default-features --lib ordinary_edit_histories -- --nocapture`. The batch runner ignores inherited replay settings.

## Native text and independent saves

The [column generator](../device/revisions/src/ink/native/tests/histories/columns.rs) writes native records before any Weft editor has seen the page. It varies UTF-16 offsets, line breaks, combining characters, styles, column layout, anchors, strokes, photos and erasures. The first 96 seeds cover all 48 combinations of six clock boundaries, two directions and four kinds of origin. This is coverage of those three dimensions, not every combination of every field.

Run the [incident](paired-sync-recovery.md) seed without a relay or tablet.

```sh
WEFT_HISTORY_SEED=2 cargo test --locked --manifest-path device/Cargo.toml \
  -p weft-revisions --lib native_record_histories -- --nocapture
```

On failure the reducer prints a `WEFT_RECORD_REPLAY` value. Use it instead of the seed to run the smaller case. The ordinary edit reducer uses a separate variable. A batch that stops halfway through must reproduce the same record digest before it advances.

The optional `--record-reader /path/to/adapter` is independent of `--compare`. Supply a trusted local program that accepts two paths, a JSONL input and a new output. Each request has a string `id` and one or two standard base64 v6 `pages`. Save a single page or merge and save two pages in the order given. Reply in order with the same `id` and a base64 `page`. The [checker](../scripts/record_oracle.py) expects one native save and, for two inputs, one merge. It rejects missing replies, changed inputs, lost independent strokes and mismatched native content.

There are ten requests per seed. The first five save the original, the checkpoint projection, both orders of the concurrent pens and Weft’s joined page. The next two resave the original and the merged page. Weft then imports the three observations and sends the results back for a final comparison. The adapter and firmware are not bundled. Only runs with that adapter advance `referenceHistories`. Ordinary generation advances `recordHistories`. CI also checks a small [archive of native results](../fixtures/format-columns.jsonl.gz) without contacting a tablet.

### A formatting mark with four possible boundaries

The original generator could change either neighbour of the closing mark. It always placed the opening mark in a valid gap and left one side of the closer empty. Running more seeds could never put a later letter on the left of the opening mark.

In [this captured synthetic page](../fixtures/format-origin-forward.rm), a single insertion writes `ABC` at positions 100–102. A bold opener at 300 points left to 410 and right to 101. The closer at 301 sits between 101 and 102. Position 410 is a real `D` appended after `C`. Following every arrow gives a loop. The tablet reads the opener before 410 exists and shows four plain letters. Checking only whether 410 is present in the finished file gives the wrong answer.

The reader keeps the original column. For the interior case it has to identify the other end of the same formatting range, resolve the remaining neighbours inside the literal and prove that the visible order accounts for every other character, deletion and command. A paragraph, ink anchor or later edit that relies on the disputed mark prevents this recovery. A sparse patch cannot supply the evidence of a complete column.

Run the second family from any decimal seed. Each case signs the original page, adds ink on two branches, exchanges the saves in both directions and resumes checkpoints. The comparison includes the raw text records.

```sh
WEFT_HISTORY_SEED=0 WEFT_HISTORY_CASES=256 cargo test --locked --manifest-path device/Cargo.toml \
  -p weft-revisions --lib format_boundary_histories
```

Each seed tests a range inside a word and a range covering the whole word. Each block of 64 seeds varies the side of the opener or closer, writer, style and destination. Destinations include missing positions, visible letters, erased letters and equal counters on different writers. The surrounding text, photographs, anchored ink and layout vary across blocks. The existing external reader keeps its original seed mapping.

### Why a pen stroke used to make a letter bold

In [this one-letter example](../fixtures/format-origin-chronological.rm), the tablet reads the letter before it sees the bold commands. The opening command names a position that does not exist yet, so the letter stays plain. When Weft added an unrelated pen stroke, it could save the opening command before the letter. That order tells the reader the page is a snapshot with the letter already in bold.

Weft keeps the order recorded by the writer when a new range depends on a future position. For existing histories it can restore the chronological order only when observing the result against the signed page reproduces the complete checkpoint, including past erasures and moves. A genuine stored snapshot retains its order. An old edit that only saved the two commands can lack the evidence to tell those cases apart.

The [browser tests](../device/revisions/scene.test.ts) compare 272 synthetic columns against characters and font styles recorded from Paper Pro exports. They also add independent strokes, exchange signed edits both ways and reopen the checkpoint. The [upgrade tests](../device/revisions/src/journal/recovery/installed.rs) cover an interrupted installation, a stale index, and a later save containing an unknown record.

To reproduce the ambiguous case, start with [just the letter](../fixtures/format-origin-letter.rm) and apply the [235-byte edit recorded by 0.3.21](../fixtures/format-origin-sparse-v21.postcard). The older writer produced identical edits for both orders. The [regression test](../device/revisions/src/ink/native/changes/reference.rs) checks the original checkpoint digest and leaves that file alone. New saves include the complete text column when they add this kind of command. A summary keeps the evidence for those pages so a restart can reach the same decision.

## Print one history

From the repository root, print the same tree as the fuzzing article.

```sh
WEFT_HISTORY_SEED=340 WEFT_HISTORY_TRACE=1 \
  cargo test --locked --manifest-path device/Cargo.toml -p weft-revisions \
    --no-default-features --lib ordinary_edit_histories -- --nocapture
```

The left argument to `Move` and the argument to `Erase` select an entry in that writer’s current list. `S19→B22` means writer B replaced a shared stroke with its own placement. A second move of the same selection retires B22. The trace prints the author and clock of the affected placements. It leaves the JSONL export unchanged.

## What gets checked

The [generator](../device/revisions/src/ink/native/tests/histories.rs) follows [json-joy’s model testing approach](https://jsonjoy.com/blog/fuzz-testing-rga-crdt/). A simple scene model tracks live pens, moves, erases and layer visibility. Checking after every local edit catches a misplaced pen even when the next edit erases it.

Following [Loro’s approach to testing synchronization](https://github.com/loro-dev/loro/blob/main/crates/fuzz/src/crdt_fuzzer.rs), the test also varies how the edits arrive. For each generated history, Weft checks a fixed set of schedules. These include joining checkpoints in either order, applying reversed edits, reopening files and [delivering encrypted saves](../device/revisions/src/ink/native/tests/histories/exchange.rs) before and after a restart. Duplicate delivery must preserve the result. The tests compare file and checkpoint commitments separately.

The [installation test](../device/rmsyncd/src/encrypted/worker/tests/installation.rs) takes pen strokes from a recorded page. The seed chooses where the last save stopped, how far the tablet’s index trails the page, how many strokes followed and whether someone renamed the notebook. It reopens the encrypted journal and checks the page, index, pending receipt and reload signal. An unrelated index must leave the delivery pending. Retrying after the correct index returns must preserve the new ink.

Seed 0 reproduces a page whose index still names an older, verified ancestor. Run `python3 scripts/history-batches.py /tmp/weft-replay --seed 0 --count 1` with a fresh directory. The installer prints the failing seed and schedule. The edit reducer only applies to the page test. Seeds 0–359 cover all nine restart stages at four history depths, with one to five later strokes and both rename choices. Later blocks repeat these 360 combinations with new page histories. For a full pass, use `--seed 0 --count 360 --release` with a fresh directory.

The [process test](../device/rmsyncd/src/encrypted/worker/tests/installation/crash.rs) starts a child, exits during installation and reopens the same files in a new worker. It covers 350 combinations. The child exits after writing ink, after metadata, before or after updating the index, or after sending the reload. Each stop has seven starting pages, one to five later strokes and two ways of timestamping a pen. The ordinary Rust suite also stops after staging and after committing the delivery.

The first 360 seeds cover both sets of restart schedules. Their pairing repeats every 12,600 seeds. The external reader receives the generated page. The installer runs separately against the recorded page.

Every sixteenth seed, including zero, also exercises [a stale editor index](../device/rmsyncd/src/encrypted/worker/tests/installation/crash/index.rs). Two erase ranges at the end of the recorded drawing can be written as one. Vary both lengths. Stop after installing the page, then supply the wrong digest or size. The worker must leave the index, pen file and pending receipt alone. Restore the old index, interrupt the worker again and watch the private bus. The next start must reload the page exactly once. A further restart must stay silent. The runner counts the original schedules, so these extra process exits do not change the seed numbers.

## The stopped worker

A download can leave an empty `.dirty` file for the editor. On a paired tablet, the private copy has no editor to acknowledge it. The [handoff test](../device/rmsyncd/src/encrypted/library/mirror.rs) leaves this marker in place and replaces a file in a neighboring partial download. Seed 0 changes the contents without changing the filename, just before the final check. If the scan reports success, the test opens the private journal and compares its latest bytes with the files on disk. If the scan defers, the test checks again after the next quiet scan. A lock always requires a deferral.

Seeds 0–95 vary the neighboring marker, four files (`.content`, `.pagedata`, `.content.remote` and `.lock`), three points during capture, direct write or rename, and retry in memory or after restart. Later seeds repeat these schedules with different contents. This test exercises Weft’s handoff in temporary directories. It never runs the stock service.

```sh
WEFT_HISTORY_SEED=0 WEFT_HISTORY_CASES=96 \
  cargo test --locked --manifest-path device/Cargo.toml -p rmsyncd \
    --bin rmsyncd stopped_handoff_seeded_changes -- --nocapture
```

## A restart with two writers

[One schedule](../device/rmsyncd/src/encrypted/library/mirror/rounds.rs) uses a tablet recording to replay a save with both the editor copy and the private sync copy present. A second notebook has downloaded one of its two pages. A folder arrives in the same scan.

1. The editor keeps a local backup next to the page. Check that it never becomes a required installation on the other side.
2. Save a change on the editor side and replace the page in the incomplete download. Withhold the first document’s receipt. The private copy must still contain its prior page and catalogue.
3. Reopen the journal, confirm the save and scan both copies again. The installed private bytes must equal the confirmed snapshot. Compare the stroke payloads directly with the recording, then check the normalized native hash. The two files can assign different numbers to the same author.
4. Run two more scans without editing. Check the file stamps, the saved IDs in both journals, the private index and the backup. Only the second notebook should still be waiting for a page. A clear first notebook must have a writer receipt.

Linux also exercises the stopped worker guard, invalidates its session and checks that a successful scan clears the pending flag. Other hosts call the same directory projection without that Linux guard. Neither run starts reMarkable’s cloud client. A separate browser test checks delivery over the network.

Seeds 0 through 1,279 cover notebooks with both marker states, two backup names, two directory orders, a ready or deferred writer, ten starting positions in the recording, one to four new strokes and a direct write or rename. Seeds 1,280 through 3,839 exercise [eight PDF layouts](../device/rmsyncd/src/encrypted/library/mirror/rounds/pdf.rs). The schedule repeats every 3,840 seeds with a fresh book title.

- Start with one printed page and add a blank native note, or upgrade a three-page PDF without adding a note. The three printed pages map to PDF indices 0, 2 and 1.
- Insert a note before, between or after the three printed pages. Repeat those positions as a second edit after installing a first note on both sides. Change the pen setting and keep the earlier note, its template and the cover.
- Write to the original page in the same save as the catalogue change or in a later save after the restart. Check every page ID, background and stroke against its own recording on both disks and verify both writer receipts. The source PDF must stay byte-identical.
- Deliver no sibling, leave an old `.content.remote` during the unconfirmed scan, deliver it after restart before installation, deliver it after installation, or deliver it on both sides of installation. Starting at seed 1280, advance by 16 to step through those five timings with the same remaining choices.

The ordinary daemon suite runs 16 notebook restarts and 40 PDF restarts. It checks that all eight layouts met all five timings, both file replacement methods and both pen schedules. It also checks coverage of the backup, marker, directory order, writer and stroke choices. Replay a failure with its printed seed. Seed 1344 receives the old page list both before and after installation.

Each successive block of 3,840 schedules also changes the neighbouring book. The six cases are no neighbour, a missing image, an unknown extension, a one-sided format command, a two-sided command pointing to a later letter, and mismatched styles. For example, seeds 15,360 and 19,200 use the same ordinary notebook. The first neighbour must appear byte for byte. The second must leave no partial installation. The ordinary notebook must complete in both cases.

For a delayed Mac list, use seed 1696, 1712 or 1728. The first tablet note is already installed. The original version 1 list arrives while a second note waits for confirmation, after restart before installation, or after installation, respectively. Seed 1792 delivers the intermediate version 2 list before the second install.

```sh
WEFT_HISTORY_SEED=1712 cargo test --offline --locked --manifest-path device/Cargo.toml \
  -p rmsyncd --bin rmsyncd paired_rounds_seeded -- --nocapture
```

To run all 2,560 PDF restarts on their own, use five bounded batches of 512.

```sh
for first in 1280 1792 2304 2816 3328; do
  WEFT_HISTORY_SEED="$first" WEFT_HISTORY_CASES=512 \
    cargo test --release --offline --locked --manifest-path device/Cargo.toml \
      -p rmsyncd --bin rmsyncd paired_rounds_seeded -- --nocapture || break
done
```

The separate [journal test](../device/revisions/tests/disk.rs) interrupts a staged delivery and changes the source PDF in one run. Only the unchanged PDF can accept the conversion.

### Two downloads during a PDF upgrade

In [this separate regression](../device/rmsyncd/src/encrypted/library/mirror/rounds/imports.rs), the tablet inserts a grid sheet and writes on one printed page. The private copy receives ink on another page and an older desktop page list. Two more PDFs arrive while the first is locked. Weft can record both downloads, but it must keep the stock worker stopped until it can capture the locked edit.

Releasing the lock and retrying must preserve both sets of ink. The test supplies local acknowledgements and lets the editor workers install the two downloads. After restart, each download must retain one save and the same files on both sides. Two quiet scans must offer no duplicate registrations. The test starts with files in the private store and does not exercise cloud transport or the physical tablet display.

```sh
cargo test --locked --manifest-path device/Cargo.toml -p rmsyncd \
  --bin rmsyncd paired_imports_during_pdf_upgrade
```

## Two moves of the same stroke

The random generator gives the writers different strokes. [This separate test](../device/revisions/src/ink/native/tests/histories/overlap.rs) gives them the **same** stroke.

```sh
cargo test --locked --manifest-path device/Cargo.toml -p weft-revisions \
  --no-default-features --lib overlapping_selections
```

Of the 24 pairs, eight pit a move against an erase. In the other 16, two people move the same line. Call the preferred placement W, its offline erasure P, and the competing placement L. When the editor sees W and L together, it drops L. If it receives P before the two moves meet, it can lose the link from W back to the original line. Two input orders on Paper Pro 3.29.1-1831 leave L visible.

The test sends a **fourth** file back to Weft, first as saved and then with an unrelated new pen stroke. A writer signs it against the original page or the cleared page. Each report takes all 24 delivery orders. Other runs resume from a checkpoint after the second, third or fourth report. Check the page against the list model, compare the state and inventory, check all five signed receipts including the base, and retry the fourth report. The new ink must survive. L must stay erased once all three original reports are present.

CI builds the returned page with a different author table. To use a local reader, set `WEFT_OVERLAP_EXPORT` to a new file for the first run. For each zero-based row with two moves, pass the complete pages to the reader in orders WPL and PWL. W is selected by `winner` (0 for `left`, 1 for `right`), P is `partial` and L is the other input. Save the two results as standard base64 including the v6 header. A JSON object maps the row number to `{"WPL":"…","PWL":"…"}`. Rerun with `WEFT_OVERLAP_RETURNS` set to that file and the export variable unset. Supply all 16 pairs. The test checks the resolved scene and signs the original returned bytes. Only the added pen variant appends a frame.

## Optional local comparison

Use a trusted offline executable and a separate run directory. Resume with the same executable path.

```sh
python3 scripts/history-batches.py "$HOME/.cache/weft/compared" \
  --seed 340 --count 3 --compare /absolute/path/to/comparator
```

The comparator receives one argument, the absolute path of the newly generated UTF-8 JSONL file. Each row contains a decimal string `seed`, two lists of operations in `history`, base64 pages in `left`, `right` and `joined`, and hexadecimal `fileHash` and `checkpointHash` values. The working and temporary directory lasts for one batch. `WEFT_HISTORY_TEST_BINARY` names the Rust exporter if the comparator needs to regenerate a case.

Check every row and leave the input unchanged. On disagreement, report the seed and differences on stderr and exit nonzero. On success, exit zero and write exactly one JSON object to stdout. For the three seeds above the acknowledgement has this form.

```json
{"status":"equal","first":"340","count":3,"sha256":"fcb0d310586ca9d26fd082af0001bebae8f939eb2e91b8dfd886f6cd9e7c0532"}
```

Compute SHA-256 over the original file including line endings. The runner verifies the receipt and checks the file again. A retry must reproduce the same export digest. The comparator defines what equality means, so record whether it checked drawing semantics, exact bytes or both.

CI runs the finite command-line tests with `python3 -B scripts/test-history-batches.py`. They run the Rust tests and a stand-in for the external comparison. A deliberately failed D-Bus start must leave the whole batch pending. Continuous runs and independent reader checks are opt-in.

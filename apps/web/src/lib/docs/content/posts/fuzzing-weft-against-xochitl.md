---
title: How we fuzzed Weft against xochitl
date: 2026-12-20
description: Two people move the same line offline. One erases it. We ran the three saved pages through reMarkable’s editor in every order and got two different drawings.
coverAlt: Six ways of receiving three pages. Two leave a line behind.
---

Say you move a line on a reMarkable, decide you don’t need it after all, and erase it. Meanwhile, someone working offline has moved the same line to a different spot. When the two of you sync, should the line still be there?

There’s a reasonable case for either answer. You erased the line. On the other hand, you’d never seen the other person’s change. We thought we could settle the question by asking reMarkable’s editor.

We gave it the same three files in all six possible orders. Four times the line was gone. Twice it survived.

## What should a move do?

[Weft](https://weft.page/) lets you edit a reMarkable notebook in a browser. As far as the person using the browser is concerned, dragging a line changes its coordinates. In the tablet’s file format a move deletes the original line and adds a new one with a reference to the original stroke.

Give the original line the ID `7`. Call the two new placements A and B, choosing A to be the one the editor keeps when it sees both moves. Here’s the relevant part of each saved page.

```text
first file         7 erased      A moved from 7
second file        7 erased      B moved from 7
```

Now erase A on the first tablet while it’s still offline. This gives us a third file.

```text
third file         7 erased      A erased
```

The file tells us that A was erased. It no longer tells us that A was a move of 7. That single missing piece of information accounts for the two different results.

![Which line is left after opening the three files in each possible order](../figures/fuzz-orders.svg)

Follow the first two rows. In the first, the editor sees both moves together. It recognizes that they’re competing placements of the same line and discards B. The third file erases A. Neither placement survives.

In the second row, the editor has already processed the erasure when B arrives. There’s a deletion for A, but nothing connecting it to 7. As far as the editor can tell, B is the only move of 7. Save the page and reopen it, and B is still there.

We’d set out to make the browser agree with the tablet. In this case, matching the tablet on every arrival order would let two browsers that received exactly the same files disagree indefinitely. Weft keeps the link from A to 7 once it’s seen it, including across checkpoints. Given all three files, Weft leaves that line erased in every order. If the only copy we ever receive is the one saved after the erasure, there’s no link to recover.

## Generating drawings we could check

The trouble with starting a test with two people editing the same line is that you have to specify what the result ought to be. We started with a much easier problem. Give two people a drawing with four lines, two on each layer. Let each person change one line per layer and draw as many new ones as they like.

This restriction buys us a particularly useful property. We can work out which lines should survive using [a list and a few operations on coordinates](https://github.com/bxff/weft/blob/main/device/revisions/src/ink/native/tests/histories/scene.rs). It’s the same reason a plain string is so useful for testing a collaborative editor, as in [json-joy’s RGA fuzzing article](https://jsonjoy.com/blog/fuzz-testing-rga-crdt/).

Take the second stroke on the lower layer. Its creator, S, gave it clock 19. We’ll call it `S19`. On B’s copy, it’s the first stroke the generator can move.

Here’s the output of [the Rust test](https://github.com/bxff/weft/blob/main/device/revisions/src/ink/native/tests/histories/scene.rs) for seed 340. The two branches start with the same four strokes.

```text
seed 340
├─ A
│  ├─ Draw(Lower, 41) → A22
│  ├─ Draw(Lower, 133) → A23
│  ├─ Draw(Upper, 20) → A24
│  └─ Hide(Upper)
└─ B
   ├─ Move(0, Upper) S19→B22
   ├─ Move(0, Upper) B22→B23
   └─ Erase(0) B23
```

Why move the same line twice? Each move shifts the stroke 12 units to the right. The first also transfers it to the upper layer. Both calls pick slot `0` in B’s list. That slot starts out pointing to `S19`, then points to `B22`, then `B23`. By the time B erases the stroke, the file has three deletions to account for.

A still has the original. A also drew three new strokes. The numbers 41, 133 and 20 tell the generator which color and coordinates to use for each one. All three should survive the merge.

Count the strokes on the merged page and you’ll find six. Look at the page and you’ll see only three. A hid the upper layer. If either of B’s moves had survived there, a screenshot would look exactly the same.

After each edit the test writes the file and compares the result with the list. It also renumbers authors on one copy. Author 2 in one file can be author 4 in another, so the comparison has to resolve both numbers to the underlying UUID.

Following [Loro’s fuzzer](https://github.com/loro-dev/loro/blob/main/crates/fuzz/src/crdt_fuzzer.rs), we varied when the copies sync as well as what people draw. The test merges complete pages, exchanges batches of edits in either order and [sends signed, encrypted saves through Weft](https://github.com/bxff/weft/blob/main/device/revisions/src/ink/native/tests/histories/exchange.rs). A third client starts from a checkpoint partway through. After redelivering saves, we compare the files, the state hashes and the versions the clients would advertise to one another.

The [first run](https://github.com/bxff/weft/blob/main/device/revisions/src/ink/native/tests/histories.rs) generated 4,096 histories with 47,700 edits. They all passed. That left us with a fairly uncomfortable question. What if we’d made the same mistake in both implementations?

## Running the tablet’s code

The editor on a reMarkable is called `xochitl`. Its source is unavailable, but the Paper Pro binary contains routines for reading a page into a scene and saving the result. Reading a second file into the same scene lets us exercise the editor’s merge code.

We ran those ARM64 routines from build `3.29.1-1831` in [Unicorn](https://www.unicorn-engine.org/), with in-memory streams and stand-ins for the Qt and standard library calls they make. The fuzzer generates ordinary edits and exports valid v6 pages. That lets us spend the test on disagreements about drawings a person could actually make.

For the first 512 runs we kept each person’s file and Weft’s merged page. Each of the following started with an empty scene.

```text
1. open left, then right, save
2. open right, then left, save
3. open Weft’s result, save
4. open the file from step 1, save
```

We also used the tablet’s code to determine the stacking order within each layer. The order in which records appear on disk doesn’t tell you which line is on top. In 506 of the 512 runs both people inserted something into the same gap.

All 2,048 saved drawings agreed. A separate test of pen and photo placement gave us another 864 matching saves.

Then we let both people move the same line.

We ran [672 comparisons involving overlapping edits](https://github.com/bxff/weft/blob/main/docs/history-batches.md#two-moves-of-the-same-stroke). In 32 of them, `xochitl` saved a line that Weft had erased. These were all instances of the example at the beginning of this post. We varied the layers and clocks on 16 pairs of moves. Each time, the same two orders left B visible on the tablet. Weft produced the same drawing in all six orders.

## A fourth file

Suppose you’re looking at one of those 32 pages on your tablet. B is still there. You draw a circle somewhere else on the page, close the notebook and go home. The next time you open the notebook in Weft, what should you see?

Weft has already seen both moves and the erasure. It can tell that B is an old copy of the line. Discarding the page would also discard the circle.

We [fed the editor’s output back into Weft](https://github.com/bxff/weft/blob/main/device/revisions/src/ink/native/tests/histories/overlap.rs) for each of the 32 cases. The two orders in each pair had produced identical files, so we had 16 distinct pages. We tried each result as it came back and again with an extra stroke. We signed each version twice, once as an edit to the original page and once as an edit to the cleared page. That gave us four reports per case.

For each report we tried all 24 orders in which four files can arrive. We ran another 18 cases with the tablet’s report arriving last, restarting from a checkpoint after file two, three or four for each of the six orders of the earlier files.

Across [all 5,376 comparisons](https://github.com/bxff/weft/blob/main/device/revisions/src/ink/native/tests/histories/exchange.rs), Weft kept B erased and preserved every new stroke. Sending the same report again changed nothing. The fix is in how Weft handles the files the tablet returns. You can still get those two different drawings by opening the files in `xochitl`.

A checkpoint lets you skip replaying old saves. How can you tell if something important is missing from one? We found a case where comparing the two drawings would never have caught it.

Go back to the moment before anyone erases A. Both copies show A. B is hidden. Now send [another file with the same ID for B](https://github.com/bxff/weft/blob/main/device/revisions/src/ink/native/tests/histories/overlap.rs), but move it 18 units instead of 12. Replaying the history caught the disagreement. Loading the old checkpoint didn’t. It contained only the deletion Weft had sent to the tablet for B.

[We now keep B’s coordinates in the checkpoint](https://github.com/bxff/weft/blob/main/docs/sync-verification.md#what-a-checkpoint-remembers-about-a-move) while it’s hidden by the competing move. Once someone explicitly erases B, the checkpoint can drop the coordinates and keep the link to the original stroke.

## When every file is different

A previous Weft bug left a text box intact in the browser while some of its letters were missing on the tablet. A tldraw text box is a single editable object. On the tablet the same label can occupy hundreds of strokes. Checking that the object survived says very little about what happened to those strokes.

Here’s the label generated by [the browser test](https://github.com/bxff/weft/blob/main/e2e/editor-bindings.spec.ts) for seed 1.

![Erasing the last two letters, picking out the T and repairing the label](../figures/fuzz-label.svg)

Erasing the last two letters, DX, leaves a shorter text box, `ETBMC`. Erase the T and there’s a gap. Changing the string to `EBMC` would shift three letters the user never touched. Weft leaves the ink in place and offers **Re-attach**. Choosing **Apply replacement** should restore the T and leave DX erased.

We exported 112 pages from 32 sessions. Opening and resaving each page twice produced 224 saves. Merging 144 pairs in both directions gave us another 288. We compared each saved page with its corresponding browser export. In all 512 comparisons, the two hashes differed.

The first clue was in a record called `PageInfo`.

| | Loads | Merges |
| --- | ---: | ---: |
| Page from the browser | 1 | 0 |
| Open it and save | 2 | 0 |
| Open the result and save | 3 | 0 |
| Open two versions together | 2 | 1 |

Opening a page increments a counter in the page itself. Even an editor that preserved every stroke exactly would fail this test.

The editor also supplied a default `SceneInfo` record and combined adjacent erasures in 448 saves. We expanded the erased IDs and compared strokes in order, including the neighbors on either side of each deletion. The drawings agreed. We repeated the experiment with 32 different labels and got the same result. Every file changed. All 512 drawings matched.

So far we’d been taking files out of the browser and giving them to the tablet’s editor. We wanted to know if you could still edit the label once the file came back.

For [another 32 sessions](https://github.com/bxff/weft/blob/main/docs/sync-verification.md#running-a-local-page-reader), we put the reader in the middle of the test. A tablet fixture erases part of a label, [passes the page through the reader](https://github.com/bxff/weft/blob/main/e2e/tablet-fixture.ts) and signs the returned bytes as an edit. The browser receives that edit through the relay.

The interesting check comes after you repair the label. The letters should occupy their original positions, but every stroke of the replacement needs a fresh ID. Otherwise you can get two copies of a letter in exactly the same place. A screenshot won’t catch it. We compare the points, check that none of the old IDs survived, close the notebook and do it again.

## The page that passed the test

One label still didn’t show up on a tablet. All 237 strokes were in the merged drawing. The file on the tablet had none of them.

Before Weft marks an installation complete, it checks the tablet’s file index. A mismatch can mean the tablet has a newer drawing. Asking the editor to reload at that point could lose someone’s work. In this case the index was several saves behind. Both copies of the notebook had passed through that exact drawing, and we had the signed saves to prove it.

Our test stopped at the merged drawing. It would have passed every time.

We added a [second test](https://github.com/bxff/weft/blob/main/docs/history-batches.md) that reopens a half-finished installation. With seed 0 the worker finds two more pen strokes and an old index. The old worker stops there. The fix checks the earlier drawing against both histories, keeps the new strokes and finishes the install. Substitute an unrelated drawing and the worker still has to stop.

We read the file back from the tablet. It had all 237 strokes, plus nine pen strokes written since the failed install.

Back in the local test, we edited a label again in the second browser. The relay accepted the edit. We restarted the tablet companion and checked the file on disk. It still had the old text.

This time the file index was right. In fact, the companion hadn’t even opened the notebook.

When a tablet first downloads a notebook, it records a fingerprint of the set of saves it received. While the companion was running, it remembered which saves that fingerprint covered. Our test stopped as soon as the pen stroke made it back to both browsers. By then, the tablet had already replaced the list on disk with a more recent one. It still had the original fingerprint. On restart, the companion refused to open the notebook.

Keeping that list fixed the bug. The [test now starts the companion four times](https://github.com/bxff/weft/blob/main/e2e/tablet-delivery.e2e.ts). On the last run, the page should stay exactly as it is. Of course, a companion that refuses to start would pass that test too. So we also check that it scanned the notebook and ran an exchange with the relay.

## What the next edit can hide

We tried [saving a page six times, then 40 times in quick succession](https://github.com/bxff/weft/blob/main/device/rmsyncd/tests/pen_workload.rs). In one run the last page matched byte for byte, but the sync service had reported a failure.

The next write could wake the service up again. What if the failure happened on the very last stroke?

We [reduced that case to two writes](/blog/how-weft-talks-to-xochitl#the-last-pen-stroke). Weft scans the notebook and sees that only the metadata has changed. Then the editor replaces a page Weft was about to skip. Then we withhold both the next notification and the periodic scan. The old worker set a two-minute retry timer. The new test gives it two seconds to wake up on its own.

We found much the same problem [between two browsers](https://github.com/bxff/weft/blob/main/e2e/browser-watch.spec.ts). One browser adds a label. The other gets the notification, but its request for the library directory times out. The connection carrying the notifications is still healthy. The server has no reason to announce that label again.

The second browser could spend another 30 seconds showing the old page as synced. We now retry the missed check after a second. The test leaves both browsers alone and waits for the label to appear.

It matters when we display **Synced**, too. In one test we reopen a cached blank notebook after someone else has added the words “While away.” We hold the network response. The blank page is already editable and the browser says **Checking for updates…**. In another we hold the pointer down while the reply comes in. The browser has the file, but it can’t replace the drawing under the pen. We check that the label appears on release, before the browser reports success.

## Reproducing a run

To replay the seven edits from seed 340, run this in a [Weft checkout](https://github.com/bxff/weft).

```sh
cd device
WEFT_HISTORY_SEED=340 WEFT_HISTORY_TRACE=1 \
  cargo test --locked --no-default-features -p weft-revisions \
    --lib ordinary_edit_histories -- --nocapture
```

On failure the test removes one edit at a time, retaining a shorter history only if it’s valid and fails the same way. Pass the resulting JSON as `WEFT_HISTORY_REPLAY` in place of the seed.

We also tried deliberately giving the separate tablet reader test one person’s page in place of the merged result. Its reducer cut the failing case from three edits to one.

A pull request samples a few histories. To run for two hours, [install the test dependencies](https://github.com/bxff/weft/blob/main/docs/history-batches.md) and start in the repository root.

```sh
python3 scripts/history-batches.py \
  "$HOME/.cache/weft/histories" \
  --release --seconds 7200
```

Running the command again resumes at the first unconfirmed batch. Omit `--seconds 7200` to keep going until interrupted. To replay just the example above, use a fresh directory and replace `--seconds 7200` with `--seed 340 --count 1`.

The [runner](https://github.com/bxff/weft/blob/main/docs/history-batches.md) now uses each seed five times. Here’s what 340 selects.

| Test | What happens |
| --- | --- |
| Drawing | A hides the top layer. B moves a line twice and erases it. |
| Interrupted installation | Weft has committed the install. Another stroke lands before it cleans up the receipt. |
| Worker exit | The process stops after replacing the ink, before the rename. Five more strokes arrive before restart. |
| Private copy | A second version of the page list arrives just as the worker is about to resume. The test restarts Weft and reads the saved copy. |
| Paired restart | The editor adds three strokes. The private copy waits for confirmation while a second notebook downloads. |

The installation and exit tests use handwriting from a recording. That lets us check exactly which strokes survived. A listener on a private D-Bus session checks which files the worker asked the editor to reload. It can catch a second reload even when the handwriting hasn’t changed.

On December 26 we picked up where a run of 720 histories had left off and ran 48 more. Together, seeds 672000 through 672767 generated 8,854 edits in 768 histories. The archived reader saved 3,072 pages. The same seeds also drove 768 interrupted installs and 768 worker exits. Only the drawing test sent pages to the reader. Those runs predate the last two tests.

That test came from a notebook that wouldn’t finish syncing. In [the second directory](/blog/how-weft-talks-to-xochitl#keeping-remarkable-cloud), the download had left a zero-byte file for an editor that was never going to start. The old tests always gave the installer a page. Here it was waiting before it ever got one.

We left the empty file there and changed the page list of a neighboring notebook while Weft checked the folder. On seed 0, the scanner said it was done. The file on disk had one page. The copy in the journal had none. Counting files would have given us the right answer both times. Now the [handoff test](https://github.com/bxff/weft/blob/main/docs/history-batches.md#the-stopped-worker) reads the two copies and compares their contents.

### Two files for one page

On another tablet scan the page had arrived, but the notebook was still in the queue.

We’d been looking at `.rm` files. An older build had also saved a backup next to a page and included it in the encrypted history. The other copy of the notebook had the handwriting. It didn’t have the backup. The installer was waiting for both.

Ignoring every file with a `.clean` suffix would be a fairly good way to lose somebody’s work. Instead, Weft checks that the bytes really are an earlier backup of this page. Each copy can then keep its own backup.

That fixed the first scan. On restart, Weft could forget which backup it had seen on disk and publish the old one again. The drawing looked exactly the same. We only caught the extra save by counting the entries in the journal.

The [restart test](https://github.com/bxff/weft/blob/main/device/rmsyncd/src/encrypted/library/mirror/rounds.rs) does two more scans after the handwriting appears. It checks that neither scan changed a file or added a save. There’s a second notebook in the same directory, still waiting for one of its pages. Expecting the whole queue to be empty would give the wrong answer.

### A second page was enough

We tried the same test on a one-page PDF imported on a Mac. A stroke went from the Mac to the tablet, another came back, and the next one reached the tablet too. Then we added a blank note page. Sync stopped.

The PDF itself was still 440 bytes. Its page list had changed twice over. The Mac had written a list of page IDs and a separate list of printed page numbers. The tablet replaced both with a record per page. The first record pointed at printed page zero. The second had no printed page at all.

Weft had already saved both ink files. When it tried to hand them to reMarkable sync, it checked the page list with a rule written for notebooks. Every retry failed the same check.

All 1,280 of our earlier restart cases had kept the page list fixed. Doubling the length of the run would have repeated them. [Seed 1286](https://github.com/bxff/weft/blob/main/docs/history-batches.md#a-restart-with-two-writers) now changes the list and delivers the old one again. The test checks the paper under each stroke as well as the strokes themselves.

### The thumbnail that only one browser could see

Four thumbnails appeared in a new library. Were they on the relay yet? The first browser couldn’t tell us. It had just drawn them.

We started a second browser with an empty cache and counted the requests it made. It could fetch the four encrypted previews. Reading even one notebook to recreate a missing image would fail the test. We compared the decoded pixels for each notebook in both browsers.

Then we dropped the first response that listed the sizes of the notebooks. Sixteen seconds later the relay still had zero previews. Scrolling a card out of view and back could start a new request. We wanted to know what would happen if we left the library alone.

The interesting failure happens a little later. Say the relay stores the thumbnail, but the connection drops before it can reply. Retrying the upload sends a perfectly good image twice. Now the browser asks which previews are missing again. That check costs a short list of IDs and tags.

[Sixteen schedules](https://github.com/bxff/weft/blob/main/docs/sync-verification.md#reproduce-a-browser-delivery-failure) move the cards out of view, interrupt the lookup or the upload and drop the reply on either side of the write. The drawing test could have run all night without reaching any of those requests.

The history runner and both browsers run without reMarkable’s software. The [independent comparison](https://github.com/bxff/weft/blob/main/docs/history-batches.md#optional-local-comparison) requires a local adapter and the firmware. The browser tests run separately. To check what a person actually sees when the editor reloads a page, we still have to look at the screen.

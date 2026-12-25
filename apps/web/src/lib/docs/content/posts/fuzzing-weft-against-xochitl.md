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

[4,096 runs](https://github.com/bxff/weft/blob/main/device/revisions/src/ink/native/tests/histories.rs) covered 47,700 edits. They all passed. Of course, the same misunderstanding of the file format could have found its way into both the model and Weft.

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

All 2,048 saved drawings agreed. Then we let both people move the same line.

Of 672 comparisons involving overlapping edits, 32 disagreed. All 32 came from the example at the beginning of this post. Across 16 pairs of moves with different layers and clocks, the same two orders left B visible each time. The cases involving a move against a deletion and an old copy arriving after a completed merge agreed.

What happens the next time you write on one of those 32 pages? We added one pen stroke to each, then sent the page back through Weft. We tried returning it before and after the other saves, and stopped the app halfway through. With all the saves present, the new stroke survived and B stayed erased.

Restarting exposed a different bug. Suppose two files give B the same ID but put it in different places. Replaying the saves caught that disagreement. Reopening a saved summary didn’t. Weft had kept the deletion it sent to the tablet and thrown away the very coordinates it needed for the comparison.

[The checkpoint now keeps that placement](https://github.com/bxff/weft/blob/main/docs/sync-verification.md#what-a-checkpoint-remembers-about-a-move) until someone actually erases it. After that, it only needs to remember which mark moved.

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

The editor also supplied a default `SceneInfo` record and combined adjacent erasures in 448 saves. We checked those differences separately, expanded the erased IDs and compared the strokes in order, including their neighbors on either side of a deletion. Across 2,822 stroke instances and 61,906 pen samples, the drawings agreed.

We still want an exact byte comparison when checking a file Weft has just delivered to a tablet. Once another editor has saved it, comparing the drawing tells us a great deal more.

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

Running the command again resumes at the first unconfirmed batch. Omit `--seconds 7200` to keep going until interrupted. A seed selects both a pair of drawings and a separate installation fault. The two tests use different pages. [The runner](https://github.com/bxff/weft/blob/main/docs/history-batches.md) needs an explicit comparator to check a second reader.

The repository includes the Rust and browser tests. The comparison with `xochitl` used a separate local harness and that specific firmware build. It checks the pages the editor saves. Whether the letters appeared in the right place on the physical display is a separate test.

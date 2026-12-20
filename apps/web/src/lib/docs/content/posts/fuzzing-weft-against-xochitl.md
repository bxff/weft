---
title: How we fuzzed Weft against xochitl
date: 2026-12-20
description: I gave reMarkable’s editor the same three files six times. In two of the runs I got an extra line back.
coverAlt: Six ways of receiving three pages. Two leave a line behind.
---

I can get a line to show up on a reMarkable page by changing the order in which I open three files.

In the first file I’ve moved the line. In the second, someone else has moved the same line somewhere else. In the third I’ve erased mine. I’d have been fine with either of two answers here. Maybe I’ve erased the line for both of us. Maybe I don’t get to erase the other person’s change because I hadn’t seen it yet. What I didn’t expect was to get **both** answers out of the same build of reMarkable’s software.

I came across this while trying to answer a slightly different question. [Weft](https://weft.page/) lets you edit a reMarkable notebook from your browser, so I have my own implementation of quite a bit of the code that runs on the tablet. If the two of us open the same notebook, make a few edits offline and sync, how do I know we’ll agree on what’s on the page?

## Generating a couple of bad drawings

I quite like the example in [json-joy’s post on fuzzing a text CRDT](https://jsonjoy.com/blog/fuzz-testing-rga-crdt/). You can do a surprising amount of testing with a string and a second, very boring implementation of editing a string. After an insert you know exactly what you expect to read back. If you wait until the end to check, the very next edit might delete the evidence.

For a drawing I used a list of lines. There are four to begin with, two on each layer. I give two people a copy of that drawing and let them work offline. Initially I cheat a little. Each person gets to mess with one of the two lines on each layer. They can draw new ones wherever they like.

Here's an actual run, seed 340, with the JSON pretty-printed.

```json
[
  [
    {"Draw": ["Lower", 41]},
    {"Draw": ["Lower", 133]},
    {"Draw": ["Upper", 20]},
    {"Hide": "Upper"}
  ],
  [
    {"Move": [0, "Upper"]},
    {"Move": [0, "Upper"]},
    {"Erase": 0}
  ]
]
```

The numbers after `Draw` pick the pen samples. The zeroes in the second list all refer to the same line. Move it from the lower layer to the upper one, move it again, then erase it. If I look at the drawing after that last edit, do I really care that the line was moved twice?

It turns out I do. On disk, between the initial drawing and the two moves, there are three IDs for that one line. If I merge in the first person’s page, it still has the line in its original position. I don’t want it back. Also, the upper layer is hidden. I could get this wrong and still produce a pixel-perfect screenshot.

[The small implementation](https://github.com/bxff/weft/blob/main/device/revisions/src/ink/native/tests/histories/scene.rs) appends a line to a list, changes a few coordinates when you move it, and clears its ink when you erase it. After each edit I write out the page and check what Weft makes of it. On one copy I even shuffle the author numbers. Author 2 in one file might be author 4 in the other. You need to look up the UUID in each file before you decide you have two different lines.

The other thing I wanted to vary was *how* the files get to each other. I borrowed this from [Loro’s fuzzer](https://github.com/loro-dev/loro/blob/main/crates/fuzz/src/crdt_fuzzer.rs), where syncing two replicas is itself something you can do in a test. A tablet can hand Weft an entire page. Two Weft clients can be exchanging just the changes. And a brand new browser can start from a checkpoint that already includes some of them.

So I merge the two completed files, apply the edits in batches in either order, then [go through the signed, encrypted sync path](https://github.com/bxff/weft/blob/main/device/revisions/src/ink/native/tests/histories/exchange.rs). I stop after the first writer, start another copy from a checkpoint and finish the sync on both. I send them saves they already have. I compare the bytes Weft wrote, the state hash and the version each copy would advertise on the next sync.

4,096 runs of [that test](https://github.com/bxff/weft/blob/main/device/revisions/src/ink/native/tests/histories.rs) came to 47,700 edits. They passed. At this point both implementations being compared were ones I’d written.

## Getting a second opinion

`xochitl` is the app that’s running when you’re writing on a reMarkable. I don’t have the source for it. I do have the binary, and buried in there is a very useful bit of code which reads a `.rm` file into a scene. You can call it a second time on the same scene with another file. You can then ask it to write the page out.

I ran those ARM64 routines from the Paper Pro build `3.29.1-1831` in [Unicorn](https://www.unicorn-engine.org/), using a stream in memory and stand-ins for the parts of Qt and the standard library they call. I never had to start the UI. The inputs were regular v6 pages exported by the Rust test. In particular, the random part here is what the two people do to the drawing. I’m interested in finding two perfectly ordinary edits that the two implementations put together differently.

For the first 512 runs I kept the left page, the right page and the page Weft came up with. Starting with an empty scene each time, I asked `xochitl` to do the following.

```text
1. open left, then right, save
2. open right, then left, save
3. open Weft’s result, save
4. open the file from step 1, save
```

That’s six reads and four saves per drawing. I used the tablet code to work out the order of the strokes in each layer too. Reading the records from the start of the file to the end doesn’t give you that order. In 506 of the 512 runs the two writers had put something into the same gap in a layer.

All 2,048 drawings agreed. I still had that restriction on who could touch which line.

## Letting both people move the line

Take one line and give it an ID, say `7`. Save two copies of the page after moving it independently on each. I’ll call the new positions `A` and `B`, picking the names so that `A` wins when I open the two files together. The interesting part of those files looks roughly like this.

```text
first file         7 erased      A moved from 7
second file        7 erased      B moved from 7
```

Now go back to the first copy *before it’s seen the second one*, erase A and save again. I’ll call that whole file `−A`.

```text
third file         7 erased      A erased
```

This is the bit I missed. There is still a record for A. You can look it up by ID. What’s missing from that record is the bit that said “moved from 7”.

![Which line is left after opening the three files in each possible order](../figures/fuzz-orders.svg)

In the first row the reader has seen A and B together. They both point back to 7, so it can discard B. Erasing A leaves an empty space.

Now look at the second row. By the time B turns up, the reader knows that A was erased. How’s it supposed to know that A and B have anything to do with each other? B stays on the page. I saved the result, opened it again and the line was still there.

I tried 16 pairs of moves, varying the layer and the clocks on the two placements. Same two orders every time. That’s where all 32 differences in the 672 comparisons involving overlapping edits came from. Moving a line against a deletion and sending an old copy after a completed merge both agreed.

Weft keeps the association between A and 7 when it has seen it, including when it saves a checkpoint. With all three files, Weft ends up with the line erased in every order. This is one place where matching every result from the tablet would mean two browsers could disagree forever. There’s a limit to what we can do here too. If all we ever get from a tablet is the third file, that association is already gone.

## The test that failed every single time

I also wanted to try this with something people actually put in their notebooks. One of the first bugs I had with text in Weft was that you’d see the text box in the browser and be missing the letters on the tablet.

A text box in tldraw is a single object. On the reMarkable it can be hundreds of pen strokes. Weft keeps a separate map between the two so you can edit the text again. It’s fairly easy to write a test where the text box survives a round trip and every one of those strokes is missing.

This is the string [the browser test](https://github.com/bxff/weft/blob/main/e2e/editor-bindings.spec.ts) picked for seed 1.

![Erasing the last two letters, picking out the T and repairing the label](../figures/fuzz-label.svg)

If I rub out DX, `ETBMC` is still a perfectly good text box. If I rub out the T as well and set the text to `EBMC`, I’ve just moved the B and everything to its right. I didn’t do that on the tablet. So Weft leaves the surviving ink where it is and offers **Re-attach**. If I choose **Apply replacement** I expect to get the T back. I’d be quite annoyed if I also got DX back.

I exported 112 pages from 32 of these sessions. Opening each page and reopening the result gave me 224 saves. I also had 144 pairs of pages from different points in the same session. Reading those in both orders gave me another 288 saves.

**All 512 native hashes differed.** Here’s part of the first difference, in a block called `PageInfo`.

| | Loads | Merges |
| --- | ---: | ---: |
| Page from the browser | 1 | 0 |
| Open it and save | 2 | 0 |
| Open the result and save | 3 | 0 |
| Open two versions together | 2 | 1 |

I’d asked the editor to open a file and then checked whether the number of times it had been opened had changed.

The reader also wrote a default `SceneInfo` record and in 448 saves it packed adjacent erasures together. I checked those differences separately, expanded the runs of erased IDs and compared the lines in order, including the links on either side of a deletion. The browser exports contained 2,822 stroke instances and 61,906 pen samples. The drawings agreed.

I still want the file hash. If Weft writes a file to the tablet and reads it straight back, I want every byte I sent. Once I’ve let another program save the page, I want to know which of those bytes I’m complaining about.

## Trying it

This runs the seven edits from the first example in a [Weft checkout](https://github.com/bxff/weft).

```sh
cd device
WEFT_HISTORY_SEED=340 cargo test --locked --no-default-features -p weft-revisions \
  --lib ordinary_edit_histories -- --nocapture
```

If it fails, the test removes edits one at a time, checking that the shorter input still makes sense and still fails the same way. It prints the JSON you can pass back as `WEFT_HISTORY_REPLAY` in place of the seed. I tested the separate reader comparison by deliberately giving it just the left page where it expected the merge. It got a three-edit example down to one.

The Rust tests and the browser tests are in the repo. The comparison with `xochitl` needs the separate local harness and that particular firmware binary. The numbers above are for the files it saved. I’d still want to look at that T on an actual screen.

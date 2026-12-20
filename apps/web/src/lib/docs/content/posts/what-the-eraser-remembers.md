---
title: What the eraser remembers
date: 2026-12-20
description: Two devices move the same photo offline. One erases it. What should a third device show when the edits arrive out of order?
---

Put a photo in a reMarkable notebook and open the page in Weft. Take both devices offline. On the tablet, drag the photo to the left margin. In the browser, drag it to the right.

A third device now has two perfectly good answers to the question “Where does the photo go?” Pick one and the page looks fine. The interesting case comes a minute later, when you erase the photo. If the other placement is still there, the picture jumps across the page.

There’s a [test for this](https://github.com/bxff/weft/blob/main/device/revisions/src/ink/native/tests/checkpoints.rs) in Weft. It also adds a second copy of the photo. That copy has to survive.

## A picture has two identities

One file holds the image bytes. A record on the page says where to draw them. Duplicate the picture and you can have two of these records, called placements, pointing at the same file. Matching by filename would make it easy to erase both.

A drag creates a new placement too. The difference is a small field that points back to the first placement. You can drag the photo five times and still follow that link to the original. A duplicate starts a separate chain.

![A wins the move. B stays hidden after A is erased.](../figures/placement.svg)

Call the two moves A and B. In the test they both have a native clock of 19. That number is part of the item’s ID. It tells you nothing about the time of day or which device got back online first.

For linked moves, the higher clock wins. On a tie, Weft compares the authors’ UUIDs byte by byte in the order the tablet stores them. The smaller one wins. In the test A’s bytes start with 03 and B’s with 04. Both devices pick A.

That rule has a cost. Someone who moved the picture to B an hour later in real time can still lose the move. An offline clock can’t tell us which position they would have picked after seeing A.

## What survives an erase

Open the native page after the erase and the value of the deleted item is empty. The link back to the first placement was inside that value.

The tablet companion compares the file with the version the editor saw. When it can match the erase to a move, it records the original placement ID and the winning move ID together. Now another device can receive the erase before the move. It still has enough information to keep B hidden.

Sometimes the first page Weft sees already contains the erase. Without the old value, there’s no way to tell which photo moved. In [a second test](https://github.com/bxff/weft/blob/main/device/revisions/src/ink/native/tests/checkpoints.rs), B stays visible until A arrives and supplies the missing link. Guessing from the image bytes would put the duplicate at risk.

The browser has a similar problem with drawings. A small patterned rectangle in tldraw can become nine pen strokes on the tablet. Weft keeps the shape and its links to those strokes in a separate file called the overlay.

![One browser shape maps to an outline and eight diagonal strokes on the tablet.](../figures/overlay.svg)

That’s why you can resize a rectangle after syncing. It’s also why a native page on its own can show every line and still be missing something you need to edit it.

## Where the merge runs

The browser runs the same Rust merge code as the tablet, compiled to WebAssembly. Each device keeps a local journal, signs its saves and encrypts them before upload. The server, which we call the relay, can see how much data moved and when. The link between A and the original photo is inside the encrypted save.

The relay has a smaller question to answer. Which saves does this device need? Each writer numbers its saves within a notebook. PostgreSQL stores the ranges it has received. If the browser has saves 1 through 4 and 6, it asks for 5. The relay can [read that one save out of a pack](/docs/sync#how-the-relay-packs-saves) without opening the photo.

Keeping the merge on the devices means a fresh browser has work to do. It needs to reconstruct the page and enough of its history to interpret the next edit. An unlocked device periodically writes an encrypted checkpoint so the next reader can start partway through. The checkpoint carries information about erased moves, even on a page that looks blank.

## Try the four edits in every order

Run the test from a [Weft checkout](https://github.com/bxff/weft) with Rust installed.

```sh
cargo test --manifest-path device/Cargo.toml --locked \
  -p weft-revisions --lib \
  linked_photo_moves_win_even_after_erase_and_checkpoint
```

It applies A, B, the erase and the duplicate in all 24 orders. It also splits the edits between two checkpoints, repeats an edit on each side and merges the checkpoints. Each result has to match the same reference state. Comparing screenshots would miss a broken link until the next drag.

The test ends with one more move. Its clock is 20, so it wins and the photo appears alongside the duplicate. Weft kept enough history to tell that new move apart from the late delivery of B.

To see what a save contains in your own notebook, use the [Rust SDK examples](/docs/rust). The first two read a page and list the files that changed in each save.

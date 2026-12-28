---
title: How sync works
description: Follow two offline edits through the encrypted relay, from a missing save to a restored page.
---

You draw on a PDF offline. That’s the eighth save from tablet 1, **T8**. In the browser you add a label to the same page. That’s browser save **B6**.

![The relay adds two encrypted saves to the matching ranges. Each device gets the saves it lacks.](./figures/relay.svg)

All three devices already have T1–7 and B1–5. Tablet 1 needs just B6. The browser needs just T8. Tablet 2 needs both. Nobody sends the PDF again.

Each device encrypts its edits, compressing them first when that reduces their size. The relay stores the sealed bytes in PostgreSQL. Devices with the key open them and combine the changes. The relay can see request times, sizes and which ranges an account asks for. File names, drawings and edit times stay encrypted.

## Which saves are missing?

Each notebook has an address called a **stream**. A directory, a draft or a shared copy can have its own stream too. Within a stream, each writer numbers its saves from 1. Tabs in one browser profile share a counter. Another browser has its own. A retry keeps the same number.

The relay can route a save by its stream, writer, sequence number and key generation. The writer signs the save. Its header and edits are encrypted separately. A device can verify a header and see when a save was made without downloading the drawing.

![A save has routing fields and two separately encrypted parts.](./figures/envelope.svg)

What if tablet 2 missed an earlier save? Suppose it has browser saves 1–4 and 6, plus tablet saves 1–7. The dashed boxes show what it still needs.

![Browser save 5 and tablet save 8 are missing.](./figures/ranges.svg)

A **version vector** usually gives one number per writer. Here the browser has a gap, so Weft lists two ranges for it, 1–4 and 6. Reporting just 6 would make the device skip save 5 forever.

The device gets the relay’s list of ranges and subtracts what it already has, one writer at a time.

See [how to read a signed save](/docs/relay#ask-for-save-2) from the browser request to the PostgreSQL lookup.

![Browser 1–6 minus 1–4 and 6 leaves 5. Tablet 1–8 minus 1–7 leaves 8.](./figures/vectors.svg)

It requests just those two saves, verifies the signatures and checks the attachments. A retry can use the same calculation.

<details>
<summary>What goes over the wire?</summary>

The inventory lists each writer’s inclusive ranges. The browser sends these missing ranges to `/read`. Here B and T stand for the writers’ public keys.

```json
{
  "want": [
    { "writer": "B", "ranges": [[5, 5]] },
    { "writer": "T", "ranges": [[8, 8]] }
  ]
}
```

PostgreSQL keeps each writer’s coverage in an `int8multirange` scoped to the account and stream. The relay can find matching packs even if the saves arrived out of order. The device checks its signed receipts against the inventory digest when the download finishes.

</details>

## How a page fits together

A save can contain several edits. The same pen stroke can reach two tablets via reMarkable Cloud. Both tablets might then send it to Weft. Each tablet numbers its own save. Weft recognizes the same stroke by its page, author and native clock. Weft draws it once.

Draw a 40 × 24 rectangle in tldraw with a solid outline and a patterned fill at the default scale. Weft writes 47 strokes into the tablet’s `.rm` file. One stroke zigzags across the interior to cover ink underneath, 45 short diagonal marks make the pattern, and one stroke outlines the rectangle. Larger rectangles need more marks.

![The overlay links one editable rectangle to a base, 45 diagonal marks and an outline.](./figures/overlay.svg)

The **overlay** links the shape ID to all 47 strokes. It uses a stable author ID because two files can give the same author different numbers. You can still select and resize the rectangle in the browser. The tablet displays ordinary ink.

A label can have dozens of strokes. Erasing whole letters from the end can shorten the text. If only part of a letter survives, Weft keeps the remaining ink so you can decide whether to reconnect the text.

When you resize the rectangle, [`projectShape`](https://github.com/bxff/weft/blob/main/apps/web/src/lib/tldraw/controller.ts) saves its properties and position alongside the [new ink strokes](https://github.com/bxff/weft/blob/main/apps/web/src/lib/tldraw/shape-projection.ts) in one `upsert-shape` operation. A move keeps the shape on its original layer.

On read, `renderSceneShapes` uses the [overlay’s stroke references](https://github.com/bxff/weft/blob/main/device/revisions/src/overlay.rs) to skip those 47 strokes when drawing loose ink. It rebuilds the editable rectangle once. If a tablet edit detaches the shape, the browser can show the surviving ink.

## When both devices edit

Suppose two people move the same photo while offline. In this example, placement A wins. Someone then erases A. Even if B arrives last, the photo must stay gone.

![After the winning placement is erased, the other placement stays hidden.](./figures/placement.svg)

Weft keeps the link between the competing moves and the erase. A picture of the final page alone would lose that information. We tested the same three page versions in every order.

Now move folder A into B on the tablet. Offline in the browser, move B into A. Applying both moves would create a loop.

![A goes into B on the tablet. The browser moves B into A. In this replay, Weft keeps A inside B.](./figures/folders.svg)

Devices replay the moves in the same order. In this example the tablet’s move comes first, so both devices skip the browser’s move. Either device can come first. If an earlier move arrives late, both devices can reconsider a move they skipped.

To check the result, devices compare encrypted fingerprints for the same saves, key generation and merge rules. One covers the reconstructed notebook, including erasures. Another covers the native page bytes. A different author table can change the bytes while leaving the drawing intact. Rendering fonts and colors needs a separate visual test.

A save can reach the relay while the tablet still shows an older page. The companion checks which page the tablet’s `.tree` index describes before replacing any ink. If the index names a known earlier page, Weft can check for later pen strokes and keep them. If the index is unrelated, it leaves the page alone. After updating the files and index, it asks the tablet to reload the page over D-Bus. [Follow one edit through the tests](https://github.com/bxff/weft/blob/main/docs/sync-verification.md).

### Why a new stroke can sync when old text can’t change

Take `A🌱B`. Some early writers counted three positions. The tablet uses four UTF-16 units. An edit aimed at position three can land on the B or inside the seedling. Renumbering the text would change what that edit refers to.

Weft checks the [native records](https://github.com/bxff/weft/blob/main/device/revisions/src/ink/native/retained.rs) before combining two copies. If the original text stayed identical, a new, independent pen stroke can still go through. An erase must identify a stroke the writer saw. If the two copies changed that text differently, Weft keeps the signed saves available in History.

The [replay tests](https://github.com/bxff/weft/blob/main/docs/sync-verification.md) check the page bytes, the tablet’s index and the signal that tells the editor to reload.

## How the relay packs saves

Imagine browser save 5 had reached the relay late, too. Until it arrived, the relay had two runs, 1–4 and 6. With the gap filled, it can fit all six into one **pack**. Each save stays sealed.

![Two runs become one pack after save 5 fills the gap.](./figures/pack.svg)

All readers use that same pack. To send save 5 to our third device, the relay looks up two numbers in the pack’s list of byte offsets.

![The fifth encrypted body starts at 480 and ends just before 560.](./figures/offsets.svg)

In this example, save 5 starts at byte 480. Save 6 starts at 560. The relay sends those 80 bytes with the matching header and signatures. The other five bodies stay put.

See [the tables and byte offsets](/docs/relay#find-the-bytes-in-postgresql) for a worked example from the test suite.

<details>
<summary>What changes when a pack is rebuilt?</summary>

A pack belongs to one account, stream, writer and key generation. The relay combines neighbors within a block of 500 save numbers, up to 256 KiB. A larger save gets its own row. Large attachments use separate chunks.

The row has three parts. Fixed-size records identify the signed saves. Two byte arrays hold the sealed headers and bodies, each with its own list of offsets. For the six bodies above, the offsets are `[0, 120, 220, 360, 480, 560, 720]`.

Repacking changes the rows and offsets. The signatures, range coverage and encrypted contents stay the same.

</details>

<details>
<summary>What can a device with the key do?</summary>

Before upload, the device tries LZ4 on an edit larger than 96 bytes and keeps the smaller result. Each save has its own seal so another device can still download just one.

Changing keys requires opening each save and sealing it again. Here B5 means browser save 5. The short code stands for the fingerprint the writer signed.

![The same save and signed fingerprint survive a change of encryption key.](./figures/reseal.svg)

The writer signs the original save. The device that encrypts it signs the new header, body fingerprint and attachment references together. The relay checks that the original signature and fingerprint still match. A reader with the key checks the contents.

</details>

## How a checkpoint works

Opening a long notebook would be slow if you had to start at the first stroke. An unlocked device can build a **checkpoint** from the edits so far. It includes the page, overlay, erasures and exact ranges used to build it. The device encrypts it before uploading.

![The browser builds a checkpoint from tablet saves 1–7 and browser saves 1–6.](./figures/checkpoint.svg)

After 256 saves or 1 MiB of sealed changes, an idle device can make another checkpoint. Attachments don’t count towards that threshold. A new browser can start there and ask for what came later. If the checkpoint is missing or [fails verification](/docs/relay#resume-from-a-checkpoint), it can rebuild from the original saves.

![All original edits remain. The relay keeps more recent checkpoints than old ones.](./figures/snapshots.svg)

Each dot on top represents another batch of saves. Below, the blue dots show which of 24 checkpoints survive using [Evan Wallace’s spacing algorithm](https://madebyevan.com/algos/log-spaced-snapshots/). Recent checkpoints sit close together. Gaps grow as they age. Restoring an older page can take longer, but you can still choose the same version.

## What happens to a late edit?

At 11:00, the browser knows about seven tablet saves. It makes a checkpoint. The tablet’s eighth save, the drawing, doesn’t reach the browser until 11:30.

![The tablet draws at 10:45, the browser labels at 10:46, and save 8 arrives after the 11:00 checkpoint.](./figures/late.svg)

The drawing is a minute older than the label, so it appears just below the label in History. The checkpoint’s ranges tell the browser it still needs to apply the drawing.

Restoring a page adds a new save. Earlier versions remain available.

<details>
<summary>How does History sort two writers’ saves?</summary>

The relay groups saves by writer and number. The device opens their headers to sort by time. B5 and B6 came from the browser. T8 came from the tablet.

![History shows B6, T8 and B5, newest first. The relay can still store B5 and B6 together.](./figures/order.svg)

Each save carries a **hybrid logical clock**. It stores a time in milliseconds and a counter. If the device clock is ahead of every time it has seen, the counter starts at zero. Otherwise the device keeps the latest time and increments the counter. That keeps a reply after the change it responds to, even if a device clock runs slow.

If two clocks match exactly, the stream ID, writer ID and save number break the tie. Each device inserts new entries into a local ordered index. Opening History reads it backwards. A checkpoint includes the index entries up to that point.

The [WebAssembly client](https://github.com/bxff/weft/blob/main/device/revisions/README.md#bun) can also list a notebook’s 30 newest saves before opening it. It reads the newest encrypted headers from each writer, verifies them and combines the lists on your device. Older pages use the same set of save numbers, so a late arrival won’t shift the list while you browse. Refresh to see new arrivals. To show just one page’s history, Weft opens the notebook and checks which saves changed that page.

</details>

## Branches and public links

A branch starts from the exact saves you were looking at on Main. It records their ranges, so you can start between checkpoints. If a missing save turns up later, you decide when to bring it into the branch.

The [Rust client](https://github.com/bxff/weft/blob/main/device/revisions/src/log/branch.rs) records the source stream, selection tag and ranges in a `Fork`. For example, a fork containing B1–B4 and B6 still skips B5 after it arrives on Main. The client uses that frozen selection as the starting point for comparison.

![Create a branch, update it from Main, review the changes and merge them into Main.](./figures/branch.svg)

**Update from Main** brings later changes into the branch. The edits keep their original IDs so the next update can recognize them. **Review changes** shows what would go back to Main. When you choose **Merge into Main**, Weft archives the branch and closes its public links.

The [review](https://github.com/bxff/weft/blob/main/device/revisions/branches.ts) compares Main and the branch against their common starting point. It records the current tags for Main, the branch, the branch catalogue and any shared inputs. If a guest edits a reviewed copy before you merge, [`POST /api/shares/merge`](https://github.com/bxff/weft/blob/main/apps/cloud/src/shares.ts) returns `412`. Main, the catalogue and the links stay unchanged. Review the new changes before trying again.

The relay commits the Main save, catalogue update and link closures together. If the reply gets lost, sending the identical request with the same `requestId` returns the recorded success without adding a second save.

![A view link captures a preview of Main. An edit link sends guest changes to a separate branch for review.](./figures/access.svg)

Each [public link](/docs/editing#branches-and-links) has its own key. A new view link shows the notebook as it looked when you shared it. Older live view links keep receiving changes until you revoke them.

Create an edit link from Main and Weft starts a **Shared edits** branch. Guests work on the shared copy. You can bring changes from Main into that branch and review guest edits before merging them back. Revoking a link stops future access through the relay. A reader may already have saved a copy.

If you edit through a link offline, keep the tab open until it says **Synced**. If you still have edit access, reopen the same page in that browser. When Weft finds a local draft, it offers **Download unsaved text (.txt)**.

If access ends first, download the available pages and any unsaved text before leaving. Each unencrypted `.rm` file contains everyone’s ink and saved text at your last edit. It excludes photos, backgrounds and unsaved drafts. Reopening the link won’t bring back those page downloads. A new link can’t send edits made through the old one.

If the pages or backgrounds on the shared branch change while a guest marks up a PDF, Weft can save their ink separately. Revoke the edit link to keep working. To bring the ink back, restore the original pages and backgrounds on that branch, then choose **Retry saved edits** in Share.

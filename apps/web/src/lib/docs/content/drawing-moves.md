---
title: Inside a drawing save
description: Follow one paste and drag from the browser through the encrypted relay to a reMarkable pen stroke.
---

Imagine you paste a sketch, then move it right. What should the tablet receive?

1. **Paste.** Store the drawing once. Tell the tablet to place it on the page.
2. **Move.** Tell the tablet how far to move that same drawing. Reuse the points it already has.

Weft calls the instruction the `body`. The `objects` list names the files it uses. A small pen stroke fits directly in the instruction, so the list can be empty. A whole-drawing move uses one file. The tablet reads the instruction. The relay can see which file it needs to keep without learning what to do with it.

Open History and you have a different task. You want to know when the edit happened and where it belongs. The `header` holds that summary. Weft can read it without downloading the drawing.

The example below uses 748 generated pen strokes. The first line moves from (−440.75, 405.33) to (−410.75, 415.33). Its points and brush stay the same. The writer in this draft automatically uses compact v3 records for eligible pastes, resizes and moves. The recordings below show where the design changed during testing.

## Two saves, one drawing

Look at the first few characters of three values from a test run on a Paper Pro.

```text
                 Paste          Drag
seq              1              2
commitment       b27cedd7…      2bfd3bb7…
objects[0]       610f1eab…      610f1eab…
```

**Which save?** The commitment identifies one edit. Each save has its own. A device can re-encrypt the same edit and keep its commitment.

**Which drawing?** The object ID identifies a file by the SHA-256 fingerprint of its encrypted bytes. The browser uploads the original once. The drag refers to the same file. A whole-drawing move applies to *every stroke in the one listed file*, in native insertion order. Other drawings on the page stay put.

When you move just three strokes, the writer uses the ordinary format. It also uses that format when the original is unavailable to the writer, a property changed in a way it cannot reproduce, or the compact version would be larger.

## Why keep a fingerprint if we have a version vector?

Imagine the tablet has saves 1 and 3 from your browser. Weft records ranges, so it can see the gap and ask for save 2. It needs only the writer and the numbers to do that.

Now imagine both copies say they have save 2 from that same writer. One says “move the drawing” and the other says “delete the drawing.” The ranges agree. The writer signed different fingerprints, so the two histories disagree. The relay refuses to overwrite a used number with a different save. This is an error case. Two people editing normally each have their own writer and can both use the number 2.

Weft compares one short value for the whole history, called the `tag`, using the writers, numbers, commitments and original signatures. A reader can check a matching history without fetching every edit again. Re-encrypting an old save keeps its original evidence and its place in that history.

## What the relay sees

The [append request](/docs/relay#publish-a-save) carries a list called `saves`. Each entry in the JSON API has ten fields. The stream ID comes from the URL and the account comes from authentication.

### Who made this edit?

- `writer` is a public signing key. A writer counts its saves in a stream from 1. `seq` is its counter, 2 for this drag.
- `commitment` is the SHA-256 fingerprint of the exact serialized header **before encryption**. The header itself includes a fingerprint of the edit.
- `signature` is the writer’s Ed25519 signature over the stream, writer, sequence and commitment, with a format identifier. The relay can check it without seeing the drawing.

### Why is the same key in the request twice?

In this example the browser made the move and encrypted it. The relay **requires** `sealer` to equal `writer` on every append. The JSON carries the same public key twice because it uses a common format for new saves and replacements.

The signatures cover different facts. The first stays with the edit. The second lets the relay check the encrypted bytes and their file list. A pending move can need fresh encryption if the library key changes before upload. The original writer can do that without creating another move in History.

- `generation` tells the relay which encryption generation the package belongs to. This run started at 0.
- `sealer` is the public key the relay uses to verify this encrypted copy.
- `seal` is that key’s signature over the save identity, generation, sealer, fingerprints of the encrypted header and body, and ordered list of object IDs. A change to the packaging needs a new seal. The original writer’s signature survives.

The [key-change workflow](https://github.com/bxff/weft/blob/main/device/revisions/client.ts) keeps the keys needed to read older history. It prepares new keys for future writes. The relay also supports an owner-only `/replace` request where a different device can sign a replacement copy. Normal key changes do not send a replacement for each earlier edit.

### What can another device open?

- `header` is an encrypted summary. A history reader can fetch just the summary and verify the signature using the stored body fingerprint.
- `body` is the encrypted edit or instructions for rebuilding it.
- `objects` lists the encrypted files the save needs. The relay checks their availability before accepting the append. For the compact drawing and its moves the reader requires exactly one listed file. An unexpected file cannot stand in for the correct drawing.

The relay can see repeated references, request sizes and arrival times. It can’t tell which point moved or read the internal save time. The [relay’s checks](https://github.com/bxff/weft/blob/main/apps/cloud/src/pack-codec.ts) operate on signatures and encrypted bytes.

## Inside the header

This is the Weft summary inside the save, separate from HTTP headers. The fields occur in this order.

1. `version` selects the format, 3 in this example.
2. `clock` contains a time and a counter for ordering saves. The counter breaks ties when time cannot advance.
3. `device_ms` records the device’s reported time in milliseconds since 1970.
4. `kind` says what sort of save this is. Both actions here say `edit`.
5. `digest` binds the summary to the complete logical edit. The tablet recalculates it after rebuilding the edit. External file references use the content and length so storage locations can change.
6. `salt` contains 32 bytes chosen for this save. It stays with the original header during repackaging. Encryption separately uses fresh randomness each time.
7. `origin` holds optional evidence for special cases such as a branch publication or migration. It’s absent here.

The [reader](https://github.com/bxff/weft/blob/main/device/revisions/src/log/wire.rs) verifies the signatures, authenticates and decrypts the header and checks its commitment. With the body it can also check the edit digest and all required references.

## What an ordinary save contains

Weft needs enough information to combine a drag with a pen edit that arrived later, undo the drag and restore earlier versions. For this gesture there are two related changes on one page.

- **Native ink** describes the reMarkable pen records being retired and added. It includes the author and ordering information needed to put them back in the right place.
- **Editable shapes** record each changed shape’s ID, previous value and new value, including any deletion record. The value keeps the editor’s JSON properties and the references to the native strokes it produced.

Weft encodes this [history record](https://github.com/bxff/weft/blob/main/device/revisions/src/log.rs) as binary with Postcard. It includes the rules version, the saves this writer had seen, optional migration, branch and restore information, and the changes keyed by page and file. The embedded shape strings can repeat points and timestamps even when the only change was position. Compression helps, but rebuilding and comparing that history can still take time.

## What goes into the original paste

The compact writer rebuilds the ordinary record locally and compares it byte for byte before using the shortcut. The original goes into a separate encrypted file. The first save’s decrypted instruction is a single byte, `03`. It means “use the one file in the signed list as the original drawing.” After opening and decompressing the file, the reader gets the following fields in order.

1. **Earlier saves** (`observed`). Each writer appears once with inclusive ranges of save numbers. The writer packs a 32-byte public key with its ranges. The earlier recording used a 64-character hex string. A gap stays a gap. This tells the reader which edits the writer had already seen.
2. **Page** (`page`). The page ID applies to both ink and shapes.
3. **Styles** (`shapes.styles`). Each distinct template appears once. It contains the shared JSON properties in their original order, with placeholders for fields that vary. This paste used one black pen style.
4. **Entries** (`shapes.entries`). Each editable shape stores a style number, pen scale, tldraw ID, stacking index, starting position, timestamp and count of six-byte groups. A distinct editable line keeps its own ID even if you paste the same drawing twice.
5. **Points** (`shapes.columns`). The first point uses three four-byte numbers for x, y and pressure. Later points use three two-byte changes from the previous point. The first point occupies two groups, so an entry with 17 groups has 16 points. The writer collects byte 1 of every group together, then byte 2, through byte 6. This puts similar values next to one another for compression. The reader interleaves them again.
6. **Native file prefix** (`ink.prefix`). Includes the author list. An author slot is a short index into that list.
7. **First stroke** (`ink.first`). In our replay the author was in slot 2. The first stroke was number 14. The reader counts up to 761 for 748 consecutive strokes.
8. **Left neighbor** (`ink.left`). Tells the reader where to insert the first stroke. Each following stroke goes after the previous one.
9. **Pens** (`ink.pens`). Each stroke keeps its parent reference and 26 bytes of native pen information. The reader renders the editable points into native samples. The counts can differ. The first 16 input points here produced seven native samples.

See the [editable paths](https://github.com/bxff/weft/blob/main/device/revisions/src/log/shapes/motion/paths.rs) and [native reconstruction](https://github.com/bxff/weft/blob/main/device/revisions/src/ink/native/changes/motion/series.rs).

### Why keep a shape ID as well as a stroke number?

A tablet stroke can be replaced during a resize. The editor still needs to know which object to select, undo or recolor. It keeps the original tldraw ID. The native binding tells it which strokes currently represent that shape.

The writer groups the entries by field in [eight lists](https://github.com/bxff/weft/blob/main/device/revisions/src/log/shapes/motion/paths/entries.rs). The order is style, scale, ID, index, x, y, time, group count. The third item in every list describes the third stroke. A mismatched length is an error. The earlier recording wrote those values one entry at a time.

An ID like `shape:` followed by 21 URL-safe Base64 characters uses 126 bits for its variable part. A tag and 16 bytes preserve the exact suffix. The reader restores the fixed prefix. Other IDs keep the full string. The drag needs neither list of IDs again.

## How the drag names its target

The first byte of the decrypted [instruction](https://github.com/bxff/weft/blob/main/device/revisions/src/log/wire.rs) selects the format. The v3 reader accepts `00` for an inline edit, `01` for a larger record split into files, `02` for a move or resize and `03` for a drawing.

The move starts with `02`, then the length of its compressed instructions, then the instructions themselves. Save 2’s signed list contains the same file as save 1. That’s the target. The tablet can open the fourth move without unpacking the first three. Earlier history still matters for merging and verification.

The first Paper Pro recording also put the 32-byte file ID inside the encrypted instruction. The new format drops that duplicate. The tablet checks the signature on the list, the fingerprint of the file, the encrypted bytes and the fingerprint of the resulting edit. If a file is missing or the list names two files, the reader can’t apply this instruction.

The [movement instructions](https://github.com/bxff/weft/blob/main/device/revisions/src/log/wire/motion.rs) start with the writer ranges, then an optional previous placement. On the first drag, one zero means “use the original.” The next four numbers describe the new placement.

```text
00 00 00 00 00 00 f0 3f      1   keep width
00 00 00 00 00 00 f0 3f      1   keep height
00 00 00 00 00 00 3e 40     30   move right
00 00 00 00 00 00 24 40     10   move down
```

**Where are the names?** Both ends compile the same [field order](https://github.com/bxff/weft/blob/main/device/revisions/src/log/shapes/motion.rs). `scale` has two 64-bit numbers and `shift` has two more. Horizontal always comes first. The reader consumes the lengths and fields leading up to them. The block started at byte offset 138 in the first recording and 216 in its next drag. Packing writer IDs changes these offsets again. Hex is just a way to display those bytes.

Each placement also has a list of exact rounding corrections, empty here, and groups of timestamps. Each group gives the number of consecutive shapes, the update time and an optional properties time. The first drag had groups of 311, 367 and 70. They cover all 748 shapes.

Finally the message supplies the first new native stroke number, 762, and a native file prefix if the author list changed. This lets the reader preserve the editable shape ID while replacing its old native stroke. The first line’s x position becomes −410.75. The reader verifies the rebuilt history before applying it.

## What crosses the wire

The drawing file uses DEFLATE. The movement can travel as raw bytes, LZ4 or DEFLATE. After packing, Weft uses [XChaCha20-Poly1305](https://github.com/bxff/weft/blob/main/device/revisions/src/lib.rs) to encrypt and authenticate the header, body and stored objects separately. This single-key example adds a format byte, a fresh 24-byte nonce and a 16-byte authentication tag per encrypted part. The multi-key format also identifies the key. Secret keys stay on the clients.

In the JSON request, encrypted header and body bytes use Base64. Public keys, signatures and fingerprints use hex. The recorded first drag’s **1,330-byte request body** included 508 bytes of encrypted header and body, 258 bytes of identifiers, signatures and two small counters, 428 extra bytes for binary-to-text conversion and 136 bytes of JSON structure. This excludes the original object, HTTP headers, retries and the return trip.

## Why a small move still does work

Moving the selection changes the pose of each shape. The tablet stores lines in their new positions. A native move can therefore retire old placements and add replacements even when the screen still shows 748 strokes. In a separate test the file grew from 342,946 bytes after the paste to 363,256 after Move, 383,452 after Undo and 403,648 after Redo.

![Four pauses caused five writes. Waiting for release writes one final position.](./figures/gesture.svg)

Weft used to wait for 180 ms of silence. A drag with four 460 ms pauses sent five signed changes. Using the editor’s completion events sent one. A stopped pointer can still be down, but a finished Cut or Delete is ready to save. A crash during an unfinished gesture can lose its preview. The editor can report a local save once the transaction commits.

### Which IDs could be shorter?

A writer and sequence number identify one save. A single save can create hundreds of shapes. A browser shape can own several native lines, and moving it can replace their identities without changing the shape ID. The fractional index orders shapes. It has a different job from the shape ID. On the tablet a short file-local author slot and a counter identify a stroke. Two files can assign different slots to the same writer.

The unpacked browser overlay after a move was 935,139 bytes. The wire format already packs a regular tldraw ID into 16 bytes and a tag. Changing the editor's IDs would also need to preserve references from groups, bound arrows, Undo and other offline writers.

| Part of the expanded overlay | Bytes |
| --- | ---: |
| Editable properties, including paths | 360,196 |
| Five version fields together | 308,924 |
| Native bindings and part hashes | 101,446 |
| Shape IDs | 29,172 |
| Browser indexes | 17,152 |

The five stamps track the shape and independent changes to order, opacity, placement and properties. That allows a move and a style change to coexist. Storing a common stamp once and encoding only overrides is a plausible representation change. The reader must reproduce older histories, interrupted edits and independently changed fields before that is safe.

The largest fields were the editable paths and their version information. These measurements describe a fully expanded view, separate from the signed message below. Packing repeated stamps could save more space than replacing every shape ID.

<details>
<summary>All ten fields in a 1,074-byte drag</summary>

This later recording uses the compact drawing instruction. It differs from the original 1,330-byte recording above. Sizes include each quoted field name, its colon and the encoded value.

| Field | Bytes | Who needs it |
| --- | ---: | --- |
| `writer` | 75 | The writer's public verification key names its sequence. |
| `seq` | 7 | A counter locates the save in that sequence. |
| `commitment` | 79 | Readers compare the original edit even after re-encryption. |
| `signature` | 142 | The writer authenticates that commitment in this stream and slot. |
| `generation` | 14 | The relay can reject packaging for an obsolete key generation. |
| `sealer` | 75 | The packager's public key. Ordinary append requires it to equal the writer. |
| `seal` | 137 | The packager authenticates the encrypted header, body and object references. |
| `header` | 179 | Encrypted revision details for history, including an edit digest. |
| `body` | 265 | The encrypted instruction, including placement data in this example. |
| `objects` | 78 | A one-element list lets the relay keep the required encrypted drawing without opening it. |
| Framing | 23 | One entry inside `saves`. |
| **Total** | **1,074** | No image or drawing upload accompanied this move. |

**The key does.** The ordinary append repeats 64 hex characters in `sealer`. Deriving the field would save 76 bytes including one comma in this example. The current JSON reader requires all ten fields. A compatible shorter transport could restore the field before checking both signatures. Replacement packaging can use a different signing device. A forward key change usually keeps historical keys available and affects future saves. It does not require every prior edit to be repackaged.

**The signatures answer different questions.** A version vector describes which slots are present. Two readers can both have slot 2 yet disagree about its contents. The original commitment and signature distinguish those histories. The packaging signature binds the ciphertext the relay is holding today. A move followed by Undo can also produce the original visible page with a different history. A fingerprint of the latest page would lose that distinction.

**The object ID is visible on purpose.** A relay without decryption keys must still know which files to retain. In this compact instruction the sole object is implicit. The encrypted body does not need to name that file again.

This save contributes 96 bytes of original evidence, 287 bytes of metadata and 191 bytes of body to three [packed arrays](/docs/relay#find-the-bytes-in-postgresql). The **574 bytes** are calculated from the encoding. They exclude shared columns, offsets, indexes, row overhead and the existing drawing.

</details>

<details>
<summary>What the browser stores locally</summary>

The browser uses one strict IndexedDB transaction for a new outbox save. In the first recording the move submitted these value sizes.

| Local value | Bytes | Lifetime |
| --- | ---: | --- |
| Signed save | 1,062 | The browser can reopen the local change before upload. |
| Original signed receipt | 199 | Stays independently checkable if the cached body is later evicted. |
| Pending marker | 130 | Identifies the exact packaging awaiting confirmation. A late acknowledgement cannot clear a different package. |
| Writer state | 270 | Reserves the next sequence and writer clock across tabs. |
| Native author state | 194 | Reserves native counters shared by views of the same lineage. |
| Change marker | 32 | Detects a concurrent local change before a fast upload. |
| Drawing, already present | 46,448 | The old code submitted it again on every move. |

This list counts selected typed-array payloads. It excludes keys, the modification date, storage engine overhead and unrelated transactions. The outbox marker does **not** hold another whole drawing. A repeated put to one key also does not establish that two copies remain on disk.

The new browser remembers the last single object key. Only a write of that key triggers a comparison. Inside the same transaction it reads the current bytes and skips the put if they match. A missing or damaged entry receives the complete verified bytes. An abort rolls back the object, counters, receipt and outbox together. Losing the hint simply costs another write.

| Gesture | Original object bytes written | With comparison |
| --- | ---: | ---: |
| Paste | 46,448 | 46,463 |
| Move | 46,448 | 0 |
| Undo | 46,448 | 0 |
| Redo | 46,448 | 0 |

These were independent fresh profiles. The original ciphertext sizes differed slightly. Each run issued one object PUT over HTTP. Reuse avoids three local writes. It still reads and compares the object and does not remove the CPU cost of reconstructing the move.

</details>

Compare the [measured time for each stage](/docs/sync-timing) with the amount of data transferred.

## Check it yourself

The [native tests](https://github.com/bxff/weft/blob/main/device/revisions/src/log/shapes/tests/motion.rs) check signed saves, damaged and missing objects, reverse delivery, re-encryption and restart. The [browser tests](https://github.com/bxff/weft/blob/main/e2e/tablet-delivery.e2e.ts) paste generated paths, resize, move, reconnect and undo while comparing the browser’s export to the receiver’s native file.

Before sharing these saves, update every reader of the library, including offline clients and recovery tools, to a build that includes [drawing support](https://github.com/bxff/weft/pull/632). Earlier v3 readers cannot open these two new records. Existing inline and chunked saves remain readable without conversion.

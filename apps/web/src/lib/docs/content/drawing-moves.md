---
title: Inside a drawing save
description: Follow one paste and drag from the browser through the encrypted relay to a reMarkable pen stroke.
---

Imagine you paste a sketch, then move it right. What should the tablet receive?

1. **Paste.** Store the drawing once. Tell the tablet to place it on the page.
2. **Move.** Tell the tablet how far to move that same drawing. Reuse the points it already has.

Weft calls the instruction the `body`. The `objects` list names the files it uses. A small pen stroke fits directly in the instruction, so the list can be empty. A whole-drawing move uses one file. The tablet reads the instruction. The relay can see which file it needs to keep without learning what to do with it.

Open History and you have a different task. You want to know when the edit happened and where it belongs. The `header` holds that summary. Weft can read it without downloading the drawing.

The example below uses 748 generated pen strokes and an **experimental writer**. The first line moves from (−440.75, 405.33) to (−410.75, 415.33). Its points and brush stay the same. Regular builds still write the existing format for new edits so older devices can read them. The recordings below show where the design changed during testing.

## Two saves, one drawing

Look at the first few characters of three values from a test run on a Paper Pro.

```text
                 Paste          Drag
seq              1              2
commitment       b27cedd7…      2bfd3bb7…
objects[0]       610f1eab…      610f1eab…
```

**Which save?** The commitment identifies one edit. Each save has its own. A device can re-encrypt the same edit and keep its commitment.

**Which drawing?** The object ID identifies a file by the SHA-256 fingerprint of its encrypted bytes. The browser uploads the original once. The drag refers to the same file. In the current experiment a whole-drawing move applies to *every stroke in the one listed file*, in native insertion order. Other drawings on the page stay put.

When you move just three strokes, the writer uses the ordinary format. It also uses that format when the original is unavailable to the writer, a property changed in a way it cannot reproduce, or the compact version would be larger.

## Why keep a fingerprint if we have a version vector?

Imagine the tablet has saves 1 and 3 from your browser. Weft records ranges, so it can see the gap and ask for save 2. It needs only the writer and the numbers to do that.

Now imagine both copies say they have save 2 from that same writer. One says “move the drawing” and the other says “delete the drawing.” The ranges agree. The writer signed different fingerprints, so the two histories disagree. The relay refuses to overwrite a used number with a different save. This is an error case. Two people editing normally each have their own writer and can both use the number 2.

Weft compares one short value for the whole history, called the `tag`, using the writers, numbers, commitments and original signatures. A reader can check a matching history without fetching every edit again. Re-encrypting an old save keeps its original evidence and its place in that history.

## What the relay sees

The browser tells the relay which notebook to update in the URL. The relay checks the account from the request's credentials. For an [ordinary upload](/docs/relay#publish-a-save), the browser names the writer once, gives the first save number and sends the saves in order. An older relay gets the same information in a JSON list called `saves`. The names below come from that JSON.

### Who made this edit?

- `writer` is a public signing key. A writer counts its saves in a stream from 1. `seq` is its counter, 2 for this drag.
- `commitment` is the SHA-256 fingerprint of the exact serialized header **before encryption**. The header itself includes a fingerprint of the edit.
- `signature` is the writer’s Ed25519 signature over the stream, writer, sequence and commitment, with a format identifier. The relay can check it without seeing the drawing.

### Why is the same key in the request twice?

In this example the browser made the move and encrypted it. The relay **requires** `sealer` to equal `writer` on every append. The JSON carries the same public key twice because it uses a common format for new saves and replacements. The binary append sends one key. The relay uses it for both checks.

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

1. **Earlier saves** (`observed`). Each writer appears once with inclusive ranges of save numbers. The test writer packs a 32-byte public key with its ranges. The earlier recording used a 64-character hex string. A gap stays a gap. This tells the reader which edits the writer had already seen.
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

The current experiment groups the entries by field in [eight lists](https://github.com/bxff/weft/blob/main/device/revisions/src/log/shapes/motion/paths/entries.rs). The order is style, scale, ID, index, x, y, time, group count. The third item in every list describes the third stroke. A mismatched length is an error. The earlier recording wrote those values one entry at a time.

An ID like `shape:` followed by 21 URL-safe Base64 characters uses 126 bits for its variable part. A tag and 16 bytes preserve the exact suffix. The reader restores the fixed prefix. Other IDs keep the full string. The drag needs neither list of IDs again.

## How the drag names its target

The first byte of the decrypted [instruction](https://github.com/bxff/weft/blob/main/device/revisions/src/log/wire.rs) selects the format. The existing formats use `00` for an inline edit and `01` for a larger record split into files. The experiment adds `03` for a drawing and `02` for a move.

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

The same drag takes **739 bytes** in the binary upload. Its 508 encrypted bytes stay identical. There are 32 bytes for the writer, 32 for the fingerprint, two 64-byte signatures and 32 for the file ID. Seven more bytes give the generation, first number, counts and lengths. The figure covers the request body for one drag. It excludes the original drawing and the time the tablet spends applying the change.

If this browser has consecutive saves 2, 3 and 4 to upload, it sends its key once, then the numbers 2 and 3, meaning “start at 2, read three saves.” The relay can work out the number for each save. It still checks each signature. If 3 is missing, the browser starts another group for 4. A device never waits for another edit to form a group.

## Check it yourself

The [upload test](https://github.com/bxff/weft/blob/main/device/revisions/append.test.ts) runs the browser encoder and compares the relay's result with the JSON request, including saved bytes and file IDs. The [wire layout](/docs/relay#binary-append) specifies the exact order.

The [native tests](https://github.com/bxff/weft/blob/main/device/revisions/src/log/shapes/tests/motion.rs) check signed saves, damaged and missing objects, reverse delivery, re-encryption and restart. The [browser tests](https://github.com/bxff/weft/blob/main/e2e/tablet-delivery.e2e.ts) paste generated paths, resize, move, reconnect and undo while comparing the browser’s export to the receiver’s native file.

A compact reader must be available on every device that might open the history before a writer uses it. Keep test builds on disposable notebooks.

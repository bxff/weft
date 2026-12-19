---
title: How sync works
description: Follow an offline edit from your tablet to the encrypted relay and back to a browser.
---

You draw on a PDF while your tablet is offline. A minute later you add a label on the same page in a browser. When the tablet reconnects, each device needs the other edit. Both already have the PDF.

```ascii
 Tablet              Browser
   | pen               | label
   v                   v
 encrypt             encrypt
   |                   |
   +---------+---------+
             v
    +-----------------+
    | Encrypted relay |
    |   PostgreSQL    |
    +-----------------+
             |
   +---------+---------+
   |                   |
   v                   v
 decrypt             decrypt
   label               pen
```

## What to send

Each notebook, directory, branch and shared view has its own address, called a stream. Each installation numbers its saves separately for each stream. Tabs in one browser profile share a counter. A save keeps its number through retries. If an installation loses its counter, it starts a new writer identity.

A third device has browser saves 1 through 4 and 6, plus tablet saves 1 through 7. The dots mark the two missing saves. It needs browser save 5 and tablet save 8.

```ascii
         Browser    Tablet
Relay    123456     12345678
Device   1234.6     1234567.
Fetch        5             8
```

The gap matters. Save 6 can arrive before save 5. The receiver compares ranges, checks each signature and verifies the encrypted data and attachments before counting a save as received.

The relay keeps one shared history per stream for its readers. PostgreSQL looks up ranges by owner, stream and writer. Large files use separate chunks. Editing a label leaves the PDF chunks alone.

The relay sees which account requested which ranges, request times and sizes. The clients encrypt the file names, pages and edit times. A notification tells a client to check for changes. After an interruption it can ask for the missing ranges again.

## What to draw

A save can describe several native edits. The tablet might also receive the same stroke from reMarkable Cloud. Two tablets can then report it under different save numbers. Weft matches the stroke using its page, author UUID and native clock. The short author number in a `.rm` file is local to that file.

The page records say which marks sit next to each other and which have been erased. The browser keeps an overlay linking tldraw shapes to those marks. For example, one editable label can produce many pen strokes. The overlay lets the editor reopen it as text.

When two people move the same photo offline, the winning placement has to be the same whichever save arrives first. Weft keeps evidence of the competing moves even after an erase. Otherwise an old placement can reappear on the device that received it last.

Devices with the same saves, key generation and merge rules can compare two encrypted fingerprints. One covers the reconstructed notebook, including erasures. The other covers the exact native page bytes. A difference in author table layout can change the bytes without changing the drawing. Neither comparison measures how a screen renders fonts or color.

## Two kinds of compaction

On the relay, a **pack** groups encrypted saves on disk. An index gives the position and length of each save inside the pack. A reader missing save 5 downloads just that piece.

```ascii
Browser saves on the relay

 [4]    [5]    [6]
  |      |      |
  v      v      v
+------+------+------+
|  4   |  5   |  6   |  one pack
+------+------+------+
          |
          v
       send 5
```

The device compresses the edits before encryption. Only a device with the key can open and recompress them. The relay can rearrange the sealed pieces without opening them.

On an unlocked device, a **checkpoint** gives the next reader a head start. Weft combines native edits into a page and keeps the information needed for later merges, including erasures. It encrypts the checkpoint along with a record of which saves went into it.

```ascii
Tablet saves       1 2 3 ... 7
Browser saves      1 2 3 ... 6
                      |
               merge on device
                      |
                      v
             +----------------+
             | page and other |
             | notebook data  |
             | tablet  1-7    |
             | browser 1-6    |
             +----------------+
                checkpoint
```

Deleting a checkpoint costs replay time. The original saves stay in History.

## What happens to a late edit

A device records its clock time with a counter that keeps successive edits in order if the clock goes backwards. Clients combine the writers’ ordered saves for History. Upload order can differ.

Suppose the tablet drew at 10:45, the browser made a checkpoint at 11:00 and the tablet reconnected at 11:30. The checkpoint records tablet saves 1–7. The drawing is save 8. Its recorded time can put it before the label in History. The missing number tells the browser it still needs to apply the drawing. Where order matters, the browser can replay from an earlier point.

```ascii
10:45  Tablet draws offline  #8
10:46  Browser adds label    #6
11:00  Checkpoint includes
       tablet saves 1-7
11:30  Tablet sends #8
       Both edits now visible
```

Restoring a page adds a new save. You can return to the previous version from History.

## Branches and public links

A branch starts with a reference to the chosen Main version and its ranges. It records its own changes. Updating from Main brings in later work. Publishing back to Main preserves the identities of those edits so a second update can recognize them. Review any conflicts before publishing.

```ascii
Main       Branch
  |           .
  +---------->+  start a draft
  |           |
 edit        edit
  |           |
  +---------->+  update from Main
  |           |
  |         review
  |           |
  +<----------+  publish to Main
  |
```

A public link has a separate stream and key. It exposes the shared view and its subsequent updates. Anyone with an edit link can contribute. Revoking a link stops further access through the relay. A reader may already have saved a copy.

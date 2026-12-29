---
title: How reMarkable sync works over D-Bus
date: 2026-12-20
description: A page made it from the browser to the tablet. The editor never saw it. Tracing the messages between two processes on a reMarkable explained why.
coverAlt: Blue signal paths converge on a reMarkable D-Bus message.
---

One of the bugs in Weft’s sync engine was particularly easy to miss. You could draw a line in your browser, wait for the change to sync, and compare the page on the tablet with the one you’d sent. The two files were identical, down to the last byte.

But the editor could still be displaying the previous version of the page.

The distinction between what’s on disk and what’s in an open notebook is familiar to anyone who’s used two text editors on the same file. On a reMarkable, you rarely have occasion to think about the second editor. It’s a background process that can replace the page you’re writing on.

## How the editor learns about a change

The application you write in, `xochitl`, and reMarkable’s cloud sync service, `rm-sync`, share a directory under `/home/root/.local/share/remarkable/xochitl/`. They use D-Bus, a local messaging system, to tell each other about changes. A regular Weft installation stops `rm-sync` and registers its replacement, `rmsyncd`, at the address the editor already uses. This also turns off reMarkable Cloud sync. We’ll come back to running both services.

```text
name        no.remarkable.sync
object      /Synchronizer
interface   no.remarkable.sync.Synchronizer
```

Consider a notebook with a single page. We’ll abbreviate the document ID to `D` and the page ID to `P`. Here are the three files the editor needs for this example.

```text
xochitl/
├── D.metadata  name, folder
├── D.content   page order
└── D/
    └── P.rm    page ink
```

Now draw a line in the browser and rename the notebook. Weft downloads the encrypted save from [the relay](/docs/relay), decrypts it on the tablet and replaces the page and the metadata. The list of pages hasn’t changed, so there’s no reason for the editor to reread `D.content`.

Here’s the signal Weft sends on a recent Paper Pro. In this example `bytes` converts a string to UTF-8 bytes.

```text
SIGNAL documentFinished
(ay)(aay)(aay)

id       (bytes(D),)
changed  ([
  bytes(D + "/" + P + ".rm"),
  bytes(D + ".metadata")
],)
deleted  ([],)
```

The document UUID turns up three times, once as a 36-byte string, hyphens and all, and twice as part of a relative path. You don’t send the contents of either file. The editor has access to the same directory and knows which files it needs to read.

An unfortunate detail of implementing this interface is that a log of the filenames can look perfectly reasonable while the message is unusable. We’ve seen two descriptions of the list in the interface XML, `a(ay)` and `(aay)`. The difference is easiest to see with two files.

![Two ways of putting the same filenames into a D-Bus message](../figures/dbus-paths.svg)

In [D-Bus’s notation](https://dbus.freedesktop.org/doc/dbus-specification.html#type-system) `y` is a byte, `a` makes an array out of whatever follows, and parentheses make a struct. Here’s what you’d give `zbus` in Rust.

```rust
Vec<(Vec<u8>,)>    // a(ay)
(Vec<Vec<u8>>,)    // (aay)
```

With two files, the first form gives you two structs and the second gives you one. Weft [recognizes either description](https://github.com/bxff/weft/blob/main/device/rmsyncd/src/dbus.rs) but always sends the second form on the wire. One way to identify the older interface is the extra base path passed to `execute`. On that interface the list starts with the document ID itself and the service sends progress signals around `documentFinished`.

## A download that turned into an upload

A signal has no return value. The process that replaced the files can exit before it sends the signal, leaving the editor with the old page. To reproduce the bug, we needed to stop Weft in precisely that interval.

An older version of the interface happened to have a convenient way to do this. It sent progress signals during a download. We ran [the affected build](https://github.com/bxff/weft/commit/faff2e166a2086db62d3e21d8a99e3a5ed618f5b) against a local HTTP server on a Mac, with a listener standing in for the editor on a private bus. The listener killed Weft on the first progress signal. Call the original page A and the replacement B.

```text
                          before    at interruption
page on the server          B              B
page on disk                A              B
last page Weft recorded     A              A
page the editor knew of     A              A
```

On restart, Weft knew it had previously seen A and found B on disk. This is exactly what you’d expect to find if someone had been writing on the tablet while Weft was off. Weft did the sensible thing under those circumstances. It uploaded B.

The server already had B. The listener had received no notification that B was ready to read.

We ran the same experiment with [the fix](https://github.com/bxff/weft/commit/2e9ee2ba205a90449414be333ffcda350f1eeae3). These counts cover just the requests and signals after the restart.

| Build | Downloads | Uploads | Reloads |
| --- | ---: | ---: | ---: |
| `faff2e16` | 0 | 1 | 0 |
| `2e9ee2ba` | 1 | 0 | 1 |

Weft already recorded downloads in progress for new pages. [Extending that bookkeeping to replacements](https://github.com/bxff/weft/pull/190) let it recognize its own write, retry the download and notify the editor. Checking the files alone would have passed on either build. The listener gave us a way to test the notification independently, an example of the value of controlling the timing of failures that [Dropbox describes in its sync engine retrospective](https://dropbox.tech/infrastructure/rewriting-the-heart-of-our-sync-engine).

## What if you kept writing?

Suppose you dot an i after B reaches the tablet. We’ll call the resulting page C. Repeating the download unconditionally would wipe out the dot.

[Today Weft writes down what it intends to install](https://github.com/bxff/weft/blob/main/device/rmsyncd/src/encrypted/delivery.rs) before replacing anything. It checks for `D.lock` and `D.dirty` and waits for 600 ms of quiet after a native write. To replace a page, Weft writes a temporary file in the same directory, syncs it, checks the old page again, renames the temporary file and syncs the directory.

A rename takes care of one file. The tablet can still turn off between replacing `P.rm` and `D.metadata`. Suppose it does. Here’s what Weft could find on restart, after you’ve dotted the i.

| | On disk | In the interrupted download |
| --- | --- | --- |
| Page | C, including the dot | B |
| Notebook name | Old name | New name |
| Page hash in `.tree` | Hash of A | Kept locally |

The tablet keeps a [file index called `.tree`](https://github.com/bxff/weft/blob/main/device/rmsyncd/src/store.rs). If we judged by that index alone, we’d think the tablet still had A. If we judged by the page alone, we’d miss the rename.

Weft checks whether it can account for the older hash, the page it was installing and the extra stroke. When it can, it leaves C in place, finishes the rename and updates the index. For that first reload only `D.metadata` belongs in the list of changed paths. The editor already knows about the dot. Weft still has to record it in the notebook’s history.

What if the hash in the index doesn’t match any page Weft can account for? The new page and name may already be on disk. [Weft leaves the index entry alone](https://github.com/bxff/weft/blob/main/e2e/tablet-delivery.e2e.ts), keeps the delivery pending and sends no reload.

The [restart test](https://github.com/bxff/weft/blob/main/device/rmsyncd/src/encrypted/worker/tests/installation/crash.rs) actually stops a child process between these writes. After recovery we let the worker run again and check for an extra reload. Waiting a second and hearing nothing would be a poor test of that. What if the listener on the bus had disconnected?

Instead the test sends a message called [`TestBarrier`](https://github.com/bxff/weft/blob/main/device/rmsyncd/src/dbus/tests.rs) on the same connection. It has to be the next signal the listener gets. An extra reload arrives ahead of it. A broken connection never delivers it. Either fails the test.

## Sync in the other direction

When you draw on the tablet, the editor can ask the sync service to run. Here’s an example from [the D-Bus tests](https://github.com/bxff/weft/blob/main/device/rmsyncd/src/dbus/tests.rs).

```text
D = 11111111-1111-4111-a111-111111111111

execute (asasasb)
    ([D], [], [], false)
reply ()
```

The request names the notebook. It says nothing about which page changed. Weft has to inspect the files anyway, and the editor can replace a file by renaming another one over it. A watch on the original file would miss subsequent writes to its replacement.

Weft [watches the containing directories](https://github.com/bxff/weft/blob/main/device/rmsyncd/src/watch.rs). A single save can produce several events and sometimes an entire directory arrives in one go. We collect the affected document IDs until there’s been a 120 ms gap, or a second has elapsed. Weft checks that the files stayed put while it read them and works out what changed.

On a v6 page the line has an ID. Part of it is a small number which you look up in the page’s table of authors to get a UUID. The other part is a clock. This matters even for something as simple as erasing that line. A later save can tell us which line was erased after the points that made up the line are gone. It also means we can recognize the same line if another tablet gets a copy with a different number for that author.

Weft signs and encrypts the changes locally before uploading them. That entire process can run without a call to [`execute`](https://github.com/bxff/weft/blob/main/device/rmsyncd/src/dbus/current.rs). With paired sync disabled, these two lines are enough to answer the call.

```rust
let _ = (conn, header);
Ok(())
```

## The last pen stroke

One of our tests [saves a page six times](https://github.com/bxff/weft/blob/main/device/rmsyncd/tests/pen_workload.rs), waiting each time for Weft to record the new ink. Then it writes the page 40 more times, sleeping 35 ms between writes. In one run the final page was exactly right. The log also said the notebook was pending.

We could reproduce it with two writes. Start with a blank page. Rename the notebook, then replace the page with a recording of some handwriting.

```text
xochitl                   Weft
rename the notebook
                          check file identities, sizes and times
replace P.rm
                          read the new name
                          skip P.rm
                          check the files again
                          find that P.rm has changed
```

Why skip the page? At the time of the first check, only the name had changed. Reading an entire notebook every time someone renames it would be expensive. The second check caught the change to the file we’d skipped, so Weft threw away the scan. The next scan should pick up both changes.

Trying to reconstruct a large, unreadable notebook several times a second can keep a tablet busy indefinitely. The [worker](https://github.com/bxff/weft/blob/main/device/rmsyncd/src/encrypted/worker.rs) backs off for two minutes after certain read errors. We’d accidentally put “someone is still writing” in that category.

A new write could wake the worker almost immediately. Even if you stopped writing, a [periodic scan](https://github.com/bxff/weft/blob/main/device/rmsyncd/src/encrypted.rs) would usually get there first. With file notifications enabled, each notebook gets a turn once a minute. Without them, it gets one every five seconds. In the test the next write was just 35 ms away.

We now treat a file that changed during a read like a busy file. If the tablet is still writing, Weft waits out the quiet period. Otherwise the first retry is due in 250 ms. That delay can grow to five seconds if the same condition persists.

The [regression test](https://github.com/bxff/weft/blob/main/device/rmsyncd/src/encrypted/worker/tests.rs) withholds the last notification altogether. It checks that Weft saved nothing from the interrupted scan, gives the worker two seconds to wake up, then looks for the new name and the exact bytes of the replacement page in the same save.

## Keeping reMarkable Cloud

Running both services introduces two fairly immediate problems. They want the same name on the bus, and either can replace files the other is in the middle of updating.

[Paired mode](/docs/paired-sync) gives the stock service its own bus and its own working copy of the library. `xochitl` still talks to Weft on the system bus. The stock service still talks to reMarkable Cloud, including for notebooks you don’t sync with Weft.

Here the call to `execute` is useful. It gives Weft a reason to wake the stock service. Forwarding the request verbatim would describe changes to the wrong directory. After reconciling the two copies, [Weft requests a scan](https://github.com/bxff/weft/blob/main/device/rmsyncd/src/paired.rs) of the stock service’s own directory.

```text
execute (asasasb)                ([], [], [], false)
reply                           ()
syncStatusChanged (i)s          (0,), …
syncStatusChanged (i)s          (1,), …
```

The empty reply just means the call returned. `0` means busy and `1` means success. Values from `2` through `9` end the batch with an error. We start listening before making the call and ignore statuses up to the reply, otherwise we can end up counting the previous sync’s success twice.

We used to give the whole batch 90 seconds. On one tablet, a minute into the transfer, the service reported 3.4 MB out of 10.7 MB. Thirty seconds later Weft stopped it. The service had done exactly what we asked. It had no way to report a completed sync after we’d stopped it.

The [listener](https://github.com/bxff/weft/blob/main/device/rmsyncd/src/paired/batch.rs) now measures 90 seconds **without progress**. A document advancing buys it time. Repeating the same message doesn’t. If we interrupt a batch, we need to establish that the writer has exited and check the files again. We can then ask for another scan. We still need a successful reply and a saved index before installing anything into that copy.

There’s a small catch to running two copies. After a download, `rm-sync` can leave an empty file called `D.dirty` next to the notebook. When `xochitl` gets the update or loads the entry, it looks for that file and removes it. On the side where you write, Weft waits.

Who removes it in the second directory? Nobody. We once waited there too. Restarting Weft just found the same empty file.

Now [the paired scan](https://github.com/bxff/weft/blob/main/device/rmsyncd/src/encrypted/library/mirror.rs) waits for the private service to stop. It records the marker’s identity, checks the actual notebook and checks the marker again before letting the service run. An empty marker can sit next to a half-downloaded PDF. In that case Weft keeps the pieces it has and lets the service fetch the rest. A `.lock` still stops the write on either side.

You can reproduce the two-file signal with [the wire test](https://github.com/bxff/weft/blob/main/device/rmsyncd/src/dbus/tests.rs). It starts a private bus and skips the check if `dbus-daemon` is missing.

```sh
command -v dbus-daemon &&
cargo test --manifest-path device/Cargo.toml --locked \
  -p rmsyncd --bin rmsyncd \
  dbus::tests::current_profile_emits_only_the_exact_committed_paths \
  -- --exact --nocapture
```

You can also reproduce the page change during a scan, without a tablet.

```sh
cargo test --manifest-path device/Cargo.toml --locked \
  -p rmsyncd --bin rmsyncd \
  encrypted::worker::tests::changing_ink_during_capture_retries_without_another_file_event \
  -- --exact --nocapture
```

These tests tell us what reached the listener and what made it into the journal. They stop one step short of where we started. To check that the line actually appears, leave the notebook open on the tablet, draw in the browser and watch the screen without turning the page.

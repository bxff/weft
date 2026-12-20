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

Consider a notebook with a single page. We'll abbreviate the document ID to `D` and the page ID to `P`. Here are the three files of interest.

```text
D.metadata       name, parent folder, …
D.content        the pages and their order
D/
    P.rm         ink on the page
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

The same UUID turns up three times. Once as a 36-byte string, hyphens and all, and twice as part of a relative path. You don’t send the contents of either file. The editor has access to the same directory and knows which files it needs to read.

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

[The current implementation](https://github.com/bxff/weft/blob/main/device/rmsyncd/src/encrypted/delivery.rs) records what it’s about to install before it replaces anything. It checks for `D.lock` and `D.dirty` and waits for 600 ms of quiet after a write. For a page it writes a temporary file in the same directory, syncs it, checks the file it’s replacing, renames it and syncs the directory. Then it checks for activity again before sending the signal. There’s a reason we need both checks. The rename takes care of one file. The tablet can still turn off between replacing `P.rm` and `D.metadata`.

On a retry, if Weft can establish that C continues from B, it can leave C alone, leave that path out of the reload and pick up the dot on the next read. If it can’t, it leaves the newer file in place. Weft can withdraw a delivery that contains only this page. If the delivery includes other files, it waits. Where the tablet has [a hash in its `.tree` file](https://github.com/bxff/weft/blob/main/device/rmsyncd/src/store.rs), we also check it against the versions on either side of the replacement.

## Sync in the other direction

When you draw on the tablet, the editor can ask the sync service to run. Here’s an example from [the D-Bus tests](https://github.com/bxff/weft/blob/main/device/rmsyncd/src/dbus/tests.rs).

```text
D = 11111111-1111-4111-a111-111111111111
P = 22222222-2222-4222-a222-222222222222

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

The empty reply just means the call returned. `0` means busy and `1` means success. Values from `2` through `9` end the batch with an error. We start listening before making the call and ignore statuses up to the reply, otherwise we can end up counting the previous sync’s success twice. After 90 seconds without a final status Weft stops the worker and checks the files before bringing changes back.

You can reproduce the two-file signal with [the wire test](https://github.com/bxff/weft/blob/main/device/rmsyncd/src/dbus/tests.rs). It starts a private bus and skips the check if `dbus-daemon` is missing.

```sh
command -v dbus-daemon &&
cargo test --manifest-path device/Cargo.toml --locked \
  -p rmsyncd --bin rmsyncd \
  dbus::tests::current_profile_emits_only_the_exact_committed_paths \
  -- --exact --nocapture
```

The test checks exactly which paths the listener received. That’s as far as a test on a Mac can take us. For the last step, leave the notebook open on a tablet, draw the line in a browser and watch it appear without turning the page.

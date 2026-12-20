---
title: How reMarkable sync works over D-Bus
date: 2026-12-20
description: Weft downloaded a page, wrote it to the right place, then uploaded it straight back. The one thing it forgot to do was tell the editor.
coverAlt: Blue signal paths converge on a reMarkable D-Bus message.
---

Weft had downloaded the page correctly. I could read the file back and see the new ink. For some reason it never sent the editor the message to read that file again. If you already had the page open on your reMarkable, you could still be looking at the old one.

The funny bit was what happened if you restarted the sync service. It **uploaded** the page.

I could reproduce this on my Mac without a reMarkable. That probably needs a bit of explaining.

## The two programs on the tablet

The app you write in is called `xochitl`. If you open a notebook, put the tablet in airplane mode and draw a line, `xochitl` can save the line just fine. It’s another program, `rm-sync`, that talks to reMarkable Cloud.

The two programs talk to each other over D-Bus. If you’ve used D-Bus on Linux before, these are the three names you’d need to follow along.

```text
service     no.remarkable.sync
object      /Synchronizer
interface   no.remarkable.sync.Synchronizer
```

I’ll call the notebook `D` and the page `P`. They’re both UUIDs. The only file I need for the line itself is `D/P.rm`, relative to `/home/root/.local/share/remarkable/xochitl/`. If I rename the notebook I’ll also change `D.metadata`. If I move the page up a few places I’ll change the position of `P` in `D.content`. The filename stays the same.

So if I were to implement the sync side of this interface, where do I get the data to upload? There’s a method called `execute`. This is [a call we make in the test](https://github.com/bxff/weft/blob/main/device/rmsyncd/src/dbus/tests.rs), with the types written out.

```text
D = 11111111-1111-4111-a111-111111111111
P = 22222222-2222-4222-a222-222222222222

METHOD_CALL execute (asasasb)
  ([D], [], [], false)
METHOD_RETURN <empty>
```

Those are three arrays of strings and a boolean, all in one struct. You get the ID of the document. You don’t even get the ID of the page I drew on.

In the standard Weft install, I stop the stock service and have Weft’s `rmsyncd` take its name on the system bus. That pauses reMarkable Cloud. The editor stays exactly where it is.

The [implementation of `execute`](https://github.com/bxff/weft/blob/main/device/rmsyncd/src/dbus/current.rs) in this mode does practically nothing. Weft would happily sync that line if the editor never called it.

I [watch the directory](https://github.com/bxff/weft/blob/main/device/rmsyncd/src/watch.rs) instead. Watching `P.rm` itself works right up until the editor saves to a temporary file and renames it over the one I’m watching. Sometimes a whole directory moves into place. The watcher collects the affected notebook IDs and waits for a 120 ms gap in the events, up to a second. By then we usually have several notifications for the same notebook and only have to read it once.

For a notebook you sync, Weft checks that the files stayed put during the read, records the edit locally, signs and encrypts the save and uploads it. The browser can now [fetch the change](/docs/sync).

## Going the other way

Draw a second line in the browser and rename the notebook. Weft on the tablet gets the encrypted save and works out the new contents of `D/P.rm` and `D.metadata`. We want the editor to pick up both changes while the notebook is still open.

Here’s the message Weft sends to do that. I’m writing `bytes` for the UTF-8 bytes and using a trailing comma for a struct with one field.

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

There are three copies of the notebook ID in this message. Once on its own and twice in the paths. The first is 36 bytes long, hyphens included. The filenames are relative to the library. If I’d only drawn the line, the changed list would contain just `D/P.rm`.

I want to spend a minute on the parentheses around the second argument. On some versions, looking at the interface description would lead you to send `a(ay)`. Weft sends `(aay)`.

![The same two paths encoded two different ways](../figures/dbus-paths.svg)

In a [D-Bus signature](https://dbus.freedesktop.org/doc/dbus-specification.html#type-system), `y` means a byte, `a` means an array of the next thing and parentheses group the contents of a struct. Here’s how the two would look in Rust using `zbus`.

```rust
// a(ay)    Each filename gets its own struct.
Vec<(Vec<u8>,)>

// (aay)    The whole list gets one struct.
(Vec<Vec<u8>>,)
```

It’s easy to miss if all you’re logging are the filenames. Weft [recognises both descriptions](https://github.com/bxff/weft/blob/main/device/rmsyncd/src/dbus.rs) in the stock binary. It sends the second form on the current interface. There’s also an older interface where `execute` takes an extra string for a base path. On that one, Weft sends progress signals around `documentFinished` and puts the document ID itself at the start of the changed list.

That extra progress signal turned out to be quite handy for reproducing the bug.

## Killing Weft at exactly the wrong time

I ran the old daemon against a local HTTP server, a temporary notebook directory and a private D-Bus. A second process could listen to the bus and kill the daemon as soon as the first progress signal arrived. At that point I knew three things.

1. The new page was already on disk.
2. Weft’s saved index still pointed to the old page.
3. The editor hadn’t been told to reload it.

I started the daemon again with the same directory and counted the HTTP requests and D-Bus messages. These are the counts **after** the restart.

| Build | Page downloads | Page uploads | Reload signals |
| --- | ---: | ---: | ---: |
| [faff2e16](https://github.com/bxff/weft/commit/faff2e166a2086db62d3e21d8a99e3a5ed618f5b) | 0 | 1 | 0 |
| [2e9ee2ba](https://github.com/bxff/weft/commit/2e9ee2ba205a90449414be333ffcda350f1eeae3) | 1 | 0 | 1 |

The first row makes sense if you forget, for a second, that it was Weft that wrote the file. You have a local page that differs from the one you last synced. Someone must have been writing on the tablet. Better upload that first.

There was already code to remember an interrupted install of a **new** page. [The fix](https://github.com/bxff/weft/pull/190) extended that to a page you already had. That’s why the second run could recognise its own write and finish the download. The most useful number in that table is the last 1. The server and the disk agreed even on the broken build.

This was the older HTTP sync path. I didn’t have a copy of the editor running on the Mac. What I could measure was whether a listener received the right path. A D-Bus signal doesn’t give you a reply saying the screen repainted.

## What if you keep writing?

In [the current encrypted version](https://github.com/bxff/weft/blob/main/device/rmsyncd/src/encrypted/delivery.rs) we record the delivery before replacing the files. For an existing page we write and sync a temporary file in the same directory, recheck the old file, rename the new one into place and sync the directory. That’s atomic for one file. The tablet can still turn off between the rename of the page and the rename of the metadata.

There’s a more interesting case. Say I put a dot over an i on the tablet just after Weft installed the page. The page I’m about to tell the editor to reload may already have changed again.

Weft waits for 600 ms of quiet after the last write it noticed. It leaves a notebook alone while the editor has a `D.lock` or `D.dirty` file. On a retry, if the pen marks are a continuation of what Weft installed, it can leave the newer page alone, omit that path from the reload and pick up the dot on the next read. If it can’t establish that, it leaves the newer file in place. It can withdraw a single-page delivery. A delivery with other files still has to wait. If there’s a hash in [the tablet’s `.tree` file](https://github.com/bxff/weft/blob/main/device/rmsyncd/src/store.rs), that has to agree with either the old page or the new one as well.

## Running both sync services

I said earlier that Weft could ignore `execute`. There’s one exception. On Paper Pro we also have an experimental [paired mode](/docs/paired-sync). There are two working copies of the library. Weft owns the name on the system bus and the stock program owns it on a second, private bus. The stock program can sync the whole library to reMarkable Cloud, including notebooks you leave out of Weft.

The editor’s request is useful as a hint that there’s work to do. Its list of files describes the wrong directory though. After reconciling the private copy, Weft [asks the stock process](https://github.com/bxff/weft/blob/main/device/rmsyncd/src/paired.rs) to do its own scan. Here’s one successful sequence, with the status strings left out.

```text
execute (asasasb)
  ([], [], [], false)
METHOD_RETURN <empty>
syncStatusChanged (i)s
  (0,), …
syncStatusChanged (i)s
  (1,), …
```

Weft starts listening **before** the method call and ignores status messages through the method reply. Otherwise the success from the last sync could finish this one. A 0 means the worker is busy, 1 means success and 2 through 9 end the batch unsuccessfully. After 90 seconds without a final status, Weft has to stop the worker and check the files before bringing changes back.

That’s how you can already see your line in the browser while the reMarkable app is still waiting for it.

To check the actual message, run the [test I used for the current interface](https://github.com/bxff/weft/blob/main/device/rmsyncd/src/dbus/tests.rs). Run it from a Weft checkout. A passing run prints no message body. The first command matters because the test skips the wire check if `dbus-daemon` is missing.

```sh
command -v dbus-daemon &&
cargo test --manifest-path device/Cargo.toml --locked \
  -p rmsyncd --bin rmsyncd \
  dbus::tests::current_profile_emits_only_the_exact_committed_paths \
  -- --exact --nocapture
```

Try swapping the two filenames in the expected list. The lengths, ID and signature will still match. You’ll see exactly which part of the message you changed.

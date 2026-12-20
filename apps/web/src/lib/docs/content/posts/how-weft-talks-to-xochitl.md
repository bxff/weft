---
title: How reMarkable sync works over D-Bus
date: 2026-12-20
description: Where does the reMarkable app get the ink you drew in a browser? I stopped Weft halfway through a download to find out what I’d missed.
coverAlt: Blue signal paths converge on a reMarkable D-Bus message.
---

If you have a reMarkable handy, open a notebook on it and draw something on the same page in Weft from your browser. There’s a small detail here which took a disproportionate amount of work to get right. You can leave the notebook open.

Getting the drawing *onto* the tablet is fairly straightforward once you can write a `.rm` file. You can even read the file back and check that the stroke you just drew is in it. Except the app on the reMarkable already read that file when you opened the notebook. How do you get it to read it again? And what happens to the stuff you’ve been writing in the meantime?

reMarkable already has to solve this for its own apps. I wanted to see how much of their implementation I could reuse.

## Who’s syncing the notebook?

There are two processes I’m interested in on the tablet. `xochitl` is the app you spend pretty much all your time in. `rm-sync` talks to reMarkable Cloud. You can stop `rm-sync` altogether and continue writing, closing notebooks and reopening them. All the files are still there under `/home/root/.local/share/remarkable/xochitl/`.

The two talk to each other over D-Bus, which is convenient because you can have an entirely different program answer the same calls. This is what the regular Weft install does. It stops `rm-sync`, so you lose reMarkable Cloud sync, and starts `rmsyncd` with the same name on the system bus.

```text
name        no.remarkable.sync
object      /Synchronizer
interface   no.remarkable.sync.Synchronizer
```

I’d expect the interesting bit of a sync service to be the method that starts a sync. It’s called [`execute`](https://github.com/bxff/weft/blob/main/device/rmsyncd/src/dbus/current.rs). If you take out the code for running both services together, this is the entire body of ours.

```rust
let _ = (conn, header);
Ok(())
```

That’s enough for the tablet to sync with Weft.

Here’s why. Say I draw a line on the tablet. I’ll use two made-up UUIDs from [the D-Bus test](https://github.com/bxff/weft/blob/main/device/rmsyncd/src/dbus/tests.rs) for the document and page, and abbreviate them to `D` and `P`. This is an example of what a request for that document looks like.

```text
D = 11111111-1111-4111-a111-111111111111
P = 22222222-2222-4222-a222-222222222222

execute (asasasb)
    ([D], [], [], false)
reply ()
```

Three lists of strings and a boolean. We got the document ID. We still have to go through the files to figure out which page changed, let alone what was drawn on it. We can do that whether or not we get the call.

```text
D.metadata       name, parent folder, …
D.content        the pages and their order
D/
    P.rm         the page I drew on
```

Move the page from the end of the notebook to the beginning and `P.rm` keeps its name. Draw on it and the *name* stays the same again, but you might now have a different file. `xochitl` can write out a temporary file and rename it over the old one. If you were watching the original file, good luck finding out about the **next** stroke.

So [the watcher](https://github.com/bxff/weft/blob/main/device/rmsyncd/src/watch.rs) watches directories. A single save can produce several events and sometimes an entire directory arrives in one go. We collect the affected document IDs until there’s been a 120 ms gap, or a second has elapsed. Weft checks that the files stayed put while it read them and works out what changed.

On a v6 page the line has an ID. Part of it is a small number which you look up in the page’s table of authors to get a UUID. The other part is a clock. This matters even for something as simple as erasing that line. A later save can tell us which line was erased after the points that made up the line are gone. It also means we can recognise the same line if another tablet gets a copy with a different number for that author.

Weft records the change locally, signs and encrypts it and sends it to [the relay](/docs/relay). There’s no D-Bus traffic between the tablet and your browser. Everything so far that’s involved D-Bus has happened on the tablet.

## The call in the other direction

Now I draw a second line in my browser and rename the notebook. Weft on the tablet downloads the save, decrypts it and updates two files. This is where I actually need D-Bus.

Here’s the message from the same test, written out with `bytes` for a UTF-8 string converted to bytes. The trailing commas are intentional.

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

There’s a particularly annoying detail if you’re trying to implement this yourself. One of the interface descriptions you’ll come across for the list of changed paths says `a(ay)`. What we send is `(aay)`. Both look something like `["D/P.rm", "D.metadata"]` if you print the paths.

![Two ways of putting the same filenames into a D-Bus message](../figures/dbus-paths.svg)

In [D-Bus’s notation](https://dbus.freedesktop.org/doc/dbus-specification.html#type-system) `y` is a byte, `a` makes an array out of whatever follows, and parentheses make a struct. Here’s what you’d give `zbus` in Rust.

```rust
Vec<(Vec<u8>,)>    // a(ay)
(Vec<Vec<u8>>,)    // (aay)
```

With two files the first one gives you two structs and the second gives you one. Weft [looks for both signatures](https://github.com/bxff/weft/blob/main/device/rmsyncd/src/dbus.rs) when identifying the interface in the stock binary. There’s also an older one where `execute` takes a base path, the list starts with the document ID itself and you get a couple of progress signals around `documentFinished`.

I ended up using one of those signals to reproduce an old Weft bug.

## A download that turned into an upload

I checked out [the version before the fix](https://github.com/bxff/weft/commit/faff2e166a2086db62d3e21d8a99e3a5ed618f5b) and ran it on my Mac. This was before the encrypted relay, so a local HTTP server, a directory with a notebook in it and a private D-Bus were enough. I could pretend to be the editor by listening for the same signals it would have received.

I gave the server a newer copy of a page that was already on disk. As soon as Weft sent the first progress signal I killed it. This gave me a fairly reliable way of stopping it in a window I’d otherwise have a hard time hitting.

```text
                          before    when I killed it
page on the server          B              B
page on disk                A              B
last page Weft recorded     A              A
page the editor knew of     A              A
```

Then I started Weft again without touching anything else. I did the same thing with [the next build](https://github.com/bxff/weft/commit/2e9ee2ba205a90449414be333ffcda350f1eeae3). These are the requests and signals I got **after restarting**.

| Build | Downloads | Uploads | Reloads |
| --- | ---: | ---: | ---: |
| `faff2e16` | 0 | 1 | 0 |
| `2e9ee2ba` | 1 | 0 | 1 |

Look at the middle two rows of the first table. How do you distinguish that from someone opening page A on the tablet and writing on it while Weft was off? In either case you last saw A, you now see B and you should probably get those changes off the device before replacing the file.

Weft already kept track of interrupted downloads if it was creating a page. [I’d missed the case where the page existed](https://github.com/bxff/weft/pull/190). Once it remembered that it was in the middle of replacing A with B it could retry the download and send the signal. A test that compared the contents of the two files at the end would have passed on both builds.

This is one of the things I liked about [Dropbox’s write-up of their sync engine](https://dropbox.tech/infrastructure/rewriting-the-heart-of-our-sync-engine). Having control over when something happens makes a fairly obscure bug easy to reproduce. In this case I could do it without the tablet. What I could measure on the Mac was the message delivered to my listener. There’s no reply to a signal telling me that a particular pixel on the screen changed.

## What if I was actually writing on the tablet?

Suppose I’ve received B and I put a dot over an i before Weft gets to send the signal. By the time it retries, my page is C. Downloading B again would be a fairly terrible fix.

[The current implementation](https://github.com/bxff/weft/blob/main/device/rmsyncd/src/encrypted/delivery.rs) records what it’s about to install before it replaces anything. It checks for `D.lock` and `D.dirty` and waits for 600 ms of quiet after a write. For a page it writes a temporary file in the same directory, syncs it, checks the file it’s replacing, renames it and syncs the directory. Then it checks for activity again before sending the signal. There’s a reason we need both checks. The rename takes care of one file. The tablet can still turn off between replacing `P.rm` and `D.metadata`.

On a retry, if Weft can establish that C continues from B, it can leave C alone, leave that path out of the reload and pick up my dot on the next read. If it can’t, it leaves the newer file in place. A single-page delivery can be withdrawn. With other files outstanding it has to wait. Where the tablet has [a hash in its `.tree` file](https://github.com/bxff/weft/blob/main/device/rmsyncd/src/store.rs), we also check it against the versions on either side of the replacement.

## Keeping reMarkable Cloud

There’s one place where that almost empty `execute` method does something useful. I wanted to be able to run both services on a Paper Pro. Both want the same bus name and both would quite reasonably assume they can replace the file I’ve been writing on.

[Paired mode](/docs/paired-sync) gives the stock service its own bus and its own working copy of the library. `xochitl` still talks to Weft on the system bus. The stock service still talks to reMarkable Cloud, including for notebooks you don’t sync with Weft.

If I get an `execute` request from the editor I now know I should wake up the other service. Passing on the arguments verbatim would be wrong though. They describe the editor’s directory. The stock service has a different one, so after reconciling the two copies [Weft asks it to do a scan](https://github.com/bxff/weft/blob/main/device/rmsyncd/src/paired.rs). A successful exchange can look like this.

```text
execute (asasasb)                ([], [], [], false)
reply                           ()
syncStatusChanged (i)s          (0,), …
syncStatusChanged (i)s          (1,), …
```

The empty reply just means the call returned. `0` means busy and `1` means success. Values from `2` through `9` end the batch with an error. We start listening before making the call and ignore statuses up to the reply, otherwise we can end up counting the previous sync’s success twice. After 90 seconds without a final status Weft stops the worker and checks the files before bringing changes back.

That’s quite a lot of machinery for the second line I drew. You can see it in the browser, have it saved on the tablet, and still be waiting for it in reMarkable’s desktop app. Each of those steps has its own idea of what “finished” means.

If you want to play with the message itself, this [test](https://github.com/bxff/weft/blob/main/device/rmsyncd/src/dbus/tests.rs) starts its own bus. You’ll need `dbus-daemon` installed or it skips the wire check.

```sh
command -v dbus-daemon &&
cargo test --manifest-path device/Cargo.toml --locked \
  -p rmsyncd --bin rmsyncd \
  dbus::tests::current_profile_emits_only_the_exact_committed_paths \
  -- --exact --nocapture
```

Try changing `&[PAGE, META]` in the assertion to `&[META, PAGE]`. The ID, the signature, even the number of bytes in the message are all still right. You’ll now have a failing test.

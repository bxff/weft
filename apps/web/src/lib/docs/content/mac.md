---
title: Weft on a Mac
description: Read downloaded notebooks and PDFs, draw in a local draft and send one page back through reMarkable.
---

The reMarkable desktop app keeps a copy of your downloaded notes on your Mac. Weft opens those files in your browser. You can try it without a Weft account, a USB cable or Developer Mode.

## Start the Mac preview

Open the reMarkable desktop app and let **Settings → Cloud → Check sync** finish. Sync works both ways, one page at a time. It isn’t live.

This preview runs from the [Mac preview source](https://github.com/bxff/weft/tree/9e4a5973cb38aa68fdfb1137dca0590d4c43bbe2). It needs [Bun](https://bun.sh/), [Rust with rustup](https://rustup.rs/) and [Node.js](https://nodejs.org/) 22.12 or later. It doesn't need a global Weft install. The published CLI 0.1.16 predates the Mac preview.

From the root of the checkout, run these commands once.

```sh
bun install --frozen-lockfile
sh device/revisions/build.sh
bun run --cwd apps/cli build
```

To open your library in a browser, run this from the same folder.

```sh
node apps/cli/dist/cli.js mac
```

Keep Terminal open while you work. Press **Control-C** to stop.

## Open your library

Choose a library if the desktop app has downloaded notes for more than one account. Search by name or open a folder. The page menu jumps to any page. After a sync, choose **Refresh** to reread the desktop copy.

Add `--read-only` to browse without editing or `--no-open` to choose a different browser. The address printed in Terminal grants access to this local session. Keep it private.

## Send a drawing to your tablet

Start on a spare page. A pen mark saves a **Draft on this Mac**. Up to this point the file in reMarkable is unchanged.

1. Check that the page in the desktop app is up to date. Quit reMarkable with **⌘Q** so it can't save over your drawing.
2. In Weft, choose **Send page** and confirm the notebook and page number. This replaces the local drawing for just that page. Weft keeps the original.
3. Reopen reMarkable. Choose **Settings → Cloud → Check sync**. In Weft, refresh the page.
4. **Seen by reMarkable** means the desktop app has indexed that drawing. Open the page on the tablet to check delivery. A file that [no longer syncs through reMarkable](https://support.remarkable.com/s/article/Using-reMarkable-without-a-subscription) can stay on the Mac.

The preview was tested with reMarkable 3.27.2 on macOS 15.7.8. It depends on the desktop app's local file layout. A new app version can change what Weft can open or send.

## When a page changes

If another device changed the drawing while you were editing, **Two copies** shows the desktop page and keeps your draft separate. Choose **Download draft** to save its native `.rm` file. **Keep desktop copy** archives the draft on the Mac. You can then edit the desktop copy.

If a second window saves first, select **Download unsaved drawing** before reloading. **Reload saved page** lets you discard this window’s changes and open the saved version.

If Weft says **Review handoff**, keep reMarkable closed. Copy the page folder under `~/Library/Application Support/Weft/Mac/` somewhere safe. The send folder contains `original.rm` for the drawing Weft initially read and `exchange.rm` for the file that was actually replaced. These can differ if another app saved at the same time. A previously blank page has no original drawing. Keep `draft.json` with the copies, since it holds the editable shapes.

If sending is unavailable, finish **Check sync** in reMarkable, quit it and refresh in Weft. Weft checks the drawing, page list and paper against the local sync index. It leaves uncertain drafts on this Mac.

## What stays on this Mac

The browser connects to a server on this Mac. The companion reads the files the desktop app downloaded. It doesn't sign in to reMarkable or upload a library to Weft. reMarkable handles its own cloud connection.

Drafts, editable shapes and originals are ordinary local files under `~/Library/Application Support/Weft/Mac/`, grouped by library, document and page. Back up that folder before moving Macs. A downloaded `.rm` contains the native drawing alone. The original PDF, photo files and Weft's editable shapes are separate.

Sending supports recent notebook and PDF pages without photo dependencies. EPUBs, older ink and pages with missing PDF backgrounds open for viewing where possible. Some paper templates aren't shown. For continuous Weft sync and shared history, use [tablet setup](/docs#connect-your-tablet).

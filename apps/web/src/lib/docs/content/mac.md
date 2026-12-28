---
title: Try Weft on Mac
description: Edit a page from the reMarkable desktop app in your browser. Keep the draft on your Mac or send it back to your tablet.
---

Weft opens the same files the official reMarkable desktop app downloads to your Mac. If you’ve already downloaded a notebook or PDF, you can edit it in your browser without signing in to Weft, importing it again or turning on Developer Mode.

**Sync is manual.** Your edits start as a draft on your Mac. When you choose **Send page**, Weft updates that page in the desktop app’s local copy. The official app uses your existing reMarkable account to sync the change back to the same page on your tablet.

## Open your first notebook

Open a notebook in the reMarkable app on your Mac. Once it downloads, close the notebook and choose **Settings → Cloud → Check sync**.

<!-- mac-source -->
The first install builds Weft on your Mac. Check that you have the [build tools](/docs/tools#build-try-weft) first. You’ll need the Xcode Command Line Tools with Swift 6, Bun, Rust with rustup and Node.js 22.12 or later.
<!-- /mac-source -->

Paste this command into Terminal and press Return.

```sh
curl -fsSL https://weft.page/mac.sh | sh
```

Your library opens in a browser tab. Search for the notebook and open a page. If the desktop app has files from more than one account, choose a library first.

The command installs **Try Weft** in `~/Applications`. Running it again opens the same app. You can also open it from Finder or click its Dock icon.

## Send a page back to your tablet

Draw a line in the margin and wait for **Draft on this Mac**. You can stop here or send that page to your tablet.

1. Quit the reMarkable desktop app with **⌘Q**. If you just close the window, the app can still save over your edit.
2. In Weft, choose **Send page**. Check the notebook name and page number, then confirm. Weft replaces the drawing on that page and keeps the original on your Mac.
3. Reopen reMarkable and choose **Settings → Cloud → Check sync**. When it finishes, open the page on your tablet.

After you click **Refresh page** in Weft, **Seen by reMarkable** means the desktop app has the drawing. The tablet may still be catching up.

## Bring tablet edits into Weft

Close the notebook on your tablet and let it sync. On your Mac, run **Check sync** in reMarkable. In Weft, choose **Refresh** in the library or **Refresh page** if the page is already open.

## If a page looks different

**Two copies.** The page changed in reMarkable while you had a draft. Weft shows the desktop copy. Choose **Download draft** to keep your drawing as an `.rm` file. Choose **Keep desktop copy** to archive the draft and continue editing the desktop page.

**Not saved.** Keep the tab open. Choose **Download unsaved drawing** before reloading or quitting. If another tab saved first, **Reload saved page** replaces the edits in this tab with the saved copy.

**Review handoff.** The page changed while Weft was sending it. Leave reMarkable closed. Download the draft and [back up the page files](#where-your-edits-live) before changing anything else.

## If a page won’t sync

- **Send page is unavailable.** Finish **Check sync** in reMarkable, quit the app and refresh the page in Weft. If Weft still can’t verify the page, the draft stays on your Mac.
- **The drawing only appears on your Mac.** Check that the notebook still [syncs through reMarkable](https://support.remarkable.com/s/article/Using-reMarkable-without-a-subscription).
- **The page opens read-only.** Weft can’t send EPUB pages or drawings that depend on photos. Older pages and PDFs with missing backgrounds may open read-only. Some paper templates are unavailable.

For live sync and shared history, [connect your tablet directly to Weft](/docs#connect-your-tablet).

## Where your edits live

Your browser connects directly to your Mac. Weft doesn’t upload this library to its servers. The desktop app syncs through reMarkable Cloud.

In Finder, press **⇧⌘G** and paste `~/Library/Application Support/Weft/Mac/`. Back up this folder to keep your drafts, editable shapes and original drawings. An exported `.rm` file contains the drawing alone.

If you’re recovering a page, keep the entire page folder. `draft.json` contains the editable draft. `original.rm` holds the drawing Weft first saw and `exchange.rm` holds the drawing it replaced. These can differ if the page changed during a send. A blank page may have neither file.

To quit, select **Try Weft** in the Dock and press **⌘Q**. To uninstall, move the app from `~/Applications` to the Trash. Your drafts stay in the folder above.

## Installation help

If Terminal asks for developer tools, follow the [source build](/docs/tools#build-try-weft) instructions. You’ll also find the command for browsing in read-only mode there.

We tested the preview with reMarkable 3.27.2 on macOS 15.7.8. Changes to how the desktop app stores files can affect which pages Weft can open or send.

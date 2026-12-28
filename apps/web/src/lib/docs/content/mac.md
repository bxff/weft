---
title: Try Weft for macOS
description: Edit the notebooks and PDFs already on your Mac and send a page back through the official reMarkable app.
---

The macOS trial opens the notebooks and PDFs the official reMarkable desktop app has already downloaded. You can try the editor on your own notes without signing in to Weft or turning on Developer Mode.

**Your edits start as local drafts.** Weft downloads the editor into your browser. Your notebook, PDF and drafts stay on your Mac. Weft doesn’t upload them to its servers. If you send a page back, the official app syncs it through reMarkable Cloud using your existing reMarkable account.

## What’s different on Mac?

| | Try Weft for macOS | Weft on your tablet |
|---|---|---|
| Library | Files downloaded in the desktop app | Notebooks synced directly from the tablet |
| Sync | Manually send or refresh a page | Edits sync automatically when connected |
| History | Local drafts and the original drawings | Shared history, restore and branches |
| Sharing | Drafts stay on this Mac | Share a preview or invite someone to edit a branch |

For live sync, [connect your tablet to Weft](/docs#connect-your-tablet). Send any drafts you want on the tablet first. Installing Weft on the tablet won’t copy drafts from your Mac.

## Open your first notebook

1. Open the notebook or PDF in the official reMarkable desktop app. Wait for it to download.
2. Close the notebook and choose **Settings → Cloud → Check sync** in reMarkable.
3. Open Terminal on your Mac, paste the command below and press Return.

```sh
curl -fsSL https://weft.page/mac.sh | sh
```

Your browser opens the library at `127.0.0.1`, a local address on your Mac. Leave Terminal open while you work. To stop Weft, wait for your draft to save and press **Control+C** in Terminal. Run the same command next time.

The command downloads Weft and a private copy of Node.js for Apple silicon or Intel. It checks both downloads and starts a temporary web server that only this Mac can reach. It adds nothing to Applications and doesn’t change your system tools.

Search for your notebook and open a page. If the desktop app has downloaded notes from more than one account, choose a library first.

The Terminal command needs an internet connection to start. When you open your first page, your browser downloads the editor from `weft.page`. You can keep editing offline while the local server runs and the browser has a cached copy. If the browser clears the cache, reconnect and reopen the page. Your drafts stay on disk.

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

## Where your edits live

In Finder, press **⇧⌘G** and paste `~/Library/Application Support/Weft/Mac/`. Back up this folder to keep your drafts, editable shapes and original drawings. An exported `.rm` file contains the drawing alone.

If you’re recovering a page, keep the entire page folder. `draft.json` contains the editable draft. `original.rm` holds the drawing Weft first saw and `exchange.rm` holds the drawing it replaced. These can differ if the page changed during a send. A blank page may have neither file.

## Troubleshooting

If the library is empty, open the notebook in the reMarkable desktop app and wait for the download to finish. Then choose **Refresh** in Weft.

If you closed Terminal or restarted your Mac, run the command again and use the new tab. Each session has a different private address.

To remove the cached downloads, stop Weft and move `~/Library/Caches/page.weft.mac` to the Trash. Your drafts stay in the separate Application Support folder. Developers can also [build from source or run in read-only mode](/docs/tools#build-try-weft).

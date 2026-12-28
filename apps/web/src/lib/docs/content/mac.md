---
title: Try Weft for macOS
description: Try the editor on a page from the reMarkable desktop app before installing Weft on your tablet.
---

Try the editor on a few pages from the reMarkable desktop app before you install Weft on your tablet. You can draw in a notebook or mark up a PDF on your Mac without signing in to Weft or turning on Developer Mode.

The editor runs on your Mac. It never uploads your notebooks, PDFs or drafts to Weft. You choose which pages to send back through the reMarkable desktop app.

**For everyday use, [install Weft on your tablet](/docs#connect-your-tablet).** Add a note in your browser and pick up your pen on the tablet. Weft syncs the edit automatically.

## Open your first notebook

1. Open the notebook or PDF in the official reMarkable desktop app. Wait for it to download.
2. Close the notebook and choose **Settings → Cloud → Check sync** in reMarkable.
3. Open Terminal on your Mac, paste the command below and press Return.

```sh
curl -fsSL https://weft.page/mac.sh | sh
```

Your browser opens the library at `127.0.0.1`, a local address on your Mac. Leave Terminal open while you work. To stop Weft, wait for your draft to save and press **Control+C** in Terminal. Next time, open a new Terminal tab and type `try-weft`.

The command downloads Weft and a private copy of Node.js for Apple silicon or Intel. It checks both downloads and starts a temporary web server that only this Mac can reach. It installs `~/.local/bin/try-weft` for your user account. If that directory isn’t on your path, it adds a shortcut to your Zsh or Bash profile. It doesn’t create a Mac app or run in the background.

Search for your notebook and open a page. If the desktop app has downloaded notes from more than one account, choose a library first.

You need an internet connection to install or update `try-weft`. The first time you open a page, your browser loads the editor from `weft.page`. After that, `try-weft` can work offline as long as the downloads and browser cache are still available. If your browser clears the editor cache, reconnect and open the page again. If macOS clears the downloads, run the install command again.

## Send a page back to your tablet

Draw a line in the margin and wait for **Draft on this Mac**. You can stop here. The original page still looks the same in the reMarkable desktop app.

**Send page** updates the drawing on the same page on your Mac. The underlying PDF stays unchanged. The desktop app can then sync the page to your tablet through reMarkable Cloud using your existing reMarkable account.

1. Quit the reMarkable desktop app with **⌘Q**. If you just close the window, the app can still save over your edit.
2. In Weft, choose **Send page**. Check the notebook name and page number, then confirm. Weft keeps the original drawing on your Mac.
3. Reopen reMarkable and choose **Settings → Cloud → Check sync**. When it finishes, open the page on your tablet.

After you click **Refresh page** in Weft, **Seen by reMarkable** means the desktop app has the drawing. The tablet may still be catching up.

## Bring tablet edits into Weft

Close the notebook on your tablet and let it sync. On your Mac, run **Check sync** in reMarkable. In Weft, choose **Refresh** in the library or **Refresh page** if the page is already open.

## What you get with full Weft

**Version history, branches and sharing are only available in full Weft.** You can invite someone to edit a branch, review their changes and bring them into your notebook. If you need an earlier version, restore it from History.

| | Weft on your tablet | Weft on your Mac only |
|---|---|---|
| Library | Notebooks synced directly from the tablet | Files downloaded by the desktop app |
| Sync | Automatic when connected | Send or refresh one page at a time |
| History | Shared history, restore and branches | Local drafts and original drawings |
| Sharing | Share a preview or invite someone to edit a branch | No sharing links |
| Sent to Weft | End-to-end encrypted notebooks and edits | No notebooks, PDFs or drafts |

Before you [connect your tablet](/docs#connect-your-tablet), send any drafts you want to keep on it and check that they arrived. The tablet install won’t pick up drafts from your Mac.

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

If you closed Terminal or restarted your Mac, run `try-weft`. Each launch creates a new private link. Use the new tab even if the address bar looks the same. If another session is still running, you may need to reconnect to load the editor.

To update `try-weft`, run the install command again. If Terminal reports an existing command or can’t add the shortcut, the install command still opens Weft in your browser.

To uninstall `try-weft`, stop Weft and move `~/Library/Caches/page.weft.mac` to the Trash. Remove `~/.local/bin/try-weft` only if Weft installed it. If the installer added a shortcut, remove the line containing `alias try-weft=` from the profile it named. Your drafts stay in the separate Application Support folder. Developers can also [build from source or run in read-only mode](/docs/tools#build-try-weft).

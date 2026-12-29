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

Your browser opens the library at `127.0.0.1`, a local address on your Mac. Leave Terminal open while you work. To stop Weft, wait for your draft to save and press **Control+C** in Terminal. Next time, open a new Terminal tab and type `try-weft`. It opens the installed version without checking the network.

The command downloads Weft and a private copy of Node.js for Apple silicon or Intel. It checks both downloads and starts two temporary local servers, one for your library and one for the editor. Only this Mac can reach them. It installs `~/.local/bin/try-weft` for your user account. If that directory isn’t on your path, it adds a shortcut to your Zsh or Bash profile. It doesn’t create a Mac app or run in the background.

Search for your notebook and open a page. If the desktop app has downloaded notes from more than one account, choose a library first.

You need an internet connection to install or update `try-weft`. The download includes the editor, fonts and drawing engine. Even in a new browser, you can open downloaded pages, edit, save drafts and send a supported page to the desktop app while offline. Reconnect to sync with your tablet through reMarkable Cloud.

## Send a page back to your tablet

When you see **Draft on this Mac**, your edits are saved locally. **Check sync** in reMarkable can’t see that draft. Choose **Send page** in Weft first.

**Send page** updates the drawing on the same page on your Mac. The underlying PDF stays unchanged. The desktop app can then sync the page to your tablet through reMarkable Cloud using your existing reMarkable account.

1. In Weft, click **Send page**. Check the notebook name and page number, then choose **Send and open reMarkable**. Weft asks the desktop app to quit, checks for any last edits, backs up the drawing and opens reMarkable again.
2. In reMarkable, choose **Settings → Cloud → Check sync**. Open the page on your tablet to check the result.

**Waiting for reMarkable** means the drawing is in the desktop library. If reMarkable didn’t open, open it yourself and run **Check sync**. Weft checks again when you return to the tab. **Seen by reMarkable** means the desktop app has picked up the drawing. The tablet may still be catching up.

To handle the desktop app yourself, quit it with **⌘Q** and uncheck the quit and reopen option in the confirmation dialog. Choose **Send page**, reopen reMarkable and run **Check sync**. Closing the window alone can leave reMarkable running.

## Bring tablet edits into Weft

Close the notebook on your tablet and let it sync. On your Mac, run **Check sync** in reMarkable. When you return to the Weft library, it checks for changes. If the page is already open, choose **Refresh page**.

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

**Combined draft.** If the tablet and your Mac both changed the same page, Weft checks the original drawing saved with your draft. When the changes fit together, you can review both sets of strokes and erasures in one draft. The desktop copy stays unchanged until you confirm **Send page**.

**Two copies.** Your unsent draft opens first. On a long page, Weft brings the last edited shape into view so you can find it without scrolling. Switch between **View desktop copy** and **View Mac draft** to compare them. Both views are read-only during review. Weft leaves out any photo or background it can’t verify.

Older versions of Try Weft didn’t save the page you started from. Choose **View desktop copy** to check the page and its background. If Weft can identify your added strokes, choose **Copy draft strokes** → **Create local draft**. This keeps the current desktop edits, adds your drawing and keeps a backup of the old draft. Review the result, then choose **Send page**.

To continue with the desktop page alone, choose **Keep desktop copy**, then **Archive draft**. The earlier draft stays in the [page folder](#where-your-edits-live).

**Not saved.** Keep the tab open. Choose **Download recovery file** before reloading or quitting. This keeps the native drawing, editable shapes and the versions they came from together in a JSON file. **Download unsaved drawing** exports the drawing alone. If another tab saved first, **Reload saved page** replaces the edits in this tab with the saved copy.

**Updating in reMarkable.** The desktop app is finishing an update to the page. Weft checks again automatically. If the message stays on screen after sync finishes, choose **Refresh page**.

**Review handoff.** The page changed while Weft was sending it. Leave reMarkable closed. Download the draft and [back up the page files](#where-your-edits-live) before changing anything else.

## If a page won’t sync

- **Send page is unavailable.** Close the notebook in reMarkable, run **Check sync**, then choose **Refresh page** in Weft. A rename or a change to the last page you opened can leave the notebook details out of date. You can still send if the original drawing and its images match the desktop index. If the drawing itself changed, Weft waits for reMarkable to finish indexing it before combining the edits. Your draft stays on your Mac.
- **The page still says Draft on this Mac.** The drawing hasn’t reached the desktop library. If reMarkable was already closed and Weft still asked you to quit, let the draft finish saving, run `try-weft --update` in Terminal and use the new tab. Open the same page and send it again.
- **The drawing only appears on your Mac.** Check that the notebook still [syncs through reMarkable](https://support.remarkable.com/s/article/Using-reMarkable-without-a-subscription).
- **The page opens read-only.** You can draw over a photo. Use reMarkable to add, move or delete the photo itself, then refresh the page in Weft. If a photo is missing, let the desktop app finish downloading it. EPUBs, older pages and pages with missing backgrounds may open read-only. Some paper templates are unavailable.

## Where your edits live

In Finder, press **⇧⌘G** and paste `~/Library/Application Support/Weft/Mac/`. Back up this folder to keep your drafts, editable shapes and original drawings. An exported `.rm` file contains the drawing alone.

If you’re recovering a page, keep the entire page folder. `draft.json` contains your draft and its editable shapes. The `.rm` file named by its SHA-256 hash is the original drawing Weft uses to combine edits. A completed send keeps the drawing it replaced in `exchange.rm`. A combined send also saves the result in `delivery.json`. Blank pages may have no previous drawing. Keep older `original.rm` files and archived drafts with the folder.

## Troubleshooting

If the library is empty, open the notebook in the reMarkable desktop app and wait for the download to finish. Then choose **Refresh** in Weft.

If you closed Terminal or restarted your Mac, run `try-weft`. Each launch creates a new private link. Use the new tab even if the address bar looks the same.

To update while online, run `try-weft --update`. If your current shortcut doesn’t recognize `--update`, run the install command above once. Both commands verify the download, refresh the Weft shortcut and open the new version. Your saved drafts stay on this Mac. Use the new tab. Tabs that were already open keep running their original version.

If the update fails to download or verify, run `try-weft` to open the previous version. If another command takes precedence, use `~/.local/bin/try-weft` when the installer prints that path. Weft leaves unrelated commands in place.

To uninstall `try-weft`, stop Weft and move `~/Library/Application Support/page.weft.mac` and `~/Library/Caches/page.weft.mac` to the Trash. Remove `~/.local/bin/try-weft` only if Weft installed it. If the installer added a shortcut, remove the line containing `alias try-weft=` from the profile it named. Your drafts stay in `~/Library/Application Support/Weft/Mac/`. Developers can also [build from source or run in read-only mode](/docs/tools#build-try-weft).

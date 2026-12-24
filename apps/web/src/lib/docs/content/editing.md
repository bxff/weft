---
title: Editing and sync
description: Check a save, understand overlapping edits and restore a page.
---

Draw, type or edit layers in an open notebook. To add an image, paste or drop a PNG or JPEG up to 20 MiB.

Try drawing a rectangle in the browser and opening it on your tablet. The tablet sees pen strokes. Weft keeps a [link between the rectangle and those strokes](/docs/sync#how-a-page-fits-together) so you can select and resize it in the browser.

## Find a page

Choose the page number or name to jump to a page. Its menu lets you **Rename page** in Weft or **Create new page** after it.

Bookmark the page in your browser. The link requires the same account. This browser remembers your zoom and position on recent pages.

In a notebook, open **Page templates** to choose a background from your tablet.

## Did my edit sync?

**Saved in this browser** means you can keep editing offline. When you reconnect, reopen the notebook and choose **Sync** before clearing browser data. If saving fails, keep the tab open and retry.

**Synced with Weft** means Weft has your edit. Your tablet may still need to download it. Open the page there to check.

## Branches and links

Open **Main → Create branch** to try a change without sending it to your tablet. To start from an earlier save, open **History**, preview the save and choose **Create branch**.

Open the branch menu to compare pages.

- **Update from Main** brings recent edits into the branch. Check the preview, choose **Use Main** or **Use branch** where the edits overlap, then choose **Update branch**.
- **Review changes** shows what will reach your tablet. If you choose **Keep page** and the PDF has changed, check that the marks still line up. Confirm the changes, then choose **Merge into Main**. Weft archives the branch and closes its public links.

Choose **Share** in the notebook toolbar. Anyone with a link can open all the shared pages without an account or password. Use **Share from** to switch to an existing branch.

- **Create view link** shares a preview of the version on screen. To share an earlier version of Main, select it in **History** first. Later edits stay private. Revoke the link to share a different version. Older live view links still include future edits until you revoke them.
- **Create edit link** on Main creates a separate branch called **Shared edits**. On an existing branch, it shares that branch. People can see future branch edits, draw and erase on existing pages, and use up to 64 MiB of your storage. Open the branch to sync their edits. Review and merge the changes you want to send to Main.

Both links include original PDFs and photos with their embedded information. Guests see a picture of each available notebook background. Page names, unused templates, private history and other notebooks stay private. Revoking a link stops future access. People keep any copies they saved.

## When edits overlap

Circle a word offline and underline it on your tablet. When you reconnect, Weft can keep both marks. Incoming edits appear after you finish drawing or typing.

Each save lists the edits the device had already seen. That lets both devices combine handwriting, text, layers, images and shapes. Earlier saves remain in **History**.

Retrying a save won’t duplicate a stroke. If two tablets reuse a stroke ID, Weft checks the ink and layer position. You can erase the marks independently when Weft can tell them apart.

**Saved in its original tablet format** means Weft kept the page intact. [Update the companion](/docs/tools#update-an-encrypted-tablet) and reload the browser. On some older pages, Weft can combine new pen strokes while leaving the original typed text alone.

**Weft couldn’t merge** means there are separate versions. Open **History** on that page to compare them. Checking for updates again won’t choose between them.

If an offline edit would undo a restore, Weft keeps it under **History → Saved separately**. You can keep editing the restored page.

For a page someone deleted while you were offline, open **History** on another page. Choose **Saved separately · Removed page** and look for the old page number. Choose **Back** to leave the read-only preview.

[How paired sync handles conflicts](/docs/paired-sync#when-edits-conflict)

## Restore a page

**Undo** and **Redo** apply to your edits on the open page. Reconnect before opening **History** so it can sync your offline edits. A save may contain several strokes.

Older versions of Weft sometimes saved the strokes in one drawing as hundreds of separate entries. On pages with over 1,000 of these imported edits, **History** groups consecutive strokes saved together. The original records stay in your encrypted export.

Preview a version, then choose **Back** or **Restore**. Restoring brings back the page and its images. You need a matching page background and a browser with Web Locks.

Suppose you added one line in each of three saves, A, B and C. Restoring A creates a fourth save, D, with just the first line. B and C stay in History, so you can still bring back the other lines.

![Restoring A adds D. All four saves remain available.](./figures/restore.svg)

## Download your notes

A [USB backup](/install#backup) saves native tablet files. For editable browser shapes and Weft history, export your library too.

1. Sync your devices. Bring back any [files marked Not syncing](/docs/library#free-sync) you need.
2. In [Settings](/settings), choose **Advanced recovery → Save recovery key**. If some files are only on your tablet, choose **Save key for hosted files** when prompted. Keep the `.weft-key` file separately. Your sign-in recovery code can’t open an export.
3. In [Settings](/settings#devices), choose **Export** if available. The archive includes encrypted revisions and archived copies that reached Weft. Check `about.json` for unfinished syncs and tablet-only files. If `complete.json` is missing, repeat the download.

The key file lists versions your browser has seen. The reader stops if any are missing. A password alone can’t check this.

[Open the export offline](https://github.com/bxff/weft/blob/main/device/revisions/README.md#open-an-account-export-offline) to verify it. Check missing titles against your tablet.

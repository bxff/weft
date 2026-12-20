---
title: Editing and sync
description: Check a save, understand overlapping edits and restore a page.
---

Draw, type or edit layers in an open notebook. To add an image, paste or drop a PNG or JPEG up to 20 MiB.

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

To invite someone, open **Share** on the branch. **Create view link** lets anyone with the link read and copy all pages, including future edits. **Create edit link** also lets them draw, erase and change existing pages. Guest edits can use up to 64 MiB of your storage.

Both links include original PDFs and photos with their embedded information. Guests see a picture of each available notebook background. Guests can’t see page names, unused templates, Main or its history.

Open the branch to pass edits between links. Revoking a link stops future access. People keep any copies they saved.

## When edits overlap

Circle a word offline and underline it on your tablet. When you reconnect, Weft can keep both marks. Incoming edits appear after you finish drawing or typing.

Each save lists the edits the device had already seen. That lets both devices combine handwriting, text, layers, images and shapes. Earlier saves remain in **History**.

Retrying a save won’t duplicate a stroke. If two tablets reuse a stroke ID, Weft checks the ink and layer position. You can erase the marks independently when Weft can tell them apart.

If an offline edit would undo a restore, Weft keeps it under **History → Saved separately**. You can keep editing the restored page.

For a page someone deleted while you were offline, open **History** on another page. Choose **Saved separately · Removed page** and look for the old page number. Choose **Back** to leave the read-only preview.

[How paired sync handles conflicts](/docs/paired-sync#when-edits-conflict)

## Restore a page

**Undo** and **Redo** apply to your edits on the open page. Reconnect before opening **History** so it can sync your offline edits. A save may contain several strokes.

Preview a version, then choose **Back** or **Restore**. Restoring brings back the page and its images. Later versions remain available. You need a matching page background and a browser with Web Locks.

## Download your notes

A [USB backup](/install#backup) saves native tablet files. For editable browser shapes and Weft history, export your library too.

1. Sync your devices. Bring back any [files marked Not syncing](/docs/library#free-sync) you need.
2. In [Settings](/settings), choose **Advanced recovery → Save recovery key**. If some files are only on your tablet, choose **Save key for hosted files** when prompted. Keep the `.weft-key` file separately. Your sign-in recovery code can’t open an export.
3. In [Settings](/settings#devices), choose **Export** if available. The archive includes encrypted revisions and archived copies that reached Weft. Check `about.json` for unfinished syncs and tablet-only files. If `complete.json` is missing, repeat the download.

The key file lists versions your browser has seen. The reader stops if any are missing. A password alone can’t check this.

[Open the export offline](https://github.com/bxff/weft/blob/main/device/revisions/README.md#open-an-account-export-offline) to verify it. Check missing titles against your tablet.

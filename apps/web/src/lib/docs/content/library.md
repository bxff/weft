---
title: Library and PDFs
description: Organize notebooks, import pages and move notes onto a revised PDF.
---

Your tablet supplies the covers in [My files](/library). Until a cover arrives, you’ll see a file icon. Your browser caches covers separately from notebooks. Viewing a cover doesn’t count as opening the file.

To find large files, choose **Sort documents → Synced size** while online. The size includes attachments and history.

## Trash

Open a folder’s menu and choose **Move to Trash**. The folder disappears from Library with everything inside it. The originals stay on your tablet.

To undo this, open **Trash** in the Library toolbar and choose **Restore** beside the folder. If you moved it to Trash on the tablet, restore it there. You can edit it again after it syncs.

For a paused item, use **Restore** in **Settings → Storage & sync**, then turn sync back on. For a [tablet-only file](#free-sync), choose **Request sync** while your tablet is online. If it never synced, restore it on the tablet first.

Only the tablet can permanently delete the original. Emptying its Trash leaves the last synced copy in Weft.

## Recover shapes on a duplicate

A duplicate gets a new notebook ID. Labels and shapes may look like ordinary ink in the copy.

Before editing the copy, sync both notebooks. In the copy’s menu, choose **Recover shapes**, select the original and choose **Check pages**. If the pages match, choose **Copy editable shapes**.

Each page must match one in the original. Both notebooks need a blank template, no photos, at most 32 pages and at most 16 MiB each.

## Choose what syncs

Tap the ring in Library or hover over it for counts. Green means synced with Weft, blue means transferring, gray means waiting and red means **Not syncing**. A notebook can count as synced with Weft while its reMarkable copy is pending.

In [Settings](/settings), open **Storage & sync**. Uncheck a file or folder to hide it from **My files** and pause sync. Weft keeps any copies you’ve already synced. Check it again to resume. Resuming a folder leaves individually paused files alone.

## Free sync

Open a notebook today and Weft keeps it in sync for 50 days. Open it again next week and the 50 days start over. Scrolling past its cover doesn’t count.

After 50 days, you may still see the title and folder with **Not syncing** beside the file. To get it back, open it on your connected tablet or choose **Request sync** in Weft. If the tablet is offline, the request waits. Weft brings back up to eight files at once and gives pending edits priority.

Open the file when it returns. You have at least five minutes to do this. Requesting the file alone doesn’t restart the 50 days.

**If storage fills up**, older files can pause sooner. Weft checks that your tablet and a separate backup have the current version before taking a synced file out of active storage. Large uploads leave room for small edits. At the limit, new uploads wait. Check your usage in **Settings → Storage & sync**.

[Weft+](/settings#weft-plus) removes the time limit and gives you more storage. If you switch back to Free, you get a fresh 50 days, subject to available space.

[Back up your notes](/docs/editing#download-your-notes) before resetting a tablet. It may hold the only copy of an unsynced edit. [reMarkable Cloud](/docs/paired-sync) tracks sync separately.

## Offline in the browser

Open [Library](/library) in the same browser and stay signed in. Weft keeps recent notes and PDFs as space allows. It frees space by removing the least recently read copies it can download again. An unopened import won’t displace your recent reading. Reconnect to open a missing file. **Sync before clearing site data** or you may lose offline edits.

## Move items

Drag a file or folder onto another folder in [Library](/library). You can also choose **Move** from the item’s menu, open the destination and choose **Move here**.

To move several items together, choose **Select items** from the same menu. Select the files and folders, then choose **Move**. Folders keep their contents. Files marked **Not syncing** need to return from the tablet before you can select them.

A notebook keeps its ID when you move it, even offline. Its history and editable shapes follow it. Moving a single page to another notebook on the tablet transfers the handwriting. The original notebook keeps that page’s Weft history and editable shapes.

A rename and a move can sync together. If two devices move the same item, check where it landed. The first move the library accepts wins.

## Search

Choose **Search library** to find a file or folder by name, even inside another folder. Choose a tag to narrow the results. Select a page number to open that page.

Your browser checks saved notebooks for tablet tags, page names and typed text. **Search synced files** also checks copies on the relay. If a file’s history exceeds 64 MiB, open it first. The search runs in your browser and skips handwriting and the text printed in PDFs.

## Import a file

Open the destination folder and choose **Import PDF or .rm** while online.

- **PDF** — up to 128 MiB and 650 pages, without a password.
- **Native page** — one standalone reMarkable v6 `.rm` file up to 32 MiB, with no linked images.

If an import pauses, keep the tab open, reconnect and choose **Retry import**.

PDFs and EPUBs over 128 MiB stay on the tablet. Weft can’t back up new annotations on those files. Run `weft doctor` over USB to check for them.

## Download the original PDF

Choose **Download original PDF** from the PDF’s menu to get the file without your Weft annotations.

If the PDF background is missing, open the document on your tablet and let it sync before reopening it in the browser.

## Revise a PDF

Use **Revise PDF** to copy annotations to a new draft. The original keeps its history and any edits you make after the copy.

1. Finish syncing your notes. Open the original PDF’s menu in **Library** and choose **Revise PDF**.
2. Choose the new file. For each page with notes, check the suggested match or choose a destination. Choose **Skip** to leave those notes on the original.
3. Choose **Save new PDF**. Your handwriting, text and images stay at the same positions on the pages you picked.

Weft matches pages by preview and text. Choose a destination yourself for blank, repeated or changed pages. Each new page can take notes from one original page.

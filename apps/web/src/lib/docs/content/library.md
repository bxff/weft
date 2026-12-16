---
title: Library and PDFs
description: Organize notebooks, import pages and move notes onto a revised PDF.
---

Your tablet supplies the covers in [My files](/library). Until a cover arrives, you’ll see a file icon. Your browser caches covers separately from notebooks. Viewing a cover doesn’t count as opening the file.

To find large files, choose **Sort documents → Synced size** while online. The size includes attachments and history.

## Trash

Once the tablet reports a deletion, open **Trash** in [Library](/library) to read the last synced copy. Deleted folders keep their contents.

Restore the item on the tablet that moved it to Trash. You can edit it in Weft after the next sync. For a paused item, choose **Restore** in **Settings → Storage & sync**, then turn sync back on.

If the copy has dropped out of [Free sync](#free-sync), choose **Request sync** and keep your tablet online. If the notebook never synced, restore it on the original tablet first.

Changes you make in the tablet’s Trash stay on that tablet. Emptying Trash there won’t erase a copy already saved to Weft.

## Recover shapes on a duplicate

A duplicate gets a new notebook ID. Labels and shapes may look like ordinary ink in the copy.

Before editing the copy, sync both notebooks. In the copy’s menu, choose **Recover shapes**, select the original and choose **Check pages**. If the pages match, choose **Copy editable shapes**.

Each page must match one in the original. Both notebooks need a blank template, no photos, at most 32 pages and at most 16 MiB each.

## Choose what syncs

Tap the ring in Library or hover over it for counts. Green means synced with Weft, blue means transferring, gray means waiting and red means **Not syncing**. A notebook can count as synced with Weft while its reMarkable copy is pending.

In [Settings](/settings), open **Storage & sync**. Uncheck a file or folder to hide it from **My files** and pause sync. Weft keeps any copies you’ve already synced. Check it again to resume. Resuming a folder leaves individually paused files alone.

## Free sync

On Free, Weft syncs files you’ve opened in the last 50 days. Older titles stay in [Library](/library), even if the file never left your tablet. Check your limit in **Settings → Storage & sync**.

If a file says **Not syncing**, you can see its name and folder. To open its pages, attachments or history again, do either of the following.

- Open it on your connected tablet.
- Choose **Request sync** in Weft. The request waits until your tablet comes online. Weft handles up to eight requests at a time and gives pending edits priority.

Open the file when it returns. You have at least five minutes. Opening it starts another 50 days. Requesting it or browsing the list doesn’t.

If storage fills up, older files can stop syncing sooner. Before removing a synced file from active storage, Weft verifies a current tablet copy and a separate backup. Large uploads leave room for smaller edits. At the limit, new uploads wait.

[Weft+](/docs#is-weft-free-what-s-weft) keeps older files in sync up to the storage limit shown in [Settings](/settings#weft-plus). If you switch back to Free, the 50 days start again. Older files can still move back to the tablet sooner if you need space.

**Before resetting your tablet**, [back up your notes](/docs/editing#download-your-notes). A file or edit that never synced may exist only on the tablet. [reMarkable Cloud](/docs/paired-sync) has its own sync status.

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

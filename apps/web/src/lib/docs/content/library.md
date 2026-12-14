---
title: Library and PDFs
description: Organize notebooks, import pages and move notes onto a revised PDF.
---

The cover in [My files](/library) comes from your tablet. If the tablet hasn’t sent a thumbnail, you’ll see a file icon.

Choose **Sort documents → Synced size** to find large files. Sizes include synced attachments and history. They’re available online for files synced to Weft.

## Trash

Open **Trash** at the top of [Library](/library) to read the last synced copy of a notebook. The icon appears when a tablet reports moving a synced item to Trash. Moving a folder keeps its notebooks together.

Restore the item on the tablet that moved it. Once that tablet syncs, you can edit the notebook in Weft again. If you imported an old Weft library, choose **Restore** for items that only the old library marked as deleted. For a paused item, choose **Restore** in **Settings → Storage & sync**. Sync stays paused until you turn it back on.

If the copy has dropped out of [Free sync](#free-sync), choose **Request sync** and keep your tablet online. If the notebook never synced, restore it on the original tablet first.

Changes you make in the tablet’s Trash stay on that tablet. Emptying Trash there won’t erase a copy already saved to Weft.

## Recover shapes on a duplicate

Moving a notebook keeps its editable shapes. Duplicating it on the tablet gives the copy a new ID. Your shapes may look like ordinary ink there.

Sync both notebooks before editing the copy. In the copy’s menu, choose **Recover shapes**, select the original and choose **Check pages**. If the pages match, choose **Copy editable shapes**.

Each page needs an exact match in the original. This works with up to 32 blank-template pages and 16 MiB per notebook, without photos.

## Choose what syncs

In [Settings](/settings), open **Storage & sync**. Uncheck a notebook or folder to pause it. It disappears from **My files** in Weft. Copies already saved on the relay stay there. Check it again to resume. A notebook you paused separately stays paused when you turn its folder back on.

## Free sync

If your account uses the 50-day window, choose **Settings → Storage & sync** in [Library](/library) to see your storage limit. Weft syncs recent notebooks, PDFs and books right away. Older titles stay in their folders, even if the file has never left your tablet.

**Not syncing** means the file is on your tablet. Weft still lists its name and folder, but your browser can’t fetch its pages, attachments or history. To bring it back, open it on your connected tablet or select it here and choose **Request sync**. If your tablet is offline, the request waits. Keep it awake and online until the file returns. If you request several files, Weft brings them back in batches of up to eight. Pending edits get space first.

Once the file returns, you have at least five minutes to open it. Opening it starts another 50 days. Requesting it or browsing the list doesn’t. At the storage limit, files you haven’t opened in a while can stop syncing sooner. Weft keeps a synced file until it can verify a current copy on the tablet and a separate backup. Large uploads leave a little space for smaller edits. Once storage is full, new uploads wait.

[Weft+](/docs#is-weft-free-what-s-weft) keeps older files in sync up to the storage limit shown in [Settings](/settings#weft-plus). If you switch back to Free, the 50 days start again. Older files can still move back to the tablet sooner if you need space.

**Before resetting your tablet**, [back up your notes](/docs/editing#download-your-notes). A file or edit that never synced may exist only on the tablet. [reMarkable Cloud](/docs/paired-sync) has its own sync status.

## Offline in the browser

Stay signed in and open [Library](/library) in the same browser. Weft keeps recent files as space allows. When it needs room, it removes older local copies that you can download again. If a file is missing here, reconnect to open it. Sync your edits before clearing site data.

## Move items

Drag a file or folder onto another folder in [Library](/library). You can also choose **Move** from the item’s menu, open the destination and choose **Move here**.

To move several items together, choose **Select items** from the same menu. Select the files and folders, then choose **Move**. Folders keep their contents. Files marked **Not syncing** need to return from the tablet before you can select them.

Moving a notebook on the tablet, even offline, keeps its editable labels and history. Weft follows the notebook’s ID when the folder changes. If you move a single page to a different notebook on the tablet, its handwriting goes with it. The original notebook keeps the page’s Weft history and editable shapes.

A move can sync alongside a rename. If two devices move the same item to different folders, the first move the library accepts stays visible. Check the destination before trying again.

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

Use **Revise PDF** when a new draft changes the page order or adds pages. The new PDF gets the notes you reviewed. Later edits stay with the original, along with its history.

1. Finish syncing your notes. Open the original PDF’s menu in **Library** and choose **Revise PDF**.
2. Choose the new file. For each page with notes, check the suggested match or choose a destination. Choose **Skip** to leave those notes on the original.
3. Choose **Save new PDF**. Your handwriting, text and images stay at the same positions on the pages you picked.

Weft suggests a match when the preview and text agree and the page appears just once in each PDF. For blank, repeated or changed pages, pick a destination yourself. Each new page can take notes from one original page.

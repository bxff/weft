---
title: Library and PDFs
description: Organize notebooks, import pages and move notes onto a revised PDF.
---

In [My files](/library), open a notebook or PDF to read it. Use the arrow beside its name to rename, pin or move it.

To find large files, choose **Sort documents → Synced size** while online. The size includes attachments and history.

## Which page appears on the cover?

Weft keeps the cover page you picked on the tablet, even if it’s blank. With an automatic cover, it tries the last page the tablet reported. If that page is empty in a notebook, Weft looks for the first page with something on it. PDFs keep their original page selection. Turning pages in the browser only changes your local bookmark.

Weft draws the covers nearest you first. Leave the library visible and it works through the other folders in the background. A browser that draws a page can send an encrypted thumbnail to the relay. Your next browser can show that preview without downloading the notebook. A preview doesn’t count as opening the file or renew its sync window.

If a large PDF has no preview yet, Weft avoids downloading the whole file just to make one. Opening it once while online lets this browser draw the cover when you return to the library. Data Saver pauses background downloads for distant covers.

## Import a file

Open the destination folder and choose **Import files** while online. You can select several files or drop them on an empty part of the Library.

You can import a file without installing Weft on your tablet. Keep the original export. The new copy has its own history and won’t follow later edits to the original notebook. If you already use paired sync, check for the notebook in your library before importing it again.

- A PDF can be up to 128 MiB and 650 pages. Remove any password before importing it.
- An unprotected EPUB can be up to 128 MiB. Your browser lays it out once, then saves the original and a PDF of the pages. The PDF must fit the same limits. Choose **Download original EPUB** in the book’s menu for the untouched file.
- A reMarkable export (`.rmdoc`, up to 128 MiB) becomes a new notebook with its pages, ink and photos. For annotated books, include the original file and the PDF the tablet used for the page backgrounds.
- A JPEG or PNG up to 20 MiB becomes a movable photo on a new page.
- Each standalone reMarkable v6 `.rm` file becomes a one-page notebook. It can be up to 32 MiB and must have no linked images.

EPUBs use Weft’s fonts and margins. Some scripts appear as images and won’t be selectable. For a fixed layout, vector illustrations or a book you’ve already written on, export a PDF or `.rmdoc` from your tablet instead.

If an import pauses, keep the tab open, reconnect and choose **Retry import**. Weft reuses the same file ID in case the upload finished before the connection dropped.

PDFs and EPUBs over 128 MiB stay on the tablet. Weft can’t back up new annotations on those files. Run `weft doctor` over USB to check for them.

## Download the original PDF

Choose **Download original PDF** from the PDF’s menu to get the file without your Weft annotations.

If the PDF background is missing, open the document on your tablet and let it sync before reopening it in the browser.

## Revise a PDF

Use **Revise PDF** to copy annotations to a new draft. The original keeps its history and any edits you make after the copy.

Suppose you marked a paragraph on page 2 and the author inserted a page just before it. The paragraph is now on page 3. Send the notes from page 2 to page 3 and check the preview. If the paragraph moved down the page, your marks may need adjusting.

![Inserting a page shifts the old page 2 to page 3. The notes keep their position on the page.](./figures/revise.svg)

1. Finish syncing your notes. Open the original PDF’s menu in **Library** and choose **Revise PDF**. You can also drop the new PDF directly onto the original.
2. Choose the new file. For each page with notes, check the suggested match or choose a destination. Choose **Skip** to leave those notes on the original.
3. Choose **Save new PDF**. Your handwriting, text and images stay at the same positions on the pages you picked.

Weft matches pages by preview and text. Choose a destination yourself for blank, repeated or changed pages. Each new page can take notes from one original page.

## Search

Choose **Search library** to find a file or folder by name, even inside another folder. Choose a tag to narrow the results. Select a page number to open that page.

Your browser checks saved notebooks for tablet tags, page names and typed text. **Search synced files** also checks copies on the relay. If a file’s history exceeds 64 MiB, open it first. The search runs in your browser and skips handwriting and the text printed in PDFs.

## Move items

While online, drag a file or folder onto another folder in [Library](/library). You can also choose **Move** from the item’s menu, open the destination and choose **Move here**.

To move several items together, choose **Select items** from the same menu. Select the files and folders, then choose **Move**. Folders keep their contents. Files marked **Not syncing** need to return from the tablet before you can select them.

Moving a notebook keeps its ID, history and editable shapes. Moving a single page to another notebook on the tablet transfers the handwriting. The original notebook keeps that page’s Weft history and editable shapes.

A rename and a move can sync together. Devices replay moves in the same order. Weft skips a move that would put a folder inside itself.

## Trash

Open a folder’s menu and choose **Move to Trash**. The folder disappears from Library with everything inside it. The originals stay on your tablet.

To undo this, open **Trash** in the Library toolbar and choose **Restore** beside the folder. If you moved it to Trash on the tablet, restore it there. You can edit it again after it syncs.

For a paused item, use **Restore** in **Settings → Storage & sync**, then turn sync back on. For a [tablet-only file](#free-sync), choose **Request sync** while your tablet is online. If it never synced, restore it on the tablet first.

Only the tablet can permanently delete the original. Emptying its Trash leaves the last synced copy in Weft.

## Duplicate a notebook, PDF or EPUB

Finish syncing, then choose **Duplicate** from the file’s menu in [Library](/library). Name the copy and choose **Duplicate**. It appears in the same folder with the current pages, photos and editable shapes. A PDF or EPUB copy includes the original file and your annotations. An EPUB keeps its exact page layout.

Each file has its own history. In the copy, open **History → Original history** to read earlier versions of that page up to the time you made the copy. The original needs to be available in the same library. Later changes stay with the file you edit.

## Recover shapes on a duplicate

A copy made on the tablet gets a new ID. Labels and shapes can look like ordinary ink. Weft needs you to identify the original before it can link the two files.

Before editing the copy, sync both files. In the copy’s menu, choose **Recover shapes**, select the original and choose **Check pages**. If the pages match, choose **Copy editable shapes**. You can then open **Original history** from the copy’s History.

Each page must match exactly one original page, including its background and photos. Both copies need the same underlying PDF and, for books, the same EPUB. Weft can compare up to 128 MiB of ink and shapes per file.

## Choose what syncs

Weft syncs automatically. The cloud button in the editor checks for updates immediately.

Tap the ring in Library or hover over it. Green means synced with Weft, blue means transferring, gray means waiting and red means **Not syncing**.

- **Checking files** means the tablet is scanning your library. Counts may be partial. **Last known counts** come from an earlier report.
- **Queued** files are waiting for a turn. **Last synced** appears when the tablet confirms it’s caught up.
- **Local copies to sync** means Weft is still checking or updating files in reMarkable’s folder on the tablet. A notebook can already be backed up in Weft while its second copy waits.

If the editor asks you to check a version, open [History on that page](/docs/editing#when-edits-overlap).

In [Settings](/settings), open **Storage & sync**. Uncheck a file or folder to hide it from **My files** and pause sync. Weft keeps any copies you’ve already synced. Check it again to resume. Resuming a folder leaves individually paused files alone.

## Free sync

Open a notebook today and Weft keeps it in sync for 50 days. Open it again next week and the 50 days start over. Scrolling past its cover doesn’t count.

After 50 days, you may still see the title and folder with **Not syncing** beside the file. To get it back, open it on your connected tablet or choose **Request sync** in Weft. If the tablet is offline, the request waits. Weft brings back up to eight files at once and gives pending edits priority.

Open the file when it returns. You have at least five minutes to do this. Requesting the file alone doesn’t restart the 50 days.

**Free includes 1 GiB of active sync.** If space runs low, older files can pause sooner. Weft checks that your tablet and a separate backup have the current version before moving a synced file out of active storage. Large uploads leave room for small edits.

**The total limit is 2 GiB.** This includes active files, encrypted recovery copies, edit history and uploads in progress. Pausing a file leaves the stored copy in that total. Bringing a recovery copy back uses active space and counts only once toward the total. Unused upload pieces expire after 24 hours.

Check both amounts in **Settings → Storage & sync**. At the total limit, new uploads and edits wait. Keep any unsynced edits on your device. Weft keeps your existing notes and you can [export them](/docs/editing#download-your-notes).

[Weft+](/settings#weft-plus) removes the time limit and gives you more storage. If you switch back to Free, you get a fresh 50 days, subject to available space.

[Back up your notes](/docs/editing#download-your-notes) before resetting a tablet. It may hold the only copy of an unsynced edit. [reMarkable Cloud](/docs/paired-sync) tracks sync separately.

## Offline in the browser

Open [Library](/library) in the same browser and stay signed in. Weft keeps recent notes and PDFs as space allows. It frees space by removing the least recently read copies it can download again. An unopened import won’t displace your recent reading. Reconnect to open a missing file. **Sync before clearing site data** or you may lose offline edits.

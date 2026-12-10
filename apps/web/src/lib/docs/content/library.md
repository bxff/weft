---
title: Library and PDFs
description: Import files and carry handwriting from one PDF draft to the next.
---

## Move items

Drag a notebook onto a folder. To move several items together, choose **Select items**, select the notebooks or folders, then choose **Move**. Open the destination and choose **Move here**. Moving a folder keeps its contents together.

If the tablet’s folder list contains a loop or an unreadable entry, Weft keeps the last synced list. It retries after the tablet can supply a complete list again.

## Import a file

Drop a PDF into a folder in [your library](/library), or choose **Import files**. You can also import a single reMarkable v6 `.rm` page as a notebook if the page has no linked images.

## Carry handwritten notes into a revised PDF

Drop the new PDF onto the annotated original, or choose **Revise…** on the original. You get a separate draft. Your original stays in the library.

Weft copies notes onto pages that match exactly and appear only once in each PDF. For a changed or repeated page, choose where its handwriting should go in **Review**, or skip it. Choose **Save new draft** when you’re done. Copied strokes stay editable at their original positions.

Each PDF can be up to 650 pages and 32 MiB. Sync the original pages before revising the PDF. To send the draft back to the tablet, its companion must support PDF import.

## Storage limits

The relay has two storage limits per account. By default, notes, ink, images, and edit history share 1 GiB. Source PDFs and the tablet’s PDF previews of EPUBs share another 3 GiB. Operators can change both limits. Your account’s PDF and book allowance is shown in [Settings → Storage & sync](/settings).

When a tablet uploads a PDF that would exceed its allowance, Weft makes room by removing server copies of backgrounds from tablet documents opened less recently than the one being uploaded, oldest first. The originals stay on the tablet. Handwriting and history stay on the relay. PDFs imported through the browser are kept. If removing eligible files wouldn’t free enough space, the relay declines the upload and keeps the existing files. A full notes allowance can also prevent new edits from uploading.

## The 50-day Free window

On the Free window, recent notebooks and PDFs sync as soon as you pair your tablet, up to the allowance shown in [Storage & sync](/settings). You can edit them in the browser with the tablet asleep.

Opening a document online renews its 50 days once sync finishes. For documents already hosted when you join the trial, the first such sync starts the clock. After that window, Weft can take the document offline if the tablet has all its pages and attachments, there are no pending edits, and a separate backup matches its editable history. If nothing can safely make room under the byte cap, the upload pauses.

**On tablet** means Weft needs your tablet to open that document. Open it on the connected tablet or select it in the library to bring back the same notebook. The tablet uploads its PDF again when Weft needs the background. The label only describes Weft’s copy. Before resetting your tablet, [make a USB backup](https://github.com/bxff/weft/blob/main/apps/cli/BACKUP.md). A hosted export skips tablet-only files.

## Missing PDF background

If the handwriting is visible but the PDF is blank, open the document on the connected tablet so it can upload the background again. In [Storage & sync](/settings), check that the document and its folder are included, then choose **Check again** to see whether the file has reached the relay.

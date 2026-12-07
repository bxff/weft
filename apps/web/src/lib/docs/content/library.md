---
title: Library and PDFs
description: Import files and carry handwriting from one PDF draft to the next.
---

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

If your account uses the Free window, [Storage & sync](/settings) shows its byte cap. On first sync, recent notebooks and PDFs upload as space allows. Older ones are listed as **On tablet**. You can request one by opening it in the library and bringing the original tablet online.

After 50 days without a completed online open, Weft can remove the hosted copy once the tablet confirms it has the current pages and attachments and no pending edits. Weft also checks that a separately restored backup matches the editable notebook and its history. If the checks fail, Weft keeps the hosted copy. If your account is full and Weft can’t safely make room, the upload pauses.

## Missing PDF background

If the handwriting is visible but the PDF is blank, open the document on the connected tablet so it can upload the background again. In [Storage & sync](/settings), check that the document and its folder are included, then choose **Check again** to see whether the file has reached the relay.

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

Under the [proposed free-plan window](https://github.com/bxff/weft/pull/149), an inactive notebook or PDF would qualify for removal only after two checks. The tablet must have the current version with no edits waiting to sync, and a separately restored backup must match the notebook and its history. This 50-day policy hasn’t gone live.

## Missing PDF background

If the handwriting is visible but the PDF is blank, open the document on the connected tablet so it can upload the background again. In [Storage & sync](/settings), check that the document and its folder are included, then choose **Check again** to see whether the file has reached the relay.

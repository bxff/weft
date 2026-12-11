---
title: Library and PDFs
description: Organize notebooks, import PDFs, and carry handwritten notes between PDF drafts.
---

## Move items

Drag a notebook onto a folder to move it. For several items, choose **Select items**, select the notebooks or folders, then choose **Move**. Open the destination and choose **Move here**. A moved folder keeps its contents.

If the tablet sends an unreadable folder list or a folder loop, Weft keeps the last synced list and retries when the tablet can send a complete one.

## Import a file

Drop a PDF into a folder in [your library](/library) or choose **Import files**. A single reMarkable v6 `.rm` page with no linked images can also be imported as a notebook.

## Carry handwritten notes into a revised PDF

1. Drop the new PDF onto the annotated original, or choose **Revise…** on the original.
2. Weft matches identical pages that appear once in each PDF. For a changed or repeated page, use **Review** to pick a destination for its notes or skip it.
3. Choose **Save new draft**. Your original stays in the library, and copied strokes remain editable at their original positions.

Sync the original pages first. Each PDF can be up to 650 pages and 32 MiB. Sending the draft to the tablet requires a companion with PDF import support.

## Storage limits

| What uses space | Default per account |
| --- | --- |
| Notes, ink, images, and edit history | 1 GiB |
| Source PDFs and PDF previews of EPUBs | 3 GiB |

Relay operators can change these limits. Check your allowance in [Settings → Storage & sync](/settings).

- **PDF allowance full.** A tablet upload can replace server copies of older tablet PDF backgrounds, starting with the least recently opened. Originals stay on the tablet. Handwriting, history, and PDFs imported in the browser stay on the relay. If there’s still too little space, the relay declines the upload and keeps the existing files.
- **Notes allowance full.** New edits that need more space may wait to upload.

## The 50-day Free window

Recent notebooks and PDFs sync after pairing, up to the allowance shown in [Storage & sync](/settings). You can edit those files with the tablet asleep.

- Opening a document online restarts its 50 days after it syncs. For documents already hosted when you join the trial, the first such sync starts the clock.
- After 50 days, Weft can drop its copy only if the tablet has all pages and attachments, no edits are pending, and a separate backup matches the editable history. If the relay can’t safely make room, the upload pauses.
- **On tablet** means you need the connected tablet to reopen that document. Open it on the tablet or select it in the library to bring it back. Hosted exports skip tablet-only files. [USB backup guide](/install#backup)

## Missing PDF background

If you can see your handwriting on a blank page, open the document on the connected tablet. In [Storage & sync](/settings), make sure the document and its folder are included, then choose **Check again** after the tablet has had time to upload the PDF.

---
title: Editing and sync
description: Check a save, understand overlapping edits and restore a page.
---

Draw, type or edit layers in an open notebook. To add an image, paste or drop a PNG or JPEG up to 20 MiB.

Try drawing a rectangle in the browser and opening it on your tablet. The tablet sees pen strokes. Weft keeps a [link between the rectangle and those strokes](/docs/sync#how-a-page-fits-together) so you can select and resize it in the browser.

## Paste from tldraw

Select objects in tldraw or tldraw Office and choose **Copy**. Click the Weft canvas and press **⌘V** on Mac or **Ctrl+V** on Windows or Linux. You can edit labels, move grouped objects together and drag boxes with their arrows still attached. **Copy as PNG** gives you a single picture.

Weft can paste embedded PNG and JPEG images up to 20 MiB each. Use uncropped images at full opacity without links. If a selection includes an unsupported object or an image that needs a download, copy the other objects separately. Weft leaves the page unchanged.

## Paste on the canvas

Click the paper and press **⌘V** or **Ctrl+V**. Undo removes the whole paste. While you’re typing, paste inserts text at the caret.

- **Text and links** become editable text. Weft keeps supported formatting, numbers and JSON. Links stay on the page without fetching a preview. You can also paste a single UTF-8 text, Markdown or Mermaid file up to 256 KiB.
- **PNG and JPEG files** become separate photos, up to 20 MiB each. Weft converts a self-contained static SVG to a PNG and tells you when it does. If any file is unsupported, the page stays unchanged. Use **Import files** in the library for a PDF.
- **Excalidraw** selections with basic shapes, labels, lines, arrows and freehand strokes become editable objects. Styles can differ. For a selection with images or frames, try copying the shapes separately.
- **Mermaid** flowcharts, sequence diagrams, state diagrams and mind maps become editable shapes. Move the group together or ungroup it to rearrange the parts. Try copying these two lines together.

```text
flowchart LR
A[Ready] -->|send| B[Review]
```

You can also paste a complete Markdown code block labeled `mermaid`. Weft loads the diagram tools on demand. If they're unavailable offline, or a diagram uses unsupported syntax or external resources, Weft keeps the source as text and tells you. Use **⇧⌘V** or **Ctrl+Shift+V** to paste the source directly.

## Find a page

Choose the page number or name to jump to a page. Its menu lets you **Rename page** in Weft or **Create new page** after it.

Bookmark the page in your browser. The link requires the same account. This browser remembers your zoom and position on recent pages.

If you import an EPUB, your notes stay on the pages laid out at import. The original EPUB download contains the book without your handwriting.

In a notebook, open **Page templates** to choose a background from your tablet.

## Did my edit sync?

**Saved in this browser** means you can keep editing offline. When you reconnect, reopen the notebook and choose **Sync** before clearing browser data. If saving fails, keep the tab open and retry.

**Synced with Weft** means Weft has your edit. Your tablet may still need to download it. Open the page there to check.

## Branches and links

Open **Main → Create branch** to try a change without sending it to your tablet. To start from an earlier save, open **History**, preview the save and choose **Create branch**.

Open the branch menu to compare pages.

- **Update from Main** brings recent edits into the branch. Check the preview, choose **Use Main** or **Use branch** where the edits overlap, then choose **Update branch**.
- **Review changes** shows what will reach your tablet. If you choose **Keep page** and the PDF has changed, check that the marks still line up. Confirm the changes, then choose **Merge into Main**. Weft archives the branch and closes its public links.

Choose **Share** on the page you want someone to see first. Anyone with the link can open it without an account or password. Choose **Share from** to use a different branch.

- **View only** shares a fixed preview. Choose **This page only** or **All pages**, then **Create view link**. For an earlier version, open it in **History** first. Revoke a preview to replace it. Older live view links still show new edits until you revoke them.
- **Can edit** shares all pages of a branch. On Main, **Create edit link** makes a branch called **Shared edits**. Guests can see later edits, draw and erase on existing pages, and use up to 64 MiB of your storage. Open the branch to sync their edits. Review changes before merging into Main.

For a PDF or book, **This page only** uses a picture of the selected background. Sharing all pages includes the PDF. The original EPUB stays private. Ordinary links can include native ink and photos with embedded metadata. Guests see available notebook templates as images. Page names, unused templates, other notebooks and private history stay private. Revoking a link stops future access. People can keep copies they saved.

### Embed a notebook page in Braid

1. Open the saved page in a Weft notebook. Choose **Share → View only → Embed this page → Create embed**. A notebook or branch has one view link at a time. If one already exists, replacing it requires revoking access for its readers.
2. Choose **Copy embed**. In a [Braid wiki you can edit](https://braid.org/editing), paste the HTML on its own line with a blank line above and below. A bare URL makes a link. For a site that blocks frames, use **Copy link**.

The code contains the full view link, including its key. The host, readers and anyone with access to the wiki source or its history can use it without a Weft account. Only paste it where you want to share that page. Weft sends a fixed picture of the page, including visible photos as pixels. Original files, photo metadata and other pages stay private. PDF and EPUB documents support ordinary links only.

Very long pages, missing images or templates, and transparent shapes can prevent printing. If the wiki uses HTTPS, the Weft site must also be reachable over HTTPS.

Renaming or moving the notebook keeps the same preview. To show a later edit, **Revoke view link**, create a new embed and replace the code. Opening a preview requires a connection. An open page can remain visible offline until Weft checks access again. Revoking the link cannot erase saved copies.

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

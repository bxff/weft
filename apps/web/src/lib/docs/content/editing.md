---
title: Editing and sync
description: Check a save, understand overlapping edits and restore a page.
---

Draw, type or edit layers in an open notebook.

Try drawing a rectangle in the browser and opening it on your tablet. The tablet sees pen strokes. Weft keeps a [link between the rectangle and those strokes](/docs/sync#how-a-page-fits-together) so you can select and resize it in the browser.

## Paste on the canvas

Click the paper and press **⌘V** on Mac or **Ctrl+V** on Windows or Linux. While you’re typing, paste inserts text at the cursor. **Undo** removes the whole paste.

- <span id="paste-from-tldraw"></span>**tldraw and tldraw Office** keep shapes, labels, strokes and groups editable. Copy arrows with the boxes they connect. Use embedded PNG or JPEG images at full opacity, without crops or links. **Copy as PNG** gives you one picture.
- **reMarkable files** — In your own library, paste or drop a v6 `.rm` page (up to 32 MiB) or an `.rmdoc` notebook (up to 128 MiB). Use the complete notebook for photos. Choose one page if there are several. Strokes stay editable and typed text becomes a movable box. Weft asks before revealing hidden marks or combining layers. Weft can’t safely copy cropped photos. Remove them from a copy of the page first. Use **Import** for whole notebooks without cropped photos and for PDF or EPUB backgrounds.
- **Excalidraw** supports basic shapes, labels, lines, arrows and freehand strokes. Styles can differ. Leave out frames and images.
- **Text and links** stay editable, including numbers, JSON and supported formatting. Links don’t fetch previews. You can also paste one UTF-8 text, Markdown, JSON or Mermaid file up to 256 KiB.
- **PNG and JPEG** become separate photos, up to 20 MiB each. Weft converts static, self-contained SVGs to PNG and tells you. If a file or drawing selection is unsupported, try copying the supported parts separately.
- **Mermaid** flowcharts, sequence diagrams, state diagrams and mind maps become editable shapes. Paste a complete diagram or a Markdown block labeled `mermaid`. If conversion fails or the tools are unavailable offline, Weft keeps the source as text.

Try copying both lines. After pasting, choose **Ungroup**, click the paper and drag **Draft**. Both arrows follow.

```text
flowchart LR
Idea --> Draft --> Publish
```

To keep the code as text, use **⇧⌘V** or **Ctrl+Shift+V**. To place a paste at the pointer, turn on **Preferences → Paste at cursor**.

If you edit a linked shape’s strokes on the tablet, **Edited on tablet** may appear. **Keep as ink** leaves your changes in place. **Re-attach** previews the editable original before replacing the linked strokes. A native file alone doesn’t contain Weft’s shape links.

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

- **View only** shares the version you select. Later edits stay private. Choose **This page only** or **All pages**, then **Create view link**. For an earlier version, open it in **History** first. Revoke a preview to replace it. Older live view links still show new edits until you revoke them.
- **Can edit** shares all pages of a branch. On Main, **Create edit link** makes a branch called **Shared edits**. Guests can see later edits, draw and erase on existing pages, and use up to 64 MiB of your storage. Open the branch to sync their edits. Review changes before merging into Main.

For a PDF or book, **This page only** uses a picture of the selected background. Sharing all pages includes the PDF. The original EPUB stays private. Ordinary links can include native ink and photos with embedded metadata. Guests see available notebook templates as images. Page names, unused templates, other notebooks and private history stay private. Revoking a link stops future access. People can keep copies they saved.

### Embed a notebook in Braid

Open the page you want people to see first and choose **Share → Embed**. Use **Share from** to select a branch if needed. PDF and EPUB documents support ordinary links only.

1. Choose **View only** or **Can edit**.
2. Choose the current page (for example, **Page 2 only**) or **All pages**. With **All pages**, people can turn pages. If you allow updates or editing, they also get new pages you add to the shared notebook or branch.
3. For **View only**, choose **This version only** to keep the pages as they look now, or **Include later edits** to refresh them when you sync that notebook or branch in Weft on the web. Sharing from **History** always uses the selected version.
4. Choose **Create embed** or **Create editable embed**, then **Copy embed**. In a [Braid wiki you can edit](https://braid.org/editing), paste the HTML on its own line with a blank line above and below. If the host blocks frames, use **Copy link**. A bare URL makes a link. An HTTPS wiki needs a Weft site reachable over HTTPS.

**Anyone with the code gets the link and its key**, including the host and anyone who can read the wiki source or its history. No Weft account is required. In an editable embed they can all make changes. Use a view-only embed on a public wiki unless you want anyone to edit.

**View only** sends pictures of the shared pages. Visible photos appear as pixels. The original files, photo metadata, page names and private notebook history stay private. Very long pages, missing images or templates, hidden layers and transparent shapes can prevent sharing.

**Can edit** opens Weft’s guest editor on a branch. Sharing from Main creates a **Shared edits** branch. Guests can work with existing objects, draw, erase and add text and shapes. They receive editable content, including the identifiers and edit times needed to combine changes. They can move objects and see what is underneath. Weft re-encodes photos and refuses cropped originals. Use **View only** if a page contains something editors should not be able to uncover. Guest tools exclude external links, videos and nested embeds.

Open the shared branch to sync guest edits. Choose **Branches → Review changes** to decide what to merge into Main. Merging closes the branch’s links. Older Weft clients may need an update to manage branches with active editable or updating embeds.

Each source has one link per permission. An embed and its **Copy link** share the same access. To change what is shared, choose **Share → Embed**, select the permission, **Revoke embed**, then create and paste the replacement. Renaming or moving a notebook keeps the same embed. A one-page embed follows its original page when you reorder pages.

Opening an embed requires a connection. An open page can stay visible offline. Editors can keep working locally while offline, subject to browser storage. Once access is revoked they cannot send those unsynced edits. Revocation stops future access when Weft checks again. Anyone who had access may have kept copies, including earlier versions shared through the link.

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

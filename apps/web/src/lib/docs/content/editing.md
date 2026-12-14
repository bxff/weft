---
title: Editing and sync
description: Check a save, understand overlapping edits and restore a page.
---

Open a notebook to draw, type or edit layers. Drop or paste a PNG or JPEG up to 20 MiB.

## Find a page

Select the page number or name to jump to another page. Choose **Rename page** from its menu to give it a name in Weft. **Create new page** inserts a blank page after the current one.

Bookmark the page to come back to it. You’ll need the same Weft account to open the link. This browser remembers your zoom and position on recent pages.

In a notebook, open **Page templates** to choose a background from your tablet.

## Did my edit sync?

- **Saved in this browser** means your edit is on this device. You can keep working offline. Reconnect with the library open and choose **Sync** before clearing browser data.
- **Synced with Weft** means the browser has synced with the relay. Open the page on the tablet to check that it arrived there.
- If a local save fails, keep the tab open and retry before leaving.

## When edits overlap

If you circle a word offline and underline it on your tablet, both marks can appear when the devices reconnect. The browser waits until you finish drawing or typing to show incoming changes.

The tablet and browser can combine changes to handwriting, text, layers, images and shapes. Each save records where it started. You can still open earlier versions after a merge.

Retrying a save won’t duplicate your strokes. If two tablets give different strokes the same ID, Weft checks the ink and its position in the layer. When it can distinguish the two strokes, you can erase either one independently.

An offline tablet might send back an edit to a page you’ve since restored. If Weft can’t apply that edit without undoing the restore, it keeps the version separately. Open **History** and choose **Saved separately** to read it. You can still edit the current page.

If someone removed the page while you were editing offline, open **History** on any remaining page. Choose **Saved separately · Removed page** with the page number from your saved copy. The preview is read-only. **Back** returns to the page you were on.

[How paired sync handles conflicts](/docs/paired-sync#when-edits-conflict)

## Restore a page

**Undo** and **Redo** follow your edits on the open page. **History** syncs first, so reconnect to see saves you made offline. A single save can include several strokes.

Select a version to preview it. Choose **Back** to return or **Restore** to bring back that page and its images. Later edits stay in history. Restore requires a matching page background and a browser with Web Locks.

## Download your notes

Back up your tablet over [USB](/install#backup). This saves its native files. To include editable browser shapes and Weft history, also export your library.

1. Sync your devices. Bring back any [files marked Not syncing](/docs/library#free-sync) that you need in the export.
2. Choose [Settings](/settings) **→ Advanced recovery → Save recovery key**. Save this `.weft-key` file for this export. Your sign-in recovery code won’t open the archive.
3. In [Devices and API keys](/settings/keys), choose **Export** if available. The archive contains encrypted revisions and archived copies that reached Weft. Check `about.json` for unfinished syncs and notebooks still on the tablet. If `complete.json` is missing, download the archive again.

Store the key file separately. It records which versions your browser had seen. If the archive is missing one, the reader stops. A password alone can open your notes on a new computer, but it can’t tell you whether a backup is up to date.

[Open the export offline](https://github.com/bxff/weft/blob/main/device/revisions/README.md#open-an-account-export-offline) to check your files. If a notebook is only on your tablet, **Save key for hosted files** lets you open a partial export. Check the missing titles against your tablet.

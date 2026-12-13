---
title: Editing and sync
description: Check a save, understand overlapping edits and restore a page.
---

Open a notebook to draw, type or edit layers. Drop or paste a PNG or JPEG up to 20 MiB. In the page menu, **Add page** inserts a blank page after the current one. **Remove page** leaves at least one page in the notebook.

## Did my edit sync?

- **Saved in this browser** means your edit is on this device. You can keep working offline. Reconnect with the library open and choose **Sync** before clearing browser data.
- **Synced with Weft** means the browser has synced with the relay. Open the page on the tablet to check that it arrived there.
- If a local save fails, keep the tab open and retry before leaving.

## When edits overlap

If you circle a word offline and underline it on your tablet, both marks can appear when the devices reconnect. The browser waits until you finish drawing or typing to show incoming changes.

The tablet and browser can combine changes to handwriting, text, layers, images and shapes. Each save records where it started. You can still open earlier versions after a merge.

Retrying a save won’t duplicate your strokes. If two tablets give different strokes the same ID, Weft checks the ink and its position in the layer. When it can distinguish the two strokes, you can erase either one independently.

If a version is **still saved separately**, the current page stays open. For example, an offline tablet may send back a page you’ve since restored. Weft keeps the earlier edit in its history instead of undoing the restore. The [SDK](/docs/api#sdk) can read the separate version. [How paired sync handles conflicts](/docs/paired-sync#when-edits-conflict).

## Restore a page

**Undo** and **Redo** follow your edits on the open page. **History** syncs first, so reconnect to see saves you made offline. A single save can include several strokes.

Select a version to preview it. Choose **Back** to return or **Restore** to bring back that page and its images. Later edits stay in history. Restore requires a matching page background and a browser with Web Locks.

## Download your notes

Back up your tablet over [USB](/install#backup). This saves its native files. To include editable browser shapes and Weft history, also export your library.

Sync your devices. Check for [files marked Not syncing](/docs/library#free-sync) and bring them back if you can. In **Library**, choose **Settings → Manage keys → Save recovery key** for each library. Weft checks each notebook in turn and writes the IDs of the latest saves to the key file. Keep it for this export. A newer key can require edits that the export doesn’t contain.

In [Access](/settings/keys), choose **Export** if available. The archive contains the encrypted revisions that reached Weft, including archived copies. It can’t include files or edits that never synced. If `complete.json` is missing, download it again.

Store those keys separately from the archive. A key saved later may be too new to open it. [Open the export offline](https://github.com/bxff/weft/blob/main/device/revisions/README.md#open-an-account-export-offline) to check your files.

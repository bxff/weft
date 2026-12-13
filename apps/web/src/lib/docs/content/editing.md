---
title: Editing and sync
description: Check a save, understand overlapping edits and restore a page.
---

Open a notebook to draw, type or edit layers. Drop or paste a PNG or JPEG up to 20 MiB. In the page menu, **Add page** inserts a blank page after the current one. **Remove page** leaves at least one page in the notebook.

## Did my edit sync?

- **Saved in this browser** means your edit is on this device. You can keep working offline. Reconnect with the library unlocked and choose **Sync** before clearing browser data.
- **Synced with Weft** means the browser has synced with the relay. Open the page on the tablet to check that it arrived there.
- If a local save fails, keep the tab open and retry before leaving.

## When edits overlap

If you circle a word offline and underline it on your tablet, both marks can appear when the devices reconnect. The browser waits until you finish drawing or typing to show incoming changes.

Both devices use the same rules to combine compatible changes to ink, erasures, typed text, layers, images and browser shapes. Each revision records the version it started from. A merge links both saves.

If a version is **still saved separately**, the current page stays open. For example, an offline tablet may send back a page you’ve since restored. Weft keeps the earlier edit in its history instead of undoing the restore. The [SDK](/docs/api#sdk) can read the separate version. [How paired sync handles conflicts](/docs/paired-sync#when-edits-conflict).

## Restore a page

**Undo** and **Redo** follow your edits on the open page. **History** shows saved page versions, including local saves. One save can include several strokes.

Select a version to preview it. Choose **Back** to return or **Restore** to bring back that page and its images. A restore creates a new revision. Later edits remain in history.

## Download your notes

Sync your devices, then choose **Export** in [Access](/settings/keys) if available. The archive contains encrypted revisions that reached the relay. If `complete.json` is missing, download it again.

Keep the archive and each library’s recovery key separately. [Open the export offline](https://github.com/bxff/weft/blob/main/device/revisions/README.md#open-an-account-export-offline) to check your files. A [USB backup](/install#backup) saves the tablet’s native files. Keep the export for browser shapes and history.

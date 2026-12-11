---
title: Paired sync
description: Use Weft and reMarkable Cloud together on Paper Pro and recover edits that need attention.
---

Paired sync lets the same notebook reach Weft and reMarkable Cloud. It is an opt-in setup for the Paper Pro on verified firmware. The standard installer still uses Weft alone.

You open the notebook in the tablet editor as usual. Weft keeps a second library on the tablet for the original reMarkable sync process, which uses your existing reMarkable sign-in. The two libraries share notebook IDs, and both sync with the same Weft relay account. This gives each process its own files to write.

## When edits conflict

If you circle a word in Weft while someone underlines it on another tablet, the tablet editor can keep both marks. Strokes carry an author and an ID, so two tablets can use the same number for different strokes.

The companion remembers the last Weft revision it installed. If reMarkable sync brings in a competing page, the tablet editor can merge it with the current Weft page in a temporary notebook in Trash. Weft saves the editor’s result against the revision it sent. If someone edits the page during the merge, the companion retries with the newer page. A repeat upload gets the original receipt.

Weft keeps the versions that went into a conflict, with their images. The editor can combine the changes or keep one version. You can carry on editing. If you restore an earlier revision while a merge is pending, the restored page stays open and the incoming edit goes into recovery. If the relay is offline, the companion keeps the pending upload on the tablet and picks up later saves when it reconnects.

To check for a saved version, open the affected page in Weft and click its cloud sync status. Choose **Download relay draft** to keep a copy. A notebook bundle also offers **Restore as notebook**, which saves a separate notebook in **My files**. Recovery files saved only on the tablet are kept in the paired profile’s stock state directory.

Changes to folders and page order use notebook and page IDs. Weft checks the current catalogue before moving items or projecting a new page order. An incomplete catalogue cannot delete a notebook by omission.

## Existing tablets

Keep separate, current copies of the editor library and the signed-in reMarkable library before switching. Stage those snapshots on the tablet with the paired companion build.

```sh
rmsyncd --prepare-paired-migration "$archive" \
  --editor-snapshot "$editor" --stock-snapshot "$stock" \
  --migration-id "$migration_id" --stock-working "$working"
```

The receipt gives the archive path and manifest digest. Both original copies stay in the archive, including notebooks that differ. The stock working copy starts from the verified reMarkable snapshot. Genuine stock sync builds its index on first run.

With a verified paired profile and both Weft device credentials ready, run `weft setup --paired-profile PROFILE` from the host. The profile binds the stock library and executable, reMarkable account, Weft pairing, and migration archive. `--paired-config TABLET_PATH` selects a private editor config outside the default Weft directory.

`weft setup --weft-only` returns to Weft-only sync and keeps the separate stock library and recovery files. Reconcile the two libraries before returning the live library to stock sync.

If a firmware update changes the stock sync executable, paired sync pauses. You can still open your local notebooks on the tablet.

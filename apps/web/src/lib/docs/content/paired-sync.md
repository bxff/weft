---
title: Paired sync
description: Use Weft and reMarkable Cloud together on Paper Pro and recover edits that need attention.
---

Paired sync lets the same notebook reach Weft and reMarkable Cloud. It is an opt-in setup for the Paper Pro on verified firmware. The standard installer still uses Weft alone.

You open the notebook in the tablet editor as usual. Weft keeps a second library on the tablet for the original reMarkable sync process, which uses your existing reMarkable sign-in. The two libraries share notebook IDs, and both sync with the same Weft relay account. This gives each process its own files to write.

## When edits conflict

Weft automatically merges compatible edits into the same page. For example, if you circle a word in Weft while someone underlines a different word on another copy, both marks can sync back to that page. Weft uses a verified page checkpoint and the IDs of native strokes and layers to recognize new ink and avoid duplicating ink it has already seen.

If Weft can’t verify how to apply a change, it keeps the current page and saves the incoming version for recovery, including its linked images. For example, a missing stroke could be an erasure or could come from a copy made before that stroke arrived. If Weft can’t save the competing version yet, it holds the change and can pause reMarkable Cloud sync. The tablet and browser can still sync through Weft.

The reMarkable sync process can also leave its own conflict copies. Weft archives copies still present at the end of a sync batch before the next batch can replace them.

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

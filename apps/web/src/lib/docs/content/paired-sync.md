---
title: Paired sync
description: Use Weft and reMarkable Cloud together on Paper Pro and recover edits that need attention.
---

Paired sync lets the same notebook reach Weft and reMarkable Cloud. It is an opt-in setup for the Paper Pro on verified firmware. The standard installer still uses Weft alone.

You open the notebook in the tablet editor as usual. Weft keeps a second library on the tablet for the original reMarkable sync process, which uses your existing reMarkable sign-in. The two libraries share notebook IDs, and both sync with the same Weft relay account. This gives each process its own files to write.

## When edits conflict

If you circle a word in Weft while someone underlines it on another tablet, both marks appear on the same page. Each stroke carries its author and an ID. Weft can recognize both strokes even if the two tablets numbered them alike. Retrying the upload leaves each mark on the page once.

Weft remembers the page it last put on the tablet. A stroke missing from an incoming copy may have been drawn after that copy was opened. Weft keeps the stroke unless the incoming page records an erasure it can match. It also uses native edit records to combine supported changes to typed text and layers.

Sometimes reMarkable sync leaves a competing page beside the one it saved. Weft keeps a copy with its images and tries to merge it automatically. If two different marks claim the same identity, or Weft cannot verify a change, the current page stays open and the other version is kept for recovery. If the relay is unavailable, an archived copy can wait on the tablet until it reconnects.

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

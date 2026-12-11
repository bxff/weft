---
title: Paired sync
description: Use Weft and reMarkable Cloud together on Paper Pro, and recover edits when the two copies differ.
---

Paired sync lets the same notebook reach Weft and reMarkable Cloud. It is an opt-in setup for the Paper Pro on verified firmware. The standard installer still uses Weft alone.

You open the notebook in the tablet editor as usual. Weft keeps a second library on the tablet for the original reMarkable sync process, which uses your existing reMarkable sign-in. The two libraries share notebook IDs, and both sync with the same Weft relay account. This gives each process its own files to write.

## When edits conflict

If you add a stroke on the tablet and another in Weft from the same version of a page, Weft can keep both. For a page from reMarkable Cloud, Weft compares the file with the verified revision it recorded for the tablet’s reMarkable sync copy. It can merge new strokes when the rest of that copy is intact.

Suppose you draw a circle in Weft, then reMarkable sends back a page with an underline and no circle. Someone might have underlined an older copy before the circle arrived, or they might have erased the circle. The copy on the tablet tells Weft what the incoming file would replace. The person who made the edit may have opened a different version. Removals and changes to the page structure need recovery review for the same reason.

When a merge is unsafe, Weft keeps its current page and retains the incoming version for recovery, including its linked images. If it can’t save the competing version yet, Weft holds the change and can pause reMarkable Cloud sync. The tablet and browser can still sync through Weft.

The reMarkable sync process can also leave its own conflict copies. Weft archives copies still present at the end of a sync batch before the next batch can replace them.

Open **Cloud sync** on the affected page in Weft and choose **Review saved drafts**. Select a draft to preview its ink and typed text. Use **Combine** on a blank notebook to save compatible ink on one page or preserve both versions as separate pages in a new notebook. **Download** saves the full draft, and **Restore as notebook** saves a notebook copy in **My files**. Recovery files saved only on the tablet are kept in the paired profile’s stock state directory.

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

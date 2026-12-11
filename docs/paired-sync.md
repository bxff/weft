# Paired sync

Paired sync lets the same notebook reach Weft and reMarkable Cloud. It is an opt-in setup for the Paper Pro on verified firmware. The standard installer still uses Weft alone.

Weft's companion talks to the tablet editor on D-Bus. It starts the original reMarkable sync process with a private D-Bus connection and a separate copy of the library. That process uses the tablet's reMarkable sign-in to sync with the official apps. Both library copies use the same Weft relay account.

## When edits meet

Weft merges supported changes when it can establish where both edits started. Separate strokes can survive together, and an erase follows the ink it removed. When Weft cannot establish a common revision or safely combine changes, it keeps the incoming copy for recovery. The current page stays available while you decide which version to use.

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

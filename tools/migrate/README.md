# Import a library

The importer reads one account from a local backup. It can’t see unsent edits. It preserves both v1 and v2 notebook catalogues. The browser editor needs v2. Open older notebooks on the tablet.

1. Sync your browsers and tablets with the previous release. If you use paired sync, run that release’s `weft setup --weft-only` and keep both tablet folders.
2. If you enabled the 50-day window, back up the relay and the directory set in `WEFT_RETENTION_CAPSULE_DIR`. Retrieve all tablet-only notebooks.
3. Restore any EPUBs or PDFs in Trash, including those inside deleted folders. Let them sync and leave them in your library until the switch is complete. The importer ignores tablet files in Trash.
4. Review **Settings → Storage & sync** on the old release. Leave private items unchecked. The importer carries each exclusion forward, including a folder’s effect on its contents. It converts the history already on the relay and skips the tablet files of excluded items.
5. Stop the old clients and relay. Make a standalone SQLite snapshot and copy the matching files. Keep both with the tablet backup on a private machine.

For example, if the old database is `weft.db`, run these commands in its directory. SQLite includes any committed changes still in the write-ahead log.

```sh
mkdir -m 700 snapshot
sqlite3 -readonly weft.db "VACUUM INTO 'snapshot/library.db';"
cp -R weft.db-files snapshot/library.db-files
```

If the relay has no `weft.db-files` directory, skip the last command. Use `snapshot/library.db` as `WEFT_SNAPSHOT`.

Start the new relay with a fresh database at a separate path. It refuses the old schema. Keep the old installation and backup until you verify the imported library.

For a hosted account, verify the destination owner, plan and quota separately. The importer leaves account settings, billing records, device credentials and API keys behind. The new quota counts encrypted history and source files together. Check that the import fits before switching clients.

Keep the database, backups, deletion ledger and Free recovery snapshot outside the directory that deployments replace.

If the backup predates an account deletion, use the previous release’s offline restore tools and a current, independently verified deletion ledger to replay deletions first. Import only the closed, restored copy. Stop if you can’t verify the deletion state.

## Prepare the reader

From the repository root, build the [encrypted client](../../device/revisions/README.md#try-it-locally) and the release bridge. Use the same pinned reader as the migration test.

```sh
cargo build --manifest-path device/Cargo.toml --locked --release -p weft-revisions --example bridge
export WEFT_LEGACY_ROOT="$(mktemp -d)"
git archive 7c2d9ea9f4714e1befe1afede3132214aac8bebc | tar -x -C "$WEFT_LEGACY_ROOT"
(cd "$WEFT_LEGACY_ROOT" && bun install --frozen-lockfile --ignore-scripts --filter @weft/cloud)
```

## Convert offline

Set `WEFT_SNAPSHOT` to the database file, `WEFT_ACCOUNT` to the owner’s account ID and `WEFT_RELAY` to the destination origin. Set `WEFT_CACHE` to a new directory and `WEFT_KEY_FILE` to a new file outside it. Pick private paths for both.

If you’ll upgrade an existing tablet, set `WEFT_TABLET` to a frozen copy of its notebook folder. You also need this copy if a source or page is missing. EPUBs need this copy because the relay kept the rendered PDF. A later web open advances the reading position only if the page still exists.

If an excluded item is missing from the catalogue or needs a page or source from the tablet, conversion stops. Keep both backups. To allow that item to sync, check it and its parent folders on the old release, let the upload finish and take a fresh snapshot. This shares the item with the old relay. If you want it kept private, leave it unchecked and keep the old installation until you have a complete backup.

```sh
unset WEFT_API_KEY WEFT_API_KEY_FILE
bun --no-env-file --no-install tools/migrate/index.ts --prepare
```

If the old reader cannot replay a saved edit, conversion stops. Keep the original backup. Earlier recovery drafts stay in the local archive and never replace a live page.

Some older browser shapes refer to strokes that have since been erased on the tablet. The importer keeps the original revision, then saves a copy of the browser shapes without those links. It leaves the tablet ink alone.

Save the printed revision ID as `REVISION`. Back up the key file, its `.originals` companion and the cache. The key opens the new library. The second file unlocks a local archive of the original page records, edits, checkpoints and drafts, including retired pages.

If a synced page or image differs on the tablet, the archive keeps the tablet copy in `tablet_files`. Compare it with the relay copy before switching. Keep the frozen folder for excluded notebooks, items in Trash, unlisted pages and other native files.

Deleted items appear in **Library → Trash**. The importer uses the saved Weft copy for these items, even if the tablet has newer files in Trash. Restore the original on the tablet first if you need those edits. For a notebook deleted only in the old library, choose **Restore** in Weft.

The old relay kept the latest photo for each filename. If someone replaced a photo in place, an older revision can show the replacement. The importer copies custom paper into the encrypted library, up to 512 KiB per template and 4 MiB for the encoded collection. It reports any templates it could only keep in the archive.

To inspect that archive, set `WEFT_OUTPUT` to a new private filename and run `bun --no-env-file --no-install tools/migrate/index.ts --extract-originals`. The output contains readable JSON lines with binary fields in base64.

## Publish

Sign in as the destination owner before creating a library. In **Access → Import an existing library**, choose the library key file you just saved. Name the import, choose **Create API key**, then **Save as file**. Keep both files private. The bridge needs only the API key to publish.

```sh
unset WEFT_KEY_FILE
export WEFT_API_KEY_FILE=/path/to/weft-api-key
chmod 600 "$WEFT_API_KEY_FILE"
device/target/release/examples/bridge --publish-initial
```

The bridge downloads each uploaded notebook and checks it before publishing the library. The printed revision must match the offline result. If the transfer stops, repeat the command with the same cache and key. In the browser, sign in and choose **Settings → Recover from a file**. Choose the original library key file and set a Weft password. Revoke the import key in **Access**. Check a few pages and their history on a second client.

## Switch an existing tablet

Before editing anything, open the imported library and choose **Add tablet**. Save the profile outside your checkout. Use the revision printed by the importer and the [companion built from this checkout](../../device/revisions/README.md#install-on-a-test-tablet).

```sh
bun apps/cli/src/cli.ts setup --profile ~/Downloads/tablet.json --from-v1 "$REVISION" --no-auto-reinstall
bun apps/cli/src/cli.ts doctor
```

Setup checks the revision, names, folders and document types against the tablet before stopping sync. If every item is excluded, the frozen tablet inventory must match the imported library. If the check fails, keep the original installation and compare the frozen copies. Stay online until `doctor` reports that offline history is ready. Keep this tablet’s profile for future upgrades.

## Check the switch

Keep the old relay stopped. Open the library on a second device. Check the folder layout, Trash, recent edits, an earlier revision and a notebook with photos. Compare any files listed in `tablet_files` with the imported pages. A mark missing from one copy may have been erased.

Restore an encrypted backup on an isolated host and open it with the saved key. If you accept account deletions, [replay the deletion ledger](../../docs/account-deletion-recovery.md#restore-a-backup) before starting the restored relay.

Before the first new edit, you can roll back by stopping the new clients and relay and returning to the frozen installation. Once someone edits the imported library, use its encrypted backups for recovery. The old relay can’t read those edits.

After verifying every account, retire the old database, its files and any recovery capsules. Keep earlier backups private until they expire. They can contain readable notes.

## Test the importer

With the pinned reader and release bridge above, run this local test from the repository root. It uses synthetic data and opens the old store directly without starting a legacy server.

```sh
bun --no-env-file test tools/migrate/import.test.ts
```

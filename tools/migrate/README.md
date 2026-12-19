# Import a library

Moving a relay with existing encrypted accounts? Follow the [PostgreSQL cutover](../../docs/relay-recovery.md#one-cutover-of-an-encrypted-sqlite-relay).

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

### Upgrade a frozen tablet with synced PDFs in Trash

With a complete frozen tablet inventory, use `--prepare-tablet-upgrade` in place of `--prepare` to retain synced PDFs in Trash. Each sheet must have an explicit source index within the verified relay PDF. Keep both the tablet backup and the local originals. The importer does not read tablet Trash. An old EPUB still needs the normal restoration procedure.

If reconciliation finds either of these exceptions, set only the matching variable to the exact document UUID before preparing.

- `WEFT_ARCHIVE_EMPTY_TRASH_PDF` keeps one deleted, single-sheet PDF marker with no relay source or saved content in the encrypted local originals only. It will be absent from the new browser Trash. Its private tablet files stay on the tablet.
- `WEFT_PAUSE_RELAY_PDF` temporarily pauses one verified PDF absent from the tablet. After the companion confirms the active inventory, resume that PDF in **Settings → Storage & sync** and verify it opens on the tablet.

Check both the tablet status in the browser and the output of `weft doctor`. A tablet Trash marker can make a saved Trash item preview-only in the browser. Restore the original on the tablet first. If the tablet still has metadata without a catalogue, resolve the incomplete files before switching.

### Recover a browser view without a tablet

When the old tablet is unavailable, you can recover the last synced browser view from the relay backup alone. Keep the original backups. Follow the same account, deletion, quota and backup checks. Synced PDFs in Trash may stay there for this recovery.

Use this command in place of `--prepare` only for a browser recovery.

```sh
unset WEFT_API_KEY WEFT_API_KEY_FILE WEFT_TABLET
bun --no-env-file --no-install tools/migrate/index.ts --prepare-browser-view
```

The old browser used each sheet’s zero-based `fileIndex` in its saved PDF. The importer keeps document IDs, page IDs, order, synced notes and Trash. An inserted sheet without an index has no PDF background. A rendered EPUB becomes a static PDF with its original name. The old relay did not store the reflowable EPUB.

Recovery stops on a missing source, an out-of-range index, a document with no mapped sheets or an inserted sheet whose paper template the PDF editor cannot display. Examine the original source and several annotated sheets after publishing.

**Do not use this copy to upgrade an existing tablet.** The recovered catalogue lacks the tablet’s native editing history. A tablet with the same IDs may still hold different content or the original EPUB. If that tablet becomes available, keep it separate and compare both copies before choosing a recovery path.

## Publish

Sign in as the destination owner before creating a library. In **Settings → Devices and API keys → Import an existing library**, choose the library key file you just saved. Name the import, choose **Create API key**, then **Save as file**. Keep both files private. The bridge needs only the API key to publish.

```sh
unset WEFT_KEY_FILE
export WEFT_API_KEY_FILE=/path/to/weft-api-key
chmod 600 "$WEFT_API_KEY_FILE"
device/target/release/examples/bridge --publish-initial
```

The bridge downloads each uploaded notebook and checks it before publishing the library. The printed revision must match the offline result. If the transfer stops, repeat the command with the same cache and key. In the browser, sign in and choose **Settings → Recover from a file**. Choose the original library key file and set a Weft password. Revoke the import key in **Settings → Devices and API keys**. Check a few pages and their history on a second client.

## Optional hosted password upgrade

On hosted Weft, use the steps below in place of **Recover from a file**. Keep public access closed during import. Start from a verified,
deletion-replayed snapshot. Use the same Clerk instance, issuer and user ID for each
account. Publish each complete library to that owner, compare the printed revision
and revoke the temporary credential. Do not offer an empty new library for an owner
whose conversion failed. Check storage for the encrypted history, rotation and reserve.

Stop the relay. Unset `WEFT_API_KEY_FILE`. Set `WEFT_KEY_FILE` back to the original library key for this owner. Create a dedicated absolute directory with mode 0700, owned by the
relay user, outside the database, static assets and backup rotation. Configure
`WEFT_LIBRARY_UPGRADE_DIR`, `WEFT_ACCOUNT_PROVIDER_ISSUER` and
`WEFT_ACCOUNT_AUTHORIZED_ORIGIN`. Set `WEFT_LIBRARY_UPGRADE_RELAY` to the public
relay origin if it differs from the web origin. For each owner install a single
0600 file named `<Clerk user ID>.json` containing the exact issuer, user ID and
original generated library key. Run as the relay user in a private shell.

```sh
bun --no-env-file -e '
  import { writeFileSync } from "node:fs"
  const { WEFT_ACCOUNT: user, WEFT_ACCOUNT_PROVIDER_ISSUER: issuer,
    WEFT_KEY_FILE: path, WEFT_LIBRARY_UPGRADE_DIR: dir } = process.env
  if (!dir || !issuer || !path || !/^user_[A-Za-z0-9_-]+$/.test(user ?? "")) throw Error("Check the owner and paths")
  const file = await Bun.file(path).json()
  writeFileSync(dir + "/" + user + ".json", JSON.stringify({ user, issuer, file }), { flag: "wx", mode: 0o600 })'
```

Keep the originals archive and its companion separate. Never include transfer
files in snapshots, logs or backups. Remove other copies of the temporary library
key after verifying staging. Keep the current transfer directory mounted read-write
on a single relay, including across restores. Preserve the empty `.used` receipts. Their names contain the library ID and a hash binding the owner to that library. Startup requires each matching rotation or a recorded deletion of that owner.
Once an owner finishes setup, take a fresh backup. Reverting the deployment to v1 would lose the new keys and any subsequent edits. A receipt proves the first rotation only. Check the latest revision before restoring a backup.

A recently signed-in owner chooses a Weft password locally. Keep the browser online
while it verifies each notebook and rotates all keys. After a quota refusal the owner can retry. If the connection drops, reload
and use the chosen password if prompted.

The relay writes a `.used` receipt before committing rotation and removes the
transfer file afterwards. If both survive a crash, the relay refuses to start.
Keep both files and stop the service. Compare the database with the latest verified
journal. If enrollment and rotation committed, remove only the corresponding
transfer file. If the original import is still at its verified initial revision
and you can rule out a rollback, remove only the premature receipt and retry.
Never reinstate a consumed key from backup.

Have each owner save their verified recovery key after setup. After a restore, sign-in
methods are cleared and a saved key or previously registered browser is necessary.
Keep the original tablet backup until encrypted enrollment and native files have been checked.

## Switch an existing tablet

If you use paired sync, [switch to Weft alone](https://weft.page/docs/paired-sync#return-to-weft-alone) first. Keep the paired copy until you have verified the new installation.

Before editing anything, open the imported library and choose **Add tablet**. Save the profile outside your checkout. Use the revision from the **new** profile. A hosted password upgrade changes it, so the revision printed by the importer will no longer match. Use the [companion built from this checkout](../../device/revisions/README.md#install-on-a-test-tablet).

```sh
REVISION=$(bun --no-env-file -e 'console.log((await Bun.file(process.argv[1]).json()).directory.from)' ~/Downloads/tablet.json)
bun apps/cli/src/cli.ts setup --profile ~/Downloads/tablet.json --from-v1 "$REVISION" --no-auto-reinstall
bun apps/cli/src/cli.ts doctor
```

Setup checks the revision, names, folders and document types against the tablet before stopping sync. If every item is excluded, the frozen tablet inventory must match the imported library. If the check fails, keep the original installation and compare the frozen copies. Stay online until `doctor` reports that offline history is ready. Keep this tablet’s profile for future upgrades.

## Check the switch

Keep the old relay stopped. Open the library on a second device. Check the folder layout, Trash, recent edits, an earlier revision and a notebook with photos. Compare any files listed in `tablet_files` with the imported pages. A mark missing from one copy may have been erased.

Restore an encrypted backup on an isolated host and open it with the saved key. If you accept account deletions, [replay the deletion ledger](../../docs/account-deletion-recovery.md#restore-a-backup) before starting the restored relay.

You can return to the frozen installation only before anyone has set up a password, linked a new device or made an encrypted edit. After that, recover from the encrypted deployment. The old relay can’t read the new keys or edits.

After verifying every account, retire the old database, its files and any recovery capsules. Keep earlier backups private until they expire. They can contain readable notes.

## Test the importer

With the pinned reader and release bridge above, run this local test from the repository root. It uses synthetic data and opens the old store directly without starting a legacy server.

```sh
bun --no-env-file test tools/migrate/import.test.ts
```

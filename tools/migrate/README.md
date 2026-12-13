# Import a library

Use a private machine and a copy of a closed relay database. Keep the matching `-files` directory beside it. The importer reads one account at a time. Run it after every device has finished syncing. It can’t see unsent edits.

If the old installation runs paired sync, use that release’s `weft setup --weft-only` before freezing the library. Keep both tablet directories.

Keep the original backup until you’ve checked the import on another device. A backup from before an account deletion must go through Weft’s [restore procedure](../../docs/account-deletion-recovery.md) first.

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

If you’ll upgrade an existing tablet, set `WEFT_TABLET` to a frozen copy of its notebook folder. You also need this copy if a source or page is missing. EPUBs need this copy because the relay kept the rendered PDF. Resolve sync exclusions and retrieve any tablet-only notebooks before converting.

```sh
unset WEFT_API_KEY
bun --no-env-file --no-install tools/migrate/index.ts --prepare
```

Save the printed revision ID. Back up the key file, its `.originals` companion and the cache. The key opens the new library. The second file unlocks a local archive of the original page records, edits, checkpoints and drafts, including retired pages.

To inspect that archive, set `WEFT_OUTPUT` to a new private filename and run `bun --no-env-file --no-install tools/migrate/index.ts --extract-originals`. The output contains readable JSON lines with binary fields in base64.

## Publish

Use an empty encrypted relay. Set `WEFT_API_KEY` to the destination owner’s encrypted-notebook API key.

```sh
device/target/release/examples/bridge --publish-initial
```

The bridge downloads each uploaded notebook and checks it before publishing the library. The printed revision must match the offline result. If the transfer stops, repeat the command with the same cache and key. Open the library with the new key file on a second client and check a few pages and their history.

## Switch an existing tablet

Before editing anything, open the imported library and choose **Add tablet**. Save the profile. Use the revision printed by the importer and the [companion built from this checkout](../../device/revisions/README.md#install-on-a-test-tablet).

```sh
bun apps/cli/src/cli.ts setup --profile tablet.json --from-v1 "$REVISION" --no-auto-reinstall
bun apps/cli/src/cli.ts doctor
```

Setup checks the revision, names, folders and document types against the tablet before stopping sync. If the check fails, keep the original installation and compare the frozen copies. Stay online until `doctor` reports that offline history is ready. Keep this tablet’s profile for future upgrades.

The old relay and its backups still contain readable data. Keep the old writers stopped during the switch.

## Run the legacy relay tests

The relay and browser tests that still use the old protocol seed a local database with the pinned tablet build. With the reader checkout above, run

```sh
cargo build --locked --release --no-default-features --manifest-path "$WEFT_LEGACY_ROOT/device/Cargo.toml" --target-dir device/target/v1
```

# Tablet installer

For a new installation, open the encrypted library and choose **Add tablet**.
Save the profile privately. It contains the library key and a device token.
Keep a separate copy of the recovery key. Follow the
[build instructions](../revisions/README.md#install-on-a-test-tablet), then connect the tablet over USB.

```sh
weft setup --profile tablet.json
weft doctor
```

Keep the tablet online until `weft doctor` reports that offline history is
ready. Run `weft setup` without a profile to update an encrypted installation.

For a v1 installation, let every browser and tablet finish syncing with the
previous release before stopping the old relay. Follow the
[offline import instructions](../../tools/migrate/README.md) to prepare and
verify a separate encrypted library. When switching the original tablet, use
`weft setup --profile tablet.json --from-v1 "$REVISION"` with the revision
printed by the importer.

The companion lives in `/home/root/weft`. It checks the firmware before
starting. If the sync interface has changed, Weft pauses sync.

During setup and sync, Weft checks the native page versions before writing
a notebook. Tablet software 3.26 cannot open pages that require the newer
photo format. Weft keeps the affected notebook installation pending and
logs “tablet reader incompatible”. The encrypted originals stay in
sync history. Update the tablet to a compatible release, then run
`weft doctor` after sync resumes.

This check applies to standard and paired installations. Weft uses the
3.26 reader limits when `IMG_VERSION` in `/etc/os-release` identifies
3.26. Other releases and missing version information retain the existing
3.29 limits. The check alone cannot confirm compatibility with untested
firmware.

Weft also checks long passages before writing a page. Some tablet
versions decode text in 8 KiB chunks. A split inside a character can
damage it when the tablet reopens the page. Weft keeps that version in
History. A software update alone may not fix this kind of split.

Open tablet sync details in Weft to check for a compatibility notice.
The encrypted report flags the affected tablet without naming any pages.
Older web clients skip reports with this flag. Refresh Weft to load the
current client. The notice clears when the tablet reports that the hold
has ended.

After a firmware update, check which service is running. Automatic repair
tries to restore Weft’s service files. Use `--no-auto-reinstall` to turn it off.
Run `weft doctor` over USB if the tablet does not reconnect.

Update the companion over USB using a
[verified release](https://weft.page/docs/tools#install-a-verified-tablet-release)
or a [local build](https://weft.page/docs/self-hosting#build-the-tablet-companion).

On a standard installation, `weft uninstall` removes the service and editor overrides
and attempts to restore stock sync. It leaves the files under `/home/root/weft` in place.
Check the tablet after uninstalling to confirm stock sync resumed.

If you set up paired sync, uninstall stops to protect the separate libraries.
[Switching to Weft alone](https://weft.page/docs/paired-sync#return-to-weft-alone)
keeps both copies and leaves that check in place.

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

## Uninstall and reinstall

On a standard installation, close open notebooks, let changes sync and back
up your native files. Run `weft uninstall` over USB. It verifies that the
daemon stopped before returning sync to reMarkable. It checks that stock
sync owns the bus name before restarting the editor. If it fails, check the
reported service and retry. Check that stock sync resumes on the tablet.

Keep `/home/root/weft`. It holds your tablet profile, local history, unsent
changes and any verified release receipt. Your native notebooks remain in
the editor’s library. To reinstall on this tablet, repeat your setup command
without `--connect` or `--profile`. Keep any `--release TAG --no-auto-reinstall`
or `--companion PATH` options. For expired access, [refresh the same
profile](https://weft.page/docs/self-hosting#reconnect-a-tablet). Run
`weft doctor` and check your history after reconnecting.

If only reMarkable Connect files remain, wait for the native downloads and
back them up. With no local Weft state, connect a new tablet profile to
the same Weft library. Weft can match an earlier signed revision and
recover editable shapes and history from that library. A new document ID
requires [explicit shape recovery](https://weft.page/docs/library#recover-shapes-on-a-duplicate).
Native files alone cannot recreate the Weft history or an erased unsent edit.

The optional [weft-tablet helper](../../tools/weft-tablet/README.md#install-over-wi-fi)
has its own install, update and removal commands. Firmware repair applies
only to the sync companion.

If you set up paired sync, uninstall stops to protect the separate libraries.
[Switching to Weft alone](https://weft.page/docs/paired-sync#return-to-weft-alone)
keeps both copies and leaves that check in place.

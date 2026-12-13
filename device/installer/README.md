# Tablet installer

Save the profile from **Add tablet**. It contains the library key. Follow the
[build instructions](../revisions/README.md#install-on-a-test-tablet), then connect the tablet over USB.

```sh
weft setup --profile tablet.json
weft doctor
```

Run `weft setup` without a profile to update an encrypted installation.
To switch from a previous release, [import the library](../../tools/migrate/README.md#switch-an-existing-tablet) first.

The companion lives in `/home/root/weft`. It checks the firmware before
starting. If the sync interface has changed, Weft pauses sync.

After a firmware update, check which service is running. Automatic repair
tries to restore Weft’s service files. Use `--no-auto-reinstall` to turn it off.
Run `weft doctor` over USB if the tablet does not reconnect.

Update the companion over USB using a
[verified release](https://weft.page/docs/tools#install-a-verified-tablet-release)
or a [local build](https://weft.page/docs/self-hosting#build-the-tablet-companion).

`weft uninstall` removes the service and editor overrides and attempts to
restore stock sync. It leaves the files under `/home/root/weft` in place.
Check the tablet after uninstalling to confirm stock sync resumed.

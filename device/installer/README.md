# Tablet installer

The host-side `weft` CLI uses SSH to install, check, link, and uninstall the tablet daemon.

```sh
weft setup --host root@10.11.99.1
weft doctor --host root@10.11.99.1
weft uninstall --host root@10.11.99.1
```

Use the web setup page for the install command when you also want to link
the tablet to a relay. `weft setup` installs under `/home/root/weft`, checks
firmware compatibility, and sets up the service to take over tablet sync.
Weft checks the sync interface before starting. If the check fails, an
[encrypted installation](../revisions/README.md#install-on-a-test-tablet)
pauses. A conventional installation tries to start reMarkable sync.

After a firmware update, check which service is running. Automatic repair
tries to restore Weft’s service files. Use `--no-auto-reinstall` to turn it off.
Run `weft doctor` over USB if the tablet does not reconnect.

Update the companion over USB using a
[verified release](https://weft.page/docs/tools#install-a-verified-tablet-release)
or a [local build](https://weft.page/docs/self-hosting#build-the-tablet-companion).

`weft uninstall` removes the service and editor overrides and attempts to
restore stock sync. It leaves the files under `/home/root/weft` in place.
Check the tablet after uninstalling to confirm stock sync resumed.

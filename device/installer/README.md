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
Weft checks the sync interface before starting. If the check fails, it tries to
start the stock sync service. With automatic repair enabled, Weft also tries to
restore its service files after a firmware update. Use `--no-auto-reinstall`
to turn off automatic repair. After a firmware update, check sync and run `weft doctor`
over USB if the tablet does not reconnect.

Companion updates are separate from firmware updates. Builds with relay updates
enabled verify the downloaded binary’s checksum and keep the previous executable
as `rmsyncd.prev` before switching. Builds installed from a verified GitHub
release use [manual updates](https://weft.page/docs/tools#install-a-verified-tablet-release).

`weft uninstall` removes the service and editor overrides and attempts to
restore stock sync. It leaves the files under `/home/root/weft` in place.
Check the tablet after uninstalling to confirm stock sync resumed.

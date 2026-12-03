# Tablet installer

The host-side `weft` CLI uses SSH to install, check, link, and uninstall the tablet daemon.

Connect the awake tablet with a USB data cable. On your computer, use
Terminal on macOS or a terminal on Linux with Bun and OpenSSH installed.
Open the [Weft setup guide](https://weft.page/install) and copy its setup
command to install and link the tablet. The package downloads the tablet
daemon from the relay in that command. When SSH prompts, enter the tablet’s
SSH password in your terminal. The characters stay hidden as you type.

For maintenance, use these commands:

```sh
bunx @bxff/weft doctor --host root@10.11.99.1
bunx @bxff/weft uninstall --host root@10.11.99.1
```

See the [self-hosted tablet instructions](../../SELFHOST.md#install-the-tablet)
to use a daemon built from a source checkout.

`weft setup` installs under `/home/root/weft`, checks
firmware compatibility, and sets up the service to take over tablet sync.
By default it installs a boot guard; use `--no-auto-reinstall` to opt out
of that boot-time restoration. The default editor store timeout is 500 ms.

`weft uninstall` removes the service and editor overrides and attempts to
restore stock sync. It leaves the files under `/home/root/weft` in place.
Check the tablet after uninstalling to confirm stock sync resumed.

---
title: Firmware updates
description: Check which service is syncing your reMarkable after a software update and reconnect Weft without resetting the tablet.
---

A firmware update can turn reMarkable Cloud sync back on. If you want to keep your notes out of reMarkable Cloud, **turn off Wi-Fi on the tablet until you’ve checked sync over USB**. reMarkable’s service can upload existing notes even if you haven’t written anything since the restart. Weft’s end-to-end encryption doesn’t cover those uploads.

You can keep writing locally. Weft takes over sync from reMarkable’s background service, `rm-sync`. The tablet’s usual editor still saves your pages. Until sync resumes, your latest edits may exist only on the tablet.

## Check sync over USB

Connect the tablet to your computer with a USB data cable. Run this in Terminal.

```sh
bunx @bxff/weft@0.1.16 doctor
```

If you built Weft from source, run `bun apps/cli/src/cli.ts doctor` from your checkout.

If `ssh reachable` fails, check the cable and the [tablet’s SSH details](/install#connect) first. The remaining checks need that connection.

- **Service checks passed.** Weft handles the editor’s sync requests. On a standard install, reMarkable’s service is blocked. [Paired sync](/docs/paired-sync) can still send a separate copy to reMarkable Cloud. If that’s the setup you expect, [check the last save](#check-the-last-save).
- If `weft owns sync bus name` fails, Weft couldn’t confirm that it handles the editor’s sync requests. If `stock rm-sync masked` fails, reMarkable’s service may be able to run.
- If you see `✗ no firmware mismatch flag`, read the reason on the next line. If Weft doesn’t recognize the new sync interface, it pauses. This check leaves reMarkable’s service as it found it. Both services can be off. Make a [USB backup](/docs/tools#back-up-over-usb) and wait for a compatible companion.

## Reinstall on the same tablet

If the firmware removed Weft’s startup files, close your notebooks before reinstalling. Setup restarts the editor. Leave Developer Mode on and skip the factory reset. Keep `/home/root/weft`, which holds your profile, history and unsent changes.

### Paired sync on Paper Pro

Keep both libraries and your original `paired.json`. Don’t run `weft uninstall`. If the update removed the startup file that identifies a paired setup, uninstall can restart reMarkable’s regular sync service.

If paired sync is still installed and the stock service is masked and inactive, follow the [paired update steps](/docs/tools#update-an-encrypted-tablet). These switch to Weft alone before updating the companion.

**Stop if reMarkable’s regular service is running or the switch fails.** You may see “Paired sync is not installed” or “The stock system service must be masked and inactive.” The update may have removed the files that keep the libraries separate.

Back up both copies and [ask for help](https://github.com/bxff/weft/issues) before trying a standard install. Share the error and firmware version. Keep your profiles and keys private.

### Standard install

Reuse the installed profile. Omit `--connect` and `--profile`.

- For a verified release, use the [update commands](/docs/tools#update-an-encrypted-tablet) with `--release TAG --no-auto-reinstall`.
- For a [source build](/docs/tools#build-from-source), repeat your setup command. Keep `--no-auto-reinstall` unless you deliberately enabled automatic repair. Keep `--companion PATH` if you supplied a local build.

On reMarkable 1 or 2, include `--experimental-rm2`. If you set a custom save delay, pass `--store-timeout` again with the delay in milliseconds.

If setup reports `FIRMWARE MISMATCH`, it stopped before switching services. Wait for a compatible build. After a successful reinstall, run `doctor` again.

## Check the last save

Once the service checks pass and you’ve confirmed which cloud services you want to use, reconnect the tablet to Wi-Fi. If offline history is pending, keep the tablet online and run `doctor` again.

In [Library](/library), tap the ring beside the tools or hover over it. If you see a tablet count instead, open it and expand the entry for the tablet you updated.

Look for a **Last synced** time after the restart. **Last report** means the tablet checked in without confirming that sync finished. Open a notebook you edited recently and compare the last page with the one on the tablet.

“Some pages can’t open safely on this tablet” means Weft has held back a notebook the tablet may misread. Other notebooks can still sync. Check for a tablet software update. The saved version stays in Weft History.

## Can Weft reinstall itself?

The standard verified release requires `--no-auto-reinstall`. This turns off automatic reinstall for Weft. Your reMarkable can still update its own software.

If you chose **Try to keep Weft after firmware updates** and [built from source](/docs/tools#build-from-source), the companion tries to add Weft’s startup files to the new system before the tablet restarts. If the tablet restarts too soon, Weft can miss the update.

On startup, Weft checks that it still understands the editor’s sync requests before taking over. This check can catch changes to the sync interface. It can’t tell you whether every page will open correctly on new firmware.

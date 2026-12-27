---
title: Firmware updates
description: Check which service is syncing your reMarkable after a software update and reconnect Weft without resetting the tablet.
---

After your reMarkable restarts, **check the tablet’s cloud settings before you write**. An update can turn reMarkable Cloud sync back on, even if you paused it when you installed Weft. Anything it uploads is outside Weft’s end-to-end encryption.

You can keep writing locally while Weft is offline. Weft takes over sync from reMarkable’s background service, `rm-sync`. The tablet’s usual editor still saves your pages. Until you confirm sync, your latest edits may exist only on the tablet.

## Check the last save

In [Library](/library), tap the ring beside the tools or hover over it. Look for a **Last synced** time after the restart. **Last report** means the tablet checked in without confirming that sync finished. Open a notebook you edited recently and compare the last page with the one on the tablet.

If the time or the page is out of date, leave the tablet online, connect it to your computer over USB and run this in Terminal.

```sh
bunx @bxff/weft@0.1.16 doctor
```

If you built Weft from source, run `bun apps/cli/src/cli.ts doctor` from your checkout.

## Read the results

If `ssh reachable` fails, check the USB connection and the [tablet’s SSH details](/install#connect) first. The remaining checks need that connection.

- **Service checks passed.** Weft is running and handles sync for the editor. If offline history is still pending, stay connected and run the check again.
- If `weft owns sync bus name` fails, Weft couldn’t confirm that it handles the editor’s sync requests. If `stock rm-sync masked` also fails, reMarkable’s service may be able to run. Check the tablet’s cloud settings again.
- If you see `✗ no firmware mismatch flag`, read the reason on the next line. If Weft doesn’t recognize the new sync interface, it pauses. Keep a [USB backup](/docs/tools#back-up-over-usb) and wait for a compatible companion before reinstalling. The check leaves reMarkable’s service as it found it. Both services can be off.

You may also see a separate notice in Library. “Some pages can’t open safely on this tablet” means Weft has held back a notebook the tablet may misread. Other notebooks can still sync. Check for a tablet software update. The saved version stays in Weft History.

## Reinstall on the same tablet

If the firmware removed Weft’s startup files, reinstall over USB. Close your notebooks first. Setup restarts the editor.

On Paper Pro, leave Developer Mode on. Skip the factory reset and keep `/home/root/weft`, which holds your profile, history and unsent changes. Use the [verified release update commands](/docs/tools#update-an-encrypted-tablet) or repeat [source setup for an existing tablet](/docs/tools#build-from-source). Run setup without `--connect` or a new profile.

If setup reports `FIRMWARE MISMATCH`, it stopped before switching services. Wait for a compatible build. After a successful reinstall, run `doctor` and check your last page again.

If you use [paired sync](/docs/paired-sync), keep both libraries and your original `paired.json`. Follow the [paired update steps](/docs/tools#update-an-encrypted-tablet) to switch to Weft alone before updating the companion and resume pairing afterwards.

## Can Weft reinstall itself?

The standard verified release requires `--no-auto-reinstall`. This turns off automatic reinstall for Weft. Your reMarkable can still update its own software.

If you chose **Try to keep Weft after firmware updates** and [built from source](/docs/tools#build-from-source), the companion tries to add Weft’s startup files to the new system before the tablet restarts. If the tablet restarts too soon, Weft can miss the update.

On startup, Weft checks that it still understands the editor’s sync requests before taking over. This check can catch changes to the sync interface. It can’t tell you whether every page will open correctly on new firmware.

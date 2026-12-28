---
title: What starts Weft after a reMarkable update?
date: 2026-12-27
description: After a reboot the tablet can have the same notebooks, the same copy of Weft and a different sync service. Here’s how that happens.
coverAlt: Blue and orange lines cross as the tablet switches from slot A to slot B.
draft: true
---

Suppose you’ve asked Weft to reinstall itself after a software update. The tablet has finished writing the new firmware. You restart the Weft companion, give it a few minutes and reboot the tablet.

Restarting Weft can be the very thing that makes it miss the update.

[Weft](/) lets you edit a reMarkable notebook in a browser. The program that syncs your notebooks on the tablet lives in `/home/root/weft`. The instructions to run it live on a different filesystem.

## Who answers a sync request?

When you write on a reMarkable, the application that draws the ink and saves the page is called `xochitl`. A second program, `rm-sync`, exchanges files with reMarkable Cloud. The two programs [talk to each other over D-Bus](/blog/how-weft-talks-to-xochitl).

A standard Weft installation stops `rm-sync` and asks systemd to prevent it from starting again. This is called masking a service. Weft’s companion, `rmsyncd`, takes the name `no.remarkable.sync` on the bus. The next time the editor asks for a sync, the request goes to Weft.

Neither reMarkable executable needs patching. Setup does change how the editor starts. It sets the delay before the editor saves a change and asks systemd to start Weft first. The two programs still share the files you write in. The editor can save a page while the copy in your browser is a day old.

## Two copies of the operating system

Call the system the tablet is running A. The updater writes the new system to B, the inactive slot. On the next boot into B, the tablet mounts the same home directory. Your notebooks are there, along with Weft’s profile, local history and executable.

But systemd is now reading B’s service files. The system reMarkable just installed knows how to start `rm-sync`. It’s never heard of Weft.

That’s one way reMarkable Cloud can come back on. It’s also why [reinstalling Weft over USB](/docs/firmware-updates) on the same tablet doesn’t require a new pairing. With the default verified release, you’ll need to run setup again if the startup files are gone.

## Catching the update

With **Try to keep Weft after firmware updates**, the [source installer](/docs/tools#build-from-source) starts the companion with `--ota-survival`. Every 30 seconds it reads a value called `swu_status`. A value of `1` means the update is staged. Weft looks for a change *to* `1`.

Here are two possible runs of the [polling loop](https://github.com/bxff/weft/blob/main/device/rmsyncd/src/ab_survival.rs). Both end with the same reading.

```text
                  start  30s  60s
running throughout    0    7    1
started late          1    1    1
```

In the first run, `7` means the updater is still writing. At 60 seconds Weft sees a newly staged update. In the second run, it takes the first `1` as its starting point. It assumes an earlier run handled the update. If you restarted the companion between the updater finishing and Weft’s next poll, neither run will prepare B.

Even in the first run, Weft has some work to do before reboot. It asks `rootdev` for the active and inactive devices, refuses to proceed if the names match and checks that the status is still `1`. It mounts the inactive filesystem and looks for the systemd and executable directories.

Weft writes a service file and a link that enables it. The service points back to the copy of Weft in the home directory. There’s no download of a newer companion here.

After unmounting the slot, Weft runs `e2fsck -n`, a read-only filesystem check. If it returns a failure status, Weft tries to cancel the pending switch by changing the update status. That write can fail too. And a clean filesystem tells us nothing about whether the new editor and the old companion can talk to each other.

## The first boot into B

During USB setup, the installer checks the new companion against the tablet before switching services. On B, the service runs the same [compatibility check](https://github.com/bxff/weft/blob/main/apps/cli/src/cli.ts) before it tries to repair the installation. It can do that with reMarkable’s sync service stopped. The file `/usr/bin/rm-sync` contains XML describing the D-Bus calls and signals it understands.

For example, here are the argument types for one call in the two interfaces Weft recognizes.

```text
legacy     execute   s (asasasb)
current    execute     (asasasb)
```

That extra string is a base path. Weft [checks the other methods and signals too](https://github.com/bxff/weft/blob/main/device/rmsyncd/src/dbus.rs). A new firmware version can pass with an unchanged interface. A familiar version number can’t make up for a missing argument.

If the check passes, the repair script restores the editor settings and tries to mask and stop `rm-sync`. Before claiming the bus name on the tablet, the companion [checks for itself](https://github.com/bxff/weft/blob/main/device/rmsyncd/src/main.rs) that the stock service is masked and inactive.

If the boot check fails, the guard writes the reason to `/home/root/weft/firmware-mismatch`. Systemd skips repair and leaves Weft stopped. If the companion itself detects a mismatch at startup, it exits with status `78`, which the service file excludes from automatic restarts.

On a fresh installation of B, reMarkable’s service may still run. On a system where it was already masked, it can stay masked. In that case you can keep writing and neither service is syncing.

[Paired sync](/docs/paired-sync) has a different problem. It runs reMarkable’s service on a private copy of the library. Letting the ordinary service start on the files you edit would defeat that separation. During a graceful reboot, a [separate guard](https://github.com/bxff/weft/blob/main/apps/cli/src/paired-firmware.ts) prepares and verifies a systemd generator on the next slot. The generator masks the ordinary service at boot. If the guard can’t verify the generator, it can refuse the switch. Paired sync requires the current D-Bus interface.

## What we can test without a tablet

The [interface tests](https://github.com/bxff/weft/blob/main/device/rmsyncd/src/dbus/tests.rs) give both interfaces the same made-up firmware label. Weft recognizes both. Change the argument to `execute` from `(asasasb)` to `(ssb)` and it rejects the interface.

In one [installer test](https://github.com/bxff/weft/blob/main/apps/cli/test/manual-rollback.test.ts), setup succeeds. Then we make the simulated tablet report an incompatible interface and ask it to restart Weft. The test checks that the guard leaves a reason, makes no further mount calls and leaves the stock service masked and stopped. [Another test](https://github.com/bxff/weft/blob/main/apps/cli/test/doctor.test.ts) checks that `doctor` prints the reason and returns a failure.

The [slot test](https://github.com/bxff/weft/blob/main/device/rmsyncd/src/ab_survival.rs) checks the service file Weft would write. The [paired test](https://github.com/bxff/weft/blob/main/apps/cli/test/paired-firmware.test.ts) simulates selecting an unverified slot. Neither test flashes a tablet or follows it through a real firmware update.

After the reboot in our example, you could find the Weft executable exactly where you left it. You could even run it with `--check-dbus-profile` and get a match. What’s missing is the instruction to start it.

[Check the tablet’s cloud settings and the last sync in Weft](/docs/firmware-updates) before editing. If you need to restore that instruction, keep your profile and run setup again over USB.

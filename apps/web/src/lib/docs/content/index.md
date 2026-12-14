---
title: Getting started
description: Open a notebook, connect your tablet and keep a copy of your notes.
---

<a id="carry-handwritten-notes-into-a-revised-pdf"></a>

## Open your first notebook

1. Sign in to [Library](/library). Choose a Weft password and save it in your password manager.
2. Choose **New notebook** or [import a file](/docs/library#import-a-file).

This browser remembers your library. Save a recovery code in [Settings](/settings) in case you forget your password.

## Open your notes on another device

Sign in with the same account, then enter your Weft password. It opens your notes on this device. Use a different password from the one you use for Google.

A passkey works too if you’ve saved one. If you’ve forgotten your password, choose **Forgot your password?** and use your recovery code.

You can also choose **Link another browser** in [Settings](/settings) on a device where you can read your notes. On the new device, choose **Link this browser** under **Forgot your password?** and enter the code within ten minutes. It works once.

## Connect your tablet

**Back up your Paper Pro first.** [Enabling Developer Mode](https://support.remarkable.com/s/article/Developer-mode) erases the tablet. Check your [USB backup](/install#backup) before you start.

Choose **Settings → Add tablet → Save tablet profile**, then follow [tablet setup](/install). Each tablet needs its own `tablet.json`. Keep the file private. It contains your library key and a device token. If access expires, [reconnect the same tablet](/docs/self-hosting#reconnect-a-tablet).

Keep your tablet awake and on Wi-Fi. [Library](/library) shows how many files have synced. **Tablet synced** means Weft has a copy of every file included in this sync. [Files marked **Not syncing**](/docs/library#free-sync) stay on the tablet.

We’ve tested Paper Pro. Support for reMarkable 1 and 2 is experimental. Paper Pro Move and Paper Pure are untested.

## FAQ

<a id="can-i-keep-connect"></a>

### Can I still sync to reMarkable Cloud?

You can keep your Connect subscription. Paper Pro users can try [experimental paired sync](/docs/paired-sync). The standard installation pauses reMarkable Cloud, so new edits won’t appear in reMarkable’s apps unless you enable paired sync or [uninstall Weft](https://github.com/bxff/weft/tree/main/device/installer#tablet-installer).

### I already used Weft. What happens to my notes?

Sign in to [Library](/library) with the same account. Under **Protect your existing notes**, choose a Weft password. Keep the tab open while your browser checks your library and changes its keys. Then save a recovery code in [Settings](/settings).

The transfer includes edits that reached Weft. Keep the original tablet files and [upgrade the companion](https://github.com/bxff/weft/tree/main/tools/migrate#switch-an-existing-tablet) before making more edits.

### Who can read my notes?

Your browser and tablet encrypt new edits before upload. Weft can read notes imported from the old service until you set up your password. Older backups may still contain readable copies. Hosted Weft stores data in Nürnberg, Germany. The relay sees your account, when you sync, the size of each save and how the revisions connect. [Privacy Notice](/privacy)

Your tablet keeps readable files. Paired sync sends a separate copy to reMarkable Cloud, outside Weft’s end-to-end encryption. [reMarkable describes how it protects that copy](https://business.remarkable.com/security-guide).

### What if I forget my password or lose a device?

If you can still open your notes, choose **Change password** in [Settings](/settings). If you saved a `.weft-key` file or a matching tablet profile (`tablet.json` or `updated-tablet.json`), choose **Recover from a file** there. Weft can’t reset your password or decrypt your notes for you.

After a server restore, Weft resets sign-in so old passwords and codes stay revoked. Keep a key file from **Settings → Advanced recovery → Save recovery key** or your tablet profile in a safe place. If you still have a browser that remembers your library, choose **Use this browser’s key** in Settings.

For a missing tablet, [revoke its access](/settings/keys) and [change your library key](/docs/self-hosting#change-your-recovery-key). This protects future edits. Copies already on the tablet stay there.

### Can I download my notes or delete my account?

[Save the key file and download an export](/docs/editing#download-your-notes) before you [delete your account](/settings/keys). Deletion removes the hosted copy. Your tablet keeps its files. If either option is missing, [contact me](/privacy#your-choices-and-rights).

### Can I keep writing after a firmware update?

Weft leaves the tablet’s editor and sync programs in place. A firmware change can pause sync while you keep writing. [Check sync after an update](/install#firmware-updates).

### What happens after 50 days?

If your account uses the [Free sync window](/docs/library#free-sync), a notebook, PDF or book you haven’t opened for 50 days can stop syncing. It stays on your tablet and in your library list. Open it on your connected tablet or choose **Request sync** in Weft.

[reMarkable Cloud has its own 50-day rule without Connect](https://support.remarkable.com/s/article/Using-reMarkable-without-a-subscription).

<a id="plans"></a>

### Is Weft free? What’s Weft+?

You start on Free. Weft+ gives you more storage and removes the 50-day limit. It costs US$3.99 a month or US$39.99 a year. When subscriptions are available, you’ll see **Upgrade to Weft+** in [Settings](/settings#weft-plus).

<a id="can-i-use-my-own-server"></a>

### Can I host Weft myself?

Yes. [Set up your own relay](/docs/self-hosting). If you already run a version that stores readable files, [import your library](https://github.com/bxff/weft/tree/main/tools/migrate) before switching.

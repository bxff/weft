---
title: Getting started
description: Open a notebook, connect your tablet and keep a copy of your notes.
---

<a id="carry-handwritten-notes-into-a-revised-pdf"></a>

## Open your first notebook

Sign in to [Library](/library). Pick a Weft password you don’t use for Google. Your browser uses it to unlock your notes.

Choose **New notebook** to start writing, or [import a PDF or handwritten page](/docs/library#import-a-file). Save a recovery code in [Settings](/settings) while you have access. Weft can’t reset a forgotten password.

## Open your notes on another device

Sign in with the same account and enter your Weft password or use a saved passkey. You can leave your other devices at home.

If you’re locked out, choose **Forgot your password?** and enter your recovery code. If you still have a browser with your notes open, you can also link the new one.

1. On the old device, open **Settings → Link another browser**.
2. On the new device, choose **Forgot your password? → Link this browser**. Enter the code within ten minutes.

## Connect your tablet

**[Enabling Developer Mode](https://support.remarkable.com/s/article/Developer-mode) erases your Paper Pro.** Make and verify a [USB backup](/install#backup) first.

Choose **Settings → Add tablet → Save tablet profile** and follow [tablet setup](/install). Save a separate `tablet.json` for each tablet. Keep it private. It contains your library key and a device token. If access expires, [reconnect that tablet](/docs/self-hosting#reconnect-a-tablet).

Tap the ring beside the Library tools or hover over it. **Last synced** shows when the tablet last confirmed its files were up to date. **Last report** means it checked in without confirming a finished sync. A pending reMarkable copy is still waiting for [paired sync](/docs/paired-sync). [Tablet only](/docs/library#free-sync) files stay on the tablet.

We’ve tested Paper Pro. Support for reMarkable 1 and 2 is experimental. We haven’t tested Paper Pro Move or Paper Pure.

## FAQ

<a id="can-i-keep-connect"></a>

### Can I still sync to reMarkable Cloud?

Yes, with [experimental paired sync](/docs/paired-sync) on Paper Pro. You can keep Connect. The standard install pauses reMarkable Cloud until you enable paired sync or [uninstall Weft](https://github.com/bxff/weft/tree/main/device/installer#tablet-installer).

### Who can read my notes?

Your devices encrypt your notes before upload. The Weft server in Nürnberg, Germany can see your account, sync times, save sizes and how revisions connect. [Privacy Notice](/privacy)

Your tablet keeps readable files. Paired sync sends a separate copy to reMarkable Cloud, outside Weft’s end-to-end encryption. [reMarkable describes how it protects that copy](https://business.remarkable.com/security-guide).

### What if I forget my password or lose a device?

If you can open your notes, choose **Change password** in [Settings](/settings). Otherwise, use **Recover from a file** with a matching `.weft-key`, `tablet.json` or `updated-tablet.json`.

If a server restore leaves your library without a sign-in method, choose **Use this browser’s key** in a browser that remembers your library, or recover from a file. You can save a key in advance under **Settings → Advanced recovery → Save recovery key**.

For a missing tablet, [revoke its access](/settings#devices) and [change your library key](/docs/self-hosting#change-your-recovery-key). This protects future edits. Copies already on the tablet stay there.

### Can I download my notes or delete my account?

[Save the key file and download an export](/docs/editing#download-your-notes) before you [delete your account](/settings#devices). Deletion removes the hosted copy. Your tablet keeps its files. If either option is missing, [contact me](/privacy#your-choices-and-rights).

### Can I keep writing after a firmware update?

Yes. An update can pause sync while you keep writing. [Check sync after an update](/install#firmware-updates).

### What happens after 50 days?

On [Free](/docs/library#free-sync), files you haven’t opened for 50 days can stop syncing. They stay on the tablet and in the list. Open one on your connected tablet or choose **Request sync** in Weft.

[reMarkable Cloud has its own 50-day rule without Connect](https://support.remarkable.com/s/article/Using-reMarkable-without-a-subscription).

<a id="plans"></a>

### Is Weft free? What’s Weft+?

You start on Free. Weft+ adds storage and removes the 50-day limit for US$3.99 a month or US$39.99 a year. Choose **Upgrade to Weft+** in [Settings](/settings#weft-plus).

<a id="can-i-use-my-own-server"></a>

### Can I host Weft myself?

Yes. [Set up your own relay](/docs/self-hosting).

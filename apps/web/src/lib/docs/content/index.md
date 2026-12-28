---
title: Getting started
description: Open a notebook, connect your tablet and keep a copy of your notes.
---

<a id="carry-handwritten-notes-into-a-revised-pdf"></a>

You can start in the browser with a blank notebook or a PDF. Connect your reMarkable when you want to edit the same pages on your tablet.

## Open your first notebook

1. Sign in to [Library](/library). Choose a separate Weft password and select **Create library**. Your browser uses this password to unlock your notes.
2. Choose **New notebook**, give it a name and select **Create**. You can also [import a PDF or handwritten page](/docs/library#import-a-file).
3. Open the notebook and draw or type on a page. Wait for **Synced with Weft** before [opening it on another device](#open-your-notes-on-another-device).

In [Settings](/settings), choose **Get recovery code**. Save it somewhere you can reach if you lose this device, then confirm **I’ve saved my recovery code**. Weft can’t reset a forgotten password for you.

## Open your notes on another device

Sign in with the same account and enter your Weft password or use a saved passkey. Your other devices can be offline.

If you’re locked out, choose **Forgot your password? → Use a recovery code**. If your notes are open in another browser, you can link the new one.

1. On the old device, open **Settings → Link another browser**.
2. On the new device, choose **Forgot your password? → Link this browser**. Enter the code within ten minutes.

## Connect your tablet

**[Enabling Developer Mode](https://support.remarkable.com/s/article/Developer-mode) erases your Paper Pro.** Make and verify a [USB backup](/install#backup) first.

Follow [tablet setup](/install) for each new or reset tablet. Open the link from the installer on this computer and choose **Connect tablet**.

Your devices exchange encrypted edits through the Weft server, called the relay. The standard install pauses reMarkable Cloud. On Paper Pro, [paired sync](/docs/paired-sync) can keep a separate copy there.

![The browser and tablet sync through Weft. Paired sync adds a separate connection to reMarkable Cloud.](./figures/start.svg)

Tap the ring beside the Library tools or hover over it. For multiple tablets, open the tablet count and expand the tablet you want to check. **Last synced** shows when the tablet last confirmed its files were up to date. **Last report** means it checked in without confirming a finished sync. A pending reMarkable copy is still waiting for paired sync. [Tablet only](/docs/library#free-sync) files stay on the tablet.

We’ve tested Paper Pro. Support for reMarkable 1 and 2 is experimental. We haven’t tested Paper Pro Move or Paper Pure.

## FAQ

<a id="can-i-keep-connect"></a>

### Can I still sync to reMarkable Cloud?

Yes, with [experimental paired sync](/docs/paired-sync) on Paper Pro. You can keep Connect. The standard install pauses reMarkable Cloud. A [firmware update](/docs/firmware-updates) can restart it.

If you’ve only used the standard install, [uninstall Weft](/docs/tools#uninstall-and-reconnect) to return to reMarkable Cloud alone. If you’ve ever used paired sync, keep both libraries, even after you [switch to Weft alone](/docs/paired-sync#return-to-weft-alone). After a firmware update, follow the [paired recovery steps](/docs/firmware-updates#paired-sync-on-paper-pro).

### Who can read my notes?

Your devices encrypt your notes before upload. The Weft server in Nürnberg, Germany can see your account, sync times, save sizes and how revisions connect. [Privacy Notice](/privacy)

Your tablet keeps readable files. Paired sync sends a separate copy to reMarkable Cloud, outside Weft’s end-to-end encryption. [reMarkable describes how it protects that copy](https://business.remarkable.com/security-guide).

### What if I forget my password or lose a device?

If you can open your notes, choose **Change password** in [Settings](/settings). If you don’t have a recovery code, open **Recover from a file** in Settings with a matching `.weft-key`, `tablet.json` or `updated-tablet.json`.

If a server restore leaves your library without a sign-in method, choose **Use this browser’s key** in a browser that remembers your library, or recover from a file. You can save a key in advance under **Settings → Advanced recovery → Save recovery key**.

For a missing tablet, [revoke its access](/settings#devices) and [change your library key](/docs/self-hosting#change-your-recovery-key). This protects future edits. Copies already on the tablet stay there.

### Can I download my notes or delete my account?

[Save the key file and download an export](/docs/editing#download-your-notes) before you [delete your account](/settings#devices). Deletion removes the hosted copy. Your tablet keeps its files. If either option is missing, [contact me](/privacy#your-choices-and-rights).

### Can I keep writing after a firmware update?

Yes. You can write locally while Weft is offline. If you want to avoid uploads to reMarkable Cloud, keep Wi-Fi off until you [check sync over USB](/docs/firmware-updates).

### What happens after 50 days?

On [Free](/docs/library#free-sync), files you haven’t opened for 50 days can stop syncing. They stay on the tablet and in the list. Open one on your connected tablet or choose **Request sync** in Weft.

[reMarkable Cloud has its own 50-day rule without Connect](https://support.remarkable.com/s/article/Using-reMarkable-without-a-subscription).

<a id="plans"></a>

### Is Weft free? What’s Weft+?

You start on Free. Weft+ adds storage and removes the 50-day limit for US$5.99 a month or US$59.99 a year. Choose **Upgrade to Weft+** in [Settings](/settings#weft-plus).

<a id="can-i-use-my-own-server"></a>

### Can I host Weft myself?

Yes. [Set up your own relay](/docs/self-hosting).

### Can I connect my own app?

Use the [local HTTP API](/docs/api) for a script or the [Rust SDK](/docs/rust) to work with notebook history. [How sync works](/docs/sync) follows two offline edits through the relay.

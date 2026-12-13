---
title: Getting started
description: Open a notebook, connect your tablet and keep a copy of your notes.
---

<a id="carry-handwritten-notes-into-a-revised-pdf"></a>

## Open your first notebook

1. Sign in to [Library](/library) and choose **Create library**.
2. Choose **Save recovery key**, then **Choose saved key** and select the downloaded file. Keep the `.weft-key` file somewhere private, separate from your backups. You’ll need it to open your library again.
3. Choose **New notebook**, [import a file](/docs/library#import-a-file) or [copy notes onto a revised PDF](/docs/library#revise-a-pdf).

To reopen your notes, choose **Open with key** and select your file.

## Connect your tablet

**Back up your Paper Pro first.** [Enabling Developer Mode](https://support.remarkable.com/s/article/Developer-mode) erases the tablet. Check your [USB backup](/install#backup) before you start.

Choose **Settings → Add tablet → Save tablet profile**, then follow [tablet setup](/install). Each tablet needs its own `tablet.json`. Keep the file private. It contains your library key and a device token. If access expires, [reconnect the same tablet](/docs/self-hosting#reconnect-a-tablet).

Leave the tablet awake and online for the first sync. A notebook appears in the browser after its first complete save. Weft skips Trash. [Check a save or restore a page](/docs/editing).

We’ve tested Paper Pro. Support for reMarkable 1 and 2 is experimental. Paper Pro Move and Paper Pure are untested.

## FAQ

<a id="can-i-keep-connect"></a>

### Can I still sync to reMarkable Cloud?

You can keep your Connect subscription. Paper Pro users can try [experimental paired sync](/docs/paired-sync). The standard installation pauses reMarkable Cloud, so new edits won’t appear in reMarkable’s apps unless you enable paired sync or [uninstall Weft](https://github.com/bxff/weft/tree/main/device/installer#tablet-installer).

### Who can read my notes?

Your browser and tablet encrypt your notebooks before sending them to Weft. Hosted Weft stores the encrypted copy in Nürnberg, Germany. The relay sees your account, when you sync, the size of each save and how the revisions connect. [Privacy Notice](/privacy)

Your tablet keeps readable files. Paired sync sends a separate copy to reMarkable Cloud, outside Weft’s end-to-end encryption. [reMarkable describes how it protects that copy](https://business.remarkable.com/security-guide).

### What if I lose a key or a device?

If your library is still open, choose **Settings → Manage keys → Save recovery key**. Weft can’t replace a lost key. For a missing tablet, revoke its access in [Access](/settings/keys) and [change your library key](/docs/self-hosting#change-your-recovery-key) to protect future edits. This won’t erase files already on the device.

### Can I download my notes or delete my account?

Save your recovery key before you [export your notes](/docs/editing#download-your-notes) in [Access](/settings/keys). **Delete account** removes the hosted copy. Your tablet keeps its files. If either option is missing, [contact me](/privacy#your-choices-and-rights).

### Can I keep writing after a firmware update?

Weft leaves the tablet’s editor and sync programs in place. A firmware change can pause sync while you keep writing. [Check sync after an update](/install#firmware-updates).

### What happens after 50 days?

If you see **Settings → Storage & sync** in [Library](/library), a notebook, PDF or book you haven’t opened for 50 days can stop syncing. It stays on your tablet and in the list. Open it on your connected tablet or choose **Request sync** in Weft. [What stays available](/docs/library#free-sync).

[reMarkable Cloud has its own 50-day rule without Connect](https://support.remarkable.com/s/article/Using-reMarkable-without-a-subscription).

<a id="plans"></a>

### Is Weft free? What’s Weft+?

The hosted beta is free. We’re planning Weft+ for larger libraries, with more storage and no 50-day cutoff. The planned price is US$3.99 a month or US$39.99 a year.

<a id="can-i-use-my-own-server"></a>

### Can I host Weft myself?

Yes. [Set up your own relay](/docs/self-hosting). If you already run a version that stores readable files, [import your library](https://github.com/bxff/weft/tree/main/tools/migrate) before switching.

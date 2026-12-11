---
title: Getting started
description: Connect a reMarkable tablet to Weft and open your notebooks in the browser.
---

Edit your reMarkable notebooks in a browser. Changes sync back to your tablet.

## Connect your tablet

Weft supports Paper Pro. Support for reMarkable 1 and 2 is experimental.

1. **Paper Pro only.** Back up your notebooks before enabling Developer Mode. Turning it on erases the tablet. [USB backup guide](/install#backup)
2. Follow [tablet setup](/install) from the computer connected to your tablet.
3. Leave the tablet awake on Wi-Fi and open [your library](/library?setup=1). Notebook names may appear before their pages finish uploading.

<a id="carry-handwritten-notes-into-a-revised-pdf"></a>

- [Import or revise a PDF](/docs/library)
- [Check an edit or restore an earlier page](/docs/editing)
- <a id="can-i-use-my-own-server"></a>[Run Weft on your own server](/docs/self-hosting)

## FAQ

<a id="can-i-keep-connect"></a>

### Can I still sync to reMarkable Cloud?

You can keep Connect. The standard Weft install pauses reMarkable Cloud sync. To resume it after a standard install, [uninstall the Weft companion](https://github.com/bxff/weft/tree/main/device/installer#tablet-installer).

[Paired sync](https://github.com/bxff/weft/blob/main/docs/paired-sync.md) is an opt-in setup for Paper Pro that syncs with both Weft and reMarkable Cloud.

### Where are my notebooks stored?

They stay on your tablet. Hosted Weft also stores a synced copy in Nürnberg, Germany, and your browser may keep a local copy. Disconnecting the tablet leaves the hosted copy in place.

### Is sync end-to-end encrypted?

Hosted Weft uses HTTPS. The relay can read the synced copy so it can merge tablet and browser edits. For the data Weft stores and how it is used, see the [Privacy Notice](/privacy).

### Can I download my notebooks or delete my account?

In Settings, choose **Export** to download your synced notebooks and available files. [What the export includes](/docs/editing#download-your-notes)

In [Settings](/settings), choose **Delete account** and enter your account email to confirm. Your tablet keeps its notebooks. Scheduled backups normally rotate within about a day, and a deletion record prevents a restore from reopening the account. If the button is unavailable, use the contact details in the [Privacy Notice](/privacy).

### Can I still use my tablet if an update breaks Weft sync?

Yes. You can keep writing in reMarkable’s notebook app while sync is offline. If a firmware update changes the sync interface, Weft skips startup and tries to restore reMarkable’s sync service. [Check sync after an update](/install#firmware-updates)

### What happens if I leave a notebook unopened for 50 days?

If your account shows a 50-day window, older documents may appear as **On tablet**. Open the document with your tablet connected. The clock restarts after it syncs. [How the Free window works](/docs/library#the-50-day-free-window)

<a id="plans"></a>

### Is Weft free? What’s Weft+?

The hosted beta is free. You can join without a card or Connect. Weft+ is planned at US$3.99/month or US$39.99/year through Creem, with more storage and browser access without a 50-day cutoff, even while the tablet is off.

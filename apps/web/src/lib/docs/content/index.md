---
title: Getting started
description: Set up Weft and find out where your notebooks sync, what happens after a tablet update, and what’s planned for Weft+.
---

Weft lets you edit your reMarkable notebooks in a browser and sync the edits back to your tablet.

## Connect your tablet

Weft supports Paper Pro. The builds for reMarkable 1 and 2 are experimental. On Paper Pro, turning on Developer Mode erases the tablet. [Back up your notebooks over USB](https://github.com/bxff/weft/blob/main/apps/cli/BACKUP.md) before you turn it on.

Follow [tablet setup](/install), then leave the tablet awake on Wi-Fi and open [your library](/library?setup=1). Notebook names can appear while the pages are still uploading.

<a id="carry-handwritten-notes-into-a-revised-pdf"></a>
To import a PDF or move your handwriting onto a revised copy, see [Library and PDFs](/docs/library).

## FAQ

<a id="can-i-keep-connect"></a>

### Can I still sync to reMarkable Cloud?

The Weft installer turns off reMarkable Cloud sync on the tablet. New edits sync with Weft and won’t appear in reMarkable’s desktop or mobile apps. You can keep your Connect subscription. To switch back, [uninstall the Weft companion](https://github.com/bxff/weft/tree/main/device/installer#tablet-installer) and check that a notebook syncs to the reMarkable app. Without Connect, [reMarkable Cloud has its own 50-day sync limit](https://support.remarkable.com/s/article/Using-reMarkable-without-a-subscription).

### Where are my notebooks stored?

Your notebooks stay on your tablet. With hosted Weft, a copy of what you sync goes to Weft’s server in Nürnberg, Germany, including handwriting, typed text, and files. Your browser may also keep copies.

Disconnecting the tablet leaves the hosted copy in place.

### Can I download my notebooks or delete my account?

Choose **Download synced notebooks** in [Settings](/settings) for a copy of your visible synced notebooks, browser edits, and available source files. Tablet-only files and edit history are excluded.

To close your hosted account, choose **Delete account…** and type `DELETE`. Your tablet keeps its notebooks. Scheduled backups normally rotate within about a day. Weft keeps a deletion record so restoring a backup won’t reopen your account. If the button is unavailable, you can [request deletion by email](/privacy).

### Can I use my own server?

Yes. You can run the editor and sync service together and pair your tablet directly with your server. Your server stores the synced copy of your library. [Self-hosting guide](/docs/self-hosting)

### Is sync end-to-end encrypted?

No. Hosted Weft uses HTTPS, but the server can read your synced notebooks. That’s how it can merge a pen stroke from your tablet with an edit you made in the browser. If only your devices could decrypt the page, they would have to handle that merge. We kept that complexity on the server so even a small script can edit a notebook without having to merge pages itself.

reMarkable Cloud uses encryption in transit and at rest. Its security guide says Google manages the cloud storage keys. That’s a different model from end-to-end encryption, where only your devices hold the keys to your notebooks. [reMarkable’s security guide](https://business.remarkable.com/security-guide)

### Can I still use my tablet if an update breaks Weft sync?

Yes. Weft uses reMarkable’s own notebook app (`xochitl`) and installs a separate sync service. If a firmware update changes the sync interface, Weft skips startup and tries to restore reMarkable’s sync service. You can keep writing on the tablet while Weft sync is offline. [Check sync after an update](/install#firmware-updates)

### What happens if I leave a notebook unopened for 50 days?

Check [Storage & sync](/settings) to see whether your account uses the 50-day window. On that plan, opening a notebook or PDF online renews the window once the tablet finishes syncing it. An older file can stay in your library marked **On tablet**. Open it on the connected tablet or request it in Weft to edit the same file again.

Accounts outside the Free window use their usual [storage limits](/docs/library#storage-limits). The planned Weft+ subscription has no inactivity cutoff.

<a id="plans"></a>

### Is Weft free? What’s Weft+?

The hosted beta is free. You don’t need a card or a Connect subscription. **Weft+** is an upcoming option for people who need more storage for notes and PDFs. Planned pricing is US$3.99 a month or US$39.99 a year through Creem.

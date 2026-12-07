---
title: Getting started
description: Connect a reMarkable tablet to Weft and open your first synced notebook.
---

Weft syncs your reMarkable notebooks with a browser editor.

## Connect your tablet

Start with [tablet setup](/install). Paper Pro is supported. The reMarkable 1 and 2 builds are experimental. On a Paper Pro, [back up your notebooks over USB](https://github.com/bxff/weft/blob/main/apps/cli/BACKUP.md) before enabling Developer Mode. It erases the tablet. For an already paired device, see [what happens after a firmware update](/install#firmware-updates).

After setup, leave the tablet awake on Wi-Fi and open [your library](/library?setup=1). Notebook names can appear before their pages finish syncing.

<a id="carry-handwritten-notes-into-a-revised-pdf"></a>
For imports and revised PDFs, see [Library and PDFs](/docs/library).

## Can I keep Connect?

You can keep your Connect subscription. While Weft is installed, your tablet syncs through Weft. New edits appear in the Weft browser editor and stay off reMarkable’s desktop and mobile apps. To return to reMarkable Cloud, [uninstall the companion](https://github.com/bxff/weft/blob/main/device/installer/README.md), then check sync on the tablet.

Without Connect, reMarkable’s own cloud stops updating files that haven’t been opened and synced for 50 days. The originals stay on the tablet. Weft uses [storage limits](/docs/library#storage-limits) to decide which PDF backgrounds to keep online. [reMarkable’s policy](https://support.remarkable.com/s/article/Using-reMarkable-without-a-subscription)

## Plans

The hosted beta is free. You can sync and edit notebooks without a payment card or a reMarkable Connect subscription.

We’re working on **Weft+**, an optional plan with more room for notebooks and PDFs. We plan to offer it through Creem at US$3.99 a month or US$39.99 a year.

You can also [run Weft on your own server](/docs/self-hosting).

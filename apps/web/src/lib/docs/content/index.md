---
title: Getting started
description: Connect a reMarkable tablet to Weft and open your first synced notebook.
---

Weft syncs handwriting, typed notes, and PDF annotations between your reMarkable and the browser. It replaces reMarkable Cloud sync while installed, so new edits won’t appear in reMarkable’s apps.

## Connect your tablet

Weft supports Paper Pro. The reMarkable 1 and 2 builds are experimental. On a Paper Pro, [back up your notebooks over USB](https://github.com/bxff/weft/blob/main/apps/cli/BACKUP.md) first. Turning on Developer Mode erases the tablet.

For the free hosted beta, sign in and open [tablet setup](/install). Accept the [Hosted Terms](/terms), then choose **Generate my token** for your pairing command. If you reset a Paper Pro, restore the backup and check that your notebooks open before running the installer.

After pairing, leave the tablet awake and on Wi-Fi. Notebook names may appear in [your library](/library?setup=1) before the pages finish uploading.

The hosted [Privacy Notice](/privacy) describes what the tablet uploads. To run Weft on your own server, start with [Self-hosting](/docs/self-hosting).

To disconnect a lost tablet, revoke it in [Devices & API keys](/settings/keys). To switch a tablet back to reMarkable Cloud, follow the [uninstall instructions](https://github.com/bxff/weft/blob/main/device/installer/README.md) and check that stock sync resumes.

## Open a notebook

Open a synced notebook in [your library](/library) and select a page. [Editing and sync](/docs/editing) explains how to type on the page, check a save, or restore earlier handwriting.

<a id="carry-handwritten-notes-into-a-revised-pdf"></a>
To import a file or copy your handwriting onto a revised PDF, see [Library and PDFs](/docs/library).

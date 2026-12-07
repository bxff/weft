---
title: Getting started
description: Pair a reMarkable tablet, import pages, and keep handwritten notes when a PDF changes.
---

Weft syncs handwriting, typed notes, and PDF annotations between your reMarkable and the browser.

## Connect your tablet

On a Paper Pro, [back up your notebooks over USB](https://github.com/bxff/weft/blob/main/apps/cli/BACKUP.md) first. Turning on Developer Mode erases the tablet.

For the free hosted beta, sign in and open [tablet setup](/install). Accept the [Hosted Terms](/terms) to get your pairing command. After you run it, leave the tablet awake and on Wi-Fi. Notebook names may appear in [your library](/library?setup=1) before the pages finish uploading.

The hosted [Privacy Notice](/privacy) describes what the tablet uploads. To keep the notebooks on your own server, [run your own relay](https://github.com/bxff/weft/blob/main/SELFHOST.md).

## Work with notebook pages

Drag a PDF into a library folder, or choose **Import files**. Weft can also import a self-contained reMarkable v6 `.rm` file as a one-page notebook. A page with linked images cannot be imported on its own.

When editing a list in **Device text**, press `Tab` to nest a bullet or `Shift+Tab` to move it back one level.

## Carry handwritten notes into a revised PDF

Drop the revised PDF onto the annotated original in your library, or choose **Revise…** on the original. Once the original pages have synced, Weft checks for exact matches. If each original page appears just once in each PDF, Weft copies the handwriting and saves a separate draft. New pages start without handwriting.

For changed or repeated pages, choose **Review**. Pick a destination for each page’s notes, or skip it. Use **Open handwriting** to inspect the original. The comparison includes the tablet’s last synced preview when available. Choose **Save new draft** to finish.

Your handwriting stays editable at its original coordinates. Each PDF can be up to 650 pages and 32 MiB. To sync the draft back to the tablet, install a companion version that supports PDF import.

## For developers

Use the [HTTP API](/docs/api) to edit notebooks, or the [page codec](/docs/tools#read-and-write-a-rm-page) to work on a local `.rm` file. The [tablet tools](/docs/tools#tablet-tools) let a coding agent inspect and control a physical test tablet.

[Source and issues on GitHub](https://github.com/bxff/weft)

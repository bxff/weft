---
title: Getting started
description: Set up Weft, run your own relay, or get the source.
---

Weft syncs reMarkable notebooks with a browser editor. You can view handwriting
and marked-up PDFs, edit pages, and sync changes back to the tablet.

In Device text, press `Tab` to nest a bullet under the previous item, or
`Shift+Tab` to move a nested bullet out one level.

- [Set up your tablet](/install) to connect it to Weft.
- [Run your own relay](https://github.com/bxff/weft/blob/main/SELFHOST.md) if you prefer to host it yourself.
- [View the source or report an issue](https://github.com/bxff/weft) on GitHub.

The source is public. You can sign up for the free hosted beta or run Weft yourself.
On the hosted install page, agree to the [Hosted Terms](/terms) before generating a pairing command.
After running it, leave the tablet awake and on Wi-Fi, then [check your library](/library?setup=1).
Notebook names can appear before their pages and files finish uploading.
Read the [Privacy Notice](/privacy) to see what sync sends to the relay and
how that data is handled. Neither applies to independently self-hosted Weft.

Use the [HTTP API](/docs/api) to edit notebooks on the relay. For local `.rm` files and tablet testing, see [Developer tools](/docs/tools).

## Carry handwritten notes into a revised PDF

In the library, choose **Import files** or drop a PDF into the current folder.
You can also import a standalone reMarkable v6 `.rm` page as a one-page
notebook. A page that references separate image files needs those files and
cannot be imported on its own.

Drop a new draft onto its annotated original in the library, or choose **Revise…** on the original.
Weft saves a separate draft when each original page has an exact, unique match. Inserted pages start blank.

If any pages have changed or repeat, choose **Review** on the original card. Select the destination
for each page’s notes, or skip it. **Open handwriting** opens the original page in Weft. When available,
the comparison also shows the tablet’s last synced preview. Choose **Save new draft** when you finish.

Copied handwriting stays editable at its original coordinates. Each PDF can contain up to 650 pages
and occupy up to 32 MiB. Syncing the result to a tablet requires a Weft companion with PDF import support.

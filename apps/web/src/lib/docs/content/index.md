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

Building your own client? [Use the API](/docs/api) to create notebooks, edit page text, and follow changes.

## Carry handwritten notes into a revised PDF

In the library, choose **Import files** or drop a PDF into the current folder.
You can also import a standalone reMarkable v6 `.rm` page as a one-page
notebook. A page that references separate image files needs those files and
cannot be imported on its own.

Once your annotated PDF has synced, drop the next draft onto its library card
or choose **New revision…**. Weft pairs pages that match exactly once in both
PDFs, even when their order changes. Changed pages, duplicate pages, and
inserted notebook pages are left out until you choose a destination. Compare
the two drafts side by side and use **Open original with handwriting** to see
the notes in context.

Choose **Save new draft** to create a separate document. Copied strokes keep
their native coordinates and remain editable. A manually chosen destination
may need repositioning when the layout has changed. PDF imports accept up to
32 MiB and 650 pages. Syncing a new PDF to the tablet requires a Weft daemon
with PDF import support.

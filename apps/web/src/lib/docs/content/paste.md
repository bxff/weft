---
title: Copy and paste
description: Paste editable drawings from tldraw, turn Mermaid code into a diagram and add text, links or photos to a notebook.
---

Open a notebook, choose a layer and click a blank spot on the paper. Press **⌘V** on Mac or **Ctrl+V** on Windows or Linux. While you’re editing a label, paste inserts text at the cursor. Press **Esc** to return to the paper.

## Try a Mermaid diagram

Copy both lines together and paste them on the paper.

```text
flowchart LR
Idea --> Draft --> Publish
```

You’ll see three boxes joined by two arrows. Drag the group to move the whole diagram. To move just the middle box, try this.

1. Select the diagram and choose **Ungroup** (**⇧⌘G** or **Ctrl+Shift+G**).
2. Click the paper to clear the selection, then drag **Draft** up. Both arrows follow.
3. Double-click **Draft** to change its label.

Weft supports flowcharts, sequence diagrams, state diagrams and mind maps. Copy a single diagram as plain text or a Markdown code block labeled `mermaid`. Leave out surrounding prose. To keep the code as text, press **⇧⌘V** or **Ctrl+Shift+V**.

### If the code stays as text

Weft keeps the source when it can’t convert a diagram. Check the syntax and limit the source to 50,000 characters. Remove HTML, configuration directives, callbacks and external links.

Weft loads the diagram tools on first use. If they’re unavailable offline, reconnect, copy the source and paste it on the paper again.

## Copy from tldraw

In the browser version of tldraw or the tldraw Office desktop app, select the arrows and the boxes they connect. Choose **Copy** and paste directly into Weft. You can edit labels, move groups and drag a box with its arrows still attached.

Weft accepts shapes, lines, arrows, text, sticky notes, pen strokes, highlights and groups. For photos, copy an embedded PNG or JPEG up to 20 MiB, uncropped and at full opacity, with no link attached.

If the selection includes a frame, an embed or a photo that needs a download, Weft leaves the page unchanged. Copy the supported objects separately. To paste a single picture, choose **Copy as PNG** in tldraw.

## Copy from Excalidraw

Copy rectangles, ellipses, diamonds, labels, lines, arrows and freehand strokes together. They stay editable, though styles can differ. Leave out frames and images, and ungroup nested groups before copying.

## Text, links and files

- **Text and links** become editable text. Weft keeps supported formatting, numbers and JSON. Links appear as text without fetching a preview. Guests editing through a shared link get plain text.
- **Text files** can be up to 256 KiB. Paste one UTF-8 file at a time. Weft accepts `.txt`, `.md`, `.json`, `.mmd` and `.mermaid`. A file containing just a Mermaid diagram follows the same steps as pasted code.
- **PNG and JPEG** images become separate photos you can move and resize. Paste up to 100 images at once, each up to 20 MiB.
- **SVG** becomes a PNG photo. Weft tells you when it converts the picture. You can move the photo, but you can’t edit individual paths. Use a static, self-contained SVG file up to 1 MiB. If you paste SVG code that Weft can’t convert, it keeps the code as text.

If any file in a batch is unsupported, Weft leaves the page unchanged. Try pasting the files separately. For a PDF, EPUB or reMarkable export, use [Import files in the library](/docs/library#import-a-file).

## Placement, undo and sync

To place a paste at the pointer, turn on **Preferences → Paste at cursor** in the editor menu. Move the pointer over the destination before you paste. If you change layers while Weft prepares the paste, select the destination layer and try again.

**Undo** removes the whole paste in one step. **Redo** brings it back. If you’ve moved or edited a box since pasting, undo those edits first.

On your reMarkable, diagram shapes appear as pen strokes. Weft keeps the editable shapes in the browser. If you’re working offline, wait for **Saved in this browser** before closing the page. [Check sync status](/docs/editing#did-my-edit-sync) when you reconnect.

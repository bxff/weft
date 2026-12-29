# Paper Pro ink reference

`@weft/rm-ink/paper-pro` renders ordered native stroke records into a white-backed RGBA pixel buffer. Supply the points in native page units and the target scale and pixel-space viewport origin. A custom stroke color can be passed as the viewer's 32-bit ARGB value.

```ts
import { rasterizePaperProInk } from "@weft/rm-ink/paper-pro";

const rgba = rasterizePaperProInk(
  lines.map((line) => ({ line })),
  { width: 1280, height: 800, scale: 1, x: 0, y: 0 },
);
```

The reference supports Paper Pro Pencil, Ballpoint, Mechanical Pencil, Shader, Marker, Highlighter, Paintbrush, Calligraphy and Fineliner. Unsupported tool IDs raise an error. The caller supplies strokes in compositing order. When rendering Shader in separate regions, pass the same `shaderGrid` for each region to preserve its placement.

This entry point renders a settled camera from stroke data. A viewer that retains tiles through a pinch must retain and sample the appropriate earlier tiles. Existing SVG entry points continue to serve their callers.

## Reading an older page

Use `supportsPaperProStroke(line, argb)` on each saved line. The pen and colour alone cannot tell you whether a Marker stroke changes from solid to textured partway through. The public build can paint the solid paths. Both first-generation pencils and the textured paths of the older Marker, Ballpoint and Paintbrush depend on local brush patterns. This package includes none of those patterns.

Keep the numeric pen ID when reopening a page. The two Highlighters share a name, but the older one extends beyond the last point. A wide Zoom outline can enter a tile where the same samples saved as Selection do not. The area, Zoom and Selection outlines need a positive first width to set the dash period. A masked eraser paints a checker pattern. These records can be displayed without making them writable pen choices.

## Erasing across layers

Draw a blue line and cover it with a red one. Erasing the red line uncovers blue if the red line lives in a second layer. Put both lines in the same layer and the eraser uncovers the paper.

For a whole document, use [walkPagePaint](./page-paint.ts) to collect marks in display order. Apply the text anchor before returning the bounds of each mark. Keep the supplied `layer` and `layerBounds` on each stroke. They describe the latest snapshot, which can outlive a nested group. A tile takes a snapshot when it enters a visible group containing a freehand eraser. Culling individual marks first can discard that entry.

For progressive painting keep one `InkState` per page. When a group begins with a photo or glyph, call `beginPaperProLayer` before painting it. The state preserves the underlying pixels and their stored alpha across batches. A new page or camera needs a fresh state.

This describes the display tile. The tablet's exported PDF can keep a mark from a nested group in an area the display renderer erases. A PDF comparison cannot establish the display result.

## Procedural grain

On Paper Pro firmware 3.29.1.0, the Pencil and Ballpoint fills use the same 512 lookup bytes published as `stb__perlin_randtab` in stb_perlin.h. The table holds 256 values twice. Weft takes those values from the [pinned upstream source](https://github.com/nothings/stb/blob/6b5799bae8a1fe3792691ef4b72ae26434c3e799/stb_perlin.h) under the [included MIT license](./stb-LICENSE.txt).

The fill interpolates four lookup values in two dimensions. It samples grain at three scales in page coordinates and once along and across the stroke. Pressure sets the threshold for depositing ink. weft generates this grain at render time without a brush texture file or tablet binary.

## Notes editor

Notes automatically uses the worker-backed paint surface for supported ink
stacks on blank notebook sheets at both stored paper sizes. Imported strokes
retain their tldraw shape records for editing and sync. The controller checks
that the visible ink can be composited in document order. Templates, PDF
backdrops, interleaved shapes and unsupported transforms use shape paint.

The worker consumes original stroke records in document order. For ink-only paint it
also prepares a bounded page-space overview on the worker. Pan and zoom move
the last detailed raster together with the surrounding overview. A held pinch
can sample retained detail at the new scale. On release the worker refines the
visible viewport at the screen's device pixel ratio. Overview generation yields
between strokes so a new viewport can take priority.

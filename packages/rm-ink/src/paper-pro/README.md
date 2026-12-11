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

## Procedural grain

On Paper Pro firmware 3.29.1.0, the Pencil and Ballpoint fills use the same 512 lookup bytes published as `stb__perlin_randtab` in stb_perlin.h. The table holds 256 values twice. Weft takes those values from the [pinned upstream source](https://github.com/nothings/stb/blob/6b5799bae8a1fe3792691ef4b72ae26434c3e799/stb_perlin.h) under the [included MIT license](./stb-LICENSE.txt).

The fill interpolates four lookup values in two dimensions. It samples grain at three scales in page coordinates and once along and across the stroke. Pressure sets the threshold for depositing ink. Weft generates the grain from those inputs at render time. Rendering requires no brush texture file or tablet binary.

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

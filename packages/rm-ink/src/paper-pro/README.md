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

This entry point renders a settled camera from stroke data. A viewer that retains tiles through a pinch must retain and sample the appropriate earlier tiles. Existing SVG entry points continue to serve their callers. The grain permutation comes from [stb_perlin](https://github.com/nothings/stb/blob/6b5799bae8a1fe3792691ef4b72ae26434c3e799/stb_perlin.h) under the included MIT license.

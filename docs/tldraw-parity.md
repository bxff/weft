# From the editor to a reMarkable page

Weft saves two related representations. The browser reloads editable tldraw records, including their relationships, from the page overlay. The stock notebook app reads native lines, text and image placements. A standalone `.rm` download contains the page. It cannot restore Weft's overlay, a source PDF or separate photo files. Editing a stroke on the tablet can change or detach its browser object. Reattachment is explicit.

## Paths and bindings

This matrix uses the installed tldraw 5.7.0 schema and shape utilities. The native column describes the marks sent to the tablet. It does not imply a stock shape tool, a particular display response, or an exhaustive pixel test.

| Browser input | Native representation | Limits and checks |
| --- | --- | --- |
| All 20 geometries, including cloud, check-box, x-box and the asymmetric arrows | Project the shape utility's filled contours separately from its outline. Apply reflections, growth, scale and the full page transform. | The structural sweep uses every geometry, four sizes, five dashes, six fills and both axis flips. It checks 9,600 combinations at a nonunit scale and a rotated page pose. |
| Line and cubic splines | Stroke the SDK path, including reversals and loops with coincident endpoints. Round caps retain a mark when both coordinates round together. | Cubic curves are subdivided into short segments. A sparse set of stored points cannot reproduce an arbitrary continuous curve exactly. |
| Draw, solid, dashed, dotted, none | Preserve the seeded sketch or the SDK's individual SVG dash runs, offsets and short segments. Dots are native strokes. A missing outline can still leave a label, fill or arrowheads. | Native dashes are individually erasable. The SDK also simplifies some paths interactively at low zoom. Projection targets normal zoom. |
| Arc, straight and elbow arrows | Use resolved endpoints, arc sweep, actual route and skipped points. Recompute after binding or target edits, even if only an intermediate leg changes. | A tablet edit has no tldraw router. Weft can restore a binding only while the target survives. |
| Both terminals, all nine values per end | Size heads by available chord or leg. Clip shafts around closed heads and rounded labels. Fill each head separately. The installed SDK paints no head for `pipe` or `none`. | The head sweep checks 324 start/end/size combinations on a straight shaft. Native pen caps can intrude into a masked edge. |
| Collapsed labeled arrows | Remove old marks and retain the source and binding record. Moving an endpoint apart can restore the label. | An invisible projection must finish saving. A valid shaft with no visible stroke can still have a visible label. |
| CLI edits | The same projector handles validated unbound geometry. | CLI eligibility remains narrower wherever routing, font fallback or layout needs a mounted editor. Unrecognized native data must survive unchanged. |

A normal reopen restores accepted marks. A subsequent content edit can project the edited shape with the newer algorithm. This avoids rewriting a notebook or reviving erased ink during a read.

## How to check the paths

Run from the root after the normal frozen install, with Chromium and the local PostgreSQL test binary available.

```sh
bun test --timeout 180000 apps/web/src/lib/tldraw/{vector-path,headless-projection,label-mask,native-fill}.test.ts
bun run --cwd apps/web build
node node_modules/@playwright/test/cli.js test e2e/shape-projection.spec.ts --workers=1
```

[The browser test](../e2e/shape-projection.spec.ts) creates a disposable encrypted library. It uses the mounted editor, the File menu download, a strict page parse and the live CRDT traversal. It opens a second profile from the relay and edits the restored source. The bound elbow test samples the displayed SVG shaft at 61 positions. Resizing its target keeps both endpoints fixed and moves the lower leg by 31 editor units. The maximum permitted centerline distance is 0.2 editor units on each of three downloads.

The 12-cell test compares a Chromium screenshot with Weft's local Paper Pro rasterizer at the same camera. Each cell must have more than 80 dark pixels on each side. Intersection over union of the dark pixels must exceed 70% with no offset. In both directions fewer than 0.5% may lack dark ink within two screen pixels on each axis. A deliberately shifted comparison must miss more than half the browser ink. This checks the location and presence of marks. It cannot establish matching pen widths, colors, physical display contrast or stock pixels. The Playwright report includes counts and the generated pages.

If `WEFT_TEST_PAGE_READER` points to a trusted offline stock reader/writer, the test also requires one load, no merge and identical ordered live line payloads after the native save. It passes only generated pages to the reader. With the variable absent the test skips the reader check. Neither path operates a real tablet.

The first geometry run used the existing Marker brush. Across the three elbow downloads the maximum centerline error was 0.040 editor units. The lowest foreground intersection over union across all 12 cells before and after editing was 85.3%. No dark pixel on either side was more than the two-pixel tolerance away from the other side. Shifting the comparison by (24, 18) missed 19,544 of 22,390 browser pixels on the first page and 19,465 of 22,430 on the edited page. The offline 3.29.1-1831 reader/writer separately resaved all 15 generated downloads, preserving 485 ordered live lines across the files, including repeated downloads and two empty projections.

## Independent controls and their limits

These measurements distinguish three things that can disagree. The browser screenshot comes from the installed SDK. The native raster below comes from decoding the download and running Weft's Paper Pro model. A third source, saved stock framebuffer captures, checks where that model can be trusted. None of these measures pigment, front-light settings or the physical panel.

The stock baseline used the unmodified renderer at `9e3c654d` and the Paper Pro 3.29.1.0 capture manifests and crops from `eaff5b0618110dc97c5594ec2c46e3b3d799679f` under `apps/web/bench/ink-parity` and `apps/web/static/ink`. The two render paths used the same native inputs and capture camera. A changed pixel has any unequal RGB channel. Each of the first 71 crops was also checked against two saved full-frame passes. No reference images were regenerated.

| Saved stock comparison | Exact cases on both paths | Pixels | TypeScript changed | Compiled worker changed |
| --- | ---: | ---: | ---: | ---: |
| Basic instrument and palette controls | 14 / 14 | 3,160,516 | 0 | 0 |
| Other upstream pages | 39 / 57 | 148,747,350 | 966,891 | 966,891 |
| Edge, endpoint and seam stress cases | 1 / 31 | 80,141,200 | 6,329 | 6,009 |

In particular, the broader set includes placement differences on text-anchored ink. A passing comparison for a new unanchored shape cannot rule out those errors on an existing page.

Additional saved synthetic controls were checked directly against three stock passes each at 1×. The crop definitions predate this work. These private test assets are outside the repository. The table gives the input and first frame SHA-256 prefixes for identification. All 73 crops matched on both render paths with no variation between passes.

| Input | Crops | Pixels | Page digest | Frame digest |
| --- | ---: | ---: | --- | --- |
| Fineliner widths and turns | 16 | 32,832 | `b55b6bf08af9` | `9650a82ecce8` |
| Short taps | 16 | 12,544 | `6d3cabaac555` | `97ab5fed498f` |
| Layered ink | 2 | 17,952 | `f927b3f9bb74` | `83989753c222` |
| Fineliner overlaps | 7 | 29,628 | `c60644461710` | `e6a813de4215` |
| Custom colors | 16 | 23,040 | `636cd25e49a0` | `a29f29859cd9` |
| Custom overlaps | 16 | 23,040 | `2e3882e4a67d` | `30bb31e77a50` |

The saved tap controls include blank one-point and repeated-point Marker and Highlighter marks. Custom-color controls include Marker, Pencil, Shader and Highlighter. The Fineliner controls here use palette colors. There is no corresponding stock frame for every newly emitted color/tool combination or for the generated editor pages. The offline reader can test that an encoded color survives, without proving the display paints it correctly.

The reMarkable 2 has a monochrome display. Its physical grayscale response, dithering and handling of custom colors were not measured. Paper dimensions cannot select a model reliably. A 1404 × 1872 page can also come from a Paper Pro.

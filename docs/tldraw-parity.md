# From the editor to a reMarkable page

Weft saves two related representations. The browser reloads editable tldraw records, including their relationships, from the page overlay. The stock notebook app reads native lines, text and image placements. A standalone `.rm` download contains the page. It cannot restore Weft's overlay, a source PDF or separate photo files. Editing a stroke on the tablet can change or detach its browser object. Reattachment is explicit.

## Check a saved page before sending it

Open **Editor menu → File → Paper Pro preview**. The dialog waits for pending edits to save, parses the same native bytes as **Download .rm**, then draws visible layers in native order. It uses the open notebook's photo files, template and PDF background. Those files remain separate from the page download. Close the dialog to keep editing the original shapes. Open it again to see later edits.

The preview shows the writable page, including space below the first screen. **Actual pixels** displays each rendered pixel at one CSS pixel. A notice identifies pages reduced to stay within 8 million pixels and 8,192 pixels per side. Missing or unsupported photos and approximate older pen tools also get notices. Browser-only opacity does not hide native marks here.

This is Weft's local Paper Pro model. It cannot predict panel reflectance or every font, brush and zoom difference on a particular tablet. The independent stock measurements below use saved captures. The [preview checks](../e2e/paper-pro-preview.spec.ts) compare every RGBA byte with a separate render of the File download in the same model. They cover blank pages, a fully faded rectangle, rotation, overlapping patterned and dotted ink, a fresh profile and a scrolling PDF. The [mixed page controls](../e2e/shape-opacity.spec.ts) check native text and highlighter pixels with a normal photo and a restricted one.

```sh
bunx playwright test e2e/paper-pro-preview.spec.ts e2e/shape-opacity.spec.ts --browser=all --workers=1
```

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

### Group membership, binding history and paint order

The notebook stores the current marks. Weft separately saves the group, parent, binding, order and fallback endpoint data needed for later browser edits. A standalone native page cannot supply the tldraw hierarchy.

| Edit | What to check after sync and reload |
| --- | --- |
| Drag one bound rectangle exactly onto its partner, then Undo | The shaft ceases to paint. Its reappearance must restore the original position beneath the orange card even though the SDK index never changed. A rectangle switched to no outline and back has the same requirement. |
| Delete one binding or the group containing its target | A remaining binding must not move the arrow out of its saved parent, reorder the arrow, dissolve a group, or generate a new local edit just by opening the page. The free end travels with its containing group. |
| Reconnect the arrow in another group, delete the remaining target, or ungroup | Normal user edits still use SDK parenting. Undo, Redo and Undo again must preserve the captured group and free endpoint. A live legacy arrow with no saved link list has no targets, even if a previous revision had two. |
| Another editor removes the old parent before Undo | Drop the part of the gesture that would need the missing parent or rebuild an incomplete group. A peer's new group membership and links survive. Independent changes in the same gesture can still be undone. |
| One owner spans several native layers | The slot check applies within a representable native order. The native format and group structure can impose conflicting orders. |

The [SDK and native history tests](../apps/web/src/lib/tldraw/arrow-replay.test.ts) use a disposable journal and strict binary reparse. The 6 × 9 regression matrix covers rebinding, deleting either an arrow or its target, changing order, reparenting and ungrouping against nine peer actions. Fourteen of 54 failed before the parent checks. Twelve installed unreachable records and two recreated a group with one surviving member. All 54 agreed on live membership, order, bindings, free endpoint and fresh reload after the fix. Passing this check does not promise identical speed samples after floating-point transform reconstruction.

The [browser cases](../e2e/bound-arrow-history.spec.ts) use the SDK for precise placement, then the app’s File menu, Undo, Sync, and fresh profiles. The overlap check compares real browser pixels with a separate render of the downloaded bytes in Weft’s Paper Pro model. In the earlier Undo downloads each engine produced 156 wrong pixels out of 2,040 inside the card, including 114 fully green shaft pixels. After the fix the same checks found zero mismatches above one RGB level in each engine. The saved stock reader and writer preserved all 417 live lines across 72 downloads. This verifies the files offline. It does not measure the physical display.

Run `bun --no-env-file test apps/web/src/lib/tldraw/arrow-replay.test.ts` and `bunx playwright test e2e/bound-arrow-history.spec.ts e2e/editor-bindings.spec.ts --browser=all --workers=1` after a web build.

### Groups, native layers and frames

Group and layer boundaries both constrain paint order. A new lower-layer mark belongs below an existing group that spans that layer and the one above it. Correct the index during the gesture so Undo can remove that mark. Disable grouping when another layer would have to split the proposed group. Preflight new shapes and photos before writing. If a received page already has interleaved marks, warn without rewriting the group or moving ink between native layers.

Frames have no saved overlay type or equivalent native clipping container. The SDK's **Frame selection** shortcut used to put editable shapes inside an unsaved parent. Weft removes frame creation from the keyboard, palette and menu. Group, Ungroup and their history remain available. The [three-browser checks](../e2e/frame-guard.spec.ts) use three native layers, positive and negative grouping controls, direct inspection of downloaded stroke order and a second profile.

### Small geometry and reload controls

A nonzero elbow leg still determines the direction of its head, even below the SDK point-equality tolerance. A collapsed round cap paints at the resolved tip. Narrow fills and hatches get a finer clipped pass where the ordinary nib cannot fit. A wire unit is a quarter of a native pixel. Shapes narrower than the smallest usable nib and shapes beyond the scan budget can still differ. Label masks cut through the bent shaft using the label’s actual shape. The headless reader continues to check earlier revisions against their original ink.

The SDK nudges coincident line handles on creation. When opening an accepted drawing, Weft restores the actual handle positions. A completed empty brush and a damaged point stream take different paths so a failed decode cannot erase an accepted stroke. Group rotation and translation preserve local segment lengths for speed rounding. Undo can allocate new native timestamps while restoring every pen sample.

[Geometry controls](../e2e/geometry-controls.spec.ts) and [narrow hatch controls](../e2e/narrow-pattern.spec.ts) exercise actual SDK paint, File download, editing and a separate profile. The nine cases passed across Chromium, Firefox and WebKit. A saved stock reader and writer retained 2,031 live lines in all 33 downloads. This is a file check. The browser comparisons use the Paper Pro model and include deliberately shifted crops as negative controls.

## How to reproduce the coverage

The [SDK inventory](tldraw-options.md) comes from the installed 5.7.0 shape utilities, validators, UI declarations, and Weft overrides. The inventory tests pin the shape, asset, binding and style choices so a changed SDK cannot silently change the denominator.

```sh
bun --no-env-file apps/web/bench/sdk/tables.ts --check docs/tldraw-options.md
bun --no-env-file test apps/web/bench/sdk/inventory.test.ts apps/web/bench/fuzz/cases.test.ts apps/web/src/lib/tldraw/projection-pairs.test.ts --timeout 30000
bun --no-env-file apps/web/bench/projection-fuzz.ts --seed 10000 --count 256 --steps 12 --out /tmp/weft-failure.json
bun --no-env-file apps/web/bench/projection-fuzz.ts --replay apps/web/bench/fuzz/coincident-line.json
```

| Check | Cases | What passing means |
| --- | --- | --- |
| Pairwise persistence | 529 geos and 169 each of lines, arrows, draw and highlight | The schedule covers 7,123 distinct pairs of choices within the five specified factor sets. It checks the overlay, native ownership and reloaded geometry. Some triples never occur. |
| Seeded edit sequences | Each seed independently selects shape properties and a sequence of style, resize, move, rotation, opacity, refresh and reopen actions | The real SDK editor, controller and offline session run against a synthetic journal. Native bytes and overlay JSON round-trip. Each changed edit also goes through Undo and Redo. A fresh editor must preserve pose, properties and ordered paint. |
| Seeded runs after the development sweep | Three batches of 256 seeds starting at 10000, 10256 and 10512 with 12 actions each | All 768 passed. The last batch included the small arrowhead change and executed 2,166 history checks, 646 reopens and 365 refreshes. |

The fuzzer exercises a single unbound, unlabelled shape per case. It has no browser layout, loaded font faces, real relay or tablet. The browser and stock controls below address those separately. A failure exits nonzero. A repeatable failure is reduced with at most 100 attempts. The tool prints the case or exclusively creates the requested output file. Reuse the saved JSON with `--replay`.

An earlier development sweep ran 2,400 eight-action and 7,600 twelve-action seeds. Seed 147 exposed the coincident-handle mutation and reduced to one edit. The checked-in replay covers it. After the fix, 9,999 sequences finished. Seed 4740 with 12 actions reached the 131,072-block history limit on Undo after rotating a dense pattern. The last saved page stayed intact. The tool reports capacity refusals once with their full input, counts them as failures and skips reduction.

With the compact paths and guarded insertions, seed 4740 still stops on the same rotation, this time on Redo. The edit changes all 5,211 live marks. The page already has 130,107 blocks. Including nested records, this would need 135,324. In an isolated relay experiment, combining 512 retired lines into a single range reduced the draft but replay expanded the range back into 512 records. The writer keeps the history guard. Seeds 11,024–11,279 completed all 256 twelve-action runs with 2,176 history checks, 647 reopens and 368 refreshes.

### Clipped patterns in small arrowheads

The edited arrow in row 143 of the pairwise test lost every pattern stroke. Its closed heads straddle separate dashes of the 8-unit tile. Each dash touched a head without leaving room for a full pen. When a small head has paper and the normal pass yields nothing, [the fill converter](../apps/web/src/lib/tldraw/shape-fill.ts) tries a finer nib inside the clipped capsule. It skips passes that cannot reach beyond the outline. The test no longer allows the missing pattern. Older accepted projections, including labeled shafts, still verify against their original hashes.

The [browser control](../e2e/arrow-pattern.spec.ts) uses the same geometry in opaque blue for contrast. It compares a pattern with plain paper at 8× zoom on the triangle and dot separately. The interior mask requires red above 235 on plain paper in both renders. A drop of more than 50 in red counts as a hatch pixel.

| Render | Triangle pixels | Dot pixels | Total shared with SDK |
| --- | ---: | ---: | ---: |
| SDK in Chromium and Firefox | 5 | 14 | 19 |
| SDK in WebKit | 4 | 13 | 17 |
| Original native download in the model | 0 | 0 | 0 |
| Revised native download in the model | 4 | 12 | 15 |

All 28 original Chromium screenshots across seven two-head controls and both fills stayed byte-identical on repeat. The stock 3.29.1-1831 ARM reader and writer preserved 375 live lines and their color tags across the 12 browser downloads, counting reopens. These are high-zoom model and offline file checks. Tiny hatch tips can still disappear at lower zoom. No new physical measurement is implied.

```sh
bun --no-env-file test apps/web/src/lib/tldraw/{projection-pairs,headless-projection,narrow-pattern}.test.ts --timeout 120000
bunx playwright test e2e/arrow-pattern.spec.ts --browser=all --workers=1
```

### Dotted check boxes

An almost zero-length dash can paint a complete round cap. Nine visible checkmark tips disagreed across 160 distinguishable dotted controls. The other 32 had blue paint on a blue fill. Weft now evaluates the single-period boundary from the SVG’s float32 coordinates and separate dash intervals. Older downloads retain their original revision for ownership verification.

We checked [six new heights in both directions](../e2e/dotted-tip.spec.ts). Before the fix the native model disagreed with five of twelve visible tips in each browser. Afterward all twelve matched in Chromium, Firefox and WebKit. A second pass on the nine original affected geometry boards compared 360 cells before and after editing. The earlier 602 extra foreground pixels farther than two pixels from browser ink dropped to zero. The shifted negative control missed 520,413 foreground pixels. Geometric coverage is not an exact RGB match.

### Browser screenshots and downloaded Paper Pro ink

These grids exercise the mounted editor, menu download, encrypted local relay and two fresh profiles. A profile reopens the initial board, applies signed resize and rotation, then saves. A third profile rechecks the edit. Both reopens compare source records and live native lines. The comparison image is Weft's local Paper Pro renderer applied to the downloaded page at the screenshot camera. The [separate physical captures](#stock-screen-after-changing-rectangle-spacing) cover fewer cases.

| Original Chromium sweep at `b8146c2f` | Boards | Cases × two stages | Foreground IoU | Stroke / fill / hatch IoU | Missing / extra foreground beyond 2 px |
| --- | ---: | ---: | ---: | ---: | ---: |
| 20 geometries × 6 fills × 5 dashes × 4 sizes × 4 flip combinations | 480 | 19,200 | 99.115% | 96.458% / 98.531% / 68.761% | 0 / 602 |
| 9 start × 9 end styles × 6 fills × 5 dashes | 270 | 4,860 | 96.551% | 95.711% / 73.101% / 30.080% | 0 / 783 |

IoU divides total intersection by total union. It measures footprint, not exact RGB or the share of cases passing. The support check looks two pixels in each direction. The opaque blue shapes sit over red. Nearest palette colors estimate roles on antialiased edges. Same-color roles cannot be separated. Hatch mismatch is substantial. Scale, angle and signed resize vary with the cell. Arrow size, bend and route are sampled. The 9,720 tip windows include parts of shafts and clip nearby pixels. Their foreground IoU was 96.658% with 10 missing and 864 extra pixels. They are additional views of the same cases.

All 960 saved geometry stages were remeasured from PNG and native bytes, including 1,148,534 live strokes. The ordered replay manifest digest was `3bee37cf856bc5d400996a774a29236134e2c4278a8b80f60f4ea52f013d9fbc`. The first sweep asserted reloads in Playwright and retained only the two original downloads per board. Arrow reports have plan and artifact digest checks without independent geometry replay. Corruption controls rejected 26 changes, including swapped reload payloads. The four-board smoke test also exercises narrow and short cases.

The nine checkbox boards above were rerun at `349f2739` with both reloads retained. The saved stock ARM reader and writer processed all 36 downloads and preserved 41,894 live line records across them, counting repeats. This checks file compatibility offline. The original arrow discrepancies were concentrated on curved dotted shafts with no visible end head. Repeating all nine no-fill dotted boards on the checkbox revision gave 132 extras and zero missing across 162 observations.

```sh
bun --no-env-file apps/web/bench/grid/controls.ts
WEFT_SHAPE_ARTIFACTS=1 WEFT_SHAPE_COVERAGE=geo-all bunx playwright test e2e/shape-coverage.spec.ts --browser=chromium --workers=1 --output=/tmp/weft-geo
bun --no-env-file apps/web/bench/grid/summarize.ts geo-all /tmp/weft-geo
bun --no-env-file apps/web/bench/grid/verify-geo.ts /tmp/weft-geo > /tmp/weft-geo-evidence.json
bun --no-env-file apps/web/bench/grid/negative-geo.ts /tmp/weft-geo
```

Use a different output directory per browser and run. The opt-in modes are `smoke`, `geo`, `geo-size`, `geo-all`, `arrow` and `arrow-all`. For a subset, pass a board name expression to Playwright with `--grep` and to the summary with `WEFT_SHAPE_MATCH`. The full geometry verifier accepts multiple directories and requires exactly one of every board. Use `--captures-only` only for archived captures that predate the reload files. Preserve originals and run negative controls on disposable copies. Set `WEFT_SHAPE_SUPPORT=1` to require zero unmatched foreground beyond two pixels or `WEFT_SHAPE_EXACT=1` to require equal RGB. The default checks persistence, visibility, bounds and shift sensitivity, and reports residuals even when they are nonzero.

### Freehand caps and dotted ends

[The freehand sweep](../e2e/freehand-coverage.spec.ts) reads the mounted draw schema and crosses the five dashes with six fills, four sizes, open and closed paths, pen and mouse input, and free or mixed straight/free segments. It visits 960 cases on 40 boards. Two- and three-component encodings, scales, reflections and rotations vary within boards. Each board goes through the File menu, a local encrypted relay, a fresh browser, signed resize and rotation, a second download and another fresh browser. The displaced control and the per-cell visibility checks include paths that should paint nothing.

The original Chromium captures cover 1,920 observations at 125% zoom. The 16 affected boards ran again after fixing sharp turns and measuring dotted quadratics. All 32 new mounted SDK PNGs matched their original bytes. Every original and repeated board downloaded the same page bytes in its fresh profile. The other 24 boards are unchanged controls. The comparison uses a red underlay and the same independent [foreground measurement](../e2e/paint-grid.ts) as the geometry grid.

| Browser vs downloaded ink in the Paper Pro model | Before | After |
| --- | ---: | ---: |
| Pressure path pixels missing within two pixels | 4,559 | 404 |
| Extra pressure pixels at that distance | 840 | 840 |
| Extra dotted pixels at that distance | 40 | 0 |
| Foreground overlap, all 1,920 observations | 96.125% | 96.468% |
| Mean absolute RGB channel difference across the cells | 0.974 | 0.939 |

A subsequent combined build ran all 40 boards again. All 80 mounted SDK screenshots matched the original PNGs, all 80 downloads matched their fresh-profile copies, and the aggregate measurements above were unchanged. The offline stock reader retained 143,648 live lines across the initial and corrected checks of 236 downloads, including repeats.

The installed SDK caps some sharp turns at the original input, well past the smoothed point. On a three-point stroke, moving the last point one unit switched the visible turn between those two locations. Before the change, that tip was off by 77 screenshot pixels. Chromium, Firefox and WebKit now match within two pixels through the edit and reload. A single native line retains the pressure mark. Its variable-width centerline can still differ from the SDK's filled outline.

The dotted path follows a smooth chain of quadratic curves. Measure its reflected controls from the rounded SDK vertices, then place the intervals on the dense native path. At normal zoom this avoids a final cap on a short empty remainder. Zoom, rounding and other browser engines can change the measured path. The earlier projections are checked against their original hashes. The corrections apply on creation and content edits.

```sh
bun --no-env-file test apps/web/src/lib/tldraw/native-paint.test.ts
bun run --cwd apps/web build
node node_modules/@playwright/test/cli.js test e2e/freehand-coverage.spec.ts --browser=all --workers=1
WEFT_FREEHAND_COVERAGE=1 WEFT_SHAPE_ARTIFACTS=1 node node_modules/@playwright/test/cli.js test e2e/freehand-coverage.spec.ts --browser=chromium --workers=1
```

### Curved dotted arrows on Paper Pro

At a bend, the SVG renderer's measured length can fall just short of the start of a dot. A tiny difference adds or removes an entire round cap. In a separate 32-arrow control the mounted 100% and 125% views disagreed on a tip even in the same browser. Weft now measures dash spacing at a fixed 100% scale and places the dots along the more precise curve. Changing camera zoom cannot affect saved strokes. Only bent dotted arcs get the new projection revision. Straight arrows, elbows and other stroke styles retain their keys.

* The 100% control now matches all 32 tips in each of Chromium and Firefox, and 31 in WebKit. WebKit omits the extra-large end dot at bend 29 where the other engines and the native model show one. The test records this discrepancy explicitly. Before the change the model showed all 32 tips in every browser.
* Repeating the no-fill dotted boards above used 18 byte-identical browser PNGs at 125%. Foreground IoU rose from 96.177% to 96.338%. Across all 162 observations the two-pixel check found zero missing and zero extra foreground pixels. The shifted negative control missed 119,970. Within the smaller tip windows two missing and seven extra pixels remain.
* Offline replay of those 18 downloads reconstructed 3,431 live lines. Both fresh-profile copies of each board agreed with the saved stages. The saved ARM reader and writer preserved 824 live lines across the four downloads from the first board. These results do not establish physical screen parity or results for all six fills on this revision.

```sh
bunx playwright test e2e/dotted-tip.spec.ts --browser=all --workers=1
WEFT_SHAPE_COVERAGE=arrow-all WEFT_SHAPE_ARTIFACTS=1 WEFT_SHAPE_SUPPORT=1 bunx playwright test e2e/shape-coverage.spec.ts --browser=chromium --workers=1 --grep 'arrow-pair-[0-8]-none-dotted' --output=/tmp/weft-arcs
WEFT_SHAPE_MATCH='arrow-pair-[0-8]-none-dotted' bun --no-env-file apps/web/bench/grid/summarize.ts arrow-all /tmp/weft-arcs
```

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

## Canvas text and labels

Ordinary text, sticky notes, geometric shapes and arrows keep their rich text in the editable Weft overlay. The stock notebook app sees pen marks. It can select, move and erase them as ink. Tapping a checkbox, editing a heading and following a link are browser operations. A standalone native page lacks the overlay required to restore those controls. The separate device text tool writes the page's typed column.

| Editor feature | What reaches the native page | Where equivalence ends |
| --- | --- | --- |
| Draw, Sans, Serif and Mono in all four sizes | Use the bundled regular, bold, italic and bold italic faces. Measure the browser's styled spans, including the selected line height, tabs, spaces, hard breaks and wrapping. | Native points and widths have finite precision. Outlines and inset fill strokes differ from rasterized, hinted type, especially at small sizes. |
| Headings 1–6, code and mixed marks | Preserve the SDK's heading scale and bold face when measuring and displaying. Code selects the matching Mono variant. Links, underlines, strikethroughs and highlights contribute visible ink. | Browser extensions can accept styles without exposing a toolbar button. Ink has no link target. A rectangular highlighter pass approximates the rounded inline background. |
| Alignment and direction | Use a fixed text width or the SDK's fitted label within the padded box. Center rounded arrow widths on the label handle. Spaces, hard breaks and multiple empty paragraphs also cut the shaft where the SDK leaves a label gap. Apply note font adjustment and growth, shape scale, rotation and ancestor transforms. Keep explicit LTR and RTL changes distinct from automatic direction. | Native strokes cannot reflow. For missing outlines Weft samples a locally shaped fallback run into editable pen paths. Font availability, colored emoji, ligatures and contextual shaping can change the result. |
| Bulleted and numbered lists | Place numbers outside the first line, including for empty items. Use the browser's tabular numeral variant when available. Project nested discs, rings and squares directly. | Bullet spacing and silhouettes approximate browser primitives. Small squares have rounded pen corners. The tested `type="i"` ordered list computed to decimal in the editor. |
| Task items | Read the SDK's mask geometry at the measured box, including its six alternating Draw outlines. Keep ticks separate, even on otherwise blank lines. | The first check in the six-item Draw test now preserves all 142 existing marks on the page. Unchecking can reissue the three later ticks. Letters and boxes keep their identities. Ending a text edit with an empty task removes that shape in the SDK. A separate native erase of its sole letter left the original box and tick as loose ink, with no task control to reattach. |
| Geometry label overflow | Cut the ink to the rectangular HTML container, including inside a rotated group. Clip a highlight's rectangle before converting it to a stroke. | The stock format has no general clip path. Round caps can extend by a nib radius. A geo's outline can differ from its rectangular clipping box. |
| Plain CLI edits | Accept normalized TipTap defaults. Refuse edits that would discard direction, list structure, task state, inline formatting or clipped letters. Use the browser for tabs, carriage returns, invisible controls and fallback fonts. | Plain CLI layout uses font advances. A prior label revision can be read-only in the CLI. Empty shapes keep their previous revision. Opening a notebook does not rewrite it. |

### How many pen marks does a label need?

New labels trace a connected letter with one continuous, variable-width Fineliner path where its outline permits. A B or an 8 can have two holes and still be one stroke. Erasing that stroke removes the whole letter. A lowercase i keeps a separate dot. Erasing just the dot leaves the stem as native ink for review. A letter, its underline, a checkbox and a neighboring letter keep separate identities. Clipping may split paths. There is no hidden bitmap or white stroke across a counter.

The [path builder](../packages/rm-ink/src/glyph-path.ts) samples a bundled font at 1,000 units per em, checks every contour constraint, then follows the interior between opposing edges. It retraces existing branches to reach forks. Separate components and overlapping accents may require more strokes. The first sample aims for a representative stem width because stock PDF output can use one width for a whole line. Finite sampling, quantized widths, pen feathering and uniform-width output can all change the result. A failed contour check retains the inset scan conversion. Missing fonts still use the measured browser fallback.

The cache stores at most 256 unplaced glyphs per live font. First use can cost more CPU than scan conversion. Repeated edits reuse those paths at the new size, origin, rotation and color. Opening an existing page preserves accepted marks. A subsequent label edit can replace old scan rows. The CLI can still verify previous revisions and refuses a mismatched projection.

Run `bun --no-env-file apps/web/bench/compact-glyphs.ts --outlines --timing` with the compiled ink module and Playwright Chromium installed. The test compares a fresh browser raster of each symbol to the local Paper Pro model at 112 pixels per em. It also tries a constant first width and a deliberately displaced image. Font parsing is outside the timings.

| 94 visible ASCII symbols × 16 faces × 4 sizes | Previous scan rows | Connected paths |
| --- | ---: | ---: |
| One native line | 874 / 6,016 | 5,392 / 6,016 |
| Native lines | 21,850 | 6,768 |
| Pen samples | 433,594 | 290,576 |
| Foreground intersection over union | 84.01% | 92.88% |
| Lowest individual overlap | 45.37% | 77.07% |

Constant-width replay reached 92.29% aggregate overlap and the displaced control reached 27.33%. All 14,184 distinct nonempty outlines across the bundled faces yielded finite paths. That last check tests construction only. The visual sweep covers ASCII. These measurements use an offline renderer, separate from physical stock evidence below.

On a shared Mac, five interleaved trials of the benchmark sentence at size 24 measured median first projections of 61–215 ms across the four regular faces, compared with 50–203 ms before. Sans and Mono were slower on that first use. The next 25 projections together took 74–120 ms with the cache and 2,623–4,285 ms with scan rows. These are local CPU observations under load. They do not measure tablet performance.

The production Chromium test exported 29 snapshots of nine editing workflows, including repeated downloads and deleted content. Summing the same steps at `522e142f` and after the change gives the following costs. Only the last row includes native document metadata and retained history.

| Editor downloads | Scan rows | Connected paths |
| --- | ---: | ---: |
| Live native lines | 5,166 | 1,816 |
| Live samples | 99,521 | 73,745 |
| Total .rm bytes | 1,780,220 | 1,171,986 |

A saved 3.29.1-1831 ARM stock reader and writer reopened all 29 new downloads offline. Each load advanced the counter once without a merge, preserving all 1,816 ordered live identifiers, line payloads and color tags. This checks serialization. There was no new physical capture of these letters.

Both sets of downloads were rendered against the **original** Chromium crops at the original cameras, using the same offline foreground test described below. Seven of eight fresh reference images were byte-identical. The nested group crop differed on repeat, so the comparison kept the original. Neither the rasterizer nor the references were changed.

| Scene | Scan rows | Connected paths | New misses / extras beyond 2 px |
| --- | ---: | ---: | ---: |
| Headings and styled runs | 81.66% | 89.73% | 0 / 0 |
| Tasks and lists | 82.76% | 90.48% | 0 / 0 |
| Direction and link edit | 61.33% | 72.28% | 0 / 0 |
| Rotated nested labels | 82.15% | 87.68% | 8 / 0 |
| Geometry cropping | 81.98% | 87.80% | 11 / 0 |
| Mixed fallback | 77.38% | 87.09% | 0 / 0 |
| Blank arrow labels | 97.62% | 97.62% | 0 / 0 |
| Cleared arrow labels | 97.72% | 97.72% | 0 / 0 |

The [partial erase control](../e2e/editor-bindings.spec.ts) edits a downloaded revision through a simulated tablet client. Deleting the final B shortens the editable text. Removing just one mark from the i requires review, and choosing **Keep as ink** retains every surviving mark on reopen. Newly projected CLI geometry also checks the whole stored pen radius against the rotated box. It refuses to write a letter that only fits by its centerline.

### Letters supplied by the browser

When the bundled typeface has no outline for a character, the browser shapes the run. Weft samples it in memory and draws one native pen path per connected region **within each grapheme cell**, before clipping and native limits. It follows adjoining rows only where both contain ink. A stem can be retraced to reach another branch. Holes, detached dots and separate characters must stay separate. Native pens have no general filled font outline. These labels retain editable rich text in Weft and erasable strokes on the tablet. The stock text column below is a separate tool. File and Paper Pro preview explain the distinction when a page contains canvas text. Multicolor symbols and emoji become single-color ink and can lose interior detail. Weft retains the original characters.

The [mask test](../apps/web/src/lib/tldraw/fallback-paths.test.ts) compares all 65,536 four-by-four masks with an independent pixel flood fill. It checks coverage and separation of the sampled pixels. It cannot establish font fidelity, nib coverage or rendering outside the samples. For a taller fallback line box, the browser measures the baseline on a temporary copy of the text and uses the result only if the heights agree. The ink, underline and strike all follow that baseline.

The [twelve-word board](../e2e/shape-typography.spec.ts) includes Hebrew, Arabic, Japanese, Hindi, Chinese, Korean, Thai and Malayalam. Each before and after pair had byte-identical SDK screenshots and cameras. Overlap compares browser and **modeled** native foreground at green below 170. The last column is mean absolute channel error out of 255.

| Browser | Live strokes | Points | Download bytes | Overlap | Channel error |
| --- | ---: | ---: | ---: | ---: | ---: |
| Chromium | 204 → 81 | 8,475 → 7,430 | 133,280 → 109,894 | 74.92% → 76.07% | 1.674 → 1.694 |
| Firefox | 208 → 78 | 8,306 → 7,342 | 131,202 → 108,455 | 55.45% → 75.78% | 2.895 → 1.655 |
| WebKit | 193 → 92 | 8,621 → 7,468 | 134,532 → 111,185 | 75.32% → 77.51% | 1.834 → 1.815 |

Across these three downloads, 605 strokes became 251 and 399,014 bytes became 329,534. The revised boards had zero foreground misses or extras beyond two pixels. Chromium's mean channel error rose slightly. Individual words still differ. The weakest WebKit cell had 56.2% overlap. Local fonts, shaping and color emoji can vary.

The three browsers also reloaded the original characters, changed one label's color, scale and rotation, checked Undo and Redo and reopened the result. A [simulated device erase](../e2e/editor-bindings.spec.ts) removed a connected Hebrew letter in one stroke while keeping the preceding B editable. A decorated Japanese label with a color globe retained its text and pen color on reopen. All three engines showed the warning with that label and omitted it on a blank page. A saved stock reader and writer preserved 2,260 live strokes and their custom color fields in 42 downloads across five workflows, including repeat saves.

```sh
bun --no-env-file test apps/web/src/lib/tldraw/fallback-paths.test.ts
bunx playwright test e2e/shape-typography.spec.ts e2e/editor-bindings.spec.ts --grep 'fallback words|connected fallback letter|single-color canvas ink' --browser=all --workers=1
```

#### Stock export of the same twelve words

The [nine-page fixture](../fixtures/tldraw-compact/words.json) contains three snapshots per browser. The original and revised versions share an exact screenshot and camera. The third snapshot is the revised version after recoloring, rotating, scaling, Undo, Redo and reopening. The Paper Pro assigned fresh page IDs on stock USB import. All nine native files matched the original browser downloads byte for byte in page order. The [unmodified stock PDF](../fixtures/tldraw-compact/words.pdf) contains the same 1,106 ordered paths and 70,053 points. Every RGB tag and initial width matched. Maximum coordinate difference was under 0.00011 native units. This fixture measures the tablet's PDF export. There is no corresponding screen capture.

| Browser | Original SDK vs old PDF | Same SDK vs new PDF | Mean absolute channel error out of 255 |
| --- | ---: | ---: | ---: |
| Chromium | 65.83% | 67.83% | 2.300 → 2.173 |
| Firefox | 47.98% | 67.70% | 3.609 → 2.124 |
| WebKit | 67.60% | 69.60% | 2.419 → 2.265 |

The stock comparison uses minimum channel below 171, consistent with the other compact PDF controls. All three revised renders had zero missing or extra foreground pixels beyond a two-pixel neighborhood. The original Firefox page had 54 extras. Shifting the new images by 24 × 18 pixels dropped overlap below 3.6% in all three browsers. Exact edges and weights still differ at this camera. The edited pages have path checks only. Run `bun --no-env-file apps/web/bench/tablet-compact.ts` with qpdf, Poppler and ImageMagick installed to replay the comparison.

### Editing the three stock archives in Weft

The [archive sweep](../e2e/shape-ink-return.spec.ts) imports the same three disposable notebooks used for the physical tests. Each browser checks all 37 downloads against the stock import hashes in page order. On each of the 35 ink pages the test moves one stroke, checks every translated sample and verifies the remaining marks and their order. On both keyboard text pages it appends a suffix and compares all seven rows, including their styles. The editor syncs through an isolated relay. A fresh browser profile downloads every edited page again for byte comparison. This exercises the saved archives locally and needs no tablet.

```sh
bun run --cwd apps/web build
WEFT_TEST_COMPACT_RETURN=1 node node_modules/@playwright/test/cli.js test e2e/shape-ink-return.spec.ts --browser=all --grep 'stock archive'
```

### Checking text

Run the [layout comparison](../apps/web/bench/label-layout.ts) after the production web build. It mounts the installed SDK and the production stylesheet in separate contexts. It compares positions and dimensions for each character with the visible SDK DOM. Missing shapes or changed character counts fail the run. [Browser tests](../e2e/shape-typography.spec.ts) separately create a library and notebook, use the File menu, check native marks, edit in another browser profile and reload again.

```sh
bun run --cwd apps/web build
for engine in chromium webkit firefox
do
    bun --no-env-file apps/web/bench/label-layout.ts "$engine"
    node node_modules/@playwright/test/cli.js test e2e/shape-typography.spec.ts --browser="$engine" --workers=1
done
```

Each engine measured 6,694 characters in 298 cases. The rendered coordinates and dimensions matched the installed SDK. Maximum absolute error in projection was 0.012 CSS pixels in Chromium and WebKit and 0.022 in Firefox, rounded up. The suite crosses font, size, shape family, scaling, script and mark choices, with additional alignment and heading cases. It does not enumerate every possible document or gesture.

The next table records the earlier scanline baseline. It compares actual Chromium crops with the **offline Paper Pro model** rendering the downloaded page. Foreground uses green below 170. Overlap is intersection over union at the recorded camera. Misses and extras count pixels with no corresponding foreground within two pixels on either axis. The displaced control samples the native image 16 pixels right and 12 down.

| Scene | Regions | Overlap | Misses | Extras | Displaced misses |
| --- | ---: | ---: | ---: | ---: | ---: |
| Headings and styled runs | 16 | 81.66% | 10 | 0 | 13,278 |
| Tasks and lists | 44 | 82.76% | 57 | 0 | 15,162 |
| Direction and link edit | 1 | 61.33% | 4 | 0 | 407 |
| Nested group with all four label families | 4 | 82.16% | 14 | 0 | 4,636 |
| Rotated blank arrow labels | 4 | 97.07% | 0 | 20 | 11,382 |
| Same arrows after clearing labels | 4 | 97.72% | 0 | 0 | 12,278 |
| Narrow marked geo and directional lists | 4 | 81.98% | 11 | 0 | 3,730 |
| CRLF, CR, invisible characters and Hebrew fallback | 1 | 77.38% | 0 | 0 | 637 |

The saved 3.29.1-1831 stock reader and writer preserved all 5,166 ordered live strokes, IDs, payloads and color tags across 29 generated files. This includes repeated downloads. A separate encrypted test client erased glyph 10 after CRLF, CR and invisible controls. A fresh profile kept only the intended survivors with their original coordinates and portable IDs. These measurements do not establish e-paper appearance, on-device text editing, or live companion delivery.

## Ink, color and fills

The [projector](../apps/web/src/lib/tldraw/shape-projection.ts) uses the installed light theme. Color names remain editable in the overlay. The native page stores a tool, a width for each sample, a color selector and, for custom ink, tag 8 with an unsigned ARGB value. The tag carries the target sRGB values below. The table describes file contents. A physical panel may show fewer colors.

| SDK color | Stroke | `solid` fill | `fill` | `lined-fill` | Pattern dashes | Note paper | Highlighter |
| --- | --- | --- | --- | --- | --- | --- | --- |
| black | #1d1d1d | #e8e8e8 | #1d1d1d | #363636 | #494949 | #FCE19C | #fddd00 |
| grey | #9fa8b2 | #eceef0 | #9fa8b2 | #bbc1c9 | #bcc3c9 | #C0CAD3 | #cbe7f1 |
| light-violet | #e085f4 | #f5eafa | #e085f4 | #e9abf7 | #e9acf8 | #DFB0F9 | #ff88ff |
| violet | #ae3ec9 | #ecdcf2 | #ae3ec9 | #be68d4 | #bd63d3 | #DB91FD | #c77cff |
| blue | #4465e9 | #dce1f8 | #4465e9 | #6580ec | #6681ee | #8AA3FF | #10acff |
| light-blue | #4ba1f1 | #ddedfa | #4ba1f1 | #7abaf5 | #6fbbf8 | #9BC4FD | #00f4ff |
| yellow | #f1ac4b | #f9f0e6 | #f1ac4b | #f5c27a | #fecb92 | #FED49A | #fddd00 |
| orange | #e16919 | #f8e2d4 | #e16919 | #ea8643 | #f78438 | #FAA475 | #ffa500 |
| green | #099268 | #d3e9e3 | #099268 | #0bad7c | #39a785 | #6FC896 | #00ffc8 |
| light-green | #4cb05e | #dbf0e0 | #4cb05e | #7ec88c | #65cb78 | #98D08A | #65f641 |
| light-red | #f87777 | #f4dadb | #f87777 | #f99a9a | #fe9e9e | #F7A5A1 | #ff7fa3 |
| red | #e03131 | #f4dadb | #e03131 | #e75f5f | #e55959 | #FC8282 | #ff636e |
| white | #FFFFFF | #f5f5f5 | #FFFFFF | #ffffff | #f9f9f9 | #FFFFFF | #ffffff |

All 13 names occur in the schema. A particular shape or picker may expose fewer. The `none` role leaves underlying ink visible. The `semi` role uses the theme's opaque paper color `#fcfffe`. Pattern strokes sit on that paper. Note text uses the theme's note foreground for default black and the chosen label color otherwise. A link's native strokes show its color and decoration. Only the browser has the live link.

| Case | Stored representation | Remaining differences |
| --- | --- | --- |
| Flat outlines, lines and glyphs | Fineliner 17 at four wire units per native pixel. Convert editor width by dividing by 144/226, round once to a wire integer and clamp to 1–65,535. Reserve a nominal width for the largest sample to avoid tile-edge clipping. | Caps, feathering, corners, tiny dots and quantization differ from SVG. The original pen helper for raw Marker ink retains its previous behavior. |
| Draw with pen or mouse, scaled segments and flips | Decode both two- and three-component paths, including straight segments. Use the SDK's smoothed pressure, turning points and seeded tap size. Keep a pressure reversal in one selectable native stroke. | A sampled centerline with varying width approximates a filled pressure outline. The closed fill follows its own smoothed path. Zoomed-out simplifications are transient. |
| Solid, paper and tinted interiors | Inset passes follow actual nib clearance. A finer pass covers narrow extensions. A freehand loop uses nonzero winding, so tracing a loop twice in the same direction still paints the center. | Stock pages have no editable filled vector primitive here. A partial erase can break a fill. Subpixel features, sharp tips and intersections can vary with zoom and phase. |
| Pattern | Clip three staggered dashes per 8 × 8 local tile to the shape, scaled with its style. Each separated dash stays independently erasable. | The SDK uses a zoom- and pixel-density-dependent texture. A 40 × 24 rectangle at unit scale has one paper stroke and 45 dashes before its border. |
| Highlighter | Highlighter 18, sized at 1.12 times 18, 24, 36 or 44 editor units before scale. Start at full width and trace the leading cap out and back within the same highlight, then taper the far end. A tap still makes a mark. | A native darkening stroke with alpha 225 approximates the browser's 0.82 background and 0.35 foreground passes on blank paper. Intervening ink, blends, P3 highlights and retracing can differ. |
| Legacy and tablet edits | Keep the accepted tool and palette on open and on a pure reorder. An explicit content edit can use the new paint. An altered projection may detach. The comparison dialog uses the actual surviving and proposed native tools and colors. | Only a confirmed reattachment replaces surviving marks. CLI edits require a validated source, matching native lines and supported payloads. |
| Object opacity | Retained as a separately merged browser property. Native pen alpha is a distinct field. | A half-transparent object cannot be simulated by making each of its overlapping passes half-transparent. Even a single retraced line can compound. Do not use browser opacity to redact material. |

### How many native marks does a fill need?

One continuous Fineliner can cover several rows of the same opaque paint. The writer keeps each row and the original nib size. A new connector must fit inside the contour for its full length and width, including at a hole or an inward corner. A closed freehand stroke uses the visible nonzero boundary. Only its backing can join. The original pen path, pressure, separate colors, pattern dashes, label and arrowhead outlines remain separate. Erasing one connected line can now remove a larger part of an interior.

The [65-case inventory](../apps/web/bench/compact-fills.ts) uses the installed shape defaults and measures each strict native file separately, including its header. Shapes below have no label. A placement change can affect rounding, so these counts differ slightly from a multi-shape page.

| Case | Previous lines | Connected lines | Samples retained | Previous bytes | New bytes |
| --- | ---: | ---: | ---: | ---: | ---: |
| All 20 borderless 200 × 200 geos, separate documents | 1,726 | 61 | 12,678 | 303,002 | 186,921 |
| Diamond | 261 | 2 | 978 | 32,402 | 14,091 |
| Ellipse | 163 | 4 | 838 | 23,386 | 12,269 |
| Star | 180 | 5 | 962 | 26,346 | 14,074 |
| Arrow with two filled triangles | 21 | 7 | 158 | 3,922 | 2,956 |
| Closed 501-sample freehand path with an opaque fill | 317 | 7 | 2,101 | 52,156 | 30,158 |
| Same path with a pattern | 4,293 | 3,983 | 10,053 | 449,756 | 427,436 |
| Patterned 200 × 200 rectangle | 1,876 | 1,876 | 4,062 | 191,858 | 191,858 |
| Plain note paper | 1 | 1 | 312 | 4,698 | 4,698 |

**Editor export and sync.** The [fixed-ID page](../e2e/compact-fills.spec.ts) draws all 20 borderless geos, downloads through File, syncs with an isolated encrypted relay, recolors the last shape in a new profile and downloads in a third profile. Chromium, Firefox and WebKit each wrote **60 lines and 12,660 samples in 181,665 bytes**. The pre-change Chromium page had 1,735 lines, the same sample count and 302,102 bytes. The edit kept all 55 unrelated marks with their original author UUID, clock and ink. The new file had 65 line records including five retired ones, down from 1,893 including 158 retired. An offline stock 3.29.1-1831 ARM reader and writer preserved all 720 live lines, IDs and custom colors in the 12 new downloads. These are repeated snapshots.

The original Chromium crop and the new editor PNG were byte-identical. Dark-pixel intersection over union against the local Paper Pro model rose from 98.83% to 98.85% at 0.7× zoom. Every cell reached 97.55% or better on each browser. Across 457,380 Chromium pixels, 254,557 matched in all RGB channels, up from 254,552. The model still differs around edges. This comparison does not establish physical-screen equality. In a local alternating run of the same 20-shape projection and serialization, 17 timed iterations per version took a median 46.6 ms before and 55.6 ms after. This is a file-size and object-count improvement with an additional geometry cost.

**Limits and old pages.** Safety is measured before storage. Native x and y round to hundredths and then float32. In three rotated or translated diamond controls below 2,048 native units per axis, all saved nib disks stayed within 0.0072 native units of the ideal boundary. A 7,000-unit triangle retains its long existing passes. Additional connections stop at 8,192 points per chain, 8,192 candidate paths per nib or two million edge visits per nib. Existing row and page limits still apply.

Revision 21 distinguishes eligible filled geometry. Verification accepts the previous separate passes and lettering, including the older scan rows. Reading an unchanged page keeps the old IDs. Moving a shape is an edit. The native coordinates are immutable, so a move writes the current projection and retires old records. A CLI diamond moved by 10 native units kept its offset and went from 166 live marks to three. All 169 records remained in the file. Older lettering may also change when reprojected. No history is discarded.

```sh
bun --no-env-file apps/web/bench/compact-fills.ts
bun --no-env-file test packages/rm-ink/test/compact-fill.test.ts apps/web/src/lib/tldraw/native-paint.test.ts apps/cli/test/shapes.test.ts
bun run --cwd apps/web build
node node_modules/@playwright/test/cli.js test e2e/compact-fills.spec.ts --browser=all --workers=1
```

### Clipped pattern dashes and dots

For a narrow shape or small arrowhead, several thin pen passes can paint one clipped dash. Revision 22 joins adjacent passes only inside that dash. The full pen width must fit within the clipped shape, including near a hole. Short caps that carry the tip of an outlined arrowhead stay separate. Each tile row buffers up to 256 paths. Exhausting the buffer or the two-million-edge check budget leaves the remaining eligible passes separate. Old revision 21 pages can verify their original order, widths, IDs and separated passes without a rewrite.

* In the [geometry tests](../apps/web/src/lib/tldraw/narrow-pattern.test.ts), the 1.15 × 1,000 rectangle went from 500 colored strokes to 125 with all 1,000 samples. The 200 × 200 rectangle still needs 1,875 distinct colored dashes plus its backing. A gap in a single dash can also require two strokes.
* Across 20 SDK geometries and six narrow sizes or transforms, the colored stroke count fell from 3,449 to 929. Five zoom levels gave 600 comparisons against the same SDK paths. Total absolute RGB error in the offline model decreased in 537 comparisons, tied in five and increased in 58. Foreground intersection over union went from 85.53% to 85.36% at 1×, 85.49% to 85.57% at native scale and 89.28% to 89.31% at 6×. At 6×, six pixels changed where the SDK showed only the background. All 100 ordinary-width control renders were unchanged.
* At revision 22 in the [browser scale and reopen test](../e2e/narrow-pattern.spec.ts), the initial Chromium file went from 207 to 85 live strokes and 97,754 to 89,058 bytes with all 5,922 samples. The scaled file went from 142 to 60 live strokes with all 4,314 samples. It retained 145 total line records including retired marks, down from 349. All six SDK screenshots matched the previous captures byte for byte. In the [arrow edit](../e2e/arrow-pattern.spec.ts), the two tips used nine colored lines instead of eleven with the same 22 samples. Chromium, Firefox and WebKit passed both workflows. The offline stock reader and writer preserved all 792 live lines and custom colors across 21 downloads, including repeated saves. A later stock export revealed an edge case in the scaled file, measured below.

**Why keep separate dashes and dots?** In a replay of 975 dashes the existing model matched all 11,700 sampled pixels of the earlier Paper Pro capture. Joining them into 13 lines with zero pressure and zero width between dashes changed 5,592 pixels and nearly doubled the sample count. Constant-width playback made the bridges more visible. Replacing 13-sample dots with two-point strokes increased RGB error for each of five candidate placements on all 91 saved geometry, arrow and drawing crops. Both shortcuts were rejected. Dense patterns, dotted outlines and repeated edits can still make large pages.

```sh
bun --no-env-file test apps/web/src/lib/tldraw/narrow-pattern.test.ts apps/web/src/lib/tldraw/headless-projection.test.ts
bun run --cwd apps/web build
node node_modules/@playwright/test/cli.js test e2e/narrow-pattern.spec.ts e2e/arrow-pattern.spec.ts --browser=all --workers=1
```

### Pattern ends at a borderless edge

Revision 23 checks the **individual tile** on a borderless patterned geometry. A full-width nib can fit one dash while the next intersects the shape only at its rounded end. Weft keeps every existing primary pass. It adds a smaller connected pass inside each missing capsule that admits one, with a pen lift across a gap. Verification can reproduce the older version including its labels. Full rectangular tiles, outlines and revision 22's narrow sweeps retain their prior paths.

The [editor regression](../e2e/narrow-pattern.spec.ts) uses File → Download, a resize, reflection, rotation, sync and a separate browser profile. It also reads all 20 geometry variants from the mounted SDK. In Chromium, Firefox and WebKit the 17 affected cells improved against the SDK at 3×. The three rectangular controls stayed unchanged. These comparisons use the local Paper Pro rasterizer.

**Physical Paper Pro.** Four generated pages paired the browser downloads before and after the fix. The browser PNG and camera matched byte for byte within each pair. The stock uploader assigned new page IDs. All four on-device page hashes matched the original downloads in order. The stock PDF contained 1,554 paths and 17,992 samples. All RGB values and initial widths matched, with at most 0.000111 native units of position error.

| Matched SDK crop | Live native strokes | Foreground overlap with stock PDF | Missing pixels beyond two pixels |
| --- | ---: | ---: | ---: |
| 20 geometries at 3× | 682 → 746 | 83.16% → 84.97% | 1,423 → 168 |
| Nine controls after resize at 6× | 60 → 66 | 75.23% → 85.15% | 697 → 130 |

A foreground pixel has a minimum RGB channel below 171. Overlap is the intersection divided by the union. A missing pixel has no stock foreground in its 5 × 5 neighborhood. The converse count was zero on both fixed pages. Shifting the fixed crops by 24 × 18 pixels dropped overlap to 6.86% and 2.08%. The 5.5 × 72 control at scale 1.5 recovered six separate ends. The edited page now has 4,362 samples and 151 line records, including retired marks, compared with the original 142 live strokes and 349 records before compaction. Pixel differences remain at small corners, caps and antialiased edges. This is a stock export comparison, independent of the local model.

**Physical display.** The unzoomed stock framebuffer of the 20-shape grid differed from Weft’s Paper Pro preview at six of 2,570,040 interior pixels. Two differed by over eight channel levels, with a peak delta of 36. A one-pixel shift changed 12,156 pixels by over eight red levels. Against the original SDK at 3×, the resampled framebuffer had 72.80% foreground overlap, 286 missing pixels beyond two and zero excess. The PDF can be rasterized directly at that zoom. The screen has already sampled the dashes at fit-page scale. These comparisons measure different things and neither measures reflected panel color.

**Size limits.** A dash at most half a native pixel wide retains the primary pass. Adding quarter-pixel tips to the dense octagon in seed 4740 increased absolute color error at four of five browser zooms and used history sooner. On other shapes, when only the extra passes would exceed the page or CLI budget, Weft uses the earlier projection and revision. It validates that whole batch again. An 833 × 840 rectangle kept its 32,761 original lines instead of rejecting 32,866. An already confirmed reattachment or journal entry is never reduced. The [native limit tests](../apps/web/src/lib/tldraw/narrow-pattern.test.ts) and [CLI tests](../apps/cli/test/shapes.test.ts) cover reversibility, old hashes, mixed batches, out-of-range points and invalid photos.

### Browser opacity and native alpha

**A shape at 0% opacity can still be visible on the tablet and in a .rm download.** Weft omits opacity from the style panel and command palette. Existing and imported shapes keep their saved values. The following cases describe how the SDK handles those records. The File menu warns before downloading a page with a partial or zero opacity source. The warning includes hidden layers and excludes detached source records. Hiding a layer and covering content with another object are also unsafe ways to remove sensitive material.

| Operation | Browser and sync behavior | Native effect |
| --- | --- | --- |
| Read an editable shape's opacity | The SDK defines presets of 10%, 25%, 50%, 75% and 100%. Stored values span 0 through 1, including other fractions. Shape opacity has its own edit version. | A style-only edit keeps the existing native IDs and paint. A simultaneous move changes the placement. |
| Set the next drawing tool's opacity, then load tablet ink, device text, a photo or a PDF text highlight | Each native record starts at outer opacity 1. A direct opacity command leaves that property alone. Weft discards the drawing opacity preference when changing pages. | The original pen alpha, image pixels, highlight fill and typed text survive. |
| Select a group and apply opacity | The SDK applies selection styles to the editable children. It creates ordinary groups at opacity 1. | There is no native object-opacity operation for this group. |
| Open a group with its own saved opacity | The SDK multiplies that value into every child's display opacity, including native children. A zero-opacity ancestor hides the entire group in the editor. | The native members remain at their original paint. Weft preserves the group's setting and warns on download. |
| Edit opacity after a native change | Browser edits and native geometry can arrive in either order. A detached source has its own visibility mask and reattachment requires review. | A newer style alone cannot repaint a deleted stroke or reclaim released ink. |

A native ARGB field controls individual paint operations. In the Paper Pro model, black Fineliner at alpha 128 on white sampled `#7f7f7f` on a single pass and `#3f3f3f` on a retraced segment of the same stroke. In the saved stock custom-color controls, a Marker retained its color even at alpha 0, while a Highlighter with alpha 0 on white left the background white. Different tools have different blending rules. Applying object opacity to every stroke would darken overlaps and would tie the native page to whichever geometry edit happened to produce it. The [opacity cases](../e2e/shape-opacity.spec.ts) check the absence of opacity commands, encrypted sync, the File menu, a two-page import and reload. The [merge cases](../packages/sync-engine/test/projection.test.ts) cover independent geometry and opacity writers, actor ties, invalid values and unchanged native bytes.

### Pauses during a gesture

A 160 × 120 pattern contains 900 separate dashes and one paper stroke. Each accepted position needs its own native records. During a drag the browser can show many intermediate positions. The timer now waits for a completed translation, resize, rotation, handle drag or arrow-label drag before it requests new marks. Canceling an existing shape's move can keep the original identifiers. Explicit navigation still finishes a gesture and drains pending edits. Completed pen draws retain their immediate save path.

The [slow gesture tests](../e2e/gesture-ink.spec.ts) stop for 480 ms at three positions, cancel, then repeat and release. Every exported rectangle had 901 live marks and 1,988 points. The totals below include retired native line records. The comparison uses a Chromium baseline at `a20da266` and production Chromium, WebKit and Firefox downloads after the change.

| Stage | Prior records | New records | Prior bytes | New bytes |
| --- | ---: | ---: | ---: | ---: |
| First save | 901 | 901 | 92,646 | 92,646 |
| After Escape | 4,505 | 901 | 190,068 | 92,646 |
| After the completed move | 7,208 | 1,802 | 263,049 | 117,087 |

All three engines produced the same counts. The test waits for a new notebook append after the final pause, checks the original IDs and samples on cancellation, and compares the accepted shape and native lines in a fresh profile. In each of the 12 rectangle downloads, live stroke content and color bytes matched the corresponding baseline stage after excluding newly assigned clocks and identifiers. Separate checks cover a pattern with 586 marks through label and border edits, a group with native ink and a bound arrow, Undo, and a queued autosave after an earlier failure. Across the nine workflows the offline stock 3.29.1-1831 reader and writer round-tripped 51 downloads, preserving 31,473 live lines and 31,458 custom colors. These totals include repeated snapshots. There was no new physical display capture.

The editor starts saving completed work before a new pointer gesture. If a write is already busy or a font is still loading, an earlier change can wait with the current batch until release. The pending indicator stays active. This avoids splitting a group or a bound arrow across intermediate positions. Closing the process before an unfinished gesture is saved can lose the pending changes. Committed moves and Undo still create records. Existing history is never compacted.

```sh
bun --no-env-file test apps/web/src/lib/tldraw/{projection-edges,native-fill}.test.ts
bun run --cwd apps/web build
node node_modules/@playwright/test/cli.js test e2e/gesture-ink.spec.ts --browser=all --workers=1
```

### Adding ink between existing parts

An isolated insertion can add a background below a dotted border, or check a task before later ticks. Weft keeps the old IDs only when every old part still matches in order, layer, encoding, sample values and color. File order must agree with the native scene and no loose mark can split the shape. The [placement tests](../packages/sync-engine/test/paint-order.test.ts) try all 63 nonempty subsets of six insertion positions, including a two-stroke part. Mixed batches keep the previous allocation policy so retrying a paste cannot redirect a move to the wrong mark.

A replacement or a removal keeps only the common prefix of the old and new projections. Two offline writers can otherwise each erase a mark required by the other's edit. One rejected optimization reduced a letter replacement from 23 records to one, but two simultaneous edits then lost a letter and detached the label. The [signed replay](../device/revisions/scene.test.ts) checks both delivery orders and a checkpoint reload for a competing insertion, replacement and deletion. It requires a complete editable winner. It does not combine the authors' text.

The [browser control](../e2e/shape-typography.spec.ts) uses a dotted rectangle and two lines of Mono text. Counts include retired line records. The initial fill adds one record. Undo now retires the fill and replaces the 201 later marks. The cost of a complete add and remove cycle is unchanged.

| Download | Prior records | New records |
| --- | ---: | ---: |
| Original border and label | 201 | 201 |
| Add solid fill | 403 | 202 |
| Undo | 403 | 403 |
| Redo | 605 | 404 |
| Remove the fill in another profile | 605 | 605 |
| Add pattern | 2,207 | 2,006 |
| Change the first letter after sync | 2,230 | 2,029 |

The checklist and rectangle passed in Chromium, Firefox and WebKit. The offline 3.29.1-1831 stock reader and writer retained 21,036 ordered native lines and color tags across the 48 downloads, including repeated stages. On the integrated Chromium build, 16 matched before-and-after downloads preserved all 7,012 live lines and 78,115 samples in order, comparing native paint without ID or timestamp differences. This comparison does not measure the physical display.

```sh
bun --no-env-file test packages/sync-engine/test/paint-order.test.ts device/revisions/scene.test.ts
bun run --cwd apps/web build
node node_modules/@playwright/test/cli.js test e2e/shape-typography.spec.ts -g 'a new fill|list markers include' --browser=all --workers=1
```

### Page limits and recovery

Weft reserves room for both the editable sources and their native marks in case a later erase detaches them. Projection checks the 32,768-record editor capacity, including one slot for native text. The native merge reader has a separate 131,072-record budget and a 32 MiB page limit. The estimate includes retained tombstones, nested text and image records, packed point data and the records minted when moving a group or a patterned shape across its neighbors. After a failed save the check measures the provisional page, including pending writes. It reserves a full repaint, so a near-limit edit can be rejected even when partial reuse would save space. A restored placement can pass if replay on a copy proves it adds no records. Independent device edits and concurrent merges can change the page after this check.

The freehand decoder checks up to 65,536 samples per segment and 262,144 per stroke before or during interpolation. The fill converter bounds its scan and intersection work. It stops at 8,192 broad rows or 65,536 fine rows and groups up to 128 native strokes per fill part. Extremely large, detailed or finely patterned shapes can reach a limit before the page itself is full. A rejected browser batch stays pending. Reduce the size, change the fill or undo the edit before exporting or leaving. The projector never substitutes a bitmap.

### Reproducing the paint checks

```sh
bun test --timeout 180000 apps/web/src/lib/tldraw/{native-paint,native-fill,RmDrawShapeUtil}.test.ts packages/sync-engine/test/{paint-order,projection}.test.ts apps/cli/test/shapes.test.ts
node node_modules/@playwright/test/cli.js test e2e/shape-paint.spec.ts e2e/mcp.spec.ts --workers=1
node node_modules/@playwright/test/cli.js test e2e/editor-bindings.spec.ts -g 'shorten a suffix|rebuild a label between|a centered box label' --workers=1
node node_modules/@playwright/test/cli.js test --config=playwright.delivery.config.ts -g 'a patterned target' --workers=1
```

Build the web app before running the browser tests. The delivery test requires a built `rmsyncd` binary and D-Bus tools. Point `WEFT_RMSYNCD` at a local binary if using a debug build. The harness pairs the actual companion with a disposable relay, empty local directory, private bus and substitute stock service. It checks the companion's installed page and index against the browser download, including after editing a flipped, rotated bound target from another profile. This tests the sync path through the companion and restart. A D-Bus signal cannot tell us what the stock app drew.

### Editor, file and stock export results

The mounted tests used Chromium at 1.25× zoom and device scale factor 1. Each download came from the File menu in a disposable encrypted notebook. A fresh browser profile reopened the relayed source. The color test used the actual style picker twice and a third profile checked the result. The comparisons use the original pixels at the measured camera. An intersection over union of 100% would mean the thresholded foreground matches, including position. It would not establish that all RGB values match.

| Test | Result with the local Paper Pro model | Coverage boundary |
| --- | --- | --- |
| 13 colors × six fills on black | Maximum channel difference of 1 in flat interiors, 0 at the sampled edges and 1.31 in the mean of a pattern channel | The grid uses 40 × 40 shapes. Tile edges can differ. |
| 20 borderless geometry silhouettes | Lowest intersection over union of 98.39% initially and 98.58% after editing | The second profile changed both dimensions, scale, rotation and both reflection flags. |
| Nine arrowheads, a rectangle, a flipped arrow shape and a cubic line | Lowest intersection over union of 95.2% in 12 cells, both before and after editing. No foreground pixel missed by more than two pixels per axis in either direction. | The 61 samples per elbow measurement had at most 0.040 editor units of centerline error. |
| Four sizes × four draw styles and the highlighter | Lowest intersection over union of 78.52% across the 20 pairs of taps and sweeps. Each tap covered at least 16 native model pixels. | Pen pressure, glyph rasterization and zoom still need their own comparisons. |

A separate run of the offline 3.29.1-1831 stock file reader and writer resaved 27 generated downloads with 7,063 live lines, counting repeats. Another two downloads of the corrected brush page contained 166 live lines in total. Each file had one additional load, no additional merge and the same ordered live IDs, tools, samples and custom-color data. The large grids needed a higher instruction limit in the offline emulator. This check exercises the file codec without drawing the pages.

**Physical Paper Pro.** Xochitl imported ten synthetic pages in one disposable notebook, followed by a one-page brush test after the change below. These went through the tablet's local stock web interface. The importer allocated its own document and page IDs. Each of the eleven installed page files matched the SHA-256 digest of its original browser download. This was a stock import, separate from the encrypted companion test above. No production library was paired with the test relay.

The first stock PDF had 3,721 native paths and 24,675 samples. All RGB operands and point counts agreed with the source, in order. Applying the stock export transform gave a maximum absolute coordinate error below 0.00012 native units. The central flat-color samples and edge samples agreed across the palette. Across the patterned cells the largest difference in a channel mean was 0.66 out of 255. Texture varied. Of 11,700 sampled pixels, 8,019 differed, with mean absolute channel error 9.024 and maximum channel error 116. Foreground overlap with the browser was 97.67% and 97.99% for the two silhouette grids and 86.28% and 86.19% for the two path grids, rounded to two decimals.

The stock PDF used one width per path, taken from its first sample. Starting a highlighter at its tapered tip reduced all eight highlights to 0.25 native units in the first PDF. Starting at full width restored the intended width on all eight strokes in the second PDF. The native file retains the taper. The highlighter row's foreground overlap with its own browser crop was 2.40% in the original run and 90.56% in the revised run. The second crop had no missing pixels beyond the two-pixel tolerance and 1,035 extra pixels, chiefly around the squared PDF ends. The runs used freshly drawn SDK taps, whose seeded radii vary. The two SDK crops differ at 2,299 pixels. Using the **same original browser crop** with both PDFs gives 2.40% and 89.21% overlap. In that comparison the revision has 198 missing and 1,067 extra pixels beyond tolerance. Its mean absolute RGB channel error across the highlighter row falls from 20.954 to 2.742. The rightmost cap crosses the crop boundary in both runs. A separate check of the same eight inputs and 360 synthetic cases found identical local screen-model pixels with either cap traversal.

A stock PDF is a separate rendering path. In particular, a pressure-sensitive line can lose its variable width in the PDF. Poppler reported an unknown `GSa` graphics state in the stock preamble and still rendered the ink streams. The original bytes were kept. The screen comparison below tests the notebook view separately. No RM2 was available.

### Reproduce the physical PDF comparison

Run `bun --no-env-file apps/web/bench/tablet-paint.ts` from the repository root after installing workspace dependencies. This read-only comparison was run with qpdf 12.3.2, Poppler 26.04.0 (`pdftoppm`) and ImageMagick 7.1.2-13 (`magick`). The [manifest](../fixtures/tldraw-paint/manifest.json) records the original input archives, PDF exports, browser screenshots, cameras and SHA-256 digests. The second list of device page hashes is from running `sha256sum` on only the installed test pages. The script compares it as a multiset, since import reassigned IDs. This check can reproduce the comparison with that recorded observation. It does not contact the device or independently attest to the origin of the exports.

The source pages came from [shape-paint](../e2e/shape-paint.spec.ts) and [shape-projection](../e2e/shape-projection.spec.ts) in fresh, isolated browser profiles on disposable local relays. The tests used the regular new-notebook action. Blank pages, editor authors and the synthetic archive wrappers use random UUIDs. No personal account or notebook was used. See [blank notebook creation](../device/revisions/client.ts) and [browser state](../device/revisions/browser.ts). The zip wrappers supplied fresh document and page IDs, portrait Blank templates and the unmodified downloaded v6 bytes. The first six original pages and the revised page have browser crops. Pages 7–10 of the original have vector checks only. Several pages are variants of the same scene.

The [checker](../apps/web/bench/tablet-paint.ts) compares each live line with its stock PDFium path, including its paint order, color, alpha, width, coordinates and page resources. All 16 highlighters select Darken with stroke alpha 225/255. The other paths select Normal at alpha 1. For pixels it uses the saved camera and the page-center origin with no fitted registration. Foreground here means red below 171. That threshold misses some colored strokes, so the checker also reports full RGB errors. A miss or extra beyond tolerance means there is no counterpart within two pixels on each axis. A shifted comparison is a negative control. The flat color and patterned samples use the central 30 × 30 pixels per swatch and one outline pixel on each non-pattern swatch. The highlighter row spans y=448 through 607.

The checker grades historical files. Use the two Playwright specs to exercise the current editor and projector. The snapshots are deliberately independent of new builds. Keep the original failed brush export alongside the revised export.

### Stock exports before and after compaction

Run `bun --no-env-file apps/web/bench/tablet-compact.ts` with qpdf, Poppler and ImageMagick installed. This [read-only comparison](../apps/web/bench/tablet-compact.ts) uses the [original inputs and captures](../fixtures/tldraw-compact/manifest.json) from two disposable Paper Pro notebooks and a [third notebook for fallback text](../fixtures/tldraw-compact/words.json). It checks hashes before grading. The ordered SHA-256 readbacks matched all 37 imported native pages across the three books. The five-pair comparison below uses the first two notebooks. These are stock USB imports of browser downloads assembled into test books. The browser sync and reload checks below run separately.

Only pairs with identical SDK PNGs and cameras count toward the total. Overlap is intersection over union of pixels with at least one channel below 171. The screen and PDF measurements use different resolution and sampling.

| Same browser view | Live native lines | Native page bytes | SDK vs. stock PDF overlap |
| --- | ---: | ---: | ---: |
| Four fonts and four sizes | 574 → 156 | 173,626 → 112,156 | 84.65% → 88.48% |
| Lists | 367 → 142 | 131,366 → 84,884 | 75.97% → 75.40% |
| Twenty solid fills | 1,735 → 60 | 302,102 → 181,665 | 98.90% → 98.92% |
| Narrow patterns | 207 → 85 | 97,754 → 89,058 | 83.57% → 85.67% |
| Resized patterns, including the restored ends | 142 → 66 | 76,265 → 68,142 | 72.24% → 85.15% |
| **Five pairs** | **3,025 → 509** | **781,113 → 535,905** | |

Live lines fell by 83.2% and native page bytes by 31.4%. The list lost 0.57 percentage points of overlap, though the count of SDK pixels missing within two pixels fell from 18 to zero. A page can retain earlier records after edits. Counting every line record on the resized page gives 349 → 151. Counting the canceled and committed drag controls gives 4,505 → 901 and 7,208 → 1,802. Each final drag state has 901 live lines.

| Original stock evidence | What the checker can establish |
| --- | --- |
| `compact.pdf` pages 1–7 | Letters, lists, an edited list and the solid fills. The letter highlights use opaque Darken. The older marker atlas uses Darken at alpha 225. |
| Pages 8–11 and 16–17 | Other geometries, rotation and an insertion. These controls have unmatched SDK pixels or no matching paired capture. Only path and record checks apply. |
| Pages 12–15 | Narrow and resized dashes. Page 14 has the same native SHA-256 as `edges.pdf` page 4’s input. Count the baseline once. |
| Pages 18–22 | Canceled and completed moves. The unfocused Escape failure exported the same paths as a committed move. |
| Pages 23–24 | Two native text columns, one with a mixed heading. Both exported seven equal rows and identical upper-page pixels. This says nothing about retaining mixed marks on a subsequent stock save. |
| `edges.pdf` pages 1–4 | The 20-shape grid and the resized controls with and without the added ends. See the borderless edge comparison above. |

The 26 ink pages in the first two notebooks contain 11,410 live paths and 134,454 points. Every RGB tag, tool, first width, path order and sample matched stock PDF output within 0.0002 native units of position. The PDF uses the initial width even for the 312 variable-width paths. Its appearance alone cannot establish screen fidelity. At fit-page scale the [letter screen](../fixtures/tldraw-compact/compact.screen.png) differs from Weft’s preview in 88 of 2,570,040 interior pixels, at most two levels per channel. The [grid screen](../fixtures/tldraw-compact/edges.screen.png) differs in six. The SDK-to-screen foreground overlaps at the recorded cameras are 80.61% and 72.80% using the original red-channel threshold. These are stock framebuffers, with no measurement of reflected panel color.

After the letter capture a physical pen edit added one 17-sample black Fineliner to the 156 lines. The [round-trip test](../e2e/shape-ink-return.spec.ts) also accepts that SHA-pinned file via `WEFT_TEST_COLOR_READBACK`. Its writer identity stays private. Chromium, Firefox and WebKit imported the exact bytes, reopened through a separate sync profile, moved only the pen, and reopened again with the original colored marks intact. With no private input the test uses a synthetic control. The historical comparison never rewrites its oracles or connects to a tablet.

### Physical Paper Pro notebook screens

The [seven screen captures](../fixtures/tldraw-paint/screen/) show the stock notebook app with the original synthetic pages open. The tablet was in landscape at 270° and default zoom. These are device framebuffer pixels. Reflected color, ghosting, refresh behavior, lighting and an RM2 display still need separate evidence.

Run `bun --no-env-file apps/web/bench/tablet-screen.ts` with ImageMagick available. The [checker](../apps/web/bench/tablet-screen.ts) verifies each capture's [SHA-256](../fixtures/tldraw-paint/screen/sha256.json), then uses the existing archive, native page and SDK image hashes. It never contacts a tablet. The fixed camera places page origin at (1080, 12) in a 2154 × 1632 capture with one screen pixel per native unit. The first palette grid confirmed that registration. Every scene uses it without a fitting pass.

The browser comparison samples the nearest screen pixel at each saved SDK pixel center. Foreground uses the same red-below-171 threshold as the PDF check. Overlap is intersection over union. RGB error averages the absolute channel differences across each full crop, including white margins. All seven matching pairs had **zero missing and zero extra foreground pixels** beyond two pixels in either axis. The displaced control samples 24 browser pixels right and 18 down.

| Browser crop | Overlap | Weakest cell | RGB error | Displaced misses |
| --- | ---: | ---: | ---: | ---: |
| Palette and fills | 98.20% | RGB checks below | 2.673 | 55,847 |
| 20 silhouettes | 98.61% | 97.62% | 0.957 | 45,269 |
| 12 path cells | 94.01% | 90.88% | 0.627 | 19,370 |
| 20 original tap and sweep pairs | 96.81% | 60.79% | 0.282 | 23,538 |
| Silhouettes after resizing and flipping | 98.53% | 97.41% | 0.937 | 48,213 |
| Paths after editing | 94.02% | 90.88% | 0.626 | 19,288 |
| 20 revised tap and sweep pairs | 96.67% | 60.79% | 0.288 | 23,814 |

- At the same page coordinates, all 65 unpatterned cell centers and all 65 left-edge midpoints had identical browser and tablet RGB bytes. This includes the underlying black paper visible through `none`. Across the central 30 × 30 pixels in each non-pattern cell the largest channel difference was 1 out of 255. The same patches in the patterned cells had 9,175 differing pixels out of 11,700. Mean absolute channel error was 9.618, peak error 150, and maximum difference between swatch channel means 1.113 rounded up. The red threshold alone misses some warm colors.
- Each 25-pixel-wide tap strip had at least 18 sampled foreground pixels. In the middle of a sweep the maximum vertical foreground count differed by at most two browser pixels. For small solid strokes, the browser covered rows 177–180 and the screen sample covered rows 176–179. This one-row displacement explains the low overlap despite the same four-row thickness.
- The highlighter row matched its own browser crop at 99.06% before the first-sample change and 98.90% afterwards. The corresponding stock PDF values were 2.40% and 90.56%. With the **original browser crop held fixed**, revised screen overlap was 95.22%, with 445 missing pixels around the large tap and no extras beyond tolerance. The runs used freshly drawn taps with different radii. The first PDF failure did not reproduce in the original notebook view.

The second comparison renders the archived native lines with Weft's Paper Pro model, independently of the browser crops. It checks the same native rectangle on every screen, x from 192 to 1961 and y from 36 to 1487, excluding the toolbar, page counter and scrollbar. Of 17,990,280 pixels, 644 differed in RGB. The largest channel error was 8 and two pixels changed foreground classification. Displacing the model by one pixel produced at least 3,851 red-channel errors larger than 8 per screen. These are replay results for historical downloads. Use the browser tests to check the current writer.

### Native grid and cross-tool color checks

A Fineliner feather crossing a previously painted area can truncate a channel by one level, even when both passes use the same opaque color. For horizontal and vertical rectangles, checks, X boxes and notes with a four-unit nib, the converter keeps the exact outer tangencies and spaces the inner passes on native grid lines. It draws the last tangent before its interior neighbor when the tangent is fractional. This keeps one editable stroke, preserves the color field and avoids a thin stripe near the far edge. The outline, pattern geometry, oblique and hand-drawn paths, narrow nibs and glyph contours keep their original placement. A sweep that would exceed the row limit retains the general spacing. The browser reads existing projections as stored. CLI ownership checks can reproduce the previous fill and still require matching parts, item identities, native samples and color bytes.

The modeled page test covers 13 colors × 4 opaque fill styles × 4 quarter turns × 5 zooms on a gray backing. At scale 1, every pixel in the interior patches has the exact SDK RGB. The maximum absolute channel difference at 0.41, 0.637, 0.796 and 1.25 is one. A separate check covers the band up to 3.25 units from the outside on 36 blue rectangles, including short and fractional end passes. Neither test measures the reflected display.

| Fresh browser capture vs downloaded page in the native model | Chromium | Firefox | WebKit |
| --- | ---: | ---: | ---: |
| Peak absolute RGB channel error inside flat palette patches | 1 | 1 | 1 |
| Peak at 65 left outline midpoints | 0 | 0 | 0 |
| Notes, peak inside the sampled center | 1 | 1 | 1 |
| Lines, arrow shafts and freehand, peak inside sampled centers | 0 | 0 | 0 |
| Fewest exact matching pixels per standalone H / geometry label H, across all colors | 132 / 35 | 134 / 36 | 120 / 22 |
| Highlights over white, peak | 1 | 1 | 21 |
| Highlights over dark ink, peak | 79 | 79 | 80 |

The cross-tool scene uses 13 columns, white marks over a dark control, real pen-tool input streams, two text roles and two highlighter backgrounds. It checks a fresh profile after syncing each scene. Chromium and Firefox selected the SDK's sRGB highlights. WebKit rendered its Display P3 strokes. The native custom-color field carries sRGB. Even on an sRGB screen, a stock highlighter cannot brighten black like the SDK's separate upper layer. The test checks the native blend independently for both backgrounds. See [browser coverage](../e2e/shape-paint.spec.ts), [native samples](../apps/web/src/lib/tldraw/native-paint.test.ts) and [older CLI pages](../apps/cli/test/shapes.test.ts).

## Native photo placements

An ordinary image keeps its asset reference, triangle indices, UV order and flips. Weft reconstructs all four corners after float32 storage and bounds positional error at 0.01 native units for a new rectangle. An extreme aspect ratio or distant placement can exceed this precision even when the source coordinates worked. Reject that operation before it enters the retry queue. Preserve earlier pending edits. The user can move or resize the image and retry.

An unfamiliar image registry rectangle can hide part of the original file even with full UV coordinates. A locked placeholder identifies an unsupported placement. Weft withholds its pixels from the editor asset, clipboard, preview and rendered export. The original file remains in the notebook. Native downloads preserve the placement and registry, so a native archive is not a redacted copy. Existing nonrectangular meshes remain display-only.

[Browser regressions](../e2e/shape-opacity.spec.ts) import a synthetic archive with a registry crop, inspect the clipboard selection and reopen in a fresh profile. They compare the original vertices and registry bytes in both native downloads. These tests and the [remote photo check](../e2e/photo-refresh.spec.ts) passed in Chromium, Firefox and WebKit. They do not establish on-device photo color accuracy.

With `WEFT_TEST_PAGE_READER` set to the absolute path of a stock reader and writer, these cases also check the rewritten image and text. Across 51 generated preview and opacity downloads in three engines, the offline 3.29.1-1831 reader kept 3,948 live lines and their custom tags. All 18 photo and text observations kept their UVs, indices, registry flags and text spans. In six downloads the largest corner shift was 0.00000763 native units. The counts include repeated opens. This test checks page records only. It cannot verify photo pixels on the physical display.

## Moving stock pen marks

The tablet's native v2 Fineliner can declare minimum version 2. On a translation, Weft adds the page displacement directly to the native samples and rounds once to the format's float32 coordinates. The editor's compressed relative path previously moved points by slightly different amounts, up to 0.0585 native units on the disposable pen stroke. A move replaces the live placement and retains its original move ID. Speed, direction, pressure, thickness, color, tag bytes, layer and ordering stay intact. The same rule applies to an unchanged stroke moved by its parent group, including a child translated along a rotated parent's axis. A new path, rotation or resize still needs new geometry. Unknown line headers now survive a baked move, but the meaning of unknown fields is unverified.

[The import and move tests](../e2e/shape-ink-return.spec.ts) use the library's Import files action, the editor, File → Download .rm, an isolated encrypted relay and new browser profiles. The public page is a generated pair of v2 strokes with and without custom color. Pointer dragging, undo and redo use this pair. Each move is compared to the previous native coordinates, since adding and subtracting a displacement in float32 need not restore the original last bit. The tests resolve author slots to stable IDs before checking identity.

The private run used the actual disposable page after a stock pen edit. The file opened byte-identically before and after browser sync in Chromium, Firefox and WebKit. Moving the new black stroke through the mounted editor's SDK preserved all 17 samples with the expected displacement and kept all 1,119 colored neighbors unchanged. A fresh browser profile reproduced the result. The readback includes a tablet writer identifier and stays private. Supplying the matching file via `WEFT_TEST_COLOR_READBACK` checks its SHA-256 and disables result attachments and external readers for that run. The tablet exchange used stock USB import and readback. The encrypted browser replay used an isolated relay. This does not test live companion sync.

### Stock screen after changing rectangle spacing

[Three additional pages](../fixtures/tldraw-paint/changed/manifest.json) preserve the first native-grid experiment, before reordering the last fractional pass. The corresponding SDK palette PNG is identical to the original. The stock USB service assigned fresh IDs on import. Each installed page matched its browser download by SHA-256. The same Paper Pro, camera, screen region, threshold and shifted control as the seven original screenshots apply. Run `bun --no-env-file apps/web/bench/tablet-screen.ts` from the root with ImageMagick available.

* The palette scored 98.20% foreground IoU with no unmatched pixels beyond two pixels per axis. The shifted browser crop missed 55,847 pixels. All 58,500 pixels in the 65 non-pattern interior patches, plus the 65 sampled outline midpoints, matched the original browser RGB exactly. Among 11,700 pattern pixels, 8,036 differed. The mean absolute channel error was 9.61, the peak was 150 and the largest difference in a patch's mean channel was 1.113.
* All 52 note, line, arrow shaft and freehand centers matched. For each of 13 colors, at least 183 text and 53 geometry-label pixels matched the exact stroke color in both H windows. This measures shared pixels only. The largest sampled highlighter channel differences were one over white and **78 over dark ink**. The broader modeled Chromium patch test above measures 79.
* The native model missed 500 pixels by at most one channel level on each palette screen. On the cross-tool screen 105 pixels differed, one by more than 8, with a peak of 88. No foreground classification changed on these three screens. These are framebuffer comparisons, independent of the display's reflected color.
* Editing red to light violet after a browser reload changed 4,749 stock screen pixels, all inside the intended cell. Its center and edge matched the reference light violet. A stock pen gesture added 4,323 changed pixels. Every pixel of the 1,770 × 1,452 content region matched after closing and reopening the notebook. The private native readback added one 17-sample black Fineliner to the 1,119 existing marks. Only the readback digest and synthetic screen captures are published.

## The editable device text column

The device text tool edits the page’s root text. It writes native paragraph styles, character IDs and inline bold and italic codes. Stock can continue editing that text without a Weft overlay. The root column uses the notebook’s position, width and native font sizes. It cannot act as an arbitrary rotated canvas label. The column accepts one block per logical row, including empty rows between items. A first list marker with no native opener needs text before it can be saved.

| Feature | Native representation and editing boundary |
| --- | --- |
| Headings | Size codes 1, 3 and 2 select 64, 46 and 36 units. The legacy heading and medium-bold styles have the same visual roles as sizes 1 and 2. A known explicit size suppresses markers. |
| Lists | Styles 4–5 are bullets, 6–9 are unchecked or checked boxes, and 10–11 are numbers. A separate list property can override those codes. Depth 0 starts at 52 units. Each further step adds 48. |
| Packed list property | The low four bits store depths 0 through 15. The next four bits select bullet (0), task (1) or number (2). Bit 8 marks a checked task. For example, a stock save can write 273 for a checked child at depth 1. Reading that as a literal indent would move it outside the page. A seventeenth level is blocked. |
| Counters | Numbers continue through uninterrupted numbered rows. Moving up resets descendant counters. Decimal, lowercase letter and lowercase Roman markers cycle every three levels. A nonnumbered row ends the sequence. Extreme counter values and unrecognized flags have limited coverage. |
| Editing | Use the toolbar or Ctrl/Cmd + Shift + 7, 8 or 9 for numbers, bullets or tasks. Tab and Shift + Tab change list depth. Ctrl/Cmd + Enter checks selected tasks. A click on a saved box changes that item alone. The nearest list item owns the row. |
| Reload and Undo | No-op formatting retains the source fields. A changed format clears stale properties on the live opener and deleted opener records. Undo restores hidden size and list fields only when the recorded native text revision still matches. An inverse insertion may need new native IDs. Formatting alone must keep the original live character IDs. |

[Column tests](../apps/web/src/lib/tldraw/device-text-formatting.test.ts) exercise 260 combinations of base style, size and explicit depth, 132 style transitions, 768 packed marker combinations and 128 pending mark combinations. They also cover mixed parents, deleted openers, Unicode and blank rows. [Browser tests](../e2e/device-lists.spec.ts) use the library, native imports, the editor, an isolated relay and File → Download .rm. They include keyboard, pointer and toolbar edits, selection across list types, a synthetic HTML paste, undo of a first formatted save and fresh browser profiles. Run them after building the web app.

```sh
bun test apps/web/src/lib/tldraw/device-text-formatting.test.ts
node node_modules/@playwright/test/cli.js test e2e/device-lists.spec.ts --browser=all --workers=1
```

On the local test run all 12 workflows passed in each of Chromium, Firefox and WebKit. A separate run passed the 105 downloads through a saved stock reader and writer offline. It preserved 720 rows and 4,371 live characters, including paragraph openers, marker kind and depth, inline formatting and column placement. To repeat the optional round trip, set `WEFT_TEST_PAGE_READER` to the absolute path of a compatible local reader that reads one generated page from stdin and writes the resaved page to stdout. The default tests require no private binaries. These numbers measure document structure. They do not establish the appearance of the fallback typeface or accuracy on the RM2 panel.

### Stock Paper Pro typography controls

One synthetic notebook contained four native typed columns and eight browser label sheets. The stock USB import assigned new IDs. All twelve page SHA-256 values from the installed document matched the original archive **in page order**. The [manifest](../fixtures/tldraw-typed/manifest.json) records both hash sequences, the original archive and PDF hashes, twelve screen hashes, and eight browser image hashes and cameras. Each stored camera reserializes to the recorded bytes. The source archive, PDF and image files are byte copies. This comparison uses saved physical observations and never contacts a device.

Run `bun --no-env-file apps/web/bench/tablet-typed.ts` with qpdf 12.3.2, Poppler 26.04.0 and ImageMagick 7.1.2-13 available. The [checker](../apps/web/bench/tablet-typed.ts) reports a JSON record per sheet, including every cell. It fails if the current typed layout disagrees on a marker, checkbox, strike, em size or text origin. Its pixel assertions concern the saved conversion. A successful replay alone says nothing about later writer changes.

The fixed 2154 × 1632 landscape capture puts the notebook origin at (1080, 12), one native unit per pixel. The 445 × 594 point stock PDF places its left edge at −702 native units at 227 dpi. The checker maps each SDK pixel center to the nearest screen pixel and rasterizes the PDF at the recorded camera scale, rounding only the PDF crop origin. No shifts, fitted registration or replacement references are used. Poppler reports the stock preamble's unknown `GSa` graphics state but renders all twelve pages.

#### Native typed columns

These four native sheets have no original SDK label PNG. The first comparison uses the stock PDF and framebuffer at **native resolution** in a 1040 × 1290 region beginning at (180, 180) from the PDF page's upper left. The second compares the stock PDF positions with the app's actual `linearizeRootText → paragraphsToRichText → buildSvgLines` output in Bun. The latter checks layout and never measures browser font rendering. The stock measurements are specific to this PDF, its ASCII controls and a 936-unit column at (−468, 234).

| Sheet | Logical paragraphs | Stock lines | PDF vs screen IoU | Shifted misses | Before the list fix, mismatched paragraphs |
|---|---:|---:|---:|---:|---|
| Depth | 15 | 15 | 82.54% | 27,950 | None |
| All style codes | 15 | 15 | 77.92% | 20,679 | 14 |
| Counter resets | 16 | 16 | 78.15% | 18,363 | 8, 10, 12, 15 |
| Property precedence | 14 | 15 | 89.08% | 31,688 | 2–7 |

All 60 paragraphs now match on the checked styles and origins. No foreground pixel on either stock output lacked a counterpart within two pixels per axis. The six checkbox interiors independently separated unchecked boxes (0–1 dark pixels in an 18 × 18 interior) from checked boxes (277–283). Their printed strike rules agreed.

- Explicit indent, including zero, takes precedence over the tested style codes without a size override. Depths 0 through 4 yield •, ◦, –, • and •. Text starts at 52, 100, 148, 196 and 244 units relative to the column. In the precedence test the initial SVG kept two numbers and four checkbox styles instead. Nonzero size codes 1, 2 and 3 suppress markers on the sampled rows and use 64, 36 and 46 units respectively.
- A nonnumbered paragraph resets both counters. A parent number resets its nested sequence. The stock control reads `1. 2. a. b. 3. ☐ a. 1. [plain] 1. • 1. a. ◦ a. [plain]`. The initial SVG showed `4.`, `5.`, `6.` and `b.` at positions 8, 10, 12 and 15. The original open-font number marker could begin seven units too far left.
- The initial unprofiled SVG wraps `size 1` onto a second line at depth row 12. Stock fits the entire row on one line, leaving the next three SVG baselines about 76.016 units too low. On precedence row 8 both wrap, but stock wraps only the final `1`. The 32→64 baseline step is 163.140625 units in the PDF and 163.15625 in the initial SVG. Checkbox tops in these samples sit 24.927083 units above the baseline.
- Excluding those two wraps, subtracting each line's origin isolates horizontal pen drift. On 1,111 body glyph positions, including spaces, the initial open-font mean absolute difference was 4.25 units and the maximum was 18.67. The 117 positions at size 46 averaged 40.25 and peaked at 85.76. A single constant offset cannot correct these differences. Stock-compatible advances, pair metrics and line breaking require separate coverage. This run used the default open-font tables with no native font profile.

#### Ordinary tldraw labels

These eight stock pages contain native ink. Rich records and task semantics require the Weft overlay for browser editing. The native typed tool is a different representation. The saved browser camera uses 0.796460177 SDK pixels per native unit. The foreground mask follows the existing label tests, green below 170. IoU is intersection over union. Misses and extras require no matching foreground within two pixels per axis. A cell must have more than 25 foreground pixels on each side, less than 5% missing or extra, and more misses when displaced 16 pixels right and 12 down.

| Sheet | Cells | SDK vs screen IoU | Screen miss/extra | SDK vs PDF IoU | PDF miss/extra | SDK vs model at SDK scale | Model at SDK scale vs sampled screen |
|---|---:|---:|---:|---:|---:|---:|---:|
| Faces, headings and marks | 16 | 78.91% | 7/0 | 80.87% | 10/0 | 81.66% | 85.35% |
| Lists and tasks | 44 | 81.92% | 30/0 | 75.98% | 18/0 | 82.76% | 84.73% |
| Direction | 1 | 58.61% | 3/0 | 63.37% | 6/0 | 61.33% | 78.04% |
| Rotated nested group | 4 | 81.33% | 11/0 | 77.21% | 6/0 | 82.16% | 86.82% |
| Blank arrow labels | 4 | 93.06% | 0/17 | 83.87% | 0/15 | 97.07% | 94.01% |
| Cleared arrow labels | 4 | 93.71% | 0/0 | 84.27% | 0/0 | 97.72% | 94.00% |
| Geometry label clipping | 4 | 81.37% | 11/0 | 75.46% | 13/0 | 81.98% | 87.49% |
| Line controls and fallback | 1 | 79.50% | 0/0 | 70.61% | 0/0 | 77.38% | 83.98% |

All 78 cells had under 5% missing and under 5% extra foreground beyond a two-pixel tolerance for each independent stock output. The SDK had 74,303 foreground pixels, the sampled screen 68,573 and the rendered PDF 68,767. Screen totals were 62 missing, 17 extra and 61,414 missing after displacement. PDF totals were 53 missing, 15 extra and 62,243 missing after displacement. The highest screen miss rate was 4/124 on the final mono ordered-list marker. A few misses in the first list column touch the left crop edge. The screen's maximum cell extra rate was 0.25%, the PDF's was 0.29%. The mask is less sensitive to light colors, and RGB mean absolute errors include white margins. The weakest whole-sheet overlap is the direction sample. Its 61.33% SDK vs same-grid model overlap also shows a substantial difference without resampling.

**The archived arrows have a smaller gap despite passing the aggregate tolerance.** Counting empty columns through each rotated shaft gives `[118, 10, 10, 0]` in the SDK and `[112, 4, 4, 0]` in both stock outputs, for six spaces, two empty paragraphs, one hard break and one empty paragraph. The archived centerline gaps are 118.155, 10.585 and 10.585 SDK pixels. Round ends consume 6.173 pixels in total at this zoom, predicting both physical measurements within one pixel. All four cleared controls are continuous in all outputs. The [current mask](../apps/web/src/lib/tldraw/label-mask.ts) compensates for the cap radius at newly cut endpoints. The [regressions](../apps/web/src/lib/tldraw/label-mask.test.ts) exercise oblique crossings, rounded corners, dashes and short remnants. The figures here remain measurements of the original physical controls.

The independent native-resolution model used 1,265 archived ink lines and the same unobscured rectangle as the paint replay. Of 20,560,320 pixels, 722 differed in any RGB channel. Only two exceeded a channel error of eight, at (718, 771) on the faces sheet and (742, 282) on the grouped sheet, peaking at 91 and 43. Two pixels changed the red-below-171 classification used for the native-model comparison. A one-native-pixel horizontal shift caused 49,077 red-channel errors above eight. These results concern a captured Paper Pro framebuffer. They do not measure e-ink reflectance, physical color, a monochrome RM2, browser edit behavior after reload or the effect of a future conversion change.

### Stock typed lists and checkbox editing

The [saved column comparison](../apps/web/bench/tablet-column.ts) checks a synthetic 26-page notebook against the [recorded page hashes](../fixtures/tldraw-column/manifest.json). Every page matched the device readback after import. Four pages came from browser downloads. The stock exporter supplied a PDF, and eight pages have matching stock framebuffer captures. This evidence covers stock import and rendering. It cannot establish companion delivery, a fresh tablet session, physical display response or RM2 output.

Pages 1–8 and 25 contain 104 tested paragraphs. The [PDF checker](../apps/web/bench/tablet-column-pdf.ts) reads each page’s text commands and font mappings, including marker positions, vector checkbox outlines and strike endpoints. In these controls, list depth d occupies the low four bits of property 3. Task values start at 0x10 and numbered values at 0x20. Adding 0x100 to a task sets its check and strike. At depth d the first body glyph starts at x = 52 + 48d relative to the column. Bullet x = 24 + 48d. Checkbox x = 10⅔ + 48d. The tested numbered levels use decimal, lowercase letters and lowercase Roman numerals, then repeat this sequence. The stock origin for “10.” is −4 and for “11.” it is 2. The counter’s width determines its starting position. Page 25 has PDF evidence only.

The framebuffer origin in this landscape session was (1074, 0) at 1×. The toolbar moved by (−6, −12) compared with earlier captures. The fixed PDF crop at 227 dpi spans x = [180, 1220) and y = [180, 1550), including the nineteenth row above the page counter. Foreground uses green below 170. Across eight pages the unshifted foreground intersection over union was 78.40%–82.62%. Every foreground pixel on either side had a counterpart within two pixels on each axis. Shifting by (16, 12) missed 112,774 of 176,891 PDF foreground pixels. Reusing the earlier camera reduced overlap to 6.86%–9.28%. All 22 checkbox interiors and 10 strike rules passed independent pixel checks. Outdenting a checked sibling changed 3,003 screen pixels. Translating only that row 48 pixels left exactly accounted for every difference in the comparison area.

Run `bun --no-env-file apps/web/bench/tablet-column.ts` with qpdf, Poppler and ImageMagick available. Add `--strict` to require the current SVG positions, wraps and glyph advances as well. Server-rendered SVG can check coordinates and text attributes without proving the browser’s rasterized font. One serif ligature in “flat” on page 8 has no Unicode mapping in the PDF. The checker bounds that exception to the single missing CID and verifies the surrounding text, and excludes only the unobservable position between the two letters. It checks the positions that follow the ligature.

All 104 paragraph style checks passed, including the first body position, mark sequence and checkbox geometry relative to the baseline. Before correcting fallback advances, the stricter comparison failed. In Bun, the default SVG layout placed 45 of 48 numbered markers 2–12 units too far left. The ten strikes extended 2.03–21.08 units too far right. On page 8 the first paragraph broke differently, shifting the following 12 baselines down by 76 units. Of 1,564 comparable pen positions, 974 were at least one unit to the right and 75 at least one unit to the left. Run both checks when comparing font profiles. No archived camera or reference output changes with the selected profile.

### Native column layout without a font profile

The [calibration check](../apps/web/bench/column-calibration.ts) reads text positioning commands in two independent stock PDFs. The second [24-page notebook](../fixtures/tldraw-pairs/manifest.json) used a disposable physical Paper Pro import. The input and device page hashes agree on every page. This notebook supplies PDF evidence only. The earlier typed and list notebooks supply the twelve screen captures. No page images are used to place individual characters.

The four em sizes are 32, 36, 46 and 64 native units. For each size the fallback has 95 printable ASCII advances in each of four mark combinations. It also has observed adjustments for adjacent characters and 37 marker extents. Pages 9–24 and 26 of the list notebook and pages 1–23 of the pair notebook supply the calibration rows. The reading sample on page 24 of the pair notebook is held out. At the two regular serif sizes 1,533 shared pairs agree after conversion to design units. **834 nonzero size-64 adjustments are inferred from size 46.** They have no direct size-64 measurement in these captures.

For 32-unit bold, italic and bold italic body text, each stock grid measures 1,459 pairs. Some pairs are missing even in common words. The fallback now estimates 592 additional pairs per style where both upright sans grids agree on the direction of the adjustment. Italic uses regular spacing. Bold and bold italic use medium spacing rescaled to the body size. A measured adjustment always wins, including zero. The pinned reading and list samples never supply these estimates. Unseen text can still wrap differently, which can also move anchored ink in the preview. No text or anchor record changes on open.

On 759 shared pairs, using the estimate in place of an unknown value reduced total absolute error from 22,864 to 4,512 ticks of 1/64 unit. In this check 673 improved, six tied and 80 were worse than zero adjustment. All 759 retain their measured values. On the independent list and reading samples, 25 and 52 observable positions respectively used to miss by at least one unit. Both counts are now zero.

| Pinned stock control | Result in the default build | Remaining difference |
|---|---|---|
| Four typed columns, 60 paragraphs | All checked wraps, first pens, marker origins and 1,461 relative pen positions agree. This includes wrapped lines. | Maximum baseline error 0.01563 native units |
| Nine list and editing pages, 104 paragraphs | All wraps, marker sequences, 48 numbered marker positions and 10 strike ends agree. The check includes 1,625 relative pen positions. | Maximum difference 0.640625 units, down from 2.296875. One ligature interior cannot be observed. |
| Twelve reading paragraphs, 15 lines | 545 observable positions, mean absolute error 0.00757 units, down from 0.174 | Maximum difference 0.140625 units, down from 1.8125. Four ligature interiors cannot be observed. |
| Latin accents and mixed styles | Preserve the original grapheme and use the bundled outline bounds to avoid collisions. Each of six italic-to-upright heading pairs had 95–384 shared dark pixels at 4× in the three browser engines. All had zero after fitting. | Open Noto glyphs still differ in weight and shape. Serif italics use the browser’s synthesized slant. |
| Native editing and sync | A 300-row page kept its full SVG text, both requested fonts and visible PNG ink at both ends and in the middle. Toggling a near-bottom task changed only the requested style after sync and reopen. | The live viewport mounts a subset of long static columns. Browser DOM search cannot see unmounted rows. Hit testing and exports use the complete layout. |

The [browser comparison](../e2e/device-typography.spec.ts) uses original native files, checks each File menu download against its source hash, verifies mounted text and pen positions, and then compares each camera crop with the physical stock screen. The default build uses bundled Noto outlines and places the pens from the measured layout. The checker treats green below 170 as foreground. A miss has no counterpart within two pixels on either axis. The comparison uses the same fixed crop and stock references for every run.

| Browser, twelve pages at 1× | Stock foreground | Missing | Browser foreground | Extra | Exact foreground IoU by page |
|---|---:|---:|---:|---:|---:|
| Chromium before layout changes | 326,924 | 87,482 | 354,779 | 101,075 | 12.62–60.30% |
| Chromium | 326,924 | 1,484 | 338,287 | 1,746 | 61.88–83.13% |
| Firefox | 326,924 | 1,479 | 339,063 | 1,848 | 61.64–82.95% |
| WebKit | 326,924 | 2,940 | 338,874 | 2,526 | 52.38–78.16% |

The changed page was the mixed reading sample on list notebook page 8. Against the saved screen, foreground overlap rose from 65.79% to 67.04% in Chromium, 65.39% to 66.59% in Firefox and 62.97% to 63.71% in WebKit. At two pixels of tolerance WebKit missed 15 more foreground pixels and added two fewer. The other eleven pages in each browser retained their layout and foreground measurements. All 36 File menu downloads matched the pinned source pages byte for byte.

The 9,147 addressable browser pens across the three engines were within 0.084 pixels of the independently loaded file layout. The stock comparison above has a different reference. Identical letterforms, full Unicode shaping and exact on-panel grayscale or color are unproven. Configured native font profiles retain their own metrics and shaping. Changing the open fallback never rewrites the column's content, marks, width or origin.

**Reopening in the stock software.** The isolated ARM stock reader and writer (3.29.1-1831) loaded all 51 downloads per browser and advanced the load counter once. Each set contained 1,294 paragraphs and 29,037 live characters. In each engine 49 files retained their text, identifiers, interpreted styles, layout and paint. The other two are unchanged synthetic source pages containing both explicit heading size and list properties. In five paragraphs per browser the stock writer converted size 1 or 2 to a legacy style and retained the independent list field. Reopening then produced list markers where headings had appeared. The Weft downloads before that write were byte-identical to the inputs. This is a reproducible format limitation. The comparison still fails for these six files. This replay uses a saved stock binary offline, separate from the physical captures above.

**Keep headings.** Weft now reports headings carrying both a size of 1 or 2 and a hidden list property, including zero. Opening, syncing and downloading leave imported styles unchanged. The optional **Keep headings** action removes that list value only from the affected headings and writes the equivalent legacy heading style. It refuses ambiguous deleted paragraph openers or display-only text that cannot safely be undone. A saved stock writer confirmed the original conversion and retained the corrected interpretation. Chromium, Firefox and WebKit checked the untouched download, repair, Undo, Redo and a fresh client, comparing author UUID and clock across library import.

During editing, printable ASCII paragraphs of up to 1,000 characters without a device font profile use the same measured placement as the saved page. Longer and unsupported runs retain the normal editor layout. This does not add a new font or change the on-device text format.

**Cost and coverage.** The fallback reserves half a native unit between adjacent ASCII outlines. All 565,504 ordered pairs of 94 visible characters, four sizes and 16 mark transitions passed a cell-bound check, including the synthesized serif slants. The smallest horizontal fit factor was 0.307. This is a geometry check. It does not establish visual identity. A 500-row mixed column at width 936 produced 26,000 text nodes and 5.8 MB of uncompressed SVG markup. On a shared Mac one local Bun run took 20 ms for initial layout and 13 ms warm, plus about 300–360 ms for a full static render. Exporting the complete column can cost considerably more than painting the visible portion. Four synthetic configured profiles kept their pens, line breaks, edit gating and rendered SVG. Selection bounds now use the actual marker and exclude a continued line’s empty indent.

Run these commands in an unstaged, default font build. The Playwright cases use the ordinary isolated notebook test environment.

```sh
bun --no-env-file apps/web/bench/column-calibration.ts --strict
bun --no-env-file apps/web/bench/tablet-typed.ts --strict
bun --no-env-file apps/web/bench/tablet-column.ts --strict
bun --no-env-file test apps/web/bench/column-svg.test.ts apps/web/src/lib/tldraw/stock-text-metrics.test.ts
bunx playwright test e2e/device-typography.spec.ts e2e/device-text-fit.spec.ts e2e/device-lists.spec.ts --browser=all --workers=1
```

All three strict checks pass. The one-unit position threshold permits subunit differences and excludes unobservable ligature interiors. `--write` on the calibration tool regenerates the two numerical metric tables from the pinned inputs. To regenerate the open font data, install FontTools and Brotli and run `python3 scripts/generate-noto-advances.py`. The [SVG tests](../apps/web/bench/column-svg.test.ts) include hidden, shifted, incomplete, compressed and clipped text as negative controls. The [collision test](../e2e/device-text-fit.spec.ts) samples separate copies of the mounted glyphs without altering the source shapes.

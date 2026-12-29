# Paper Pro ink comparison

Run from the repository root with Bun. The test uses local files and needs no tablet, account or networking after installation.

```sh
bun install --frozen-lockfile
bun run bench:ink
```

The 14-page comparison and 57 additional Paper Pro checks are reported separately. The expected total for the first comparison is `14 pages, 204057 ink pixels, 0 / 3160516 RGB pixels differ`. The nine handwriting details in the docs all come from one page, which counts once. Thirteen separate pages test pen behaviour. The summary labels each result. By default weft runs from source and the two other tools use saved output. A page counts as an exact match only if every RGB value in its captured area matches the reference. This measures fidelity to one tablet at one zoom level. It does not rank the tools for other uses.

## How the comparison works

On 27 December 2026 we compared the browser's ink rasteriser with lossless RGB captures from a Paper Pro running 3.29.1.0. For these 14 controls the camera is 1632 × 2154 at 1×, with page origin (822, −6) on white paper. These are display buffer pixels before the physical screen refresh. Typed text, menus and PDF export fall outside this test.

Each entry in [cases.json](cases.json) names a page in [inputs](inputs) and a set of [aligned images](../../static/ink/pages). `bounds`, `crop` and the optional `homeCrop` use screen coordinates in the order left, top, right, bottom. Right and bottom are exclusive. The test checks all of `bounds`. The viewer opens on `crop` and lets you pan around the larger area. The homepage uses the `homeCrop` region for the mechanical pencil and paintbrush. The palette displays colour samples from the corresponding lossless crop. [palette.ts](palette.ts) takes the median of each RGB channel in a 5 × 5 area around each stroke centre. The benchmark verifies [swatches.json](swatches.json) independently for every renderer. The rows show marker, shader and highlighter from top to bottom. Each column uses the same saved colour across all three tools. The handwriting details use offsets within the writing capture.

[check.ts](check.ts) reads the visible lines of each flat page in order, renders them with the current weft code and compares each pixel against the tablet. A change in any RGB channel counts once. The ink count includes every non-white reference pixel. The check also scores saved outputs against the tablet, compares their mismatch counts to the manifest and verifies that the homepage extracts match their sources. A change to the current render, an unexpected mismatch count or an incorrect homepage extract fails the run.

[samples.ts](samples.ts) supplies the rows and coordinates to both the viewer and the test. [details.json](details.json) records the expected differences for each of the 22 documentation rows and three homepage crops against the tablet. The check renders weft from the input, then scores the librm_lines and rmc images at the same coordinates. Detail counts overlap the full pages and never add to the total.

## Sources

[Writing Tools Test](https://github.com/ricklupton/rmc/blob/d140843eca0eed59a1211b26560a01cd530bcd65/tests/rm/writing_tools.rm) comes from Rick Lupton’s rmc project. The test page contains the 116 visible strokes after a tablet save. See the [MIT licence](inputs/writing-tools.LICENSE). The other inputs contain controlled test strokes. All 14 files use a fresh author identifier.

Some input filenames follow historical SDK aliases. The docs label pen IDs 13, 14 and 15 using the [Paper Pro mapping](../../../../packages/rm-format/src/scene-items.ts).

The palette intentionally pairs the same colour IDs with multiple tools. It exercises the readers’ behaviour for saved values, including highlighter IDs 10–13 that fall through to red in librm_lines. It is not a list of choices in the tablet UI.

## Rebuild the other renders

[compare-tools.py](compare-tools.py) renders each input independently and checks the output against the corresponding saved image. It leaves the references unchanged. Run these optional checks from this directory. We used Python 3.12, Pillow 13, CairoSVG 2.9.1 and a local installation of Cairo.

```sh
python3 -m venv .venv
. .venv/bin/activate
python -m pip install Pillow==13.0.0 CairoSVG==2.9.1 \
  git+https://github.com/ricklupton/rmscene.git@d7d86ca3a8ca4965d911886a1660bc8acf654c1a \
  git+https://github.com/ricklupton/rmc.git@d140843eca0eed59a1211b26560a01cd530bcd65
python compare-tools.py
```

For [librm_lines](https://github.com/RedTTGMoss/librm_lines/tree/ccdd08bfdaf46b40d481c5ca71357b1a078b874f), build the linked revision as a shared library in Release mode following the upstream CMake instructions. The native frame call uses the [interactive viewer’s default](https://github.com/RedTTGMoss/librm_lines/blob/ccdd08bfdaf46b40d481c5ca71357b1a078b874f/tests/interactive_test.py#L386) of no antialiasing. With Git, CMake and a C++ compiler installed, you can build it in a temporary directory. These commands use the macOS library filename.

```sh
work=$(mktemp -d)
git clone https://github.com/RedTTGMoss/librm_lines.git "$work/lines"
git -C "$work/lines" checkout --detach ccdd08bfdaf46b40d481c5ca71357b1a078b874f
cmake -S "$work/lines" -B "$work/build" -DCMAKE_BUILD_TYPE=Release -DCMAKE_POLICY_VERSION_MINIMUM=3.5
cmake --build "$work/build" --target rm_lines --parallel
python compare-tools.py --library "$work/build/librm_lines.dylib"
```

With the virtual environment active, run all three renderers together from the repository root. On Linux, pass the path to the shared `.so` file instead. Set `PYTHON` if your interpreter is not called `python3`.

```sh
bun run bench:ink --rebuild "$work/build/librm_lines.dylib"
```

This checks the two fresh renders of every input against their respective saved PNGs before scoring them against the tablet. Any difference stops the run. The script never replaces the published images.

## Check your own tablet captures

The default run checks against the published crops. To independently check their source, open each [input](inputs) on a Paper Pro using the firmware, white background and camera described above. Capture the full display buffer as a lossless 1632 × 2154 RGB or RGBA PNG at 1×. Use the `sample` field in [cases.json](cases.json) for each filename. For example, save the frame for `writing-tools.rm` as `writing.png` and the frame for `probe.rm` as `pencil.png`.

```sh
bun run bench:ink --captures /path/to/frames
```

Use `--captures /path/to/first --repeat /path/to/second` to check two independent passes. Each capture must be opaque and match the published RGB values throughout the specified bounds. A variation between passes fails the check. All 14 frames are required. You can combine `--captures` with `--rebuild`. A photo of the screen or a PDF export uses a different rendering path and cannot serve as a display buffer capture.

## LIB rMLines fixtures and tablet captures

We checked [LIB rMLines 1.4.10](https://github.com/RedTTGMoss/librm_lines/releases/tag/1.4.10) and [rmc 0.3.1-dev](https://github.com/ricklupton/rmc/tree/d140843eca0eed59a1211b26560a01cd530bcd65) on 27 December 2026. See [credits and licences](librm_lines/README.md). The 105 upstream files and three image assets are byte-for-byte copies. [upstream.ts](upstream.ts) verifies the Git object IDs, parses each page, checks serialization and identifies pages with visible strokes, no non-blank typed text and no other visible items.

We imported the notebook on Paper Pro firmware 3.29.1.0, checked the returned file contents, then captured the pages in both directions. Each of the 57 ink regions was identical on both passes. We store one lossless RGB crop per file, named after its Git blob ID, and the SHA-256 of its uncompressed RGB bytes in [captures.json](paper-pro/captures.json).

This portrait view has a 1632 × 2154 buffer and page origin (810, 0). Scale is 1620 divided by the recorded page width in the manifest. The 1620, 1872 and 2160 unit views open at 1×, 45/52× and 0.75× respectively. We render at that scale before comparing, without resizing either image. The crop runs from (125, 135) to (1530, 1990) to exclude tablet controls. The edge test starts at y = 0 to include the ink along the top. Empty crops fail. The browser worker and TypeScript renderer both have to match every RGB sample. This is a test of settled ink, excluding gestures and other screen content.

### Build a tablet notebook

The current import contains **101 of the 105 upstream pages**, including all 57 measured ink pages in their original order. Four pages in `files/` refer to five PNGs that the upstream set lacks. The builder lists each excluded page and its missing filenames on stderr. The three bundled test images have different names. Importing a notebook with missing pictures can leave tablet sync pending.

Use Python 3.10 or later and Bun. From the repository root, build the Rust revision bindings once with `sh device/revisions/build.sh`. Then run these commands from this directory.

```sh
python3 test_tablet.py
run=$(mktemp -d)
python3 tablet.py "$run/lines.rmdoc" > "$run/lines.tsv"
echo "$run"
```

The builder checks the original scene bytes and image references before creating the archive. If you have the original images, put each under its exact registered filename next to the source `.rm`, in a directory named after its stem, or in the input set’s `images/` directory. Use one location per image. Ambiguous or invalid attachments stop the build. With `--generated`, pages follow numeric filename order. Duplicate numbers or missing attachments stop the build to keep the seed numbers aligned.

Import the archive on the tablet and check the displayed page against the printed list. Leave each page at its opening zoom and let the screen settle. Use lossless display captures saved by page number, e.g. `001.png`, in two separate directories. Keep the TSV from the same import. The verifier accepts older 105-page mappings and needs only Python and Pillow.

```sh
python3 tablet.py --verify "$run/lines.tsv" /tmp/first /tmp/second
```

The documentation gallery compares selected drawings using [explicit viewports](examples.json). It includes a separate 1× view of Fouz’s helmet after resetting zoom. The gallery does not add to the page totals. The optional rebuild above also checks both renderers against the gallery. To render the entire ink subset in a common 1× viewport for inspection, use the following command. The comparison uses blank portrait pages throughout, including files intended for other orientations. The resulting images have a different camera from the fitted tablet tests.

```sh
bun examples.ts "$work/build/librm_lines.dylib" --suite /tmp/ink-pairs
```

## Fuzzing and stroke endpoints

The public benchmark also checks 31 generated pages against lossless Paper Pro captures on firmware 3.29.1.0. Eighteen seeded pages combine 1,944 strokes with changes of direction, pressure, speed, width, colour and drawing order. We used seeds 1–9 during development and tested seeds 20261227–20261235 after the fixes. Nine endpoint grids add 2,907 strokes. They cover subpixel segments, half-pixel ties, repeated points, reversals, closed paths and tile boundaries for each of the nine tools. Each grid contains 323 strokes. These are synthetic inputs, including pen settings that a person might never produce.

Four pages preserve reduced failures and controls. The [first](paper-pro/generated/boundaries-1.rm) has 23 strokes. It checks the first tip of a closed shader path, the final join of a highlighter, zero-width paintbrush and marker paths on a tile edge, and a scanline intersection where double rounding moves the edge by one pixel. The [second](paper-pro/generated/boundaries-2.rm) contains four marker paths where the fast WebGL pass discarded ink before retrying with higher precision.

The [marker](paper-pro/generated/boundaries-3.rm) and [highlighter](paper-pro/generated/boundaries-4.rm) pages move the centreline towards a tile edge while the ink already extends across it. At the default thickness the tablet starts drawing on the other side when the centreline is less than 11 page units away for marker and 16 for highlighter. Testing only strokes centred on the edge missed this distinction.

We imported the generated files into blank portrait notebooks. We captured each page in forward and reverse order at 1×, with the page origin at (810, 0). Both passes had identical RGB values within (125, 150)–(1530, 1990). The [manifest](paper-pro/generated/manifest.json) records SHA-256 hashes of the serialized input and the uncompressed RGB bytes. The test regenerates the first 27 inputs, reads the four saved inputs and checks the reference and compiled worker independently against the tablet. It never regenerates a tablet image from a weft render.

The following checks exercise additional paths.

```sh
bun run bench:ink:fuzz --seed 1 --pages 509
bun run bench:ink:fuzz --endpoints
bun run bench:ink:gpu
```

The fuzzer compares the TypeScript renderer with the compiled worker at seven scales. It also splits each view into two horizontal bands and checks their pixels against the same unsplit view. The command reports the first differing pixel and seed. Replay a single failure with `--seed N --pages 1`. CI runs fixed cases plus a new range of seeds based on the workflow run ID. Agreement between software paths can still hide a shared bug.

The WebGL check requires Playwright Chromium (`bunx playwright install chromium`). It reads back the editor’s retained canvas, composites the ink over white and compares the result with the Paper Pro crops. This covers the 101 pages eligible for that path. Fouz’s anchored drawing uses the worker. This check excludes editor chrome, CSS scaling, gestures and the physical e-ink refresh.

The same command zooms in on a marker that crosses the second tile at 2×. It then keeps each generated scene loaded while changing the zoom six times. These 186 views compare every RGB channel in the viewport against the software renderer. They exercise the clipping that changes with zoom. Only the 1× captures in the generated suite come from the tablet.

The worker uses WebAssembly for most pens. It calls the TypeScript reference code for highlighters and shaders. Some samples use only those tools. Agreement on those samples checks how the worker combines strokes. The independent reference for the pixels is the tablet capture.

### Did we pick the right pen?

Two strokes drawn with different tools can have the same pixels. On our first three sheets we could swap the two pencils without changing the image. We could also replace Calligraphy with Fineliner.

The next three sheets put a broad stroke beside a tile boundary. The centre of the stroke stays to one side. The pen setting determines which tiles the tablet draws into, even when the saved samples give the stroke a much wider tip. The two pencils now disagree. So do Calligraphy and Fineliner. Of the 90 ways to swap one pen ID for another, only the two directions between the original and current Fineliner still match across all six sheets.

The [test](pen-ids.test.ts) checks all ten IDs on the sheets. Each ID must have a row on every sheet. It checks the saved file and the RGB digest of the tablet crop against the reference and the worker. Run the substitutions with the second command.

One older Highlighter turned up when we checked saved files against the generator. Its ID is 5. A horizontal stroke from x = 50 to x = 70 with width 40 covers 30 columns. With the current Highlighter (18) it covers 20. A taper is more interesting. Each side extends along its own edge, so the two corners can move closer together. A final sample at the same position can still change the length of the cap.

The same test saves and reopens six synthetic paths with each Highlighter. It checks the complete 810 × 1080 RGBA tile against digests from the drawing routine in Paper Pro 3.29.1.0. We ran that routine offline with the cap setting for each ID. The legacy samples have no physical display captures in this set. The editor sends pages with ID 5 to the worker because the retained shader only draws the flat ends.

```sh
bun test apps/web/bench/ink-parity/pen-ids.test.ts
WEFT_INK_SWAP_PENS=1 bun test apps/web/bench/ink-parity/pen-ids.test.ts
python3 apps/web/bench/ink-parity/tablet.py --generated apps/web/bench/ink-parity/paper-pro/pen-ids /tmp/pens.rmdoc
```

The last command packs the six [synthetic pages](paper-pro/pen-ids) for an independent check. We collected the [digests](paper-pro/pen-ids/manifest.json) on 29 December 2026 on a Paper Pro running 3.29.1.0. We visited each three-page set in order 1, 2, 3, 2, 1, 2 and verified the returned files. The display was 2154 × 1632 in landscape at 1× with the page origin at (1074, 0). Hash the raw RGB bytes of each settled frame in row order from (160, 140) inclusive to (1990, 1632) exclusive with SHA-256. All twelve visits matched. This checks what happens to saved strokes. It cannot identify which internal function drew them or how the tablet chose their widths during writing.

### Look for new failures

Run from the repository root. The first command needs only Bun and the installed dependencies. Add `--gpu` to exercise the editor in Playwright Chromium.

```sh
bun run bench:ink:explore --seed 4 --runs 1000 --out /tmp/ink.json --coverage /tmp/branches.json
bun run bench:ink:explore --gpu --seed 35 --runs 1000 --out /tmp/ink.json
bun run bench:ink:explore --erasers --seed 19 --runs 1000 --out /tmp/eraser.json
```

The explorer varies pen samples, colour, order and zoom. It tries single samples, repeated coordinates and points on either side of a tile edge. A drawing becomes a parent when it enters a new function, takes a new branch or reaches a new visit count range (1, 2–3, 4–7, …).

The ink and text explorers draw from 16 saved pen IDs. The ink test checks that it actually generates each of the 272 pen and colour pairs. The list is independent of the renderer. Otherwise removing support for a pen would also remove it from the test.

A saved Eraser (6) can uncover ink from a lower layer. Run `--erasers` to generate and reopen pages with nested groups, hidden marks and erasers on either side of a tile boundary. These pages use the worker. Run the WebGL check separately.

Half the pages end with a straight eraser across the centre. For these, the explorer paints the page up to the point where the group began and checks that the centre pixel came back. The report counts these checks under `restored`. They can catch a missed erase even when two renderers share the same mistake.

On some of these pages the only nearby mark in a group is hidden. It still counts towards the group's bounds. When the group reaches the tile, its eraser saves the blue line underneath. Hide the entire group or delete the nearby mark and the later erase restores white. The explorer predicts the colour from those edits before it computes any bounds. If this check fails, the replay file includes the whole saved page so that reopening it exercises the tree walk again.

Three older pens can switch from solid ink to a texture halfway through a stroke. The public tests keep the original Paintbrush at speed 80 or below, Ballpoint at pressure 204 or above and Marker at speed 40 or below with pressure at least 230. The textured segments and both first-generation pencils require the device’s patterns. They are tested separately with local resources. The recorded tablet sheets retain their original pen choices.

`--coverage` records file, line and column for each instrumented function and decision. The `functions` list shows which bodies ran after setup. `locations` lists the outcomes taken and missed for conditions, loop tests, short circuits and switch cases, including fallthrough. For example, a missed `nullish` outcome means every sample supplied the value to the left of `??`. Try omitting that value in the generator.

The report classifies each scene once under `novelty`. The first applicable category wins. A new decision outcome counts toward `newOutcome`, a newly entered body toward `newFunction`, and a new visit count range alone toward `newCount`. All other scenes count toward `repeated`. The first three counts add up to the number of parents on guided runs. A fresh run still measures these categories and retains no parents.

The first call to an inline `sort` comparator counts as function coverage. Further calls to the same comparator earn no extra credit for their frequency. JavaScript engines can make different numbers of comparisons and still return exactly the same pixels.

The report also works with `--text` and `--fresh`. It counts the loaded TypeScript modules selected in [feedback.ts](feedback.ts). A function that ran only during startup appears as unvisited. The counters do not measure the compiled worker, GPU shaders or tablet firmware.

Use `--fresh` to draw every scene from scratch with the same checks. This gives rare point combinations more chances to occur. An earlier generator found a marker segment so short that adding a camera offset erased it. The worker showed the segment only when rendering part of the page. We now project each point relative to its tile and round the scaled tile bounds before adding the integer camera offset. Keep the reduced file for replay, as the same seed can produce different drawings when the generator changes.

The explorer compares the full reference image with the worker output, first in one pass and then in two bands. The sheet check also tests transparency. A highlighter uses maximum coverage within a single stroke, so tracing the same loop twice within that stroke must give the same pixels. This catches a missing join even when the worker shares the reference implementation.

For scenes containing Shader ink, the explorer also pans by a fraction of a pixel. The pen can move between pixels, but the tile origin must stay on a pixel boundary. The explorer compares the default grid and two retained paints with an explicitly aligned grid. It saves the pan with the drawing so a reduced case repeats the same view.

A text edit can change the background under a stroke. The explorer starts the ink cache with a cropped view, paints the whole page and reuses the cache over a second crop with a different background. It checks each result against a fresh full render, including at every step in `--text` mode. A failure reports coordinates in the full image.

Chromium compares the retained canvas with a fresh software render after loading, panning one row, zooming, returning, removing and restoring the last stroke, and reversing the stroke order. Each state gets its own expected pixels. Anchored pencils take the worker path. `gpuScenes` counts the drawings that reached WebGL.

On the first mismatch the command exits with an error. It removes strokes and points while preserving the failing check and reports the camera, pixel, channel and values. `--out` writes the reduced drawing only on failure. Without it, the drawing goes to stderr. Replay the file without coverage hooks, including WebGL when the saved failure used it.

```sh
bun run bench:ink:explore --replay /tmp/ink.json
```

A seed repeats a campaign on the same code. Changes to renderer branches can change which drawings survive, so keep the JSON for comparing revisions. Matching paths can share mistakes. Use the captured pages above or test fresh files on a tablet for independent evidence.

### Fuzz typed text and anchored ink

A stroke can follow a character as a paragraph wraps. To test that placement, keep the pen samples fixed and edit the text around them.

```sh
bun run bench:ink:explore --text --seed 7 --runs 128 --out /tmp/reflow.json
bun run bench:ink:explore --text --fresh --seed 7 --runs 128
```

To check a history on a tablet, keep the pages that added coverage. Give
`--pages` a directory that does not exist yet.

```sh
bun run bench:ink:explore --text --seed 44761 --runs 80 --pages /tmp/ink-pages
bun run bench:ink:explore --replay /tmp/ink-pages/000001.json
python3 apps/web/bench/ink-parity/tablet.py --histories /tmp/ink-pages /tmp/reflow.rmdoc > /tmp/reflow.tsv
```

Each retained history has three files. The JSON records the edits.
`000001.rm` comes from the live page. `000001-reopened.rm` comes from
entering the same text one Unicode scalar at a time and reopening the file
after each edit. The number is the iteration, so gaps are normal. The two
files can store different clocks and still draw the same page.

There is one case where the same visible text has two different placements.
Save `AB` as one word or as two records. A second author appends `X` with
only `A` as its left neighbour. Anchor a stroke to `B`, delete `AB`, then
append `日`. Both files show `X日`. The deleted word stays together before
`X`, while the separate deleted `B` can follow `日`. On Paper Pro firmware
3.29.1.0, the stroke followed `X` in the first file and `日` in the second.

`distinctDeletedTargets` counts edits where the two histories resolve a
deleted anchor to different visible positions. For each such edit we check
both placements against their own painted carets and freshly reopened files.
That adds one frame. If a retained history ends on that edit, the exported
pair is the separate-letter file and its own round trip.

The last command packages up to 325 pairs in a disposable notebook. The
TSV maps each page number to its file. The command runs locally and needs
the [revision bindings](../../../../device/revisions/build.sh). For a device
check, open each page on both sides at the same zoom and position.
Capture the page twice on each side, including a return visit. Compare the
tablet to itself as well as to the browser. If only the second tablet image
changes, try the same files in a different page order before changing the
renderer.

Each [history](text-scenes.ts) starts with a synthetic v6 page, one stroke and a text column. The generator types, erases, changes marks and paragraph styles, moves and resizes the column and changes what the stroke follows. It also moves, rotates, scales and replaces ink. Some histories measure a run of text, set the column to fit it exactly or miss by 1/64 of an ink unit, and keep typing. Others start with formatting marks from a second author. Anchors can follow the start or end of the text, a newline, a character, the second half of a UTF-16 pair or an absent ID. Erasing the target leaves its deleted record in the file.

One in three fresh histories varies the attached pen’s starting length, first width, speed and pressure. This checks tapered tips and strokes starting partway through a brush texture across edits, paste and duplication. A separate random stream keeps the sequence of fresh text edits stable. Saved histories without `ink` use the original samples.

[After each operation](text-history.ts), we compare a live page with a copy edited one Unicode scalar at a time and reopened from the file. The two copies can allocate different IDs. We check the visible text against a plain string, track the marks on surviving characters, and check paragraph styles against the requested edits. When the break opportunities and shaping context stay the same, removing the first visual line should leave the remaining breaks and widths alone.

The [editor check](text-view.ts) uses the production controller with a one-stroke store. It checks the lines painted by the SVG renderer, the column bounds, anchor offsets, pencil grain, drag preview and saved samples. The worker and reference then render the ink in a small viewport around the stroke. The public run uses weft’s open font metrics and a fallback advance for unmeasured characters. It compares text positions and ink pixels. It does not rasterise the tablet’s fonts.

`textPaths` counts the route each edit took. `layout` covers layout without a native raster. `glyphs` means the native paint record was prepared, including rows with only spaces. `browserFallback` counts frames that need the browser to draw a character. `unsupported` counts frames with decorations or shaping that the selected profile cannot draw. A missing paint record on a supported row fails the run. The [synthetic face tests](staged-text.ts) also change the font, move a glyph origin and remove list markers to check that each fault is detected.

`frames` counts edits. `textCovered` and `editCovered` count observed branch outcomes in the editor and in the file and operation code. Both are included in `covered`. A failure reports the original history’s iteration and the zero-based step in the reduced history. Step `-1` is the imported page before any edits. The reducer removes edits and Unicode scalars while keeping the same kind of failure. If the run writes a file, replay it without the probes.

```sh
bun run bench:ink:explore --replay /tmp/reflow.json
```

Replay detects a text history automatically. Keep `--gpu` for separate ink-only runs. If you have an authorised local font profile, set `WEFT_INK_FONT_PROFILE` to the path of the generated JSON before running the text explorer. It loads in memory. A private replay records the profile’s SHA-256 digest and requires an identical profile. Keep the profile and font files outside the checkout.

#### Turn back to a page

Open A, turn to B and turn straight back to A. In a second run, open A, B and C, then return through B to A. The same file can give different ink on those two visits to A. Keep the visits in order and compare each with the corresponding tablet capture. Opening A twice in isolation misses the difference.

On a Paper Pro running 3.29.1.0 in landscape at 1×, an immediate turn back can repaint the text column in its own coordinates. In [one regression](../../src/lib/tldraw/return-ink.test.ts) 141 pixels of a brush stroke changed. The nearby pencil kept the same pattern because its grain follows the text anchor. The saved points of both strokes were unchanged.

The text explorer compares the column bounds on both copies of the page. At 1× it also checks [the two ink passes](../../src/lib/tldraw/return-ink.ts) on a small surface, moving the boundary through the ink over a coloured background. This can catch a dropped pencil origin or a stroke blended twice. Independent tablet captures are still needed to establish where that boundary belongs.

#### Change the order of independent edits

Start with `AB`, a newline and `Z`. Anchor a stroke to B. Insert `Testing ` at the start, erase B, make Z bold and italic, change the first paragraph’s style, move and resize the column, and move the stroke. B stays third from the end until erased. Z stays last. That choice of targets lets us change the order without changing the intended result.

```sh
WEFT_INK_ALL_ORDERS=1 bun test apps/web/bench/ink-parity/text-history.test.ts -t 'independent edits'
```

This runs all 720 orders for each of the 16 pens. Within each set we compare the final samples, grain origin, viewport and ink pixels. We check both edit histories at every step and rasterise only the final frame. The ordinary unit test fixes the insertion and deletion first and tries all 24 orders of the other four edits.

#### Limits of the comparison

For a separate layout engine, pass a callback to [inspectHistory](text-history.ts). The second argument exposes the page, the reopened copy, the source paragraphs, the painted rows and the stroke offset for that edit. Copy the inputs before returning. The next edit mutates the page. Derive your expected lines from the text and column width, then compare the line breaks, baselines and anchor positions. Reusing weft’s own line breaks would hide a shared error.

- The editor and the anchor resolver both call [the line breaker](../../src/lib/tldraw/text-metrics.ts). The redraw and reopen checks can agree on a shared error.
- [Notebook covers](../../src/lib/cover-render.ts) also use the column layout and anchor resolver. The text explorer uses one anchored layer. It does not check nested anchor precedence, thumbnail resampling, browser font substitution, composition input or the tablet’s camera. The [CLI preview](../../../cli/src/scene.ts) reports omissions for native text and anchored groups.
- The public ink captures above do not certify new text histories. To check a case on hardware, keep the exact input file, record the firmware, zoom and orientation, and compare two settled captures of the same region. Verify the returned page before attributing a mismatch to the renderer.

### Test fresh pages on a tablet

Use a fresh directory for each set. This example generates nine pages. Replace the seed and page count in both commands to try a different range. Add `--mixed` to both Bun commands for a page of fresh short paths from the explorer. Each seed packs a new set of paths at whole-pixel offsets, skipping single samples, anchors, white ink and custom colours. The central row and column sample both sides of the tile boundary. Use `--endpoints` in both commands instead of the seed and page count for the boundary grids.

```sh
bun run bench:ink:fuzz --seed 1 --pages 9 --export /tmp/ink-pages
python3 apps/web/bench/ink-parity/tablet.py --generated /tmp/ink-pages /tmp/checks.rmdoc
```

Import the notebook on a Paper Pro. Save two independent sets of settled, full-resolution display buffer captures, named `001.png`, `002.png` and so on in notebook order. Capture the second set going backwards. Keep the page number in each filename.

```sh
bun run bench:ink:fuzz --seed 1 --pages 9 --captures /tmp/forward --repeat /tmp/backward
```

### Replaying the private archive

With a local copy of the evidence archive, run `bun run bench:ink:archive /path/to/archive`. The command uses the current code and checks every stock repeat for 1,068 crops across 123 settled render passes with 29 inputs. Of those crops, 1,047 also exercise the compiled worker. The other 21 use the reference fallback. The archive’s remaining 145 crops need retained tiles from earlier frames or pen samples recorded before the tablet saved the page. No private files are needed for the public benchmark.

# Paper Pro ink comparison

Run from the repository root with Bun. The test uses local files and needs no tablet, account or networking after installation.

```sh
bun install --frozen-lockfile
bun run bench:ink
```

The expected total is `14 pages, 204057 ink pixels, 0 / 3160516 RGB pixels differ`. The nine handwriting details in the docs all come from one page, which counts once. Thirteen separate pages test pen behaviour. The private capture suite is separate.

## How the comparison works

On 27 December 2026 we compared the browser's ink rasteriser with lossless RGB captures from a Paper Pro running 3.29.1.0. The camera is 1632 × 2154 at 1×, with page origin (822, −6) on white paper. These are display buffer pixels before the physical screen refresh. Typed text, menus and PDF export fall outside this test.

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

For [librm_lines](https://github.com/RedTTGMoss/librm_lines/tree/ccdd08bfdaf46b40d481c5ca71357b1a078b874f), build the linked revision as a shared library in Release mode following the upstream CMake instructions. The native frame call uses the [interactive viewer’s default](https://github.com/RedTTGMoss/librm_lines/blob/ccdd08bfdaf46b40d481c5ca71357b1a078b874f/tests/interactive_test.py#L386) of no antialiasing. We tested both settings on all 14 pages. This setting was closer to the Paper Pro on every page. Pass the path to the resulting library, for example on macOS.

```sh
python compare-tools.py --library /path/to/librm_lines.dylib
```

# Paper Pro ink comparison

Run from the repository root with Bun. The test uses local files and needs no tablet, account or networking after installation.

```sh
bun install --frozen-lockfile
bun run bench:ink
```

The expected total is `14 pages, 204057 ink pixels, 0 / 3160516 RGB pixels differ`. The nine handwriting details in the docs all come from one page, which counts once. Thirteen separate pages test pen behaviour. The summary labels each result. By default weft runs from source and the two other tools use saved output. A page counts as an exact match only if every RGB value in its captured area matches the reference. This measures fidelity to one tablet at one zoom level. It does not rank the tools for other uses.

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

The script checks the RGB channels inside each page’s published bounds. It ignores alpha and everything outside those bounds. All 14 frames are required. You can combine `--captures` with `--rebuild`. A photo of the screen or a PDF export uses a different rendering path and cannot serve as a display buffer capture.

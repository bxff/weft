---
title: Ink rendering on Paper Pro
description: How weft draws the strokes in a .rm file and how to compare them with the same page on a reMarkable Paper Pro.
---

When we rewrote weft’s ink renderer, the goal was to match every pixel of ink on the reMarkable. Take a light pencil stroke. Even if you trace its outline perfectly, you still have to work out where the paper shows through.

At 1×, weft matched the Paper Pro pixel for pixel in the captured areas of **14 pages**. We also opened the test pages from [LIB rMLines](https://github.com/RedTTGMoss/librm_lines) on the tablet. All **57 ink samples** matched at the zoom the tablet chose for each page. You can [run both checks](#run-the-benchmark) with the files in the repository.

The Paper Pro column is the reference. The other two open-source tools draw the same files using different methods. [librm_lines](https://github.com/RedTTGMoss/librm_lines) renders strokes in C++. [rmc](https://github.com/ricklupton/rmc) exports them as SVG.

<span id="compare-the-renders"></span>

## Writing Tools Test

In the [Writing Tools Test video](https://www.youtube.com/watch?v=Td7UtBN4N20&t=10s), each pen writes its own name. These nine samples come from [the same handwritten page](https://github.com/ricklupton/rmc/blob/d140843eca0eed59a1211b26560a01cd530bcd65/tests/rm/writing_tools.rm). Start with the loop of the “p” in *pencil*.

Select a render to see it beside the Paper Pro capture. Drag or zoom either image to move both together. Choose **Show all** to inspect the same detail in every renderer.

<!-- ink-comparison -->

## Pressure and stroke shape

These eight tests use generated strokes so we can vary one property at a time. In the first row, the pressure increases from left to right. The line grows darker as the mechanical pencil covers more of the paper.

<!-- ink-comparison -->

A `.rm` file stores a sequence of samples for each stroke. Each sample records the pen’s position, pressure, width, speed and direction. The [pencil renderer](https://github.com/bxff/weft/blob/main/packages/rm-ink/src/paper-pro/pencil-stroke.ts) uses pressure to decide how much paper to cover and position to place each grain. Open the page again and the grains land in the same places.

## Colour and stroke order

These five tests show how inks mix. In **Marker and highlighter**, the yellow highlighter crosses the blue marker on the left. On the right we drew the same strokes in reverse order. Choose **Full page** to see both.

<!-- ink-comparison -->

In **Colour palette**, each row uses one colour. From left to right, the tools are mechanical pencil, marker, shader and highlighter. We wrote these combinations directly into a `.rm` file. This tests how a renderer handles saved colours, including combinations that may be unavailable in the tablet’s pen picker.

The [homepage palette](/#ink) shows the marker, shader and highlighter samples as three rows. For each swatch we take the median red, green and blue values in a 5 × 5 area at the centre of the stroke.

The Paper Pro draws the last four highlighter swatches in green, cyan, magenta and yellow. The [native librm_lines renderer](https://github.com/RedTTGMoss/librm_lines/blob/ccdd08bfdaf46b40d481c5ca71357b1a078b874f/rm_lines/headers/renderer/rm_lines_stroker/rm_pens/colors.h#L24-L32) uses red for highlighter colours it doesn’t recognise.

## Drawings from librm_lines

These six pages come from the [LIB rMLines test suite](https://github.com/RedTTGMoss/librm_lines/tree/ccdd08bfdaf46b40d481c5ca71357b1a078b874f/tests/draw_files). Select a sample name to open its original `.rm` file. Both renderers use the same position and scale.

[**Fouz**](https://github.com/RedTTGMoss/librm_lines/commit/b20f7aec267f8c7fddd59daf7ec4f7f1aa99a821) drew the first illustration. Look at the shading around the eyes, then choose **Full page** to see the pencil work on the boots.

<!-- ink-comparison -->

## The same drawings on Paper Pro

Here’s the top of Fouz’s drawing on the tablet. Much of the pencil work is anchored to text. When the text moves, the strokes move with it. To keep the grain in the same place on the helmet, weft measures its position from that anchor.

<!-- ink-comparison -->

The next three rows show how pencil strokes taper, how highlighters mix and how the shader darkens where strokes overlap. These views use the tablet’s display buffer at 1×. The full drawing is taller than the screen.

## Run the benchmark

From the root of the [weft repository](https://github.com/bxff/weft), run the following commands with [Bun](https://bun.sh/). The test includes the notebook files and tablet captures, so you can run it without a tablet or an account.

```sh
bun install --frozen-lockfile
bun run bench:ink
```

The comparison renders the 14 pages with the [ink renderer](https://github.com/bxff/weft/tree/main/packages/rm-ink/src/paper-pro) we use in the browser. It compares the result and the saved librm_lines and rmc images with the Paper Pro captures. Each page counts once, even when the tables show several details from it. A match means every RGB value in the captured area agrees at 1×. Zooming in here enlarges the saved images.

The benchmark also reads and writes all 105 `.rm` files from librm_lines and verifies that every byte survives. Of those, 57 contain visible ink we can test on a blank sheet. We compare both the reference renderer and the browser worker’s renderer with two matching captures of each region. Pages with text, images or no visible strokes are outside this ink test.

We also [generate strokes](https://github.com/bxff/weft/tree/main/apps/web/bench/ink-parity#fuzzing-and-stroke-endpoints) that are hard to draw by hand. For example, a pen can turn exactly 180° or stop half a pixel from a tile boundary. We captured 31 pages twice on a Paper Pro. Four of them isolate problems we found by generating short strokes, including a missing corner where a highlighter stroke closed. The benchmark checks both weft renderers against the saved pixels. The worker shares the reference code for highlighters and shaders, so the tablet supplies the independent check for those tools.

At 2×, a marker crossed a tile boundary and the browser drew a black pixel where the software renderer left white. A test at 1× missed it. `bun run bench:ink:gpu` checks that marker and compares six zoom levels on each generated page in Chromium. These extra views compare two browser renderers. The tablet measurements above stay at their original zoom.

To regenerate all three renders, follow the [build instructions](https://github.com/bxff/weft/tree/main/apps/web/bench/ink-parity#rebuild-the-other-renders) and run `bun run bench:ink --rebuild /path/to/librm_lines.dylib`. If you have a Paper Pro, you can also [check your own captures](https://github.com/bxff/weft/tree/main/apps/web/bench/ink-parity#check-your-own-tablet-captures) against the published references.

## Handwriting that follows text

A stroke beside a word can move when you edit the text above it. The page stores the pen samples relative to an anchor, such as a character or the end of the text. If a word wraps onto another line, weft has to find the new position of the anchor before drawing the stroke.

We test this by editing two copies of a page. For example, we paste a word into one copy and type it a character at a time into the other, then save and reopen the second copy. The letters may have different IDs, but the lines should break in the same places and the ink should land on the same pixels.

```sh
bun run bench:ink:explore --text --seed 7 --runs 128
```

Run this from the repository root after installing the dependencies above. The fuzzer generates 128 sequences of edits. After each edit it checks the text layout and compares the ink drawn by weft’s reference renderer and browser worker. If a check fails, it removes edits and characters to isolate the problem. The [benchmark instructions](https://github.com/bxff/weft/tree/main/apps/web/bench/ink-parity#fuzz-typed-text-and-anchored-ink) explain how to replay a failure and how to try six independent edits in all 720 orders.

The editor and the code that positions handwriting use the same line breaker. That once hid a bug. After [erasing one line of text](/blog/one-line-too-many), the pencil stroke moved up two lines and still lined up with the text. We now check that removing the first line of a paragraph leaves the same line breaks and widths in the rest of the paragraph.

## How we made the comparison

We checked these versions on **27 December 2026**. The reference was a reMarkable Paper Pro running firmware **3.29.1.0**. Within each row, all renderers use the same file, viewport and white background. The tablet capture comes from the display buffer before the e-ink screen refreshes.

For [librm_lines 1.4.10](https://github.com/RedTTGMoss/librm_lines/tree/ccdd08bfdaf46b40d481c5ca71357b1a078b874f) we used the native C++ renderer with antialiasing off, as in its [interactive viewer](https://github.com/RedTTGMoss/librm_lines/blob/ccdd08bfdaf46b40d481c5ca71357b1a078b874f/tests/interactive_test.py#L386). For [rmc 0.3.1-dev](https://github.com/ricklupton/rmc/tree/d140843eca0eed59a1211b26560a01cd530bcd65) we converted the SVG export to a PNG with CairoSVG 2.9.1.

The result covers handwritten ink. **Typed text** can look different because we use [Noto Sans and Noto Serif](/licenses/noto.txt) in the browser. Their licence lets us distribute them with weft. We don’t bundle the tablet’s fonts.

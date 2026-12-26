---
title: Ink rendering on Paper Pro
description: How weft draws the strokes in a .rm file and how to compare them with the same page on a reMarkable Paper Pro.
---

When we rewrote weft’s ink renderer, the goal was to match every pixel of ink on the reMarkable. Take a light pencil stroke. Even if you trace its outline perfectly, you still have to work out where the paper shows through.

At 1× zoom, weft matched the Paper Pro pixel for pixel in the captured area of **all 14 pages** in the [public benchmark](#run-the-benchmark). We tested one handwritten page and 13 pages of controlled strokes. The comparison covers ink only. Typed text uses different fonts.

The Paper Pro column is the reference. The other two open-source tools draw the same files using different methods. [librm_lines](https://github.com/RedTTGMoss/librm_lines) renders strokes in C++. [rmc](https://github.com/ricklupton/rmc) exports them as SVG.

<span id="compare-the-renders"></span>

## Writing Tools Test

In the [Writing Tools Test video](https://www.youtube.com/watch?v=Td7UtBN4N20&t=10s), each pen writes its own name. These nine samples come from [the same handwritten page](https://github.com/ricklupton/rmc/blob/d140843eca0eed59a1211b26560a01cd530bcd65/tests/rm/writing_tools.rm). Start with the loop of the “p” in *pencil*.

Select a render to see it beside the Paper Pro capture. Drag or zoom either image to move both together. Choose **Show all** to inspect the same detail in every renderer.

<!-- ink-comparison -->

## Pressure and stroke shape

These eight tests use generated strokes so we can vary one property at a time. In the first row, the pressure increases from left to right. The line grows darker as the mechanical pencil covers more of the paper.

<!-- ink-comparison -->

A `.rm` file stores a sequence of samples for each stroke. Each sample records the pen’s position, pressure, width, speed and direction. The [pencil renderer](https://github.com/bxff/weft/blob/c7d10244c69aeb90eccc51595282744131dc59ac/packages/rm-ink/src/paper-pro/pencil-stroke.ts) uses pressure to decide how much paper to cover and position to place each grain. Open the page again and the grains land in the same places.

## Colour and stroke order

These five tests show how inks mix. In **Marker and highlighter**, the yellow highlighter crosses the blue marker on the left. On the right we drew the same strokes in reverse order. Choose **Full page** to see both.

<!-- ink-comparison -->

In **Colour palette**, each row uses one colour. From left to right, the tools are mechanical pencil, marker, shader and highlighter. We wrote these combinations directly into a `.rm` file. This tests how a renderer handles saved colours, including combinations that may be unavailable in the tablet’s pen picker.

The [homepage palette](/#ink) shows the marker, shader and highlighter samples as three rows. For each swatch we take the median red, green and blue values in a 5 × 5 area at the centre of the stroke.

The Paper Pro draws the last four highlighter swatches in green, cyan, magenta and yellow. The [native librm_lines renderer](https://github.com/RedTTGMoss/librm_lines/blob/ccdd08bfdaf46b40d481c5ca71357b1a078b874f/rm_lines/headers/renderer/rm_lines_stroker/rm_pens/colors.h#L24-L32) uses red for highlighter colours it doesn’t recognise.

## Run the benchmark

From the root of the [weft repository](https://github.com/bxff/weft), run the following commands with [Bun](https://bun.sh/). The test includes the notebook files and tablet captures, so you can run it without a tablet or an account.

```sh
bun install --frozen-lockfile
bun run bench:ink
```

The script renders all 14 `.rm` files with the [ink renderer](https://github.com/bxff/weft/tree/c7d10244c69aeb90eccc51595282744131dc59ac/packages/rm-ink/src/paper-pro) we use in the browser. It compares the result and the saved librm_lines and rmc images with the Paper Pro captures. Each page counts once, even when the tables show several details from it. A match means every RGB value in the captured area agrees at 1×. Zooming in here enlarges the saved images.

To regenerate all three renders, follow the [build instructions](https://github.com/bxff/weft/tree/7d443510fccbbc00998fa6b8f8d0da78c49209a4/apps/web/bench/ink-parity#rebuild-the-other-renders) and run `bun run bench:ink --rebuild /path/to/librm_lines.dylib`. If you have a Paper Pro, you can also [check your own captures](https://github.com/bxff/weft/tree/7d443510fccbbc00998fa6b8f8d0da78c49209a4/apps/web/bench/ink-parity#check-your-own-tablet-captures) against the published references.

## How we made the comparison

We opened the same strokes on a Paper Pro running firmware 3.29.1.0 and in each renderer, with the same page position, zoom and white background. The tablet capture comes from the display buffer before the e-ink screen refreshes.

For [librm_lines](https://github.com/RedTTGMoss/librm_lines/tree/ccdd08bfdaf46b40d481c5ca71357b1a078b874f) we used the native C++ renderer with antialiasing off, as in its [interactive viewer](https://github.com/RedTTGMoss/librm_lines/blob/ccdd08bfdaf46b40d481c5ca71357b1a078b874f/tests/interactive_test.py#L386). For [rmc](https://github.com/ricklupton/rmc/tree/d140843eca0eed59a1211b26560a01cd530bcd65) we converted the SVG export to a PNG with CairoSVG.

The result covers handwritten ink. **Typed text** can look different because we use [Noto Sans and Noto Serif](/licenses/noto.txt) in the browser. Their licence lets us distribute them with weft. We don’t bundle the tablet’s fonts.

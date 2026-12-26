---
title: Ink rendering on Paper Pro
description: How weft draws the strokes in a .rm file and how to compare them with the same page on a reMarkable Paper Pro.
---

In the [July demo at Local-First Conf](https://youtu.be/k2P8q1dIYzI?t=363), we laid a page from weft over a PDF from the tablet. The handwriting lined up. Zoom in on a pencil stroke, though, and you could see where weft had filled in the gaps between the grains.

When we rewrote the renderer in December, we wanted **every pixel of ink to match the reMarkable**. That meant working out which parts of a stroke the tablet leaves blank, down to the specks of paper inside a pencil line.

weft now renders the ink on all 14 pages in our [public benchmark](#run-the-benchmark) with **100% accuracy** at 1× zoom on Paper Pro.

## Compare the renders

The [Writing Tools Test video](https://www.youtube.com/watch?v=Td7UtBN4N20&t=10s) shows a handwritten page with the name of each pen written in that pen. Start with the loop of the “p” in *pencil*. The first column shows the tablet screen. The next two show how weft draws the same word today and how it drew it in July.

Select a render to compare it with the tablet. Drag or zoom either image to move both together. Choose **Show all** to inspect the same detail in every renderer.

<!-- ink-comparison -->

## How a pencil stroke gets its grain

A pencil stroke in a `.rm` file is a sequence of samples. Each sample records where the pen was, how hard you pressed, the width of the stroke, and the speed and direction of the pen.

The July renderer traced the outline of the stroke and filled it in. That worked well for a solid line. For a light pencil stroke, the tablet leaves most of the paper showing.

Look at **Pencil pressure**. As the pressure increases from left to right, the black grains get closer together. The [pencil renderer](https://github.com/bxff/weft/blob/c7d10244c69aeb90eccc51595282744131dc59ac/packages/rm-ink/src/paper-pro/pencil-stroke.ts) uses pressure to decide how much of the paper to cover. It uses the position on the page to decide where each grain falls. Open the page again and the grains land in the same places.

## Which stroke goes on top?

In **Ballpoint**, the green curve on the left went down first. A pink highlighter crosses it. On the right we drew the highlighter first, then the same green curve. Follow one of the thin lines through the pink band to see how the colour changes.

The order matters even when one of the pens is white. In **White ink**, a white pencil crosses a blue line on the left. You can still see blue through the grain. A white marker covers the line on the right.

In **Colour palette**, each row uses one colour. From left to right, the tools are mechanical pencil, marker, shader and highlighter. The [homepage](/#ink) shows the last two columns for green, cyan, magenta and yellow.

## Run the benchmark

From the root of the [weft repository](https://github.com/bxff/weft), run the following commands with [Bun](https://bun.sh/). The test includes the notebook files and tablet captures, so you can run it without a tablet or an account.

```sh
bun install --frozen-lockfile
bun run bench:ink
```

The test opens each `.rm` file, draws the page with the same [ink renderer](https://github.com/bxff/weft/tree/c7d10244c69aeb90eccc51595282744131dc59ac/packages/rm-ink/src/paper-pro) we use in the browser and checks the result against a capture from the Paper Pro display buffer. It checks the entire captured area, including the parts outside the detail shown in the table. Zooming in here enlarges the saved images.

The first nine rows come from [Rick Lupton’s Writing Tools Test](https://github.com/ricklupton/rmc/blob/d140843eca0eed59a1211b26560a01cd530bcd65/tests/rm/writing_tools.rm). The other 13 pages isolate individual pen behaviours. Our private benchmark also covers changes in zoom, pen angle and page orientation.

## How we made the comparison

We opened the same strokes on a Paper Pro running firmware 3.29.1.0 and in each renderer, with the same page position, zoom and white background. The tablet capture comes from the display buffer before the e-ink screen refreshes.

We ran the archived July version of weft in Chrome. For [librm_lines](https://github.com/RedTTGMoss/librm_lines/tree/ccdd08bfdaf46b40d481c5ca71357b1a078b874f) we used its C++ renderer. For [rmc](https://github.com/ricklupton/rmc/tree/d140843eca0eed59a1211b26560a01cd530bcd65) we converted the SVG export to a PNG with CairoSVG. The files in `apps/web/bench/ink-parity` include the saved renders and instructions for rebuilding the two open-source comparisons.

The result covers handwritten ink. **Typed text** can look different because we use [Noto Sans and Noto Serif](/licenses/noto.txt) in the browser. Their licence lets us distribute them with weft. We don’t bundle the tablet’s fonts.

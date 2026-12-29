---
title: One line too many
date: 2026-12-28
description: We erased one line of typed text and a pencil stroke moved up two. How we test handwriting that follows text in weft.
coverAlt: Nineteen copies of 日 fill most of four rows. The twentieth sits on a line of its own.
---

In one of our [weft](/) tests we typed 日 five times in a notebook and made the column just wide enough to fit all five. Then we added another fifteen, with no spaces or line breaks.

We erased the first five characters. A pencil stroke at the end of the paragraph moved up **two lines**.

![Twenty copies of 日 took five lines. After we erased the first five, the remaining fifteen took three.](../figures/ink-wrap.svg)

Look at the last character, in blue. How did the same five characters fit together on the third line when they wouldn’t fit on the fourth?

A reMarkable can attach a group of pen strokes to a character or to the end of the text. When you open the notebook in a browser, we have to work out where the text wraps before we can draw your handwriting. In our test the stroke follows the baseline of the last character.

## How wide is the fourth line?

Our [test](https://github.com/bxff/weft/blob/ccb6e6459e33c6285d8555a5e0a5667cf0d2c66b/apps/web/bench/ink-parity/text-history.test.ts) runs without a browser. When a character is missing from our font tables, we estimate its width from the font size. In this case each 日 takes up 17.6 units. Five take up 88.

We used to keep a running total as we measured the paragraph. We could find the width of any part of it with one subtraction. For the fourth line, that’s the width of all twenty characters less the width of the first fifteen.

Here’s the arithmetic in JavaScript.

```text
  352.00000000000006
− 263.99999999999994
  ──────────────────
   88.00000000000011
```

The column had room for 88. The rounding error cost us a whole line.

In Chromium we tried the same experiment with ก. We used the width Chromium measured for three copies of the letter. Twenty-one copies took nine lines.

[We now measure from the start of each line](https://github.com/bxff/weft/blob/ccb6e6459e33c6285d8555a5e0a5667cf0d2c66b/apps/web/src/lib/tldraw/text-metrics.ts). We keep a second total for the current word in case it has to move to the next line. The same twenty-one characters take seven lines.

## The g in Testing

Here’s a [page from our browser tests](https://github.com/bxff/weft/blob/ccb6e6459e33c6285d8555a5e0a5667cf0d2c66b/e2e/editor.spec.ts). It contains the word `Testing`, a newline, the letter Z and a short pen stroke beside the Z. We’ve drawn the stroke in blue.

![Before the fix the g wrapped and Z fell below the stroke. After the fix Z sits beside the stroke.](../figures/ink-column.svg)

This time the stroke stayed exactly where we wanted it. The text moved.

At this size in Noto Sans, `Testing` measures 110.4375 units. The column has four units of padding on each side. We saved a width of `118.4375` in the notebook.

The code placing the stroke read that width from the file. The editor converted it to canvas coordinates and back. It got `118.43749999999999`. Given those two widths, the very same line breaker put the Z on two different lines.

The file stores the width as a 32-bit float. Rounding the editor’s answer back to that precision recovers the original width. In the test we now type a W before the T, watch the Z and the stroke move down together, then undo the edit to bring them both back.

## How tall is a line?

For body text, two wrapped lines have baselines 45.546875 units apart. Press Enter instead and the next paragraph starts 69.546875 units below the first. That extra 24 matters when you change the width of a column. A wrap can disappear. An Enter stays in the file.

The two columns in the drawing above are separate copies of the same page. A native text block has a position and a width. We lay it out again when either changes. The height comes from the rows we get. A heading with 64-unit type has a line spacing of 76. The gap from a heading to the next paragraph depends on both styles.

A list also changes how much of the column we can use. A plain line starts four units in. In our [indented list example](https://github.com/bxff/weft/blob/ccb6e6459e33c6285d8555a5e0a5667cf0d2c66b/apps/web/src/lib/tldraw/text-metrics.ts), the first level starts at 52 and the next at 100. On one page we found both an indent and a heading size on the same paragraph. Reading the heading first moved the attached ink down by 30.453125 units. The tablet used the first of the two properties in the file. We keep both, so you can still edit them.

Measuring the letters takes a little more work. A font gives us an *advance*, the distance to move the pen before drawing the next glyph. Shaping can turn two characters, like `fi`, into one glyph. We still need to know which character the handwriting belongs to. And if the font has no glyph for a character, the font we use in its place can have a taller ascent or a deeper descent.

We saw this on a page with 東京 at the start of a narrow paragraph. The browser and tablet agreed on where the words broke. They disagreed on the height of the line with 東京. Every word below it and a short pen stroke at the end moved together. We can [test that calculation](https://github.com/bxff/weft/blob/ccb6e6459e33c6285d8555a5e0a5667cf0d2c66b/apps/web/bench/ink-parity/staged-text.ts) with made-up font metrics. Getting the baseline right still leaves us with the separate job of drawing the glyph.

## Press Enter twice

We typed `ALPHA` and attached a short line to the end of the text. We pressed Enter four times in the browser and then pressed Backspace four times. We saved the page after each key and opened the saved pages on a Paper Pro running 3.29.1.0.

The first Enter left the line where it was. The second moved it down by exactly one paragraph.

| Enters after ALPHA | Group offset, Y |
| --- | ---: |
| 0 | 267.59375 |
| 1 | 267.59375 |
| 2 | 337.140625 |
| 3 | 406.6875 |
| 4 | 476.234375 |

In the file, a newline opens a paragraph. For the purpose of placing the stroke, the newline sits at the end of the preceding line. The first one is still beside the A. The second one is on the blank line below it. Backspace took us back up the table in reverse order.

The pen samples were `(40, 40)` and `(52, 52)` in every file. The group kept the same anchor, `0:281474976710655`, which means the end of the text. A type 2 anchor keeps its horizontal origin, here −464. A type 1 anchor follows the text in both directions. The [anchor calculation](https://github.com/bxff/weft/blob/ccb6e6459e33c6285d8555a5e0a5667cf0d2c66b/apps/web/src/lib/tldraw/text-anchor-layout.ts) adds the group offset when placing the ink. At two Enters the first point is at Y = 377.140625 on the page.

We measured the offsets in tablet PDF exports. Our [browser test](https://github.com/bxff/weft/blob/ccb6e6459e33c6285d8555a5e0a5667cf0d2c66b/e2e/editor.spec.ts#L332) checks the movement to the nearest 1/64 of a notebook unit and reads the saved points back after every edit.

We also compared screen captures for zero through three Enters. With the tablet fonts loaded locally, the four test regions matched on both visits. With the Noto fonts we ship, each region differed at 689 pixels. The stroke was in the right place in both builds. We keep the tablet fonts out of the repository.

## What can we check without a tablet?

Comparing the text with the stroke would have caught the second bug. It would have missed the first. Both parts of weft agreed that the paragraph needed five lines.

Try removing the first line of a paragraph, keeping the same column width and text style. The remaining lines should still break in the same places and have the same widths. We can check that without knowing how wide 日 is.

One of the first failures we found this way was a line that measured `206.85000000000014` units with the previous line present and `206.84999999999997` without it. Both round to 206.85. The example with 日 shows how a difference that small can move a pencil stroke.

Our [fuzzer](https://github.com/bxff/weft/blob/ccb6e6459e33c6285d8555a5e0a5667cf0d2c66b/apps/web/bench/ink-parity/text-history.ts) tries this when removing the first line leaves the same shaping context and the same places to break a line. It also edits two copies of the page. It might paste a word into one and type it a character at a time into the other. It saves and reopens the second copy after each edit. Along the way it can change the font size, move the column or erase the character a stroke follows.

We keep the whole sequence of edits the first time we reach a branch in the code. We also [count visits](https://github.com/bxff/weft/blob/ccb6e6459e33c6285d8555a5e0a5667cf0d2c66b/apps/web/bench/ink-parity/feedback.ts). A paragraph that wraps twice can be worth keeping even if we’ve already seen one that wraps once. The fuzzer picks from these sequences and adds, drops or reorders edits.

When a check fails, we try removing edits and individual characters. We keep a shorter example if it still fails the same check.

To reproduce the layout checks, start at the root of [the revision used here](https://github.com/bxff/weft/tree/ccb6e6459e33c6285d8555a5e0a5667cf0d2c66b). The two tests check the first two Enters and the four identical lines. The last command generates 128 edit histories.

```sh
bun install --frozen-lockfile
bun test apps/web/bench/ink-parity/text-history.test.ts -t 'terminal Enters|four identical lines'
bun run bench:ink:explore --text --seed 7 --runs 128
```

For the [full browser sequence](https://github.com/bxff/weft/blob/ccb6e6459e33c6285d8555a5e0a5667cf0d2c66b/e2e/editor.spec.ts#L332), build the editor and run the Playwright test with Chromium installed. It uses a disposable notebook and the recorded offsets above. It doesn’t connect to a tablet.

```sh
sh device/revisions/build.sh
bun run --cwd apps/web build
bunx playwright test e2e/editor.spec.ts -g 'successive terminal Enters'
```

## Forty-seven pixels in one letter

We took six histories the fuzzer had kept and opened both copies of each page on a Paper Pro. We opened those same twelve files in Chromium. The two ways of making each page agreed with each other. On ten of the twelve pages weft disagreed with the tablet.

One of the words we typed was `office` followed by a soft hyphen and `line`. After a few more edits, `linAV` sat at the start of a row. All 47 pixels that differed on that page were in the i.

The pen for the i was at X = 1052.9784 on the screen. We keep six bits for the fraction. Multiply .9784 by 64 and you get 62.6176. We rounded to 63. Our [glyph cache](https://github.com/bxff/weft/blob/754f3de5eb7d282dc08022d751cd668f08500e45/apps/web/src/lib/tldraw/native-glyph-raster.mjs) adds one before it divides by 16 to pick one of four positions between pixels. That one extra unit tipped the letter into the next pixel. Dropping the fraction left us at 62, on the last quarter of the current pixel.

We also found a bullet that followed the taller first line of Thai text down the page. On the tablet the bullet stayed on the baseline of the list font. Our local font setup had another problem. It loaded a Hebrew face at weight 100, the default built into the font. The text needed 400.

After those fixes and a change to where a visible hyphen goes on a right-to-left line, both visits to all twelve pages matched in the area we measured. We used the tablet fonts and a local shaping and rasterisation build for that comparison. With the fonts we ship, all twelve pages differed.

You can [save the histories and their pages](https://github.com/bxff/weft/blob/754f3de5eb7d282dc08022d751cd668f08500e45/apps/web/bench/ink-parity/README.md) at the revision we tested. We used iterations 2, 22, 25, 32, 33 and 34.

```sh
bun run bench:ink:explore --text --seed 44761 --runs 80 --pages /tmp/ink-pages
bun run bench:ink:explore --replay /tmp/ink-pages/000002.json
```

## Turn the page and come back

We opened 83 pages on the Paper Pro and walked back through them in reverse order. With the tablet fonts loaded locally, the browser matched all 83 pages going forward. On the way back it missed three.

We moved those three pages to the middle of another notebook. All three matched. Now a different page was off by 141 pixels.

What the four pages had in common was the turn. Open A, go to B and turn straight back to A. Now try A, B, C, B, A. On the last visit to A you can get a different picture. The pen samples in the file are identical.

We drew a stroke across the edge of a text column and moved the column. The part of the stroke that changed moved with the edge. We could reproduce the difference by [painting the column separately](https://github.com/bxff/weft/blob/3e11b30f333598000bf81abc40ce35781c0b2c1b/apps/web/src/lib/tldraw/return-ink.ts) on the immediate turn back.

On one page the first sample of a brush stroke lands at x = 689 on the screen. The tile we usually draw it on starts at −6. That puts the sample 695 pixels into the tile. The text column starts at 626, so the same sample lies just 63 pixels into the column. We use those local coordinates to look up the brush texture. The stroke stays put and the grain changes.

Our first try fixed the brush and broke five pencil strokes. The pencil keeps its own starting point for the grain. In [the small test](https://github.com/bxff/weft/blob/3e11b30f333598000bf81abc40ce35781c0b2c1b/apps/web/src/lib/tldraw/return-ink.test.ts), all 141 pixels that change belong to the brush. You can run it at [this revision](https://github.com/bxff/weft/tree/3e11b30f333598000bf81abc40ce35781c0b2c1b) without the tablet fonts.

```sh
bun test apps/web/src/lib/tldraw/return-ink.test.ts
```

We kept the order of the visits in the benchmark. Across 16 runs we turned straight back 118 times. The tablet changed the image on 113 of those turns. With the private fonts the browser matched the measured part of the page on all 435 visits, including the five turns where nothing changed. We measured settled pages in landscape at 1× on Paper Pro 3.29.1.0 and left out the toolbar.

## The missing italics

We had 60 saved examples of text formatting from a reMarkable and ten more that varied the order of the formatting marks. On each page we inserted a letter, saved, reopened, erased the letter and reopened again. We tried this near the beginning, in the middle and at the end. All 210 checks passed.

We also checked the starting point against PDFs from the tablet. In eight of the 60 examples, weft had lost the italics before we typed anything.

On one page the tablet showed 17 ordinary characters followed by 87 in italics. We read 104 ordinary characters, edited them and faithfully restored all 104 ordinary characters.

Italics have an opening and a closing mark. This [closing mark](https://github.com/bxff/weft/blob/ccb6e6459e33c6285d8555a5e0a5667cf0d2c66b/packages/rm-format/src/text-doc.ts) pointed back to a missing ID. We’d ignored it and, with it, the opening mark. The mark had sequence number 301. When the missing ID had number 300, the tablet kept the italics. With 301 or 302 it dropped them. We now handle that distinction for a pair that closes at the very end of the text. All 70 examples agree with the saved results.

The formatting examples are private. For handwriting, you can run the same kind of check against the [captures from the tablet](/docs/ink-parity#run-the-benchmark) in the repository.

Saving and reopening a page tells us whether we changed it. It can’t tell us whether we read it correctly the first time.

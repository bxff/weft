---
title: One line too many
date: 2026-12-27
description: We erased one line of typed text and a pencil stroke moved up two. How we test handwriting that follows text in weft.
coverAlt: Nineteen copies of 日 fill most of four rows. The twentieth sits on a line of its own.
---

In a test for [weft](/), we typed 日 five times in a notebook and made the column just wide enough to fit all five. Then we added another fifteen, with no spaces or line breaks.

We erased the first five characters. A pencil stroke at the end of the paragraph moved up **two lines**.

![Twenty copies of 日 took five lines. After we erased the first five, the remaining fifteen took three.](../figures/ink-wrap.svg)

Look at the last character, in blue. How did the same five characters fit together on the third line when they wouldn’t fit on the fourth?

A reMarkable can attach a group of pen strokes to a character or to the end of the text. When you open the notebook in a browser, we have to work out where the text wraps before we can draw your handwriting. In our test the stroke follows the baseline of the last character.

## How wide is the fourth line?

Our [test](https://github.com/bxff/weft/blob/main/apps/web/bench/ink-parity/text-history.test.ts) runs without a browser. When a character is missing from our font tables, we estimate its width from the font size. In this case each 日 takes up 17.6 units. Five take up 88.

We used to keep a running total as we measured the paragraph. We could find the width of any part of it with one subtraction. For the fourth line, that’s the width of all twenty characters less the width of the first fifteen.

Here’s the arithmetic in JavaScript.

```text
  352.00000000000006
− 263.99999999999994
  ──────────────────
   88.00000000000011
```

The column had room for 88. The rounding error cost us a whole line.

We tried the same experiment with real font measurements in Chromium. On our machine, three copies of ก fit on a line. Twenty-one copies took nine lines.

[We now measure from the start of each line](https://github.com/bxff/weft/blob/main/apps/web/src/lib/tldraw/text-metrics.ts). We keep a second total for the current word in case it has to move to the next line. The same twenty-one characters take seven lines.

## The g in Testing

Here’s a [page from our browser tests](https://github.com/bxff/weft/blob/main/e2e/editor.spec.ts). It contains the word `Testing`, a newline, the letter Z and a short pen stroke beside the Z. We’ve drawn the stroke in blue.

![Before the fix the g wrapped and Z fell below the stroke. After the fix Z sits beside the stroke.](../figures/ink-column.svg)

This time the stroke stayed exactly where we wanted it. The text moved.

At this size in Noto Sans, `Testing` measures 110.4375 units. The column has four units of padding on each side. We saved a width of `118.4375` in the notebook.

The code placing the stroke read that width from the file. The editor converted it to canvas coordinates and back. It got `118.43749999999999`. Given those two widths, the very same line breaker put the Z on two different lines.

The file stores the width as a 32-bit float. Rounding the editor’s answer back to that precision recovers the original width. In the test we now type a W before the T, watch the Z and the stroke move down together, then undo the edit to bring them both back.

## What can we check without a tablet?

Comparing the text with the stroke would have caught the second bug. It would have missed the first. Both parts of weft agreed that the paragraph needed five lines.

Try removing the first line of a paragraph, keeping the same column width and text style. The remaining lines should still break in the same places and have the same widths. We can check that without knowing how wide 日 is.

One of the first failures we found this way was a line that measured `206.85000000000014` units with the previous line present and `206.84999999999997` without it. Both round to 206.85. The example with 日 shows how a difference that small can move a pencil stroke.

Our [fuzzer](https://github.com/bxff/weft/blob/main/apps/web/bench/ink-parity/text-history.ts) tries this on every paragraph that wraps. It also edits two copies of the page. It might paste a word into one and type it a character at a time into the other. It saves and reopens the second copy after each edit. Along the way it can change the font size, move the column or erase the character a stroke follows.

We keep the whole sequence of edits the first time we reach a branch in the code. We also [count visits](https://github.com/bxff/weft/blob/main/apps/web/bench/ink-parity/feedback.ts). A paragraph that wraps twice can be worth keeping even if we’ve already seen one that wraps once. The fuzzer picks from these sequences and adds, drops or reorders edits.

When a check fails, we try removing edits and individual characters. We keep a shorter example if it still fails the same check.

From the root of the [repository](https://github.com/bxff/weft), you can run the five-character test and then try 128 generated sequences.

```sh
bun install --frozen-lockfile
bun test apps/web/bench/ink-parity/text-history.test.ts -t 'four identical lines'
bun run bench:ink:explore --text --seed 7 --runs 128
```

## The missing italics

We had 60 saved examples of text formatting from a reMarkable and ten more that varied the order of the formatting marks. On each page we inserted a letter, saved, reopened, erased the letter and reopened again. We tried this near the beginning, in the middle and at the end. All 210 checks passed.

We also checked the starting point against PDFs from the tablet. In eight of the 60 examples, weft had lost the italics before we typed anything.

On one page the tablet showed 17 ordinary characters followed by 87 in italics. We read 104 ordinary characters, edited them and faithfully restored all 104 ordinary characters.

Italics have an opening and a closing mark. This [closing mark](https://github.com/bxff/weft/blob/main/packages/rm-format/src/text-doc.ts) pointed back to a missing ID. We’d ignored it and, with it, the opening mark. The mark had sequence number 301. When the missing ID had number 300, the tablet kept the italics. With 301 or 302 it dropped them. We now handle that distinction for a pair that closes at the very end of the text. All 70 examples agree with the saved results.

The formatting examples are private. For handwriting, you can run the same kind of check against the [captures from the tablet](/docs/ink-parity#run-the-benchmark) in the repository.

Saving and reopening a page tells us whether we changed it. It can’t tell us whether we read it correctly the first time.

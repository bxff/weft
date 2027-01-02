---
title: Sync benchmarks
description: Follow each edit from the last browser input through the tablet’s reload signal. See which edits rebuilt a page and what the stock editor did next.
---

## How long you wait after an edit

Across the same 32 commands, the median wait was **139 ms on Mako page 1** and **247 ms on LIB rMLines page 47**. The p95 times were 233 and 343 ms, respectively. The pages start with 3,287 and 4,211 strokes. LIB has six times as many recorded pen samples.

The clock starts at pointer release, the paste event or the final key command. It stops at the tablet’s D-Bus signal to the stock editor. Choose a bar to see the same edit in both runs. The time between the first and final input includes pauses and browser work while the action is in progress.

**Follow one erase.** In the [walkthrough below](#where-one-erased-stroke-went), one stroke disappears. See what took 112.6 ms, what ran at the same time and which work looks unnecessary.

<!-- sync-chart:usb -->

## Where one erased stroke went

On Mako, the pen drew a stroke in edit 2. In edit 13 the eraser crossed that stroke. **3,339 visible strokes became 3,338.** The tablet file kept the stroke’s number, so a second device can tell that someone erased it. The record that used to describe the stroke shrank from 517 to 29 bytes.

**Why did removing 488 bytes take 112.6 ms?** The browser had to name the stroke and keep a copy of the edit for offline use. It also did something expensive. It searched the page for other possible deletions, made a new copy of the page and then worked out how little of it to send. The tablet received the change and made its own copy for the stock editor.

This is **Packed samples · Mako p1 · Erase #13**. The eraser moved for 72.8 ms before release. Start a stopwatch at release. The following times all belong to that one erase.

| Time since release | What has happened |
| --- | --- |
| 0 ms | You lift the eraser. The browser has received the event. It still has to finish the command and save it. |
| 51.3 ms | The browser has saved the edit locally and starts sending 2,197 bytes. |
| 57.2 ms | The relay has stored it and alerted the tablet. The tablet starts reading. |
| 112.6 ms | The tablet has installed a 1,540,960-byte page. A listener hears Weft ask the stock editor to reload it over D-Bus. |
| 138.1 ms | Weft has recorded that it sent the reload. A separate listener timed the message. The stock editor did not open this test page. |

From first touch to the signal took **185.4 ms**. Neither the signal nor the later receipt tells us when you saw ink disappear on the screen.

<details>
<summary>1. How did the browser know what to erase? · 24.2 ms</summary>

**Handle input · 7.2 ms.** The eraser operates on shapes on the canvas. When you lift it, tldraw finishes the gesture and reports the changes. Weft collects which shapes went away. This clock includes waiting for the browser to run that code. One display check over 3,287 existing strokes took 2.1 ms inside this interval. The remaining 5.1 ms was not separately attributed.

**Schedule save · 0 ms.** This label covers two different waits. A new change can wait for an earlier one. On this erase Weft had already written the large page in memory. It gave the browser a chance to run other work before checking the result. That pause rounded to zero. Grouping eraser movements until release happens earlier.

**Project edits · 17 ms.** The canvas says “shape gone”. The tablet needs “remove the stroke with this author and number”. Weft keeps a list connecting browser shapes to tablet marks. For example, a single rectangle can stand for an outline and several fill strokes.

This stroke was drawn in the browser. Weft found the shape on its list. It also walked the tablet page looking for separately drawn handwriting to remove. That search found nothing. It ran inside these 17 ms. The trace doesn’t isolate the search from the rest of the conversion.

</details>

<details>
<summary>2. Why are there two queues? · 2.5 ms</summary>

**Join save queue · 0.4 ms.** Imagine drawing a stroke and erasing it immediately. The first save may still be assigning the stroke its final number. The page editor finishes that save first. Even an empty queue has to give the browser a turn to start the next job.

**Queue and lock · 2.1 ms.** The page now hands its change to the notebook. Other pages and commands can write to the same notebook. The notebook orders those writes. The browser also checks that another tab isn’t replacing the encryption key. Ordinary saves can share that permission. The lock callback ran 2.1 ms after the request. That doesn’t establish that another tab blocked it.

These are two places where work can wait. There is still only **one local save**. If the notebook writer could own all the ordering, we could remove a handoff. This trace puts a small upper limit on the gain for this erase.

</details>

<details>
<summary>3. Why read a page that’s already on screen? · 19.9 ms</summary>

The screen has shapes you can select. The tablet file has pen samples, layers, author numbers, erased records and ordering information. Drawing the visible shapes back into a blank file would lose information. Weft starts from the last saved file instead.

**Read page · 7.6 ms.** Get the saved page and the links between shapes and strokes from this browser. Read the native records into a draft that can be edited. Fetching those two inputs together took 0.3 ms. Parsing the whole file and checking its text took 7.3 ms. The browser already had the bytes.

**Prepare page · 0.4 ms.** Check that Weft can preserve the starting file and prepare the records needed for the edit. This row combines several small visits to that code.

**Allocate IDs · 1.5 ms.** The erased stroke keeps its number. The save itself needs a fresh number so a retry can be recognized. Weft also manages counters for new marks. Two tabs must never spend the same number on different edits.

**Apply changes · 9.2 ms.** Remove the shape’s link, replace its stroke with the short deletion record and produce a complete tablet file in memory. Preparing the draft took 1.7 ms. Reading the shape links and applying the erase took 3.1 ms, including an index over every native record. Writing the links took 0.1 ms. Writing the complete page took 4.3 ms.

**Check native page · 1.2 ms.** Check that the result still describes a supported page. Where Weft can prove a complete record stayed unchanged, it can use the previous check.

The expensive design choice is making a full file in the browser even though the outgoing change is small. The browser needs to preserve all the original information. It could keep the original records plus the replacement and assemble the file when someone needs it.

</details>

<details>
<summary>4. What survives if I close the tab now? · 4 ms</summary>

**Prepare and seal · 1.6 ms.** Work out which records changed, encode the difference, compress it when helpful, encrypt it and sign it. A receiving device can verify who wrote the change. The relay can’t read the drawing.

**Local storage · 1.1 ms.** Commit the encrypted save, its number and a reminder to upload it together in the browser’s IndexedDB database. Once committed, the edit can survive closing the tab before the tablet connects.

**Replay locally · 0.4 ms.** Add the saved change to the browser’s working history. The next command can now start from the page with the stroke erased.

**Check and rebind · 0.9 ms.** Match the canvas to the accepted version. For example, another tab may have taken a provisional number, so a new stroke needs its final number before the next move.

The logger recorded 16 intervals. The table combines repeated steps into 14 rows that add to 50.6 ms. The observed browser time was 51.3 ms. The local logger can start after the input event. Upload can start inside the final local callback. No measurable part of the outbox check overlapped it here. We leave the 0.7 ms difference visible.

</details>

<details>
<summary>5. What did the browser send and what did the relay do? · 5.9 ms to the receiver</summary>

The **outbox** is the list of locally saved changes still awaiting confirmation. This edit waited 0 ms for an earlier upload. Weft checked the pending save against the known notebook and folder versions (**0.4 ms** including 0.2 ms checking local progress and 0.2 ms preparing the one pending save), then checked permission to send (**0.2 ms**). Both happen before upload starts, inside the browser interval above.

- **0.4 ms** for the request to reach the relay handler.
- **2.7 ms** for the relay to check access and signatures, see whether this numbered save was already stored, save the encrypted bytes in PostgreSQL and alert readers. It can group neighboring saves into one database row. It never opens the page or sorts the ink.
- **2.9 ms** from that alert until the tablet started its read.

The unrounded intervals total 5.9 ms. Meanwhile, **Await response** measured 3.5 ms until the browser could handle the reply. Reading it took another 0.1 ms. The tablet doesn’t need permission from that callback. Adding the reply wait to the 5.9 ms would count some of the same time twice.

</details>

<details>
<summary>6. Why does the tablet write more than one thing? · 55.3 ms</summary>

Imagine the tablet loses power while changing the file. On restart it needs to know **which edits it received**, **what it was replacing** and **what the stock editor can open**. Those are three different questions.

**Get the change · 8.8 ms.** Ask for the missing save, read the reply and check that the signed bytes belong to this notebook.

**Remember the edit · 14.2 ms.** The **journal** is Weft’s history on the tablet. It holds the signed erase even if installing the page is interrupted. Weft checks and records the erase, then waits for the tablet to make the history durable. While that happens, it can produce the new page. Building this one took 2.2 ms inside the other work. It kept the previous ordering of the ink.

**Make sure it is safe to install · 2.3 ms.** Check that the page and its attachments are available. Hand it to the part of Weft that works with the stock editor’s files and identify which files need replacing.

**Check the old file and prepare its replacement · 20.1 ms.** A pen stroke may have been saved on the tablet since Weft last looked. Weft checks the current file and records what it plans to replace, so an interrupted installation can be recovered.

At the same time, **Prepare file on worker** means a second thread writes the new page under a temporary name and waits for storage to confirm it. That took 16.6 ms. The helper finished about 1.8 ms before Weft finished writing its recovery instructions. Collecting the helper’s result took **0.08 ms**. This is what “overlapping work” means. The main clock already includes all 16.6 ms. Adding them again would count the same time twice.

**Put the file in place and tell the editor · 9.9 ms.** Switch the file name to the completed copy, make that switch durable, check the installed bytes and check for ongoing pen activity. Send the reload signal. Weft records the reload another 25.6 ms later. The signal is where this measurement stops.

</details>

## Why an erase could take a second

Draw one stroke on a lower layer of LIB and erase it. For the stroke to sit **under** existing handwriting, the browser hands drawing to tldraw. Once you erase it, Weft can show the original ink together on one canvas again.

Two things were expensive. First, even when Weft knew the erased shape’s strokes, it also opened the whole page to search for deleted tablet handwriting. It now checks the links to tablet marks first. It still reads a mark’s original pen samples when Undo might need them. This removed most of the time in **Project edits**. It barely changed the full delay on LIB.

The bigger problem showed up under **Queue and lock**. The browser had to finish preparing a frame before it could call Weft back. In one separate Chromium trace, updating the drawing layers took **974 ms**. The canvas still held the exact old picture. Weft was making the graphics processor draw it again.

Weft now checks the strokes in order, their positions, colors, the view, the dimensions and the graphics context. If they still match, it shows the preserved canvas. Changing a stroke or moving the camera forces fresh pixels. A separate test moves a stroke while this canvas is hidden, brings it back and checks every pixel against a new drawing at the same view.

**Why the big saving is missing from the chart above.** The 32 commands start with a pasted label. That label remains between layers when you erase the pen stroke. The browser still needs to draw those layers separately. The following test starts with the unedited page each time it opens the notebook.

From pointer release until the browser starts uploading, in milliseconds. Each row has 10 observations per build. The first two columns of numbers cover that full interval. The last two are medians inside it. With 10 observations the p95 is the maximum.

| Starting page and action | Browser median | Browser p95 | Project edits | Queue and lock |
| --- | ---: | ---: | ---: | ---: |
| Mako pen | 54.8 → 53.9 | 103.8 → 103.6 | 0.2 → 0.2 | 12.6 → 12.3 |
| Mako erase | 53.9 → 51.1 | 93.5 → 83.4 | 16.1 → 0.1 | 2.0 → 10.2 |
| LIB pen | 74.4 → 77.1 | 128.4 → 142.5 | 0.2 → 0.2 | 14.4 → 13.4 |
| LIB erase | 1,117.8 → 76.5 | 1,184.2 → 107.3 | 10.0 → 0.1 | 982.2 → 19.9 |

<details>
<summary>Show all 80 browser measurements in milliseconds</summary>

Each cell compares the earlier build on the left with the revised build on the right. We ran five pen and erase pairs in each session. The earlier build went first in session 1. The revised build went first in session 2.

| Trial | Mako pen | Mako erase | LIB pen | LIB erase |
| --- | ---: | ---: | ---: | ---: |
| 1 · 1 | 103.8 → 103.6 | 93.5 → 81.8 | 128.1 → 136.3 | 1,184.2 → 107.3 |
| 1 · 2 | 54.4 → 58.3 | 57.8 → 55.4 | 80.1 → 80.9 | 1,118.4 → 76.1 |
| 1 · 3 | 54.0 → 53.7 | 52.4 → 51.9 | 73.9 → 72.4 | 1,155.4 → 74.6 |
| 1 · 4 | 55.2 → 53.7 | 54.2 → 51.1 | 80.0 → 77.5 | 1,060.6 → 99.1 |
| 1 · 5 | 50.3 → 55.6 | 54.9 → 43.9 | 67.3 → 74.2 | 1,163.9 → 72.1 |
| 2 · 1 | 103.0 → 99.3 | 85.2 → 83.4 | 128.4 → 142.5 | 1,117.2 → 102.0 |
| 2 · 2 | 51.5 → 52.4 | 46.7 → 45.1 | 74.9 → 80.2 | 1,095.1 → 77.8 |
| 2 · 3 | 56.2 → 54.2 | 45.7 → 45.5 | 70.0 → 73.9 | 1,069.3 → 76.8 |
| 2 · 4 | 47.2 → 53.4 | 53.6 → 51.2 | 71.1 → 74.2 | 1,129.5 → 74.2 |
| 2 · 5 | 56.4 → 50.6 | 52.3 → 46.6 | 68.8 → 76.6 | 1,098.9 → 73.4 |

</details>

We used Chromium and a local signed relay. Every pen stroke had to add exactly one unique mark, each erase had to restore the original strokes in order with identical samples, and a fresh browser had to recover the last file byte for byte. This test stops at upload start. The change did little for Mako and the LIB pen took longer in the revised build.

## Where the time went

Weft saves the edit locally, sends a signed change through the relay and writes a complete page on the tablet. In **Return to ink**, the median browser time on **Mako** was 66.1 ms. The trip to the receiver took 6.2 ms and the receiver took 63.7 ms. On **LIB**, the corresponding medians were 111.3, 6.4 and 127.3 ms. The stages have separate medians. Both pages completed all 32 edits without a recorded full rebuild after setup. Each setup paste required one. Compared with Stroke bounds, Mako’s median rose 5 ms and LIB’s fell 11 ms. The p95 rose on both. The two slowest commands on each page were the two image pastes.

**Where LIB’s slowest image went.** Select edit 30. The browser used 184.8 ms, including 51.2 ms handling the paste, 26.4 ms preparing and sealing the change, and 23.8 ms matching it back to editable shapes. The trip to the receiver took 6.0 ms. Of the receiver’s 174.5 ms, 49.9 ms went to checking the new page and required files. Checking the current files and preparing the replacement used another 65.0 ms together. This image needed no full rebuild. The total was **365.2 ms**.

<details>
<summary>How much changed since the first mixed run?</summary>

These are the same commands on disposable copies of the same two pages. Each row covers 32 edits. The first paste that sets up the page is separate in both builds.

| Page and build | Browser | To receiver | Tablet | Total | Total p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Mako · Initial run | 69.8 | 6.3 | 85.3 | 162.8 | 519.7 |
| Mako · Return to ink | 66.1 | 6.2 | 63.7 | 139.3 | 232.9 |
| LIB · Initial run | 245.3 | 7.0 | 531.5 | 780.1 | 908.5 |
| LIB · Return to ink | 111.3 | 6.4 | 127.3 | 246.7 | 342.9 |

All times are milliseconds. Each column except the last shows its own median. To receiver starts at upload. The latest setup took 451 ms on Mako and 720 ms on LIB. A first open, a backlog or work from another device can cost more than the repeated commands here.

</details>

**Stroke bounds** measures each pen’s lowest point while validating its samples. On LIB’s first text edit, measuring the page went from 3.9 ms to 1 ms and updating the anchored ink went from 111 to 78 ms. This time that update ran after the upload began. It still occupied the browser. The change did not improve overall median latency.

<details>
<summary>Earlier changes to tablet writes, images and text</summary>

**Grouped writes** changes what happens when one edit updates several files. The tablet can write the largest replacement page to a private file while it checks the group and records recovery instructions. The old page stays visible until those checks succeed, the recovery record is durable and any new image is in place.

On **LIB p47**, select edits 14 and 30. The tablet portion of those image pastes fell from **232 to 187 ms** and **208 to 178 ms** compared with **Writer counters**. Across all edits the median rose from 282 to 297 ms. On Mako, one image paste improved and the other got slower.

Look at **Mako p1**, edit 30. The image needed to go immediately after a stroke erased by the previous edit. Its place in the sequence still existed. Weft could use that position without bringing the stroke back.

In **Stroke positions**, building the page for that paste took **3.5 ms**, down from 177 ms. The whole trip fell from **411 to 240 ms**. Two other edits still caused a full rebuild. The second arrow took 385 ms and the second erase took 353 ms through D-Bus.

Select **LIB p47** and the first **Type text** bar. The same text change moved 3,931 shapes in two runs. In **Page checks** the browser spent 74 ms updating the page within a 119 ms wait to start uploading. In **Stroke positions** the wait took 2 ms, but a 90 ms task ran after upload started. A faster upload can still leave the editor busy.

</details>

<details>
<summary>Packed samples on both pages</summary>

**Packed samples** avoids creating a JavaScript object for every recorded pen position when preparing a save. LIB has 371,692 positions. Weft still checks every coordinate. Opening the notebook draws the whole page, so it continues to read the points directly.

On **LIB p47**, select **15 · Type text**. The local save finished about 125 ms after the last input. A layout update began at 130 ms and ran until 241 ms. The browser finished its upload checks at 282 ms. The 111 ms layout update falls inside the 157 ms wait. The same edit in **Mixed ink** ran layout after upload started, when it took 71 ms.

</details>

<details>
<summary>Mixed ink on both pages</summary>

**Mixed ink** also handles a command that erases old ink and appends new strokes. The editor still has to place each stroke after the correct predecessor, even if another stroke has a higher ID. A separate test compared 60 such edits with a fresh reconstruction after each save, then reopened each history and delivered its changes in reverse order.

Neither page needed a full rebuild for the 32 commands after setup. The slowest Mako edits still took about 260 ms each, including 172 and 183 ms in the browser.

</details>

<details>
<summary>Layer edits on both pages</summary>

**Layer edits** revisits the layers an edit changes. On Mako, building the page for the second arrow fell from 198 to 8.6 ms. For the second erase it fell from 184 to 17.7 ms. LIB already avoided a full rebuild for both edits. Its p95 through D-Bus barely changed, from 371 to 368 ms.

**Which tablet writes overlap?** expands under the chart. On LIB, flushing the private page took 41 ms and saving recovery instructions took 32 ms at the median. The two ran together for 31 ms. Including file checks, the entire step took 57 ms.

</details>

<details>
<summary>Why reading the queue earlier did not consistently help</summary>

**Outbox check** reads up to two keys to tell whether this edit is the only one waiting. In Chromium with 301 entries it requested just the candidate marker and body. These USB runs had one pending save at a time. Their medians changed by only a few milliseconds. The first text edit on LIB still needed 89 ms of layout work after the upload started.

Weft checks which version this tab has seen and which edits still need to be sent. Running those reads together let LIB’s first text edit start uploading after 1.6 ms of checks. Moving 3,931 shapes still took 72 ms after upload started. On the very next command, formatting, the checks waited 50 ms and overlapped 31 ms of layout.

Over the same 32 edits, Mako went from 136 to 139 ms at the median and LIB went from 263 to 272 ms. A change from a different device can also make the first local upload wait for the next sync with this approach. The experiment is available under **Parallel reads (rejected)**.

</details>

<details>
<summary>Why “Queue and lock” sometimes includes drawing time</summary>

A browser tab asks for permission to save while a library key change could be in progress. Several tabs can save together. Chromium calls Weft back on the same thread that handles input and prepares the screen. Even when the permission is available, the callback can wait behind the current frame.

On LIB, **Delete** waited 53.4 ms for that callback. Chromium spent 35.6 ms of the interval waiting for its compositor to take a frame. For **Move**, Chromium spent 34.7 ms updating styles and layout during a 48.6 ms wait. There were 2,863 SVG drawings on the page before the first paste. This trace establishes what happened during the wait. It cannot tell us when permission became available.

The table covers a separate run of **Grouped writes** with Chromium tracing enabled. Each row starts at the Web Lock request and ends as its callback begins. Main-thread tasks include their own waits. The last two columns show work **within** this interval, so adding the columns would count time twice. Values are milliseconds. The chart above uses the run without Chromium tracing.

| Edit | Callback wait | Main-thread tasks | Style and layout | Frame handoff |
| --- | ---: | ---: | ---: | ---: |
| 1 · Paste | 14.5 | 14.4 | 0.9 | 0.0 |
| 2 · Pen | 7.0 | 6.9 | 2.3 | 0.0 |
| 3 · Highlighter | 6.2 | 6.1 | 2.1 | 0.0 |
| 4 · Line | 13.2 | 13.0 | 0.0 | 0.0 |
| 5 · Arrow | 13.0 | 12.9 | 0.0 | 0.0 |
| 6 · Rectangle | 13.4 | 13.2 | 0.0 | 0.1 |
| 7 · Move | 48.6 | 48.4 | 34.7 | 0.1 |
| 8 · Resize | 7.9 | 7.8 | 2.6 | 0.0 |
| 9 · Duplicate | 54.1 | 50.0 | 6.1 | 31.8 |
| 10 · Delete | 53.4 | 53.3 | 10.5 | 35.6 |
| 11 · Undo | 28.2 | 28.0 | 10.2 | 3.4 |
| 12 · Redo | 18.3 | 17.8 | 11.5 | 0.0 |
| 13 · Erase | 11.1 | 11.0 | 5.0 | 0.0 |
| 14 · Image | 17.5 | 17.3 | 2.3 | 0.0 |
| 15 · Type text | 48.2 | 47.7 | 5.8 | 30.4 |
| 16 · Format | 12.7 | 11.9 | 3.9 | 0.2 |
| 17 · Paste | 13.9 | 13.8 | 0.9 | 0.0 |
| 18 · Pen | 7.5 | 7.4 | 2.1 | 0.1 |
| 19 · Highlighter | 6.8 | 6.7 | 2.1 | 0.1 |
| 20 · Line | 13.1 | 13.0 | 0.0 | 0.2 |
| 21 · Arrow | 13.1 | 13.0 | 0.0 | 0.2 |
| 22 · Rectangle | 14.2 | 14.1 | 0.0 | 0.2 |
| 23 · Move | 46.5 | 46.4 | 32.7 | 0.2 |
| 24 · Resize | 7.8 | 7.7 | 2.3 | 0.2 |
| 25 · Duplicate | 56.9 | 45.8 | 6.5 | 22.7 |
| 26 · Delete | 20.5 | 20.4 | 13.5 | 0.2 |
| 27 · Undo | 31.6 | 31.5 | 14.7 | 1.6 |
| 28 · Redo | 33.2 | 23.1 | 12.4 | 3.4 |
| 29 · Erase | 11.2 | 11.1 | 4.8 | 0.2 |
| 30 · Image | 19.0 | 18.8 | 2.0 | 0.0 |
| 31 · Type text | 12.2 | 12.0 | 3.6 | 0.2 |
| 32 · Format | 16.8 | 12.6 | 3.7 | 0.3 |

Time in each category counts overlapping spans once. The recording omits individual events shorter than 0.08 ms. A displayed zero can include work below the recording or rounding precision.

</details>

## Earlier experiments

<details>
<summary>How much of a page gets decoded</summary>

**Isolated drafts** gives each attempt its own working copy. A retry can then apply the latest text once. On LIB the first text edit waited 107 ms for upload checks. The browser spent 69 ms of that interval moving and drawing existing ink. On Mako the same work finished after upload began.

**Changed records** tested a smaller second read in the browser. A warm Mako edit had decoded 1,521,288 bytes and then 1,521,385 bytes to check 97 new bytes of ink. Reading those 97 bytes with the original author table gave the same visible pens and saved bytes.

LIB’s median for locating and decoding the changed records fell from 9.1 to 2.5 ms, yet p95 for the whole trip rose from 348 to 362 ms. Edit 15 spent 109 ms in upload checks. A 71 ms layout update for 3,931 shapes ran during that interval. On Mako, edit 15 spent 63 ms in upload checks, including a 47 ms layout update for 2,760 shapes.

We kept this run as an experiment. A separate test added text to a pen batch while the page was loading and forced the writer to retry. The first version inserted the text twice. The next version gives each attempt an independent draft and checks the reopened text.

</details>

<details>
<summary>Checking the file before publication</summary>

**File comparison** checks whether the tablet saved new ink while Weft was writing a replacement. The first read verifies the existing file and finds the part at the end that also appears in the replacement. Just before publishing, Weft reads every byte again. It can compare that shared part directly. On LIB, the median publication step fell from 28.7 to 14.0 ms. The first read rose from 20.7 to 24.2 ms.

</details>

<details>
<summary>Comparing ways to draw the same ink</summary>

In **SVG layers**, the browser grouped adjacent drawings into fewer containers while keeping each stroke’s own SVG. On LIB, median browser time fell from 140 to 130 ms. On Mako it fell from 70 to 65 ms. Long drawing tasks still interrupted editing. We left the extra renderer out of the next build.

We discarded an earlier version because it changed the edges of the strokes. In a separate visual check, the second version matched the original pixels in 12 views across both pages. Its first two Mako runs failed because the observer only looked for individual wrappers during erasing and reopening. The chart uses the complete rerun, which checked the visible paths, editor IDs, installed page and reopened drawing.

</details>

<details>
<summary>Planning a text edit</summary>

**Text planning** uses the new character IDs to set formatting. It now copies the editable text and author tables without converting the old pen samples to bytes and back. On LIB, the first text edit reached the upload in 156 ms instead of 185 ms. The second improved from 154 to 139 ms, but the full interval rose from 300 to 307 ms.

</details>

The chart compares the same operation across runs. The notes below explain what changed in each build.

<details>
<summary>Writer counters</summary>

The browser keeps the list of page counters out of the signer. It writes the encrypted list only when a counter advances. The counter for the current page is still checked in the write transaction because a second tab can reserve numbers while the first prepares an edit.

</details>

<details>
<summary>How the browser handles pen samples</summary>

In **Point buffers**, Weft stopped copying the same pen samples each time the browser expanded its working space. On LIB the median time to encode a page fell from **14.8 to 11.9 ms**. The browser’s total median rose from 143 to 145 ms. Typing took 470 ms through D-Bus, including 92 ms of page layout during the wait to start uploading.

</details>

<details>
<summary>Checking a page with images</summary>

In **Page checks**, the receiver remembered which image files belonged to the exact page it had just checked. It still checked those files each time.

On LIB, 15 edits after the first image went through the same steps in both runs. The median page check fell from **33.6 to 0.3 ms**. Tablet time fell from 159 to 141 ms, while browser time rose from 144 to 160 ms. The median for the whole trip barely changed. This comparison sets aside the second image, the second arrow and the second erase, which required extra work on one of the two pages. The chart includes **all 32 edits**.

Open **Timing for every step** and look for **What ran during a wait**. The table shows how much browser work overlapped each check.

</details>

<details>
<summary>What changed for images</summary>

An image has three parts. The image file holds the pixels. A line in the page’s image list gives the file a name and ID. A placement gives that ID a position, size and drawing order. Weft used to revisit every pen stroke when the list changed.

In **Image records**, the tablet can combine the two image lists and insert the new marks in order while preserving the earlier strokes. It still checks that every required file exists and passes the image file checks. On LIB the time to build the page for the first image fell from 174 to 8 ms. Across all 32 edits, p95 to D-Bus fell from 578 to 423 ms. The median changed by just 4 ms.

On Mako the first image fell from 472 to 268 ms through D-Bus. The second image still triggered a full rebuild after the preceding erase. It rose from 425 to 467 ms. The bound arrow and the erase also rebuilt the page. Mako’s median rose from 142 to 150 ms.

</details>

<details>
<summary>Why the file size mattered</summary>

A small edit to LIB leaves the tablet with a finished 5.72 MB page in memory. An earlier installer asked for another copy. It only kept 2 MiB of copies, so it discarded LIB’s page and read it again. A trial called **Parallel write** raised the allowance to 32 MiB shared across notebooks. A big enough batch could hit the same problem.

In **Shared page**, the writer reads the same finished page that Weft already holds. A new edit can create a new version while the writer finishes the old one. The writer saves a private file, verifies the previous page and records how to recover before replacing it. A separate check reads the file on disk. If a file has to be assembled from encrypted pieces, the installer keeps one such export at a time.

The tablet median on LIB went from **173 to 158 ms**. The slowest edits got slower. Across the whole trip to D-Bus, p95 rose from **599 to 653 ms**. The two samples in that tail were image pastes. These are individual runs of 32 commands each.

</details>

<details>
<summary>Why check a file Weft just wrote?</summary>

A pen save can replace the file while Weft is checking it. Reading an open file to the end can still give Weft the old version. Before recording success, Weft checks that the name on disk still refers to the file it read.

**File checks** compares the installed bytes with the journal’s finished page while that version is in memory. If it is gone, Weft still has the signed history and uses a digest. Both methods read the whole file. On LIB the median check before the reload fell from 18.3 to 6.6 ms. On Mako it fell from 6.5 to 2.2 ms, although total receiver time rose from 73 to 75 ms. The separate confirmation after the signal is outside the bars.

An earlier implementation compared the same bytes more slowly. On Mako it took 10.7 ms. We dropped it. Its LIB trial had a display transition during edit 11 and is excluded.

</details>

<details>
<summary>When the browser keeps working</summary>

Choose LIB and edit 15, then open the comparison across runs. In **Parallel write**, 191 ms passed while the browser checked the queued upload. In **Shared builder**, those checks took 3 ms and the browser spent 201 ms waiting for the reply. Either interval can include other browser work.

In **Shared page**, the same text edit started uploading at 189 ms. A new line shifted 3,931 shapes. Chromium recorded a 153 ms task **after upload started**. In the next edit no shapes moved, yet refreshing the page took 40 ms. The browser responsiveness table tracks long tasks for a full second from the last input. They can run at the same time as tablet sync.

In **Text layout**, Weft moved the existing strokes without asking the editor to draw each stroke again. The long task on that same edit fell from **153 to 115 ms** on LIB and **76 to 54 ms** on Mako. Moving thousands of marks still occupies the main thread. The 32-edit medians changed little. The first and second PNG pastes still dominated the tail on both pages.

In **One index**, edit 32 on LIB spent 106 ms between starting the upload checks and finishing them. During that interval, the main thread spent 39 ms refreshing text and ink and 50 ms preparing the screen. The storage callbacks resumed after that work. Counting all 106 ms as storage time would be misleading.

LIB also exposed a layer-ordering problem. Drawing on one layer made Weft change the sorting keys for 926 shapes on another layer. That happened on ten separate edits. The marks didn’t move on the page. The browser still had to update their records.

In **Layer order**, Weft gave the new shapes a position inside the right layer when it created them. All ten unnecessary rewrites disappeared. The two arrows still changed 340 and 687 keys. Across the 32 edits, LIB’s browser median fell from 171 to 145 ms. The p95 for the entire trip rose from 533 to 578 ms. The two image pastes took the longest.

For LIB edit 15, the queued upload check took 124 ms. Text layout ran for 73 ms inside that window. These times overlap. The table under **What ran during a wait** shows how much of each wait the browser spent updating the page.

</details>

<details>
<summary>Why the same paste takes different amounts of work</summary>

The examples below compare the initial run with **After reuse** and **Shared builder**, the two builds before the write experiment.

On LIB, pasting “Hello 24” adds **22 strokes to 4,211**. The browser sent 10,092 bytes for the first measured paste. The stock editor opens a complete 5.72 MB native file. Weft has to put the new strokes in the right layer and save a file containing the originals too.

The first receiver treated every page imported from an older format as if its history needed to be reconstructed. It spent 184 ms on this paste working out which earlier strokes were visible, where they had moved and how to order them on the page. Now it can reuse those decisions when the verified page and its import history still match. The same step took about 6 ms.

A fresh paste doesn’t conflict with unrelated handwriting. A different situation arises when the tablet erases an old stroke while a disconnected browser moves it. Weft needs both edits to decide what survives. The stock editor only sees the resulting file. It never receives the two separate histories.

| LIB page 47 · 32 commands | Initial run | After reuse | Shared builder |
| --- | ---: | ---: | ---: |
| Full page rebuilds | 32 | 2 | 2 |
| Median time to build the native page | 198 ms | 6.3 ms | 6.5 ms |
| Median from final input to D-Bus | 780 ms | 393 ms | 363 ms |
| p95 from final input to D-Bus | 909 ms | 687 ms | 623 ms |

The shared builder also avoids reading an entire file to tell a large saved page apart from a small change. It reuses stroke IDs that are already in order and sorts erase boundaries together. This helped the two image pastes that still required a full build. They took **623 and 650 ms** from the paste event, including **171 and 192 ms** building the native page. A rebuild here means Weft couldn’t update the file’s image list incrementally. It doesn’t mean the edits conflicted.

LIB has 28% more strokes than Mako and six times the recorded points. Saving, checking and installing the file still take time even when Weft can keep the earlier ink. The first measured paste took **360 ms** from the paste event. The browser used 162 ms after the input, the trip to the receiver 8 ms and the receiver 190 ms.

All 4,211 original strokes survived both rounds and reopen. The test added 98 and retired 18 of the new ones. We placed the rectangle in clear space to avoid moving old handwriting. Seven earlier attempts stopped at setup or during checks of the imported page, arrow geometry or selection. Only completed runs have timings for all 32 commands. Setup is shown separately.

</details>

<details>
<summary>What still took time on Mako</summary>

When you typed or formatted a word, earlier builds revisited the old handwriting. **Shared builder** can update the text separately when the rest of the page is verified. Four edits still went through the full build. That work happened **before D-Bus**.

| Work on Mako | Edits | Median receiver time | Median from final input |
| --- | ---: | ---: | ---: |
| Update the verified page | 28 | 81 ms | 161 ms |
| Rebuild the page | 4 | 283 ms | 449 ms |

**Edit 21, the second arrow**, took 426 ms after release. The drag itself took 81 ms. The browser spent 143 ms preparing a 2,813-byte change. Upload, relay and notification took 7 ms. The tablet used 277 ms to install the change and signal the editor.

The arrow pointed into a group of strokes attached to text. To keep it above those strokes, Weft inserted it between two groups. The receiver could only reuse a layer when it recognized the edit at its end. Reconstructing the records and their order took **203 ms**, including 37 ms reading records, 25 ms applying erasures and 29 ms ordering items.

**Edits 14 and 30** pasted images. The page stores a list of image files along with each image’s position. Adding an entry forced a full build. **Edit 29** erased across earlier ink that had moved. The receiver replayed the older moves to determine which strokes should disappear.

We also forced a full rebuild for every command on both pages, including the edits that normally reuse the page. Across two passes, median reconstruction time fell from 182 to 172 ms on Mako and 176 to 150 ms on LIB. A later test looked at the cost of organizing strokes. Weft copied the strokes from a lookup table to a sorted tree and back again. Keeping one table and sorting it once brought median reconstruction time from 173 to 156 ms on Mako and from 150 to 136 ms on LIB. Each build reproduced every saved page byte for byte. Expand “Rebuilding every edit from scratch” under the first chart for both comparisons.

</details>

<details>
<summary>What changed for repeated pastes</summary>

Pasting “Hello 24” adds 22 strokes with 532 points. In two 16-paste runs on Mako, the median from the paste event to D-Bus fell from **512 ms to 167 ms**. Each paste uploaded about 10 KB. The first one registered a new author and took 471 ms. The first paste counts in both runs.

The browser once read 75,168 native pen records to sign a change of 22 strokes. A regression test now checks that the signing step reads just the 22 new records when the earlier bytes and layer are unchanged. The receiver can insert those strokes into a verified layer without rebuilding it. Both sides still have to read, check and store the new page.

</details>

## When the ink appears

In an earlier run on a different page we kept the stock editor open. The median shortcut-to-buffer time was **284 ms** across 40 pastes. The stock editor accounted for **135 ms** after the reload signal. The instrument sampled the complete display buffer. It couldn’t see the physical e-ink changing.

<!-- sync-chart:display -->

A second experiment kept the same 748 strokes in the file and pasted 16 labels. With the old layer visible the median from first file close to a complete sample was **257 ms**. With it hidden the median was **106 ms**. Both copies reopened with 1,100 strokes after revealing the layer. Hiding the ink would change the result a person sees.

The reload names the document and changed files. It gives the stock editor no rectangle to repaint. After the first file closes, the measured interval can include more reads, layout, drawing, scheduling and the wait for the next sample. We haven’t split those costs. There’s no stock-editor measurement for Mako in these recordings.

## How page size affects the browser

We pasted the same label 16 times on each reopened page. The median time to start uploading grew from **32 ms** with 22 existing strokes to **75 ms** with 748. On Mako, which started with 3,287 live strokes and 9,319 deletion records, it took **150 ms**. This is a separate browser experiment. The USB timing above already includes the browser.

<!-- sync-chart:browser -->

The visible stroke count explains only part of the difference. In another test, two pages displayed the same 27 strokes. One kept 2,200 deleted records after 50 drag and Undo pairs. The median time to open that page was **170 ms**, compared with **104 ms** on the fresh copy. Adding 100 sibling pages instead gave **107 ms**. These are editor opening times, separate from the paste measurements.

## Where to look when a save feels slow

In a build with local timings, open **Settings → Local timing history → View timings** in the paired browser. The Mac companion has a **Timings** button in its library. Both keep up to 512 recent entries locally. You can pause recording, clear entries or download a copy. An entry records when the operation ran, the kind of work, its outcome, durations and sometimes counts or sizes. It omits notebook names and contents. The timing history can drop entries under storage pressure.

The tablet keeps a separate, rotating log. The receiver’s `--timing-history` command reads it locally. These logs are never uploaded as part of sync. They don’t give a shared clock across devices. The USB measurements use additional instruments to match one input, upload, receiver and signal.

The original hosted delay involved a different sequence. One paste took **10 minutes 43 seconds** to reach the relay. The browser repeatedly cancelled a library download before uploading the edit. Once started, the upload took 268 ms. The tablet received the change about 4.5 seconds later and still had an earlier revision to reconcile. A local USB run doesn’t reproduce that incident.

## What the tests caught

An earlier build waited for 180 ms of silence after some finished commands. A long pause during a drag could also publish a position the user hadn’t released. On the tablet, creating an image directory could trigger a **584 ms** wait for a pen save. The revised build waits for an actual unfinished gesture and recognizes directories it installed itself.

One mixed Mako run exposed another failure. A single arrow caused repeated saves as the editor and Weft moved it back and forth in the drawing order. The browser recorded 141 local saves before the timeout. Weft now places the arrow outside the group it points into and accepts the editor’s ordering change without sending it back as another edit. A browser test checks that one arrow produces one publication, then checks Undo, Redo and a fresh reader. These failed attempts have no complete interval. A viewport change stopped a separate run. In two Mako attempts and one LIB attempt, pressing Escape left the text editor open and produced no upload. A separate test reproduced a missing save when the browser lost the key release. Weft now finishes that command on leaving the editor. We cannot tell whether the same event went missing in the original attempts. Completed-run percentiles can’t capture missing saves.

## How to read the measurements

These are controlled tests of development builds. The shared-page charts omit one LIB recording where extra diagnostic events broke the event-count check and two Mako recordings that failed clock checks. A display transition overlapped the first LIB edit in the first Text layout recording. We repeated that entire run and checked that the screen stayed awake. The first LIB run of One index also stopped when the display changed state after edit 23. Its replacement passed the same check. In the initial LIB control, the display slept 343 ms after the receipt for edit 6. That transition fell between edits. The display log starts after the first Mako control. The reruns used the same commands and the original verification limits. The paired runs used Chromium, a local signed relay with PostgreSQL and a Paper Pro on USB. The [Mac companion](/docs/mac) saves locally through another path. These measurements don’t describe hosted network delays.

The USB bars follow individual edits. The tables give the mean, median, 95th percentile and maximum in milliseconds. With 16 samples the nearest-rank p95 is the slowest sample. The 16-paste recordings include the first paste. The two-round recordings show the setup paste separately. The “First input to D-Bus” row includes the time spent dragging or typing. For example, in Shared builder, move 23 on LIB took 196 ms to drag and 455 ms to reach D-Bus after release. The full interval was 650 ms before rounding the parts.

<details>
<summary>Where each clock starts and stops</summary>

| Interval | Start and end |
| --- | --- |
| First to final input | From the first trusted browser event to pointer release, the paste event or the final key command. This includes any pauses, event handling and rendering before that last event. |
| Browser | From paste, key command or pointer release to the application starting the notebook upload. A local commit is inside this interval for an ordinary new edit. |
| Upload and relay | From the upload call through arrival, checking and storing the signed batch and notifying readers. |
| To receiver | From the relay notification to the start of the tablet request that actually received the change. Idle polls do not qualify. |
| Tablet | From that request through the independently observed `documentFinished` signal on D-Bus. This includes waiting for headers, reading the change, reconciling it with local work and installing the native page. |
| Receipt | After the signal, the receiver completes its durable reload record. Delivery here has no information about the screen. |
| Stock editor | In a separate series, from the reload signal to the first sampled **complete display buffer**. The last incomplete observation bounds when it could have finished. Physical panel response remains unmeasured. |

</details>

<details>
<summary>Which operations were checked?</summary>

The measured series repeats the following sequence twice. Each operation starts with real keyboard, clipboard or pointer input on the editor. Timed work ends at the signal. Verification runs afterwards.

| Operations | What must survive |
| --- | --- |
| Paste “Hello 24” | One editable label, 22 new pen strokes, 532 points and unchanged preceding ink. |
| Pen and highlighter | Expected brush, sample geometry and one new native line per stroke. |
| Line, arrow and rectangle | Native contours and correct placement. A sketch outline can vary between independent sessions. |
| Move and resize | New placements for the selected object. Prior versions retire, unrelated IDs stay intact. |
| Duplicate, Delete, Undo and Redo | Distinct ownership of the copy and the expected set of surviving and erased IDs after each command. |
| Erase | The intended ink disappears, with a corresponding native deletion. |
| PNG paste | Exact image bytes, image registry entry, placement and usable asset after reopening. |
| Type and format | Native character identities, text and style survive. A format change must preserve the text. |

The browser exported its native page after every measured action. A separate observer checked the installed file hash, changed paths, D-Bus sender and number of receipts. A fresh open must reproduce the last page bytes and images. A missing signal, an unexpected extra edit or a timeout is a failed trial. Setup is reported separately. If a browser cancelled a response after a successful upload, that still appears in the recording.

</details>

<details>
<summary>How we check unfinished work and recovery</summary>

- Hold a drag through four 460 ms pauses. The selection must move during the drag and write one final placement on release. Check Undo, Redo and a fresh reader.
- Hold browser timers after a finished command. An outbox transaction must commit without waiting for a quiet period. Test Paste and Match Style and Cut as well as the ordinary commands.
- Delay a writer lock, edit again and release it. Both accepted edits must survive. Change a folder while Redo is held and check that the command remains Redo.
- Delay an image directory event from Weft's own install. Avoid an unnecessary wait only when that exact install is proven. A competing native save or changed file must still block a stale reload.

Take an offline tablet with a saved page. Add remote ink, write local pen ink over the result, then interrupt installation or restart before confirmation. Reopen twice offline and reconnect. Check the original and both additions by identity, order and sample data. A deleted stroke must stay deleted. Missing, corrupt and ambiguous dependencies require explicit recovery.

A process exit can leave dirty filesystem pages available. A restart test alone cannot prove what survives sudden power loss. Persistence models test separate orderings of the journal, install intent, native file and receipt.

</details>

Read [inside a drawing save](/docs/drawing-moves) for the byte counts and [how sync works](/docs/sync) for the ordering and recovery rules.

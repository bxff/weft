# Native ink benchmarks

Run from the repository root after `bun install --frozen-lockfile` and `bunx playwright install --no-shell chromium`.

```sh
WEFT_BENCH_SCENES=native WEFT_BENCH_RENDERERS=weft \
  WEFT_BENCH_SHAPES=10000 WEFT_BENCH_RUNS=5 bun apps/web/bench/ink.ts
```

The dense scene builds 10,000 synthetic strokes of 80 points each. Each run opens a fresh Chromium context. The timer includes synthetic point generation, record projection, editor mount and the frame waits for visible ink. Bundle loading happens before this timer. After a production build, run `bun --no-env-file apps/web/bench/cold.ts` to measure key unlock and time to visible ink in a fresh browser. It creates a one-stroke notebook on a temporary loopback relay.

The pan sample includes 48 animation-frame intervals and crosses newly exposed ink. The runner reports the 95th-percentile interval and the count above 25 ms. A 16.7 ms interval is one frame at 60 Hz. A 33.4 ms interval spans two frames at that cadence. These intervals measure frame delivery during the scripted camera motion. Measure pen-down to presented ink separately.

Set `WEFT_BENCH_CAPTURE_DIR` to a new directory for lossless screenshots at open and after a camera jump. Use separate repeat runs for pixel comparison and timing. The runner checks the shape records and camera and prints their fingerprint in screenshot mode. Compare RGB channels directly for same-camera screenshots from the baseline and candidate on the same browser.

## Dense Weft results

Five interleaved trials per build using tldraw 5.7.0, Chromium 159.0.8154.6 on macOS ARM64, a 1280 × 800 viewport and DPR 1. Values are medians.

| Measurement                               | Baseline | Packed point preparation |
| ----------------------------------------- | -------: | -----------------------: |
| Editor open through visible ink           | 1,647 ms |                 1,464 ms |
| Synthetic point generation and projection |   180 ms |                    95 ms |
| Wide pan p95 frame interval               |  33.4 ms |                  33.4 ms |
| Pan intervals above 25 ms, out of 48      |        8 |                        7 |
| Translate all 10,000 shapes through paint |   264 ms |                   258 ms |

Both builds rendered the same editor records. At open and after the camera jump, the baseline repeat and both candidate captures each differed by zero RGB pixels from the first baseline capture. Every measured absolute channel delta was zero.

A separate five-run phase breakdown of the faster path measured 97 ms for synthetic record preparation, 111 ms for editor mount, 302 ms for inserting shapes and setting the camera, and 939 ms from insertion to visible ink. The last interval includes React work, SVG creation, browser rendering and the probe's frame waits. At 10,000 shapes, the browser had 43,332 ink paths. The remaining time is concentrated after record projection.

The dense open still exceeds one second. These measurements cover the current Weft paint path with faster preparation. The exact raster entry point runs independently of that path.

## Cold application navigation

The built application opened the existing public 3,287-stroke fixture in a median of 799 ms over loopback and 2,312 ms with a shaped 10 Mbps connection and 80 ms latency. There were three fresh profiles per link. The editor used the existing Weft ink paint path. On the shaped link, the document request started about 1,257 ms after navigation and finished at 1,878 ms. The drawing body was 668,268 transfer bytes.

Start the authenticated document request earlier and overlap it with the editor bundle. To support genuinely cold dense pages over slower links, prioritize the initial viewport in the document payload, projection and exact painting. A prefetched tile or page cache has a separate budget and measurement.

## Gates for the exact ink surface

- **Cold open under one second.** Start at navigation with an empty page and tile cache. Report recent-page cache hits separately. Measure retrieval, parsing, record projection, viewport paint and editor readiness. The dense editor-only benchmark can isolate CPU and paint work. Confirm the result with the built application and representative pages.
- **Motion and input within the existing Weft baseline.** Test actual pointer and touch input at the target refresh rates. Record press-to-visible ink, frame intervals during pan and zoom, and exact visible output after an uncached zoom. Run interleaved baseline and candidate trials on the same build settings and hardware.
- **Exact RGB through camera changes and edits.** Include zoom reached from either direction, new tile exposure, and overlapping Marker and Highlighter in both orders. Check the existing editor behavior for hit testing, selection and interaction with other content.

The standalone `@weft/rm-ink/paper-pro` entry point paints ordered native strokes into a white Paper Pro backing. Its synthetic pixel tests run under the existing repository CI. The full editor uses this worker for supported ink stacks on blank notebook pages. The synthetic SDK benchmark above mounts a shape renderer directly and measures the SVG paint path.

For a future editor adapter, retain tldraw geometry and editing in the existing shape records. Build ordered visible tiles off the camera and input path. Use one page surface for eligible layer stacks. Cache by document revision, backing, scale and tile origin. Keep exact tile sampling during zoom and show a new generation only when the matching viewport is ready. Index strokes by bounds, query the visible region first, and send only the necessary point ranges to workers. Repaint from backing in stroke order after edits, including strokes that overlap the dirty region.

## Resident renderer milestone and reproducibility

See [the retained-ink milestone](../../../tools/benchmarks/retained-renderer/README.md) for the 96-page synthetic two-editor experiment, full-DPR pixel proof, preserved measurement data and independent strict presentation audit. The recorded 16.667 ms p95 is a Chrome feedback upper-bound result, not certification of the 120 Hz goal.

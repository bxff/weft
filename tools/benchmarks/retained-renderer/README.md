# Exact retained ink: 16.67 ms intermediate milestone

This draft proposes the exact resident renderer on supported production hardware by default, with the existing retained renderer as fallback. It is **not** a claim that Weft reached its 120 Hz goal, nor a claim that the new production integration has the same display timing as the recorded historical prototype.

## Recorded experiment

The measured build used `df63f70ba85b6c68aad1f8f401d9379487f9dee1`, tldraw 5.7.0, Chrome 159.0.8154.113 on Apple M4 Max / Metal, a nominal 120 Hz panel, two simultaneously visible editor windows at 896 × 1030 CSS pixels each (1792 × 2060 backing, DPR 2). The fixture is deterministic **synthetic ink**, not a captured user's library: 96 pages, 3 dense pages of 10,000 strokes, 93 ordinary pages of 120 strokes, 41,160 strokes in total, 24 points per stroke, and a terminal opaque native marker. Both views open the same dense page.

Each 2.4 second gesture schedules 288 trusted Chrome DevTools wheel inputs per pane independently of renderer completion. The same color, stroke geometry, page dimensions, point count, order, camera algebra and output resolution are used in both arms. No blur, old-pixel scaling, timer throttling, dropping geometry or waiting for completion to schedule the next input. Intermediate proposals can be superseded by newer input; those absent presentations remain misses, not successes.

**Eager A/B (Dec 24)**: both arms use the same exact resident pipeline; candidate expediting standalone accepted native zoom events avoids an extra tldraw event-queue tick. All 288 scheduled trusted inputs arrived per pane in both arms. Separate full-resolution captures show 16/16 exact RGBA hashes vs the original renderer at the identical changing pose (8 per pane) and zero whole-pose fallback in this run.

| Metric (pane 1 / pane 2) | Control | Eager |
| --- | ---: | ---: |
| Listener → proposal p95 | 10.815 / 12.05 ms | 0.090 / 0.095 ms |
| Validated GPU callback gap p95 | 18.43 / 20.41 ms | 10.55 / 10.56 ms |
| Complete in-window app marks | 263 / 257 | 279 / 278 |
| Fresh browser-feedback upper bound | 205 / 200 | 217 / 215 |
| p95 interval between upper-bound fresh browser feedback | 24.999 / 25.000 ms | **16.667 / 16.667 ms** |

The 16.667 ms value is the nearest-rank p95 of gaps between distinct **Chrome compositor presentation-feedback timestamps associated with the latest submitted ink marker**. This is an upper bound on fresh presentations; it does not prove optical display or exact native-pixel lineage in every Viz frame. Both panes are well below 274/288 required fixed opportunities, and p95 is above 8.33 ms. The audit therefore returns `FAIL_NECESSARY_GATES`, even for the faster arm. Do not use rAF cadence or GPU execution time as a substitute.

**Later quiet compound diagnostic (also Dec 24)**: optional direct packing and material interval experiments on top of eager, not part of the proposed production path. It also passed 16/16 separate exact captures, but both arms measured 16.667 ms p95. The control delivered 287/286 trusted inputs; candidate delivered 287/288. The fresh upper bounds were 202/209 → 207/205. This does not establish a presentation improvement and fails the strict input gate. These raw results are retained to avoid selectively reporting only the favorable run.

The committed application result JSON retains the complete synthetic input/pose/frame arrays. The associated Chrome trace files are deliberately minimized to the exact event fields consumed by the independent scorer; unrelated URLs, environment metadata and process identities are not included. `score.py` independently deduplicates reporter timestamps, calibrates a separate sink per pane, checks the full fixed-slot/delta/backing manifest, and reports the missing coverage. The code and results are preserved together. `eager-app-audit.json` and `compound-quiet-app-audit.json` add the stage measurements.

## Reproduce without modifying your active checkout

Requirements: Mac with a measured hardware WebGPU/Metal adapter for the candidate, Chrome, Bun 1.3.14 (installed at its standard `~/.bun/bin/bun` path for the existing relay helper), Rust + wasm-bindgen (the repository's build script installs the pinned CLI if needed), PostgreSQL 18 (set `WEFT_TEST_PG_BIN` if it is not in the existing test cache or PATH), Python 3 and Git. A real unobstructed 120 Hz display is required for headed timing. The historical runner uses a private loopback relay/database and fresh browser profiles. A headed run opens two Chrome windows. Do not run it while interacting with the display, while Low Power Mode is active, or while other heavy builds are running.

From the PR checkout:

```sh
# Offline: no browser, no build, just recompute the archived measurement.
python3 tools/benchmarks/retained-renderer/verify-results.py recorded

# Repeat the real-app exact output proof first (single full-DPR headless view,
# no presentation timing), then clean up the temporary checkout.
bash tools/benchmarks/retained-renderer/run.sh headless-proof eager ./new-eager-proof

# Only while an actual 120 Hz display is idle: 2-window matched A/B.
bash tools/benchmarks/retained-renderer/run.sh headed eager ./new-eager-results

# Optional later negative-control comparison on the other historical build.
bash tools/benchmarks/retained-renderer/run.sh headed compound ./new-compound-results
```

The runner fetches only the pinned source commit if missing, creates a throwaway worktree, applies the preserved historical overlay and SDK patch, builds with the pinned Bun lockfile, runs the same fixture and proof/timing entry points, writes raw artifacts outside the worktree, then removes that temporary worktree and its build products. All timing and scores are produced, including failures. To inspect the source, `gzip -dc benchmark-overlay.patch.gz` and `gzip -dc compound-diagnostic.patch.gz` contain the exact historical source overlays rather than a checkout snapshot or personal captures. The proposed current-main production source is directly reviewable in the PR.

### Binary source verification

`check-kernels.sh` rebuilds all five new/updated WASM artifacts in temporary storage and checks byte identity. Use Zig 0.15.2 plus Homebrew LLVM/LLD 20.1.8 (clang and wasm-ld on PATH). The exact retained-only source is separated from the ordinary `rm-ink/native/ink.c` to avoid changing its unrelated general raster binary. The measured fused WASM uses the LLVM compiler and unstripped custom name section; recompiling with Zig is not an identical binary build.

## Current-main proposal (draft, no release)

The code diff includes native section/coverage/compose shaders, exact guarded math with device-level startup qualification, two worker lanes and bounded canvas/receipt leases, ordered presentation, and the existing synchronous renderer on unsupported brush composition, rejected meters, unsupported adapters, device loss or viewport bounds. The native wheel path uses tldraw's own constraints and event queue; product code defaults to the guarded path only for eligible ready scenes, not a user feature flag. Benchmark mode retains explicit A/B controls. A programmatic camera change invalidates old GPU receipts; mixed pointer/pan/resize/scene input flushes the pending logical wheel state before proceeding; obsolete canvas leases remain held until their old work retires.

The port has been rebuilt and typechecked against current main, and the separate one-pane synthetic changing-pose proof passed 8/8 exact hashes in the current-main benchmark build. The pinned historical source reconstruction independently passed 8/8. A normal production build with no benchmark globals also passed the separate default-path smoke: actual WebGPU canvas visible at full DPR, a zoom/pan sequence, and navigation to a second dense page. These are correctness proofs, not new timing claims. The historical 16.667 ms finding is why this review-stage proposal exists, not a guaranteed result on every supported device, every brush or all production modes.

Before merge: run an uncontended current-main headed A/B and explicitly review pan/zoom interaction, resize, edit/undo, erasure, page change, GPU device loss, unsupported brushes, PDF/page backdrop, multi-tab lifetime/memory and SDK patch compatibility. Where admission cannot be established, the old exact renderer must continue to operate. No later unmeasured 120 Hz projection candidate is included. The strict goal remains 8.33 ms p95 plus at least 274/288 fresh opportunities per pane under the original fixed workload, without changing fidelity.

To repeat the current-main default-path smoke on qualified Chrome/Metal (not a timing test), build normally with `bun run --cwd apps/web build` and run `bun --no-env-file apps/web/bench/resident-production-smoke.ts`.

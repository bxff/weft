# Private-lab sync performance: reviewer handoff (2027-01-01)

This **draft review stack** branches from PR #665's exact head `014f9dd2b2c3904c689807c647c2d4b37adbab07`. It must not be merged or deployed before independent review. The original PR is unchanged. The 50 ms target is the physical median browser input to tablet D-Bus (25 ms browser/transport/relay + 25 ms tablet receiver), excluding stock Xochitl's reload/render cost. Nothing below proves that target.

## What to review

* Core: fresh completed-draw paste and batch placement; checked prior native capture, lazy signed shape rows, fused reconciliation; dense initial pen run/cold opening cache and worker release; exact fresh-draw row certificates and incremental captures; browser overlay reuse, strict append provenance, exact prior native roundtrip reuse, verified Rust canonical tail; actual accepted row-byte certificate across reordering and cached exact row offsets; full normalized native parse with exact checked old prefix and fresh-only reserialization.
* Separate experimental commits: early durable-only foreground scheduling (31), exact bulk byte comparisons (32), one microtask yield (33). Prefer reviewing bulk comparison independently of early publication; **31 and 33 are not recommended as performance wins** on current evidence. They remain in this draft so the reviewer can independently judge/revert them.
* All fast paths require exact signed bytes, current stream/page, ownership, expected ID domain and/or strict native append proof. Original full paths are fallback. No reduced durability, hash-only correctness, native editor modification, API/wire change, or dropped old ink.
* Preserve actual full native serialization and actual normalized parse. The tail-only roundtrip verifies the exact prefix already checked, known line suffix, author/layer and contiguous frontier before reserializing only the fresh decoded suffix; do not replace old reference identity with a proof.
* Source reconstruction excludes rejected variants 04, 10/11, 17, diagnostic-only variants and mutable lab test-oracle bypass. It restores unconditional test oracle comparisons. The optional dense native fixtures require `WEFT_DENSE_APPEND_FIXTURES` pointing to generated synthetic snapshots, not a hard-coded private path. Some timing markers are retained for review/reproduction; remove or gate research instrumentation before any production merge (especially unbounded UserTiming entries).

## Measured evidence, not physical latency

Earlier emulator work ran the actual ARM receiver and stock Paper Pro in QEMU. On representative dense captures, cold overlay decoding was eliminated on the proved opening path (396.5 ms to ~0.004 ms in that instrumented run); warm projection 44.3→29.6 ms, but warm full commit 62.9→64.5 ms did not improve. ARM emulation and cloud timings are not physical tablet timings. No stock editor/panel claim.

The following are **individual paired comparisons**, not additive speedups. Later pairs used actual Chromium, disposable TCP-only test relay, the same pinned dense browser fixture (748 initial strokes, sixteen 22-stroke pastes to 1,100), two orders (candidate/control/control/candidate), 64 exact native prior-ink and conditional upload checks, undo/redo and reopen, and full normal fallback. Same binding/WASM for JS-only changes. Shared cloud foreground times vary; report mixed whole-path results honestly.

| Candidate | Measured median comparison | Whole browser caveat |
|---|---:|---|
| 14/15 | Prior overlay encode 19.8→0.2 ms | 406→374 ms in cloud pair |
| 16 | Apply ops 8.85→2.15 ms | Whole timing mixed |
| 18 | Durable acceptance→request 73.0→55.6 ms | Both matched isolated stages improved |
| 24 | Signed prepare 49.8→34.1 ms | Whole browser 380→421 ms |
| 25 | Signed prepare 31.3→12.7 ms | Whole browser 364→391 ms |
| 26 | JS overlay reparse 7.8→3.5 ms | Whole browser mixed (345→330 pooled) |
| 27 | Direct positional accepted prefix miss 0/16 | Diagnostic showed canonical order interleaving |
| 28 | Overlay encode+reparse 29.8→5.8 ms | Certificate 21.6 ms offsets most saving; 30/32 tail hits |
| 29 | Accepted certificate 22.6→15.2 ms; 30/32 offset reuse | Whole browser mixed (405→428 pooled) |
| 30 | Native roundtrip 20.3→4.6 ms; full encode+roundtrip 36.7→23.9 ms | Both whole pairs improved (376→321 pooled), not tablet timing |
| 31 | Durable acceptance→fetch 100.8→93.4 ms, 32/32 hints | **0/32 actual fetch overlap with committed read or journal; mixed whole timing** |
| 32 | Accepted cert+native check 15.7→10.7 ms; row walk 5.9→2.1 ms | Whole browser mixed (421→387 pooled) |
| 33 | Durable acceptance→fetch 83.8→92.1 ms; hint→journal 39.5→45.2 ms | **0/32 overlap; whole browser 326→430 ms pooled; do not retain as a win** |

Separate diagnostic-only browser run (16 exact cases) for candidate 31: guard queue 17.1 ms, parallel IndexedDB epoch/hold + outbox 59.1 ms, final recheck 2.2 ms. Both reads finished together; not evidence that outbox lookup alone caused the delay.

Candidate 25 native suite: 501 passed, 7 ignored. Candidate 30 broad JS/native-format regression runs: 483 behavior tests passed after one isolated PostgreSQL setup retry. Candidate 32 312 passed after three infrastructure retries. Candidate 33 313 passed, 0 failed, 43,928 assertions; Svelte checks had no errors or warnings. This branch is reconstructed from the measured clean patch chain with temporary instrumentation and test-bypass removed; **rerun the suite on this exact branch before relying on it**. The raw timings and all intermediate research patches/figures are retained separately as a private research archive, not vendored here.

## Suggested next steps

1. Independent code review: focus on ownership/byte proofs, stale epoch, mixed edits, undo/redo, immutable certificate locations, native author/frontier and crash/recovery invariants. Reject code complexity that does not pay for itself. Separate/remove non-winning early scheduling experiments 31/33; review 32 as a stand-alone exact comparison change.
2. Test the exact branch locally and compare against the existing #665 head using the same pinned fixture and test relay. Review both stage medians and whole traces; do not compare shared-cloud result directly to physical USB. Verify regression/oracle coverage without diagnostic bypasses.
3. When a real tablet is available, compare a disposable paired notebook under matched physical USB runs, dense and light cases; retain exact strokes, undo/redo/reopen, and D-Bus signal. Measure browser→D-Bus separately from stock editor and panel. No production notebook edits, firmware modification, editor restarts, deployments or merges as part of this review.
4. If queue remains dominant, isolate CPU work from IndexedDB scheduling. Do not delay editor or skip outbox, receipt, epoch/hold or current directory guard just to claim lower latency.

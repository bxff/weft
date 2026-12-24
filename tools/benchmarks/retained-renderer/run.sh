#!/usr/bin/env bash
# Reproduce the recorded 16.67 ms milestone in an isolated, historical checkout.
# Never builds in your active Weft worktree and never reads a real notebook.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(git -C "$here" rev-parse --show-toplevel)"
baseline=df63f70ba85b6c68aad1f8f401d9379487f9dee1
usage() { echo "Usage: $0 {headed|headless-proof} {eager|compound} NEW_RESULTS_DIR"; exit 2; }
[[ $# = 3 ]] || usage
case "$1" in headed|headless-proof) mode="$1";; *) usage;; esac
case "$2" in eager|compound) variant="$2";; *) usage;; esac
mkdir "$3" || { echo "Choose a new results directory (no overwrites)." >&2; exit 2; }
out="$(cd "$3" && pwd)"
scratch="$(mktemp -d "${TMPDIR:-/tmp}/weft-retained-bench.XXXXXX")"
cleanup() {
  git -C "$repo" worktree remove --force "$scratch" >/dev/null 2>&1 || echo "Scratch worktree retained: $scratch" >&2
}
trap cleanup EXIT
trap 'exit 130' INT TERM
git -C "$repo" cat-file -e "$baseline^{commit}" 2>/dev/null || git -C "$repo" fetch origin "$baseline"
git -C "$repo" worktree add --detach "$scratch" "$baseline"
cd "$scratch"
export PATH="$HOME/.bun/bin:$PATH"
# Avoid inheriting undocumented renderer knobs or real relay configuration.
pg_bin="${WEFT_TEST_PG_BIN:-}"
for name in $(compgen -A variable WEFT_ || true); do unset "$name" || true; done
if [[ -n "$pg_bin" ]]; then export WEFT_TEST_PG_BIN="$pg_bin"; fi
export CARGO_TARGET_DIR="$scratch/device/target"
gzip -dc "$here/benchmark-overlay.patch.gz" | git apply --check -
gzip -dc "$here/benchmark-overlay.patch.gz" | git apply -
if [[ "$variant" = compound ]]; then
  gzip -dc "$here/compound-diagnostic.patch.gz" | git apply --check -
  gzip -dc "$here/compound-diagnostic.patch.gz" | git apply -
fi
bun install --frozen-lockfile > "$out/install.log" 2>&1
sdk="$(find node_modules/.bun -path '*/@tldraw/editor/dist-esm/lib/editor/Editor.mjs' | head -1)"
[[ -f "$sdk" ]] || { echo "Expected tldraw editor 5.7.0 package missing" >&2; exit 1; }
(cd "$(dirname "$sdk")"; patch -p1 --dry-run < "$here/sdk.patch"; patch -p1 < "$here/sdk.patch")
(cd apps/web; bun run build --mode benchmark) > "$out/build.log" 2>&1
export WEFT_BENCH_PAGES=96 WEFT_TEST_LANES=5 WEFT_BENCH_WEFT_ONLY=1 WEFT_BENCH_SHARED_PROFILE=1 WEFT_BENCH_ISOLATE=1 WEFT_BENCH_MATCH_STOCK=1 WEFT_NATIVE_ZOOM=1 WEFT_RESIDENT_APP=1 WEFT_WHEEL_DENSE_TRACE=1 WEFT_RESIDENT_LANES=2
export WEFT_NATIVE_BGRA=1 WEFT_RESIDENT_CULL_EXACT=1 WEFT_RESIDENT_DIRECT=guarded WEFT_TRANSPORT_WEIGHTED=1 WEFT_TRANSPORT_NO_PREFETCH=1
export WEFT_RESIDENT_TWO=1 WEFT_RESIDENT_ORDERED_FIFO=1 WEFT_RESIDENT_CONVEYOR=1 WEFT_RESIDENT_FUSED=1 WEFT_RESIDENT_DOMINANCE=1 WEFT_BENCH_RUNS=1
export WEFT_BENCH_STYLE=notes WEFT_BENCH_PENS=mixed WEFT_BENCH_DPR=2 WEFT_BENCH_PATH_MS=2400 WEFT_BENCH_CHANNEL=chrome
if [[ "$mode" = headed ]]; then
  export WEFT_BENCH_HEADED=1 WEFT_BENCH_MIN_HZ=115 WEFT_BENCH_SPLIT=1
else
  export WEFT_BENCH_HEADED=0 WEFT_BENCH_MIN_HZ=40 WEFT_DIRECT_HEADLESS_PROOF=1
fi
if [[ "$variant" = compound ]]; then
  candidate=(WEFT_RESIDENT_EAGER=1 WEFT_RESIDENT_MATERIAL=1 WEFT_RESIDENT_DIRECT_PACKET=1)
  control=(WEFT_RESIDENT_EAGER=1 WEFT_RESIDENT_MATERIAL=0 WEFT_RESIDENT_DIRECT_PACKET=0)
else
  candidate=(WEFT_RESIDENT_EAGER=1)
  control=(WEFT_RESIDENT_EAGER=0)
fi
env "${candidate[@]}" WEFT_BENCH_JSON="$out/proof.json" bun --no-env-file apps/web/bench/direct-wheel-proof.local.ts > "$out/proof.log" 2>&1
python3 "$here/verify-results.py" proof "$out/proof.json"
if [[ "$mode" = headed ]]; then
  env "${control[@]}" WEFT_BENCH_JSON="$out/control.json" bun --no-env-file apps/web/bench/direct-wheel-trace.local.ts > "$out/control.log" 2>&1
  env "${candidate[@]}" WEFT_BENCH_JSON="$out/candidate.json" bun --no-env-file apps/web/bench/direct-wheel-trace.local.ts > "$out/candidate.log" 2>&1
  python3 "$here/score.py" "$out/control.json" "$out/control.json" > "$out/control.audit.json"
  python3 "$here/score.py" "$out/candidate.json" "$out/control.json" > "$out/candidate.audit.json"
  python3 "$here/verify-results.py" summary "$out/control.audit.json" "$out/candidate.audit.json"
fi
echo "Results saved in $out. Temporary checkout automatically discarded."

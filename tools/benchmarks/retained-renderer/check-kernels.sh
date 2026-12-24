#!/usr/bin/env bash
# Rebuild the exact binary artifacts; don't overwrite the production binaries.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(git -C "$here" rev-parse --show-toplevel)"
ink="$repo/apps/web/src/lib/tldraw"
scratch="$(mktemp -d "${TMPDIR:-/tmp}/weft-kernels.XXXXXX")"
trap 'rm -rf -- "$scratch"' EXIT
zig_compile() {
    zig cc -target wasm32-freestanding -O3 -msimd128 -mbulk-memory -DWEFT_ROW_COMMANDS -ffp-contract=off -nostdlib "$1" \
        -Wl,--no-entry -rdynamic -Wl,--export-memory -Wl,--strip-all -o "$2"
}
check() { cmp "$1" "$2"; printf '%s: byte-identical\n' "$(basename "$2")"; }
zig_compile "$repo/packages/rm-ink/native/retained/ink.c" "$scratch/retained-ops.wasm"
check "$scratch/retained-ops.wasm" "$ink/retained-ops.wasm"
zig_compile "$here/kernels/tight/ink.c" "$scratch/tight-band.wasm"
check "$scratch/tight-band.wasm" "$ink/tight-band.wasm"
zig_compile "$here/kernels/project/split.c" "$scratch/project.wasm"
check "$scratch/project.wasm" "$ink/resident-renderer/assets/project.wasm"
zig_compile "$here/kernels/thin/thin-bridge.c" "$scratch/thin.wasm"
check "$scratch/thin.wasm" "$ink/resident-renderer/assets/thin.wasm"
# This measured fused binary was built with LLVM/LLD 20.1.8, not Zig.
# The output basename is included in the WASM name section, so keep it fused.wasm.
clang --target=wasm32-unknown-unknown -O3 -DWEFT_ROW_COMMANDS -ffp-contract=off -nostdlib "$here/kernels/fused/fused.c" \
    -Wl,--no-entry,--export-dynamic,--export-memory -o "$scratch/fused.wasm"
check "$scratch/fused.wasm" "$ink/resident-renderer/assets/fused.wasm"

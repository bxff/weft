#!/bin/sh
set -eu
cd "$(dirname "$0")"
dest="../../../apps/web/src/lib/tldraw/retained-ops.wasm"
zig cc -target wasm32-freestanding -O3 -msimd128 -mbulk-memory -DWEFT_ROW_COMMANDS -ffp-contract=off -nostdlib retained/ink.c \
    -Wl,--no-entry -rdynamic -Wl,--export-memory -Wl,--strip-all -o "$dest"
chmod 644 "$dest"

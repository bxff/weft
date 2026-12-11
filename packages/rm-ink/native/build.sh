#!/bin/sh
set -eu
cd "$(dirname "$0")"
zig cc -target wasm32-freestanding -O3 -ffp-contract=off -nostdlib ink.c \
    -Wl,--no-entry -rdynamic -Wl,--export-memory \
    -Wl,--strip-all -o ink.wasm
chmod 644 ink.wasm

#!/bin/sh
# rustup target add wasm32-unknown-unknown
# cargo install wasm-bindgen-cli --version 0.2.123 --locked
set -eu
cd "$(dirname "$0")/.."
cargo rustc --lib --crate-type cdylib --locked --release -p weft-revisions --target wasm32-unknown-unknown
target=${CARGO_TARGET_DIR:-target}
wasm-bindgen "$target/wasm32-unknown-unknown/release/weft_revisions.wasm" \
  --target web --out-dir target/revisions
bun build revisions/client.ts --target browser --outfile target/revisions/client.mjs

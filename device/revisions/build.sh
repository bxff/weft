#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
command -v cargo >/dev/null || { echo 'Install Rust from https://rustup.rs/ to build the editor.' >&2; exit 1; }

# Keep the CLI in sync with the bindings without replacing a global install.
version=$(awk -F'"' '/^name = "wasm-bindgen"$/ { getline; print $2; exit }' Cargo.lock)
test -n "$version"
target=wasm32-unknown-unknown
if command -v rustup >/dev/null && ! rustup target list --installed | grep -qx "$target"; then
  rustup target add "$target"
fi
bindgen=wasm-bindgen
if [ "$(wasm-bindgen --version 2>/dev/null || true)" != "wasm-bindgen $version" ]; then
  tools=${XDG_CACHE_HOME:-"$HOME/.cache"}/weft/wasm-bindgen-$version
  bindgen="$tools/bin/wasm-bindgen"
  if [ ! -x "$bindgen" ]; then
    cargo install wasm-bindgen-cli --bin wasm-bindgen --version "=$version" --locked --root "$tools"
  fi
fi

output=${CARGO_TARGET_DIR:-${CARGO_BUILD_TARGET_DIR:-target}}
case "${1-}" in
  "") set -- ;;
  --test-compact-moves) set -- --features compact-moves ;;
  *) echo "Unknown browser build option" >&2; exit 1 ;;
esac
cargo rustc --lib --crate-type cdylib --locked --release -p weft-revisions --target "$target" --target-dir "$output" "$@"
"$bindgen" "$output/$target/release/weft_revisions.wasm" \
  --target web --out-dir target/revisions

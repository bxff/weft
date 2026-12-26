#!/bin/sh
# Explicit, standalone install. The host CLI owns all SSH and model checks.
set -eu

usage() {
    echo 'Usage: ./install.sh [--host SSH_ALIAS|root@ADDRESS] [--rm2] [--offline]'
    echo 'Set WEFT_TABLET_HOST instead of --host to reuse the same address.'
}

host=${WEFT_TABLET_HOST:-}
target=aarch64-unknown-linux-musl
offline=false
while [ "$#" -gt 0 ]; do
    case "$1" in
        --host) [ "$#" -ge 2 ] || { usage >&2; exit 2; }; host=$2; shift ;;
        --rm2) target=armv7-unknown-linux-musleabihf ;;
        --offline) offline=true ;;
        --help|-h) usage; exit 0 ;;
        *) usage >&2; exit 2 ;;
    esac
    shift
done
case "$host" in
    ''|-*|@*|*@|*@*@*|*[!A-Za-z0-9_.:@-]*) usage >&2; exit 2 ;;
esac
for tool in cargo rustup zig cargo-zigbuild ssh; do
    command -v "$tool" >/dev/null || { echo "Missing $tool. See tools/weft-tablet/README.md." >&2; exit 1; }
done

# Resolve relative caches and output directories before entering the crate.
case "${CARGO_HOME:-}" in ''|/*) ;; *) export CARGO_HOME="$PWD/$CARGO_HOME" ;; esac
case "${RUSTUP_HOME:-}" in ''|/*) ;; *) export RUSTUP_HOME="$PWD/$RUSTUP_HOME" ;; esac
root=${CARGO_INSTALL_ROOT:-${CARGO_HOME:-"$HOME/.cargo"}}
case "$root" in /*) ;; *) root=$PWD/$root ;; esac
case "${CARGO_TARGET_DIR:-}" in ''|/*) ;; *) export CARGO_TARGET_DIR="$PWD/$CARGO_TARGET_DIR" ;; esac
CDPATH='' cd "$(dirname "$0")"
out=${CARGO_TARGET_DIR:-"$PWD/target"}
if "$offline"; then
    export CARGO_NET_OFFLINE=true RUSTUP_AUTO_INSTALL=0
    if ! rustup target list --installed | grep -Fxq "$target"; then
        echo "Missing Rust target. Run rustup target add $target while online." >&2
        exit 1
    fi
else
    rustup target add "$target"
fi

cargo zigbuild --locked --release --target "$target" --target-dir "$out"
cargo install --locked --path . --root "$root"
exec "$root/bin/weft-tablet" --host "$host" --wait 14s install "$out/$target/release/weft-tablet"

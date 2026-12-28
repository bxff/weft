#!/bin/sh
# Install in the current user's Applications folder. Keep drafts separate.
set -eu
umask 077

fail() { printf '%s\n' "$1" >&2; exit 1; }

verify_app() {
    [ -d "$1" ] && [ ! -L "$1" ] &&
        [ "$(plutil -extract CFBundleIdentifier raw -o - "$1/Contents/Info.plist")" = page.weft.preview ] &&
        [ -x "$1/Contents/MacOS/Try Weft" ] &&
        codesign --verify --deep --strict "$1" ||
        fail "Cannot verify $1. Leaving it untouched."
}

download() {
    printf 'Downloading %s…\n' "$1"
    case "$2" in
        http://localhost:*|http://127.0.0.1:*) curl -qfsS --noproxy '*' "$2" -o "$tmp/download.zip" ;;
        *) curl -qfsSL --retry 2 --proto '=https' --proto-redir '=https' "$2" -o "$tmp/download.zip" ;;
    esac
    actual=$(shasum -a 256 "$tmp/download.zip")
    [ "${actual%% *}" = "$3" ] || fail 'The download did not match its checksum. Nothing was installed.'
    ditto -x -k "$tmp/download.zip" "$tmp"
}

install() {
    base=''
    case "$(uname -m)" in
        arm64) sha256='' ;;
        x86_64) sha256='' ;;
        *) fail 'Try Weft supports Apple silicon and Intel Macs.' ;;
    esac
    if [ -n "$base" ]; then
        [ -n "$sha256" ] || fail 'This preview was built for a different Mac processor.'
        download 'Try Weft' "$base/Try-Weft-$(uname -m)-$sha256.zip" "$sha256"
        candidate="$tmp/Try Weft.app"
        if [ "${base%%:*}" = https ]; then
            spctl --assess --type execute "$candidate" || fail 'macOS could not verify the downloaded application.'
        fi
    else
        needs='Building this preview needs the Xcode Command Line Tools with Swift 6, Bun, Rust with rustup and Node.js 22.12 or later. See https://weft.page/docs/tools#build-try-weft'
        for tool in bun node rustup cargo; do
            command -v "$tool" >/dev/null || fail "$needs"
        done
        node -e 'const [n, m] = process.versions.node.split(".").map(Number)
            process.exit(n > 22 || (n === 22 && m >= 12) ? 0 : 1)' || fail "$needs"
        xcrun --find swiftc >/dev/null 2>&1 || fail "$needs"
        ref=b9b733dba03e45a69fde29a14085101b031fc6af
        download 'the Weft source' "https://github.com/bxff/weft/archive/$ref.zip" \
            9bd9677ca9f043d254f938eccd63a3d66d26f1872de80be18fa1eeeffddd2f11
        sh "$tmp/weft-$ref/apps/cli/mac/try.sh" --build-only
        candidate="$tmp/weft-$ref/apps/cli/dist/Try Weft.app"
    fi
    verify_app "$candidate"
    mv -n "$candidate" "$dir/"
    [ ! -e "$candidate" ] || fail "Another install appeared at $app. Leaving it untouched."
}

main() {
    [ "$(uname -s)" = Darwin ] || fail 'Try Weft requires macOS.'
    [ "$(id -u)" != 0 ] || fail 'Run this command without sudo.'
    case "${HOME:-}" in /*?*) ;; *) fail 'Run this command from your Mac user account.' ;; esac
    dir="$HOME/Applications"
    [ ! -L "$dir" ] || fail "Cannot install through the link at $dir."
    app="$dir/Try Weft.app"
    if [ ! -e "$app" ] && [ ! -L "$app" ]; then
        mkdir -p "$dir"
        tmp=$(mktemp -d "$dir/.try-weft.XXXXXXXX")
        trap 'rm -rf "$tmp"' EXIT
        install
    fi
    verify_app "$app"
    printf 'Opening %s\n' "$app"
    open "$app"
}

# Wait for the whole script before starting a piped install.
main </dev/null

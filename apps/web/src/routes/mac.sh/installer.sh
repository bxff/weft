#!/bin/sh
# Start the browser trial on localhost. Only verified downloads are cached.
set -eu
umask 077

fail() { printf '%s\n' "$1" >&2; exit 1; }

verify() {
    actual=$(shasum -a 256 "$1")
    [ "${actual%% *}" = "$2" ]
}

download() {
    file="$cache/$3"
    [ ! -L "$file" ] || fail 'Cannot use a linked download.'
    [ ! -e "$file" ] || [ -f "$file" ] || fail 'Check the Weft download cache.'
    if [ -f "$file" ] && verify "$file" "$3"; then return; fi
    printf 'Downloading %s…\n' "$1"
    case "$2" in
        http://localhost:*|http://127.0.0.1:*) curl -qfsS --noproxy '*' "$2" -o "$tmp/download" ;;
        *) curl -qfsSL --retry 2 --proto '=https' --proto-redir '=https' "$2" -o "$tmp/download" ;;
    esac
    verify "$tmp/download" "$3" || fail 'The download did not match its checksum. Weft was not started.'
    mv "$tmp/download" "$file"
}

main() {
    [ "$(uname -s)" = Darwin ] || fail 'Try Weft for macOS requires a Mac.'
    [ "$(id -u)" != 0 ] || fail 'Run this command without sudo.'
    case "${HOME:-}" in /*?*) ;; *) fail 'Run this command from your Mac user account.' ;; esac
    website='https://weft.page'
    archive=''
    [ "${#archive}" = 64 ] || fail 'The Mac download is missing. Try the command on weft.page.'
    case "$(uname -m)" in
        arm64) cpu=arm64; digest=0da7ff74ef8611328c8212f17943368713a2ad953fb7d89a8c8a0eae87c23207 ;;
        x86_64) cpu=x64; digest=45830ba752fa0d892c6dcd640946669801293cac820a33591ded40ac075198ec ;;
        *) fail 'Try Weft supports Apple silicon and Intel Macs.' ;;
    esac

    cache="$HOME/Library/Caches/page.weft.mac"
    [ ! -L "$cache" ] || fail 'Cannot use a linked Weft cache.'
    mkdir -p "$cache"
    tmp=$(mktemp -d "$cache/run.XXXXXXXX")
    trap 'rm -rf "$tmp"' EXIT

    download 'Weft' "$website/weft-mac-$archive.zip" "$archive"
    ditto -x -k "$cache/$archive" "$tmp"

    version=v22.22.3
    runtime="node-$version-darwin-$cpu"
    download 'the Node.js runtime' "https://nodejs.org/dist/$version/$runtime.tar.gz" "$digest"
    tar -xzf "$cache/$digest" -C "$tmp" --strip-components=1 "$runtime/bin/node" "$runtime/LICENSE"
    codesign --verify --strict '-R=anchor apple generic and certificate leaf[subject.OU] = "HX7739G8FX"' "$tmp/bin/node" ||
        fail 'macOS could not verify the Node.js Foundation signature.'

    unset NODE_OPTIONS NODE_PATH
    "$tmp/bin/node" "$tmp/payload/start.mjs" "$@"
}

# A truncated pipe must not start the server.
main "$@" </dev/null

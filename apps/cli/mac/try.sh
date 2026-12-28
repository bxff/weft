#!/bin/sh
# Build a private preview on this Mac. Never bundle it in an npm or web release.
set -eu
umask 077
cd "$(dirname "$0")/../../.."
[ "$(uname -s)" = Darwin ] || { echo 'Try Weft requires macOS.' >&2; exit 1; }
case "${1:-}" in
    ''|--build-only|--test) ;;
    *) echo 'Usage: sh apps/cli/mac/try.sh [--build-only|--test]' >&2; exit 1 ;;
esac
app="$PWD/apps/cli/dist/Try Weft.app"
if [ -e "$app" ] || [ -L "$app" ]; then
    id=$(plutil -extract CFBundleIdentifier raw -o - "$app/Contents/Info.plist" 2>/dev/null || true)
    if [ -L "$app" ] || [ "$id" != page.weft.preview ]; then
        echo "Another file already exists at $app" >&2
        exit 1
    fi
    if lsof "$app/Contents/MacOS/Try Weft" >/dev/null 2>&1; then
        echo 'Quit Try Weft before rebuilding it.' >&2
        exit 1
    fi
fi
node=$(node -p 'process.execPath')
"$node" -e 'const [major, minor] = process.versions.node.split(".").map(Number)
    if (major < 22 || (major === 22 && minor < 12)) throw Error("Install Node.js 22.12 or later.")'
xcrun --find swiftc >/dev/null
bun install --frozen-lockfile
sh device/revisions/build.sh
bun run --cwd apps/cli build

cd apps/cli
tmp=$(mktemp -d "$PWD/dist/preview.XXXXXXXX")
trap 'rm -rf "$tmp"' EXIT
bundle="$tmp/Try Weft.app/Contents"
bin="$bundle/MacOS"
res="$bundle/Resources"
mkdir -p "$bin" "$res" "$tmp/Weft.iconset"
cp mac/Info.plist "$bundle/"
main=mac/main.swift
if [ "${1:-}" = --test ]; then main=test/mac-launch.swift; fi
xcrun swiftc -swift-version 6 -O mac/Preview.swift "$main" -o "$bin/Try Weft"
cp "$node" "$bin/node"
cp dist/mac.js "$res/mac.mjs"
cp -R mac/session.mjs dist/mac dist/weft_revisions_bg.wasm dist/tldraw-license.md LICENSE "$res/"
license="$(dirname "$node")/../LICENSE"
if [ -f "$license" ]; then cp "$license" "$res/node-license.txt"; fi

for size in 16 32 128 256 512; do
    icon="$tmp/Weft.iconset/icon_${size}x${size}"
    sips -Z "$size" ../web/static/icons/weft-512.png --out "$icon.png" >/dev/null
    if [ "$size" -lt 512 ]; then
        sips -Z "$((size * 2))" ../web/static/icons/weft-512.png --out "$icon@2x.png" >/dev/null
    fi
done
iconutil -c icns "$tmp/Weft.iconset" -o "$res/Weft.icns"
codesign --sign - "$tmp/Try Weft.app"
codesign --verify --deep --strict "$tmp/Try Weft.app"
if [ "${1:-}" = --test ]; then
    # A broken terminateLater reply leaves the app running after its server exits.
    "$node" -e '
        const { execFileSync } = require("node:child_process")
        const log = execFileSync(process.argv[1], { encoding: "utf8", timeout: 20000 })
        if (!log.includes("Reopened the same session")) throw Error("Mac launcher did not reopen")
    ' "$bin/Try Weft"
    echo 'Mac launch, reopen and Quit passed'
    exit 0
fi
if [ -d "$app" ]; then mv "$app" "$tmp/previous.app"; fi
if ! mv "$tmp/Try Weft.app" "$app"; then
    if [ -d "$tmp/previous.app" ]; then mv "$tmp/previous.app" "$app"; fi
    exit 1
fi
printf 'Built %s\n' "$app"
if [ "${1:-}" != --build-only ]; then open "$app"; fi

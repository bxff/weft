#!/bin/sh
# Build a private copy of the homepage and installer for this Mac only.
# Never include a local ad-hoc signed app in Pages or npm.
set -eu
umask 077
port=${1:?Pass the loopback web server port and an unused output directory.}
case "$port" in ''|0*|*[!0-9]*) exit 1 ;; esac
[ "$port" -le 65535 ]
mkdir "${2:?Pass an unused output directory.}"
out=$(cd "$2" && pwd)
cd "$(dirname "$0")/../../.."
app='apps/cli/dist/Try Weft.app'
codesign --verify --deep --strict "$app"
arch=$(uname -m)
tmp=$(mktemp -d "$out/.package.XXXXXXXX")
trap 'rm -rf "$tmp"' EXIT
ditto -c -k --keepParent --norsrc "$app" "$tmp/app.zip"
digest=$(shasum -a 256 "$tmp/app.zip")
digest=${digest%% *}
export PUBLIC_WEFT_MAC_RELEASE="http://localhost:$port/$arch/$digest"
bun run --cwd apps/web build
grep -Fq "base='http://localhost:$port'" apps/web/build/mac.sh
grep -Fq "$arch) sha256='$digest'" apps/web/build/mac.sh
cp -R apps/web/build/. "$out/"
mv "$tmp/app.zip" "$out/Try-Weft-$arch-$digest.zip"

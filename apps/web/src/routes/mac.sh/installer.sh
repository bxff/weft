#!/bin/sh
# Weft Mac trial launcher
# Keep the verified application and runtime across browser and macOS cache cleanups.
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
    # Older launchers used a purgeable cache. Reuse verified bytes across
    # upgrades without removing the originals or doubling disk use.
    old="$legacy/$3"
    if [ ! -e "$file" ] && [ ! -L "$legacy" ] && [ ! -L "$old" ] && [ -f "$old" ] && verify "$old" "$3"; then
        ln "$old" "$file" 2>/dev/null || { cp "$old" "$tmp/download" && mv "$tmp/download" "$file"; }
        verify "$file" "$3" && return
    fi
    # Only an explicit installation can use the network.
    case "$0" in
        sh|*/sh) ;;
        *) fail 'Missing or damaged installation. Reconnect and run the install command on weft.page again.' ;;
    esac
    printf 'Downloading %s…\n' "$1"
    case "$2" in
        http://localhost:*|http://127.0.0.1:*) curl -qfsS --noproxy '*' "$2" -o "$tmp/download" ;;
        *) curl -qfsSL --retry 2 --proto '=https' --proto-redir '=https' "$2" -o "$tmp/download" ;;
    esac || fail 'Download failed. Reconnect and run the install command on weft.page again.'
    verify "$tmp/download" "$3" || fail 'The download did not match its checksum. Weft was not started. Run the install command on weft.page again.'
    mv "$tmp/download" "$file"
}

# Install only a per-user command. A new Terminal tab can find it even on
# stock macOS, where ~/.local/bin is not on PATH. Never source a profile.
install_command() {
    bin="$HOME/.local/bin"
    target="$bin/try-weft"
    existing=$(command -v try-weft || :)
    [ -z "$existing" ] || [ "$existing" = "$target" ] || return 1
    [ ! -L "$HOME/.local" ] && [ ! -L "$bin" ] && [ ! -L "$target" ] || return 1
    if [ -e "$target" ]; then
        [ -f "$target" ] && grep -Fqx '# Weft Mac trial launcher' "$target" || return 1
    fi
    mkdir -p "$bin" || return 1
    sed "s/^    archive=.*/    archive='$archive'/" "$tmp/payload/try-weft" > "$tmp/try-weft" || return 1
    chmod 700 "$tmp/try-weft" && mv "$tmp/try-weft" "$target" || return 1
    case ":$PATH:" in *":$bin:"*) return 0 ;; esac

    # Expose just this command without adding other directories to PATH.
    case "${SHELL:-/bin/zsh}" in
        */zsh) profile="${ZDOTDIR:-$HOME}/.zshrc" ;;
        */bash)
            profile="$HOME/.bash_profile"
            for rc in .bash_profile .bash_login .profile; do
                if [ -f "$HOME/$rc" ]; then profile="$HOME/$rc"; break; fi
            done ;;
        *) return 1 ;;
    esac
    [ ! -L "$profile" ] && { [ ! -e "$profile" ] || [ -f "$profile" ]; } || return 1
    line=$(cat <<'EOF'
[ ! -x "$HOME/.local/bin/try-weft" ] || command -v try-weft >/dev/null || alias try-weft='~/.local/bin/try-weft'
EOF
)
    if [ ! -f "$profile" ] || ! grep -Fqx "$line" "$profile"; then
        printf '\n%s\n' "$line" >> "$profile" || return 1
        printf 'Added a try-weft shortcut to %s.\n' "$profile"
    fi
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

    legacy="$HOME/Library/Caches/page.weft.mac"
    cache="$HOME/Library/Application Support/page.weft.mac"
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

    case "$0" in
        sh|*/sh)
            if install_command; then
                printf 'Next time, open a new Terminal tab and type try-weft.\n'
            else
                printf 'Could not add the try-weft shortcut. Use the install command again next time.\n' >&2
            fi ;;
    esac

    unset NODE_OPTIONS NODE_PATH
    "$tmp/bin/node" "$tmp/payload/start.mjs" "$@"
}

# A truncated pipe must not start the server.
main "$@" </dev/null

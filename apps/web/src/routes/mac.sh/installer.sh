#!/bin/sh
# Weft Mac trial launcher
# Keep the verified application and runtime across browser and macOS cache cleanups.
set -eu
umask 077

fail() { printf '%s\n' "$1" >&2; exit 1; }

# Stream the installed runtime through the system SHA-256 implementation.
sha256() {
    result=$(/usr/bin/openssl dgst -sha256 < "$1") || return 1
    # LibreSSL prints just the hash. OpenSSL prefixes an algorithm name.
    printf '%s\n' "${result##* }"
}

verify() {
    actual=$(sha256 "$1") && [ "$actual" = "$2" ]
}

fetch() {
    case "$1" in
        http://localhost:*|http://127.0.0.1:*) curl -qfsS --noproxy '*' "$1" -o "$2" ;;
        *) curl -qfsSL --retry 2 --proto '=https' --proto-redir '=https' -H 'Cache-Control: no-cache' "$1" -o "$2" ;;
    esac || fail 'Download failed. Reconnect and run the install command on weft.page again.'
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
    [ "$action" != open ] || fail 'Missing or damaged installation. Reconnect and run the install command on weft.page again.'
    printf 'Downloading %s…\n' "$1"
    fetch "$2" "$tmp/download"
    verify "$tmp/download" "$3" || fail 'The download did not match its checksum. Weft was not started. Run the install command on weft.page again.'
    mv "$tmp/download" "$file"
}

# Install only a per-user command. A new Terminal tab can find it even on
# stock macOS, where ~/.local/bin is not on PATH. Never source a profile.
install_command() {
    bin="$HOME/.local/bin"
    target="$bin/try-weft"
    existing=$(command -v try-weft || :)
    [ ! -L "$HOME/.local" ] && [ ! -L "$bin" ] && [ ! -L "$target" ] || return 1
    if [ -e "$target" ]; then
        [ -f "$target" ] && grep -Fqx '# Weft Mac trial launcher' "$target" || return 1
    elif [ -n "$existing" ]; then
        return 1
    fi
    mkdir -p "$bin" || return 1
    # Publish the two pins together. Never truncate a running launcher.
    next=$(mktemp "$bin/.try-weft.XXXXXXXX") || return 1
    if ! (sed -e "s/^    archive=.*/    archive='$archive'/" -e "s/^    node_hash=.*/    node_hash='$node_hash'/" \
            "$tmp/payload/try-weft" > "$next" &&
        grep -Fqx "    archive='$archive'" "$next" && grep -Fqx "    node_hash='$node_hash'" "$next" &&
        chmod 700 "$next" && mv "$next" "$target"); then
        rm -f "$next"
        return 1
    fi
    if [ -n "$existing" ] && [ "$existing" != "$target" ]; then
        printf 'Another command takes precedence. Weft left it in place.\n' >&2
        shortcut='~/.local/bin/try-weft'
        return 0
    fi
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
    node_hash=''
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

    action=open
    case "$0" in sh|*/sh) action=install ;; esac
    if [ "${1:-}" = --update ]; then
        shift
        action=update
        # Treat the response as data. Only run the launcher from the
        # checksum-verified ZIP, and require both files to agree exactly.
        fetch "$website/mac.sh" "$tmp/latest"
        archive=$(sed -n "s/^    archive='\([0-9a-f]\{64\}\)'$/\1/p" "$tmp/latest")
        [ "${#archive}" = 64 ] || fail 'Cannot read the new Weft version. Your shortcut has not changed.'
    fi

    download 'Weft' "$website/weft-mac-$archive.zip" "$archive"
    ditto -x -k "$cache/$archive" "$tmp"
    if [ "$action" = update ]; then
        sed "s/^    archive=.*/    archive='$archive'/" "$tmp/payload/try-weft" > "$tmp/installer"
        cmp -s "$tmp/latest" "$tmp/installer" || fail 'The update files do not match. Your shortcut has not changed.'
        # The updated launcher handles its own runtime pin and options.
        rm -rf "$tmp/payload"
        /bin/sh -s -- "$@" < "$tmp/installer"
        return
    fi

    # Unpack the large runtime only on install. A normal open checks the
    # exact executable from that signed distribution, even without Caches.
    if [ "$action" = install ]; then
        version=v22.22.3
        runtime="node-$version-darwin-$cpu"
        download 'the Node.js runtime' "https://nodejs.org/dist/$version/$runtime.tar.gz" "$digest"
        tar -xzf "$cache/$digest" -C "$tmp" --strip-components=1 "$runtime/bin/node" "$runtime/LICENSE"
        node="$tmp/bin/node"
        node_hash=$(sha256 "$node")
    else
        node="$cache/node-$node_hash"
        [ ! -L "$node" ] && [ -f "$node" ] && [ -x "$node" ] && verify "$node" "$node_hash" ||
            fail 'Missing or damaged installation. Reconnect and run the install command on weft.page again.'
    fi
    codesign --verify --strict '-R=anchor apple generic and certificate leaf[subject.OU] = "HX7739G8FX"' "$node" ||
        fail 'macOS could not verify the Node.js Foundation signature.'

    if [ "$action" = install ]; then
        node="$cache/node-$node_hash"
        [ ! -L "$node" ] && { [ ! -e "$node" ] || [ -f "$node" ]; } || fail 'Check the Weft runtime.'
        if [ ! -x "$node" ] || ! verify "$node" "$node_hash"; then
            mv "$tmp/bin/node" "$node"
        fi
        shortcut=try-weft
        if install_command; then
            printf 'Next time, open a new Terminal tab and type %s.\n' "$shortcut"
        else
            printf 'Could not add the try-weft shortcut. Use the install command again next time.\n' >&2
        fi
    fi

    unset NODE_OPTIONS NODE_PATH
    WEFT_MAC_ARCHIVE="$archive" "$node" "$tmp/payload/start.mjs" "$@"
}

# A truncated pipe must not start the server.
main "$@" </dev/null

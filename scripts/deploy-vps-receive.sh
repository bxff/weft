# Appended to deploy-preflight.sh. Read a verified git archive from stdin.
sha=$1
# Stage beside src so the swap stays on the same filesystem.
work=$(mktemp -d "$base/.relay-$sha.XXXXXX")
prior="$work/prior"
stage="$work/stage"
committed=0
cleanup() {
    local status=$?
    trap - EXIT HUP INT TERM
    set +e
    if (( ! committed )) && [[ -e "$prior" || -L "$prior" ]]; then
        if [[ -e "$live" || -L "$live" ]] && ! mv -T -- "$live" "$work/failed"; then
            echo "Cannot set aside failed deployment; previous source retained in $prior." >&2
            exit 1
        fi
        if ! mv -T -- "$prior" "$live" ||
            ! timeout 30 "${service[@]}" restart weft-cloud || ! wait_healthy; then
            echo "Rollback did not recover relay health; deployment files retained in $work." >&2
            exit 1
        fi
        # This restores code, not database migrations. Keep schema changes
        # compatible with restarting the previous version.
        echo "Rolled back to the previous relay source." >&2
    fi
    # An existing installation may contain operator-owned source-local files.
    # Keep the complete previous tree on success; mutate/remove nothing in it.
    if (( ! committed )); then rm -rf -- "$work"; fi
    exit "$status"
}
wait_healthy() {
    for i in {1..15}; do
        if health; then return 0; fi
        sleep 1
    done
    return 1
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
mkdir -- "$stage"
tar -xzf - -C "$stage"
test -s "$stage/apps/cloud/src/server.ts"
(cd "$stage" && "$bun" install --frozen-lockfile --filter @weft/cloud)
mv -T -- "$live" "$prior"
mv -T -- "$stage" "$live"
timeout 30 "${service[@]}" restart weft-cloud
wait_healthy
committed=1
echo "Deployed relay $sha. Previous source retained in $prior."

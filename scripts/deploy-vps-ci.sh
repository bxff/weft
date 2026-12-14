#!/bin/bash
# GitHub Actions relay-only deployment. Does not touch tablet releases, relay
# data, systemd units, or the existing private runtime environment.
set -euo pipefail
cd "$(dirname "$0")/.."
: "${VPS_HOST:?Configure VPS_HOST in vps-production}"
: "${VPS_USER:?Configure VPS_USER in vps-production}"
: "${VPS_SSH_KEY:?Configure a dedicated deployment SSH key in vps-production}"
: "${VPS_KNOWN_HOSTS:?Configure a host key verified out of band in vps-production}"
: "${VPS_PORT:=22}"
: "${GITHUB_REPOSITORY:?Set by GitHub Actions}"
: "${GITHUB_SHA:?Set by GitHub Actions}"
[[ "${GITHUB_REF:-}" == refs/heads/main ]]
[[ "$GITHUB_SHA" =~ ^[0-9a-f]{40}$ && "$(git rev-parse HEAD)" == "$GITHUB_SHA" ]]
[[ "$VPS_HOST" =~ ^[[:alnum:]][[:alnum:].:-]*$ ]]
[[ "$VPS_USER" =~ ^[[:alnum:]_][[:alnum:]_.-]*$ ]]
[[ "$VPS_PORT" =~ ^[1-9][0-9]{0,4}$ ]] && (( VPS_PORT < 65536 ))

umask 077
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
printf '%s\n' "$VPS_SSH_KEY" > "$scratch/key"
printf '%s\n' "$VPS_KNOWN_HOSTS" > "$scratch/known_hosts"
unset VPS_SSH_KEY VPS_KNOWN_HOSTS
cat > "$scratch/config" <<SSH
Host weft-ci-vps
    HostName $VPS_HOST
    User $VPS_USER
    Port $VPS_PORT
    IdentityFile "$scratch/key"
    UserKnownHostsFile "$scratch/known_hosts"
    GlobalKnownHostsFile /dev/null
    StrictHostKeyChecking yes
    IdentitiesOnly yes
    IdentityAgent none
    ForwardAgent no
    ClearAllForwardings yes
    BatchMode yes
    ConnectTimeout 10
SSH

# Never rsync the working tree. The exact tested commit is the only payload.
git archive --format=tar.gz "$GITHUB_SHA" > "$scratch/source.tgz"

# This body executes on the existing Linux relay. stdin is the tracked archive.
remote=$(cat scripts/deploy-preflight.sh - <<'REMOTE'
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
REMOTE
)

# Run the freshness check after approval and packaging, immediately before
# the one SSH call (including before the first mutation on the VPS).
head_sha=$(gh api "repos/$GITHUB_REPOSITORY/git/ref/heads/main" --jq .object.sha)
[[ "$head_sha" == "$GITHUB_SHA" ]] || { echo "main has advanced; dispatch the current tested commit." >&2; exit 1; }
unset GH_TOKEN
# POSIX single-quote escaping (the account's login shell invokes bash).
quoted="'${remote//\'/\'\\\'\'}'"
ssh -T -F "$scratch/config" weft-ci-vps "bash -c $quoted bash $GITHUB_SHA" < "$scratch/source.tgz"

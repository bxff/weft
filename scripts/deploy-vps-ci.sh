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
remote=$(cat scripts/deploy-preflight.sh scripts/deploy-vps-receive.sh)

# Run the freshness check after approval and packaging, immediately before
# the one SSH call (including before the first mutation on the VPS).
head_sha=$(gh api "repos/$GITHUB_REPOSITORY/git/ref/heads/main" --jq .object.sha)
[[ "$head_sha" == "$GITHUB_SHA" ]] || { echo "main has advanced; dispatch the current tested commit." >&2; exit 1; }
unset GH_TOKEN
# POSIX single-quote escaping (the account's login shell invokes bash).
quoted="'${remote//\'/\'\\\'\'}'"
ssh -T -F "$scratch/config" weft-ci-vps "bash -c $quoted bash $GITHUB_SHA" < "$scratch/source.tgz"

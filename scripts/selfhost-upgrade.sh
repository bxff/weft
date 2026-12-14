#!/usr/bin/env bash
# Upgrade a standard same-origin Compose checkout to an explicitly pinned release.
set -euo pipefail
fail() { printf 'weft upgrade: %s\n' "$*" >&2; exit 1; }
[[ $# == 2 ]] || fail 'usage: bash scripts/selfhost-upgrade.sh selfhost-vMAJOR.MINOR.PATCH FULL_COMMIT_SHA'
tag=$1
revision=$2
[[ "$tag" =~ ^selfhost-v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ && "$revision" =~ ^[0-9a-f]{40}$ ]] ||
    fail 'expected an exact stable selfhost release tag and 40-character commit SHA'
for tool in git docker bun jq; do
    command -v "$tool" >/dev/null || fail "install $tool first"
done
root=$(pwd -P)
[[ "$(git rev-parse --show-toplevel)" == "$root" && -f docker-compose.selfhost.yml ]] ||
    fail 'run from the root of the deployed Weft checkout'
# Serialize all preflight, staging, and activation for this checkout.
umask 077
state="$root/.weft-upgrade"
mkdir -p -- "$state/backups"
mkdir -- "$state/lock" || fail 'another upgrade is active (or its lock needs operator review)'
stage=
backup=
resume_old=0
active_stage=0
cleanup() {
    status=$?
    trap - EXIT
    if (( status != 0 )); then
        if (( resume_old )); then
            docker start "$old_id" >/dev/null || printf 'Could not restart previous container %s.\n' "$old_id" >&2
        elif (( active_stage )); then
            printf 'Upgrade stopped during activation. Inspect the relay and backup at %s. No automatic rollback was attempted.\n' "$backup" >&2
        fi
    fi
    [[ -z "$stage" ]] || rm -rf -- "$stage"
    rmdir -- "$state/lock"
    exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
[[ ! -e "$state/activation-pending" ]] || fail 'an earlier activation needs operator review (.weft-upgrade/activation-pending)'

clean() { [[ -z "$(git status --porcelain --untracked-files=no)" ]] || fail 'commit or discard tracked checkout changes first'; }
clean
prior=$(git rev-parse HEAD)
if [[ -n "${WEFT_UPGRADE_EXPECT_FROM:-}" && "$WEFT_UPGRADE_EXPECT_FROM" != "$prior" ]]; then
    fail 'the checkout changed since the automatic update was selected'
fi
ref=refs/tags/$tag
if ! git show-ref --verify --quiet "$ref"; then
    git fetch --no-tags origin "$ref:$ref"
fi
[[ "$(git rev-parse --verify "$ref^{commit}")" == "$revision" ]] || fail 'local/remote tag does not match the approved commit'
git merge-base --is-ancestor "$prior" "$revision" || fail 'target is not a forward upgrade of this checkout'

# All operator-owned files remain in place. Read overrides without shell evaluation.
overrides=()
if [[ -n "${WEFT_COMPOSE_OVERRIDES:-}" ]]; then
    IFS=: read -r -a paths <<< "$WEFT_COMPOSE_OVERRIDES"
    for file in "${paths[@]}"; do
        [[ "$file" == /* && -f "$file" ]] || fail 'Compose overrides must be existing absolute paths'
        overrides+=(-f "$file")
    done
fi
compose() { configuration "$root" "$@"; }
configuration() {
    local source=$1
    shift
    docker compose --project-directory "$root" -f "$source/docker-compose.yml" \
        -f "$source/docker-compose.selfhost.yml" ${overrides[@]+"${overrides[@]}"} "$@"
}

# Inspect the deployed project before doing any build or taking it offline.
# Names come from Compose, not a guess based on the directory name.
validate_config() {
    jq -e --arg root "$root" '
        .services.cloud as $c |
        select($c.build.context == $root and $c.build.dockerfile == "apps/cloud/Dockerfile"
            and (($c.build | keys) - ["context", "dockerfile", "target"] | length) == 0
            and ($c.build.target == null or $c.build.target == "encrypted-relay")
            and $c.platform == null and $c.image == null
            and $c.environment.CLOUD_DB == "/data/weft.db" and $c.environment.CLOUD_STATIC_DIR == "/web"
            and ($c.environment.WEFT_DELETION_LEDGER_PATH // "") == ""
            and (($c.command // []) | map(tostring) | join(" ") | test("--(db|static-dir)([= \\t]|$)") | not)) |
        ($c.volumes | map(select(.target == "/data" and .type == "volume" and .read_only != true))) as $data |
        select(($data | length) == 1 and .volumes[$data[0].source].name != null) |
        select($c.volumes | all(.target | startswith("/data/") | not)) |
        select($c.volumes | any(.target == "/web" and .type == "bind" and
            .source == ($root + "/apps/web/build") and .read_only == true)) |
        {project: .name, data: .volumes[$data[0].source].name, image: (.name + "-cloud")}
    '
}
old_config=$(compose config --format json | validate_config) || fail 'this updater requires the documented same-origin Compose build, named data volume and web mount (no external deletion ledger)'
project=$(jq -r .project <<< "$old_config")
volume=$(jq -r .data <<< "$old_config")
old_id=$(compose ps -q cloud)
[[ "$old_id" =~ ^[a-f0-9]{12,64}$ ]] || fail 'expected exactly one running cloud container created with compose up'
old_mounts=$(docker inspect --type container "$old_id")
jq -e --arg root "$root" --arg volume "$volume" '
    .[0] | .State.Running and (.Config.Labels["com.docker.compose.oneoff"] | ascii_downcase) == "false"
    and (.Mounts | any(.Destination == "/data" and .Type == "volume" and .Name == $volume and .RW))
    and (.Mounts | all(.Destination | startswith("/data/") | not))
    and (.Mounts | any(.Destination == "/web" and .Type == "bind" and .Source == ($root + "/apps/web/build") and .RW == false))
    and (.Config.Env | index("CLOUD_DB=/data/weft.db") != null and index("CLOUD_STATIC_DIR=/web") != null)
    and (.Config.Env | all(test("^WEFT_DELETION_LEDGER_PATH=.+") | not))
    and ((.Config.Cmd // []) | join(" ") | test("--(db|static-dir)([= \t]|$)") | not)
' <<< "$old_mounts" >/dev/null || fail 'the running relay does not match the expected data and web mounts'
old_image=$(jq -r '.[0].Image' <<< "$old_mounts")
# Base images can supply org.opencontainers.image.revision; only our
# namespaced label marks a deployment managed by this updater.
deployed=$(jq -r '.[0].Config.Labels["page.weft.selfhost.revision"] // ""' <<< "$old_mounts")
unset old_mounts
[[ -z "$deployed" || "$deployed" == "$prior" ]] || fail 'checkout does not match the running managed release'
if [[ -n "${WEFT_UPGRADE_EXPECT_FROM:-}" && "$deployed" != "$prior" ]]; then
    fail 'automatic updates require a managed release; run one manual upgrade first'
fi
health() {
    docker exec "$1" bun -e '
        const response = await fetch("http://127.0.0.1:" + (process.env.PORT || "8080") + "/api/health", { signal: AbortSignal.timeout(3000) });
        const status = await response.json();
        if (!response.ok || status.daemon !== "weft-cloud" || status.encryptedOnly !== true ||
            !["password", "clerk"].includes(status.authMode)) process.exit(1);
    ' >/dev/null 2>&1 || return 1
    if [[ -n "${WEFT_HEALTH_URL:-}" ]]; then
        curl -fsS --max-time 3 "$WEFT_HEALTH_URL" | jq -e '.daemon == "weft-cloud" and .encryptedOnly == true and (.authMode == "password" or .authMode == "clerk")' >/dev/null || return 1
    fi
}
health "$old_id" || fail 'expected a healthy encrypted relay. Migrate older libraries before upgrading. The running relay was left alone'
if [[ "$deployed" == "$revision" ]]; then
    printf 'Already on %s (%s); no deployment change.\n' "$tag" "$revision"
    exit 0
fi

# Stage exact inputs and copy the existing browser build settings.
stage=$(mktemp -d "$state/stage.XXXXXXXX")
# Keep the outer staging directory private, but do not strip read/traverse
# permissions on sources copied into the image, which runs as USER bun.
git -c tar.umask=0022 archive "$revision" | (umask 022; tar -x -C "$stage")
new_config=$(configuration "$stage" config --format json | validate_config) || fail 'target no longer supports the standard deployment; upgrade manually from its release notes'
[[ "$(jq -r .project <<< "$new_config")" == "$project" && "$(jq -r .data <<< "$new_config")" == "$volume" ]] ||
    fail 'target changes the Compose project or data volume'
new_image=$(jq -r .image <<< "$new_config")
[[ ! -e "$stage/.env" && ! -L "$stage/.env" ]] || fail 'target would replace the deployment environment file'
for env in .env .env.local .env.production .env.production.local; do
    [[ ! -e "$stage/apps/web/$env" && ! -L "$stage/apps/web/$env" ]] ||
        fail 'target would replace operator browser build settings'
    [[ ! -f "apps/web/$env" ]] || cp -- "apps/web/$env" "$stage/apps/web/$env"
done
(cd "$stage"; umask 022; bun install --frozen-lockfile; bun run --cwd apps/web build)
[[ ! -L apps/web/build && ! -L "$stage/apps/web/build" ]] || fail 'editor build directories cannot be symlinks'
[[ -s "$stage/apps/web/build/index.html" && -s apps/web/build/index.html ]] || fail 'the previous and target editor builds must both exist'
artifact="weft-local:sha-$revision"
docker build --label "page.weft.selfhost.revision=$revision" \
    --label "org.opencontainers.image.revision=$revision" -t "$artifact" -f "$stage/apps/cloud/Dockerfile" "$stage"

# Re-check the deployment after the build, then freeze the only data writer.
clean
[[ "$(git rev-parse HEAD)" == "$prior" && "$(compose ps -q cloud)" == "$old_id" ]] || fail 'deployment changed while staging'
[[ "$(docker ps --no-trunc --filter "volume=$volume" --format '{{.ID}}')" == "$(docker inspect --format '{{.Id}}' "$old_id")" ]] ||
    fail 'the relay must be the only running container attached to the data volume'
health "$old_id" || fail 'existing relay became unhealthy; leaving it alone'
# Keep the previous image available without making it an automatic rollback target.
old_pin="weft-local:before-${old_image#sha256:}"
docker tag "$old_image" "$old_pin"
backup=$(mktemp -d "$state/backups/$(date -u +%Y%m%dT%H%M%SZ)-${prior:0:12}.XXXXXXXX")
mkdir -- "$stage/stopped"
printf 'old_commit=%s\nold_image=%s\nold_image_pin=%s\nnew_tag=%s\nnew_commit=%s\nvolume=%s\n' "$prior" "$old_image" "$old_pin" "$tag" "$revision" "$volume" > "$backup/release.txt"
resume_old=1
docker stop --time 30 "$old_id" >/dev/null
# Only the private staging directory sees the stopped volume. Publish the
# same verified capture as a scheduled backup for the offline restore tool.
docker cp "$old_id:/data/." "$stage/stopped/"
[[ -s "$stage/stopped/weft.db" ]] || fail 'backup is missing the database'
(cd "$stage" && bun --no-env-file -e '
    import { Database } from "bun:sqlite";
    import { publishBackup } from "./apps/cloud/src/backup";
    const db = new Database("stopped/weft.db", { readwrite: true, create: false });
    const result = db.query("PRAGMA quick_check").all();
    if (result.length !== 1 || Object.values(result[0])[0] !== "ok") process.exit(1);
    console.log("Verified relay capture", publishBackup(db, process.argv.at(-1), 0));
    db.close();
' "$backup") || fail 'could not verify the stopped relay backup'

# Leave an explicit boundary before replacing any source or static assets.
# A new relay may change schema or accept writes: never blindly downgrade it.
printf '%s\n' "$backup" > "$state/activation-pending"
resume_old=0
active_stage=1
git switch --no-overwrite-ignore --detach "$revision"
# Keep the bind-mounted directory in place. A VM can retain the previous
# directory at this path even after Compose recreates the container.
mkdir -- "$backup/web-build"
(
    shopt -s dotglob
    mv -- apps/web/build/* "$backup/web-build/"
    mv -- "$stage/apps/web/build/"* apps/web/build/
)
docker tag "$artifact" "$new_image"
compose up -d --no-deps --no-build --pull never --force-recreate cloud
new_id=$(compose ps -q cloud)
[[ "$new_id" =~ ^[a-f0-9]{12,64}$ && "$new_id" != "$old_id" ]] || fail 'expected a new cloud container'
[[ "$(docker inspect --format '{{index .Config.Labels "page.weft.selfhost.revision"}}' "$new_id")" == "$revision" ]] || fail 'cloud did not start the pinned image'
for ((attempt=0; attempt<30; attempt++)); do
    if health "$new_id"; then
        rm -- "$state/activation-pending"
        printf 'Weft is healthy on %s (%s). Backup: %s\n' "$tag" "$revision" "$backup"
        exit 0
    fi
    sleep 2
done
fail 'the new relay did not report healthy'

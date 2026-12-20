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
        def volume($name;$path;$ro): any(.volumes[];
            .source == $name and .target == $path and .type == "volume" and (.read_only // false) == $ro);
        .services.cloud as $c | .services.postgres as $pg | .services.backup as $backup |
        .services["check-storage"] as $check |
        select($c.build.context == $root and $c.build.dockerfile == "apps/cloud/Dockerfile"
            and (($c.build | keys) - ["context", "dockerfile", "target"] | length) == 0
            and $c.build.target == "encrypted-relay" and $c.platform == null and $c.image == null
            and $c.environment.WEFT_DATABASE_URL == "postgres://bun@localhost/weft?host=/var/run/postgresql"
            and $c.environment.WEFT_PG_STORAGE_PATH == "/storage" and $c.environment.CLOUD_STATIC_DIR == "/web"
            and ($c.environment | to_entries | all(
                (.key | test("^(CLOUD_DB|WEFT_PREVIOUS_SQLITE_PATH|WEFT_LIBRARY_UPGRADE_DIR|WEFT_SYNC_WINDOW_RESTORE|WEFT_SYNC_WINDOW_REFRESH)$") | not)
                or (.value // "") == ""))
            and $c.depends_on["check-storage"].condition == "service_completed_successfully"
            and $c.depends_on["check-storage"].required != false
            and $check.image == null and $check.platform == null
            and $check.user == "bun" and $check.read_only == true and $check.network_mode == "none"
            and $check.environment.WEFT_DATABASE_URL == $c.environment.WEFT_DATABASE_URL
            and $check.build == $c.build
            and $check.entrypoint == ["bun","--no-env-file","/app/apps/cloud/src/check-storage.ts"]
            and ($c.environment.WEFT_DELETION_LEDGER_PATH // "") == ""
            and $c.command == null and $c.entrypoint == null
            and $pg.build.target == "weft-postgres" and $backup.build.target == "weft-postgres"
            and $pg.environment.PGDATA == "/var/lib/postgresql/18/docker"
            and ($pg.ports // [] | length) == 0 and ($pg.command | index("listen_addresses=") != null)) |
        select($c | volume("cloud-postgres";"/storage";true)
            and volume("cloud-socket";"/var/run/postgresql";true)
            and volume("cloud-archive";"/archive";true) and (.volumes | length) == 4
            and any(.volumes[]; .target == "/web" and .type == "bind" and
                .source == ($root + "/apps/web/build") and .read_only == true)) |
        select($check | volume("cloud-data";"/previous";true)
            and volume("cloud-socket";"/var/run/postgresql";true) and (.volumes | length) == 2) |
        select($pg | volume("cloud-postgres";"/var/lib/postgresql";false)
            and volume("cloud-socket";"/var/run/postgresql";false)
            and volume("cloud-archive";"/archive";false) and volume("cloud-keys";"/keys";false)) |
        select($backup | volume("cloud-socket";"/var/run/postgresql";true)
            and volume("cloud-archive";"/archive";false) and volume("cloud-keys";"/keys";true)) |
        {project: .name, data: .volumes["cloud-postgres"].name, socket: .volumes["cloud-socket"].name,
         previous: .volumes["cloud-data"].name, archive: .volumes["cloud-archive"].name,
         keys: .volumes["cloud-keys"].name, image: (.name + "-cloud")} |
        select(all(.[]; type == "string" and length > 0))
    '
}
old_config=$(compose config --format json | validate_config) ||
    fail 'expected a standard PostgreSQL deployment. Verify storage and follow the manual maintenance instructions in docs/relay-recovery.md'
volume=$(jq -r .data <<< "$old_config")
old_id=$(compose ps -q cloud)
pg_id=$(compose ps -q postgres)
check_id=$(compose ps --all -q check-storage)
[[ "$check_id" =~ ^[a-f0-9]{12,64}$ ]] || fail 'expected the completed storage check for this deployment'
docker inspect --type container "$check_id" | jq -e --argjson cfg "$old_config" '
    def mounted($name;$path): any(.Mounts[]; .Destination==$path and .Type=="volume" and .Name==$name and .RW==false);
    .[0] | .State.Status == "exited" and .State.ExitCode == 0
    and .Config.Labels["com.docker.compose.service"] == "check-storage"
    and (.Config.Labels["com.docker.compose.oneoff"] | ascii_downcase) == "false"
    and mounted($cfg.previous;"/previous") and mounted($cfg.socket;"/var/run/postgresql")
' >/dev/null || fail 'the completed storage check does not match the current volumes'
[[ "$old_id" =~ ^[a-f0-9]{12,64}$ && "$pg_id" =~ ^[a-f0-9]{12,64}$ && "$pg_id" != "$old_id" ]] ||
    fail 'expected one running cloud container and its PostgreSQL service'
old_mounts=$(docker inspect --type container "$old_id")
jq -e --arg root "$root" --argjson cfg "$old_config" '
    def mounted($name;$path): any(.Mounts[]; .Destination==$path and .Type=="volume" and .Name==$name and .RW==false);
    .[0] | .State.Running and (.Config.Labels["com.docker.compose.oneoff"] | ascii_downcase) == "false"
    and mounted($cfg.data;"/storage") and mounted($cfg.socket;"/var/run/postgresql")
    and mounted($cfg.archive;"/archive") and (.Mounts | length) == 4
    and (.Mounts | any(.Destination == "/web" and .Type == "bind" and .Source == ($root + "/apps/web/build") and .RW == false))
    and (.Config.Env | index("WEFT_DATABASE_URL=postgres://bun@localhost/weft?host=/var/run/postgresql") != null
        and index("CLOUD_STATIC_DIR=/web") != null)
    and (.Config.Env | all(test("^(CLOUD_DB|WEFT_PREVIOUS_SQLITE_PATH|WEFT_LIBRARY_UPGRADE_DIR|WEFT_SYNC_WINDOW_RESTORE|WEFT_SYNC_WINDOW_REFRESH|WEFT_DELETION_LEDGER_PATH)=.+") | not))
    and ((.Config.Cmd // []) | join(" ") | test("--(db|static-dir)([= \t]|$)") | not)
' <<< "$old_mounts" >/dev/null || fail 'the running relay does not match the expected data and web mounts'
docker inspect --type container "$pg_id" | jq -e --argjson cfg "$old_config" '
    def mounted($name;$path): any(.Mounts[]; .Destination==$path and .Type=="volume" and .Name==$name and .RW);
    .[0] | .State.Running and (.Config.Labels["com.docker.compose.service"] == "postgres")
    and mounted($cfg.data;"/var/lib/postgresql") and mounted($cfg.socket;"/var/run/postgresql")
    and mounted($cfg.archive;"/archive") and mounted($cfg.keys;"/keys")
    and (.Config.Env | index("PGDATA=/var/lib/postgresql/18/docker") != null)
' >/dev/null || fail 'the live PostgreSQL cluster or recovery volumes differ from Compose'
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
        if (!response.ok || status.daemon !== "weft-cloud" || status.encryptedOnly !== true || status.protocol !== 3 ||
            !["password", "clerk"].includes(status.authMode)) process.exit(1);
    ' >/dev/null 2>&1 || return 1
    if [[ -n "${WEFT_HEALTH_URL:-}" ]]; then
        curl -fsS --max-time 3 "$WEFT_HEALTH_URL" | jq -e '.daemon == "weft-cloud" and .encryptedOnly == true and .protocol == 3 and (.authMode == "password" or .authMode == "clerk")' >/dev/null || return 1
    fi
}
health "$old_id" || fail 'expected a healthy encrypted protocol 3 relay. The running relay was left alone'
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
[[ "$new_config" == "$old_config" ]] || fail 'target changes the Compose project or recovery volumes'
# Only the cloud service is replaced below. A release requiring a new
# database image, backup worker, or WAL command needs a coordinated stop.
# Bundle without executing the entry points to include transitive changes
# to verification and schema code, independent of the staging directory.
worker_signature() {
    configuration "$1" config --format json | jq -cS '.services | {postgres,backup,check: .["check-storage"]}' | (
        cd "$1"
        bun --no-env-file -e '
            const digest = new Bun.CryptoHasher("sha256").update(await Bun.stdin.text());
            const entrypoints = ["archive", "backup", "restore-backup", "check-storage"].map(n => "./apps/cloud/src/" + n + ".ts");
            const result = await Bun.build({ target: "bun", packages: "external", entrypoints });
            if (!result.success || result.outputs.length !== entrypoints.length) process.exit(1);
            for (const file of result.outputs.sort((a,b) => a.path.localeCompare(b.path))) {
                digest.update(Bun.SHA256.hash(await file.arrayBuffer()));
            }
            console.log(digest.digest("hex"));
        '
    )
}
current_workers=$(worker_signature "$root") || fail 'cannot verify current database and backup programs'
target_workers=$(worker_signature "$stage") || fail 'cannot verify target database and backup programs'
if [[ "$current_workers" != "$target_workers" ]] ||
   ! git diff --quiet "$prior" "$revision" -- apps/cloud/Dockerfile apps/cloud/postgres apps/cloud/package.json; then
    fail 'release changes PostgreSQL, storage checks or backup services. Follow the manual maintenance steps in docs/relay-recovery.md'
fi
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
docker build --target encrypted-relay --label "page.weft.selfhost.revision=$revision" \
    --label "org.opencontainers.image.revision=$revision" -t "$artifact" -f "$stage/apps/cloud/Dockerfile" "$stage"

# Re-check the deployment after the build, then freeze the only data writer.
clean
[[ "$(git rev-parse HEAD)" == "$prior" && "$(compose ps -q cloud)" == "$old_id" ]] || fail 'deployment changed while staging'
[[ "$(compose ps -q postgres)" == "$pg_id" ]] || fail 'PostgreSQL changed during staging'
attached=$(docker ps --no-trunc --filter "volume=$volume" --format '{{.ID}}' | sort)
expected=$(printf '%s\n' "$(docker inspect --format '{{.Id}}' "$old_id")" "$(docker inspect --format '{{.Id}}' "$pg_id")" | sort)
[[ "$attached" == "$expected" ]] || fail 'unexpected container attached to the live PostgreSQL volume'
health "$old_id" || fail 'existing relay became unhealthy; leaving it alone'
# Activation uses --no-deps. Run its storage guard before stopping the writer.
[[ "$(compose ps --all -q check-storage)" == "$check_id" ]] || fail 'storage check changed during staging'
compose run --rm --no-deps check-storage || fail 'could not verify storage before activation'
# Keep the previous image available without making it an automatic rollback target.
old_pin="weft-local:before-${old_image#sha256:}"
docker tag "$old_image" "$old_pin"
backup=$(mktemp -d "$state/backups/$(date -u +%Y%m%dT%H%M%SZ)-${prior:0:12}.XXXXXXXX")
printf 'old_commit=%s\nold_image=%s\nold_image_pin=%s\nnew_tag=%s\nnew_commit=%s\nvolume=%s\n' "$prior" "$old_image" "$old_pin" "$tag" "$revision" "$volume" > "$backup/release.txt"
resume_old=1
docker stop --time 30 "$old_id" >/dev/null
# Keep PostgreSQL and WAL archival online. Freeze only the application
# writer, then independently restore and verify the new incremental image.
docker exec --user postgres "$pg_id" bun --no-env-file /app/apps/cloud/src/backup.ts scheduled \
    > "$backup/capture.json" || fail 'could not verify the stopped relay backup'
jq -e '.verified == true and (.action == "incremental" or .action == "seed")
    and (.series | test("^[0-9a-f-]{36}$")) and (.backup | test("^[0-9a-f-]{36}$"))' \
    "$backup/capture.json" >/dev/null || fail 'backup did not return a verified recovery image'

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

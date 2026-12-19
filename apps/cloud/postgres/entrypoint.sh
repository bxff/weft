#!/usr/bin/env bash
# Only the database container sees the live cluster and the recovery key.
set -euo pipefail
if [[ "$1" == postgres && "$(id -u)" == 0 ]]; then
    # Restrict key creation only. The upstream entrypoint creates a root-owned
    # version directory before switching to postgres to initialize PGDATA.
    previous_mask=$(umask)
    umask 077
    chown postgres:postgres /keys
    chmod 700 /keys
    # The relay can stat a known receipt but cannot list or read the archive.
    chown postgres:bun /archive
    chmod 710 /archive
    if [[ ! -e "$WEFT_BACKUP_KEY_FILE" ]]; then
        if [[ -e "$PGDATA/PG_VERSION" || -n "$(find /archive -mindepth 1 -print -quit)" ]]; then
            echo 'Missing backup key. Restore the original key volume before restarting PostgreSQL.' >&2
            exit 1
        fi
        head -c 32 /dev/urandom > "$WEFT_BACKUP_KEY_FILE"
    fi
    [[ -f "$WEFT_BACKUP_KEY_FILE" && ! -L "$WEFT_BACKUP_KEY_FILE" && "$(wc -c < "$WEFT_BACKUP_KEY_FILE")" == 32 ]]
    # The upstream init script requires a nonempty password. The server
    # listens only on a Unix socket and authenticates local users by uid.
    if [[ ! -s "$POSTGRES_PASSWORD_FILE" ]]; then
        od -An -N32 -tx1 /dev/urandom | tr -d ' \n' > "$POSTGRES_PASSWORD_FILE"
    fi
    chown postgres:postgres "$WEFT_BACKUP_KEY_FILE" "$POSTGRES_PASSWORD_FILE"
    chmod 600 "$WEFT_BACKUP_KEY_FILE" "$POSTGRES_PASSWORD_FILE"
    umask "$previous_mask"
fi
exec /usr/local/bin/docker-entrypoint.sh "$@"

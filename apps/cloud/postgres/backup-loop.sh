#!/usr/bin/env bash
# Run once after a fresh installation, then every six hours. A failed
# verification never advances the active chain and is retried explicitly.
set -euo pipefail
umask 077
while :; do
    if [[ "$(psql -X -Atq -v ON_ERROR_STOP=1 -h /var/run/postgresql -d weft \
        -c "SELECT to_regclass('public.config') IS NOT NULL")" == t ]] &&
       [[ "$(psql -X -Atq -v ON_ERROR_STOP=1 -h /var/run/postgresql -d weft \
        -c "SELECT EXISTS(SELECT 1 FROM config WHERE key IN ('served','import_receipt'))")" == t ]]; then
        if bun --no-env-file /app/apps/cloud/src/backup.ts scheduled; then
            sleep 21600
        else
            echo 'Backup verification failed. Check archive capacity and the PostgreSQL logs.' >&2
            sleep 300
        fi
    else
        sleep 10
    fi
done

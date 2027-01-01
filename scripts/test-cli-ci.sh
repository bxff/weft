#!/usr/bin/env bash
# Keep the default correctness selection; only distribute isolated test files.
set -euo pipefail
# Keep hosted runners within their visible CPU allocation; cap at four by default.
if command -v nproc >/dev/null 2>&1; then
    available=$(nproc)
else
    available=$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 1)
fi
case "$available" in ''|*[!0-9]*) available=1 ;; esac
(( available >= 1 )) || available=1
(( available <= 4 )) || available=4
workers=${WEFT_CLI_TEST_WORKERS:-$available}
case "$workers" in 1|2|3|4|5|6|7|8) ;; *)
    echo 'WEFT_CLI_TEST_WORKERS must be 1 through 8' >&2
    exit 2 ;;
esac
node "$(dirname "$0")/check-cli-fixture-shards.mjs"
if [[ "$workers" == 1 ]]; then
    exec bun test "$@"
fi
# Older Bun releases do not have process-level isolated parallel test workers.
# Run the complete serial suite rather than silently skipping coverage.
help=$(bun test --help)
if [[ "$help" != *--parallel=* ]]; then
    echo 'Bun lacks isolated parallel workers; running the complete serial suite' >&2
    exec bun test "$@"
fi
exec bun test --parallel="$workers" --parallel-delay=0 "$@"

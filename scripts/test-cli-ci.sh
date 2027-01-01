#!/usr/bin/env bash
# Keep the default correctness selection; only distribute isolated test files.
set -euo pipefail
workers=${WEFT_CLI_TEST_WORKERS:-4}
case "$workers" in 1|2|3|4|5|6|7|8) ;; *)
    echo 'WEFT_CLI_TEST_WORKERS must be 1 through 8' >&2
    exit 2 ;;
esac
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

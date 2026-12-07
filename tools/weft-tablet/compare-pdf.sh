#!/bin/sh
# Compare rendered pages, ignoring nondeterministic PDF document metadata.
set -eu
if [ "$#" -lt 2 ] || [ "$#" -gt 3 ]; then
    echo 'Usage: compare-pdf.sh EXPECTED.pdf ACTUAL.pdf [DIFF_DIR]' >&2
    exit 2
fi
for command in pdftoppm magick; do
    command -v "$command" >/dev/null || { echo "Missing $command" >&2; exit 2; }
done
absolute() {
    case "$1" in
        /*) printf '%s\n' "$1" ;;
        *) printf '%s/%s\n' "$PWD" "$1" ;;
    esac
}
expected=$(absolute "$1")
actual=$(absolute "$2")
diff_dir=${3:-}
umask 077
temp=$(mktemp -d)
trap 'rm -rf "$temp"' EXIT
mkdir -p "$temp/expected" "$temp/actual"
pdftoppm -r 144 -png "$expected" "$temp/expected/page" || exit 2
pdftoppm -r 144 -png "$actual" "$temp/actual/page" || exit 2
set -- "$temp/expected/"*.png
[ -f "$1" ] || { echo 'Expected PDF has no rendered pages' >&2; exit 2; }
count=$#
set -- "$temp/actual/"*.png
[ -f "$1" ] || { echo 'Actual PDF has no rendered pages' >&2; exit 2; }
if [ "$count" -ne "$#" ]; then
    printf 'Page count differs (expected %s, actual %s)\n' "$count" "$#" >&2
    exit 1
fi
if [ -n "$diff_dir" ]; then
    mkdir -p "$diff_dir"
fi
different=0
for reference in "$temp/expected/"*.png; do
    name=${reference##*/}
    candidate="$temp/actual/$name"
    geometry=$(magick identify -format '%wx%h' "$reference") || exit 2
    candidate_geometry=$(magick identify -format '%wx%h' "$candidate") || exit 2
    if [ "$geometry" != "$candidate_geometry" ]; then
        different=$((different+1))
        printf '%s dimensions differ (expected %s, actual %s)\n' "$name" "$geometry" "$candidate_geometry" >&2
        if [ -n "$diff_dir" ]; then
            cp "$reference" "$diff_dir/expected-$name"
            cp "$candidate" "$diff_dir/actual-$name"
        fi
        continue
    fi
    status=0
    metric=$(magick compare -metric AE "$reference" "$candidate" null: 2>&1) || status=$?
    case "$status" in
        0) ;;
        1)
            different=$((different+1))
            printf '%s differs (%s pixels)\n' "$name" "$metric" >&2
            if [ -n "$diff_dir" ]; then
                diff_status=0
                diff_error=$(magick compare "$reference" "$candidate" "$diff_dir/$name" 2>&1) || diff_status=$?
                if [ "$diff_status" -gt 1 ]; then
                    printf '%s: %s\n' "$name" "$diff_error" >&2
                    exit 2
                fi
            fi
            ;;
        *) printf '%s: %s\n' "$name" "$metric" >&2; exit 2 ;;
    esac
done
printf '{"pages":%s,"different":%s}\n' "$count" "$different"
[ "$different" -eq 0 ]

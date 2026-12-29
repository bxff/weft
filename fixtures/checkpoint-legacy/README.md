# Signed checkpoints from released writers

Each Postcard file contains `(Checkpoint, Objects, Vec<Package>)` from a new synthetic log. Two signed edits create a one-stroke page and then change it. All keys, identifiers, ink, and the one-pixel PNG come from the test generator or the release's native test helpers. The writer resumed its own checkpoint before exporting it.

| Release tag | Source commit | Edit |
| --- | --- | --- |
| tablet-v0.3.2 | `a9845e81f7e752550524a6f1d55de034982c2dea` | An empty `.dirty` sidecar reduced to one value |
| tablet-v0.3.8 | `dc9991a50800fa24d2c085ab6c154322d9621923` | A photo tombstone whose original document or asset history was reduced |
| tablet-v0.3.11 | `92c5a298ab26cb39359f45af559d09a442194506` | Separate erase and move histories before placement evidence |
| tablet-v0.3.18 | `a50b3e0f3e9c1e964fe3a072379d340239d10f1c` | The same four edits with usable checkpoints |

## Reproduce on Unix

Run from the repository root with the release tags available. The release sources, build output, and exported checkpoints use a temporary directory with one shared Cargo target. Fresh encryption nonces change the bytes and object IDs on each run. Compare replayed state and the reader's decisions with `log::checkpoint::legacy`.

```sh
set -eu
work=$(mktemp -d)
export CHECKPOINT_OUTPUT="$work/output" CARGO_TARGET_DIR="$work/target"
mkdir "$CHECKPOINT_OUTPUT"
for n in 2 8 11 18
do
  export CHECKPOINT_RELEASE="tablet-v0.3.$n"
  mkdir "$work/$n"
  git archive "$CHECKPOINT_RELEASE" device fixtures LICENSE | tar -xf - -C "$work/$n"
  cat fixtures/checkpoint-legacy/generate.rs >> "$work/$n/device/revisions/src/ink/native/tests.rs"
  cargo test --locked --manifest-path "$work/$n/device/Cargo.toml" \
    -p weft-revisions --lib freeze_legacy_checkpoint
done
ls "$CHECKPOINT_OUTPUT"
```

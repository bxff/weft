# Check ordinary edit histories

Each seed generates two writers editing the same synthetic page. The runner builds the Rust library tests once per invocation and calls just `ordinary_edit_histories` for each batch. It needs Python 3.10 or newer on macOS or Linux, Cargo and the locked Rust dependencies already cached. Run from the repository root.

## Start and resume

Check seeds 340 through 342, then continue from 343 for up to a minute.

```sh
run="$HOME/.cache/weft/histories"
python3 scripts/history-batches.py "$run" --seed 340 --count 3
python3 scripts/history-batches.py "$run" --seconds 60
```

To run continuously, leave off both limits. Stop with Ctrl-C. Repeat the command to resume.

```sh
python3 scripts/history-batches.py "$run"
```

- Use a dedicated directory for each run. A new directory starts at a random unsigned 64-bit seed unless you specify `--seed`. After the largest seed the next batch starts at zero.
- `--batch-size` accepts 1 through 512 histories and defaults to 32. Smaller batches save progress more often. Each batch uses a temporary directory that the runner removes on success, failure, deadline or interrupt.
- `--count` limits histories in this invocation. `--seconds` limits elapsed time after the build. With both, the first limit wins. The timer can stop a batch partway through, so only previously confirmed batches count.
- Each successful batch prints a JSON line with its range, edit count, cumulative history count, export digest and whether a comparator ran. The digest identifies the exact exported JSONL bytes.

The runner locks the directory and atomically saves the pending range in `progress.json` before starting work. It advances `next` only after verifying the Rust test result, the exported seeds in order, the edit count and any requested comparison. A failed check exits nonzero. An interrupted batch stays pending. Use the printed retry command to run just that batch again. Changing the batch size affects subsequent batches, and `--count` must cover the pending range.

For a single seed in a new directory, use `--seed 340 --count 1`. On a Rust disagreement the generator also removes edits while preserving valid selections and the same failure. To replay its reduced example directly, use the printed `WEFT_HISTORY_REPLAY` value with `cargo test --offline --locked --manifest-path device/Cargo.toml -p weft-revisions --no-default-features --lib ordinary_edit_histories -- --nocapture`. The batch runner ignores inherited replay settings.

## What gets checked

The [generator](../device/revisions/src/ink/native/tests/histories.rs) follows [json-joy’s model testing approach](https://jsonjoy.com/blog/fuzz-testing-rga-crdt/). A simple scene model tracks live pens, moves, erases and layer visibility. Checking after every local edit catches a misplaced pen even when the next edit erases it.

Following [Loro’s approach to testing synchronization](https://github.com/loro-dev/loro/blob/main/crates/fuzz/src/crdt_fuzzer.rs), the test also varies how the edits arrive. For each generated history, Weft checks a fixed set of schedules. These include joining checkpoints in either order, applying reversed edits, reopening files and [delivering encrypted saves](../device/revisions/src/ink/native/tests/histories/exchange.rs) before and after a restart. Duplicate delivery must preserve the result. The tests compare file and checkpoint commitments separately.

## Optional local comparison

Use a trusted offline executable and a separate run directory. Resume with the same executable path.

```sh
python3 scripts/history-batches.py "$HOME/.cache/weft/compared" \
  --seed 340 --count 3 --compare /absolute/path/to/comparator
```

The comparator receives one argument, the absolute path of the newly generated UTF-8 JSONL file. Each row contains a decimal string `seed`, two lists of operations in `history`, base64 pages in `left`, `right` and `joined`, and hexadecimal `fileHash` and `checkpointHash` values. The working and temporary directory lasts for one batch. `WEFT_HISTORY_TEST_BINARY` names the Rust exporter if the comparator needs to regenerate a case.

Check every row and leave the input unchanged. On disagreement, report the seed and differences on stderr and exit nonzero. On success, exit zero and write exactly one JSON object to stdout. For the three seeds above the acknowledgement has this form.

```json
{"status":"equal","first":"340","count":3,"sha256":"fcb0d310586ca9d26fd082af0001bebae8f939eb2e91b8dfd886f6cd9e7c0532"}
```

Compute SHA-256 over the original file including line endings. The runner verifies the receipt and checks the file again. A retry must reproduce the same export digest. The comparator defines what equality means, so record whether it checked drawing semantics, exact bytes or both.

CI runs the finite command-line tests with `python3 -B scripts/test-history-batches.py`. They use the Rust generator and a test executable for the comparison protocol. Continuous runs and independent reader checks are opt-in.

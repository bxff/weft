#!/usr/bin/env python3
"""Replay ordinary edit histories and tablet installs until stopped or a limit is reached."""

import argparse
import fcntl
import hashlib
import json
import math
import os
import re
import secrets
import shlex
import signal
import subprocess
import sys
import tempfile
import time
from pathlib import Path

from record_oracle import compare_records, load_json, page, records, require, summary

TEST = "ink::native::tests::histories::ordinary_edit_histories"
INSTALL = "encrypted::worker::tests::installation::interrupted_installs_converge"
HANDOFF = "encrypted::library::mirror::stopped_handoff_seeded_changes"
PAIRED = "encrypted::library::mirror::rounds::paired_rounds_seeded"
LIMIT = 1 << 64
STOP = 0


class Stopped(Exception):
    """The user stopped this invocation or its time budget expired."""


def request_stop(signum, frame):
    global STOP
    STOP = signum


def check_time(deadline):
    if STOP or time.monotonic() >= deadline:
        raise Stopped(f"signal {STOP}" if STOP else "time limit reached")


def invoke(command, directory, *, deadline=math.inf, env=None, pass_fds=()):
    # A comparator may itself run a helper. Stop the whole batch on a
    # deadline or signal, and wait for the child before removing its input.
    check_time(deadline)
    with subprocess.Popen(
        command,
        cwd=directory,
        env=env,
        pass_fds=pass_fds,
        start_new_session=True,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    ) as child:
        try:
            while True:
                check_time(deadline)
                try:
                    output, errors = child.communicate(
                        timeout=min(0.1, deadline - time.monotonic())
                    )
                    break
                except subprocess.TimeoutExpired:
                    pass
        except BaseException:
            try:
                os.killpg(child.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            raise
    if child.returncode != 0:
        raise ValueError(f"{command[0]} exited {child.returncode}\n{errors or output}")
    return output, errors


def build(package, release):
    name = package.replace("-", "_")
    library = package == "weft-revisions"
    target = ["--no-default-features", "--lib"] if library else ["--bin", name]
    output, _ = invoke(
        [
            "cargo",
            "test",
            "--offline",
            "--locked",
            "-p",
            package,
            *target,
            *(["--release"] if release else []),
            "--no-run",
            "--message-format=json-render-diagnostics",
        ],
        Path(__file__).resolve().parents[1] / "device",
    )
    executables = [
        row["executable"]
        for row in map(json.loads, output.splitlines())
        if row.get("executable")
        and row["target"]["name"] == name
        and row["target"]["kind"] == (["lib"] if library else ["bin"])
        and row["profile"]["test"]
    ]
    require(len(executables) == 1, f"Expected exactly one {package} test executable")
    return executables[0]


def rust_cases(binary, test, first, count, run, **extra):
    env = {k: v for k, v in os.environ.items() if not k.startswith(("WEFT_", "RUST_TEST_"))}
    env.update(
        WEFT_HISTORY_SEED=str(first), WEFT_HISTORY_CASES=str(count), **extra
    )
    output, errors = run(
        [binary, "--exact", test, "--nocapture", "--color=never", "--test-threads=1"], env
    )
    lines = output.splitlines()
    require(
        "running 1 test" in lines
        and f"test {test} ... ok" in lines
        and "test result: ok. 1 passed; 0 failed; 0 ignored;" in output,
        f"Missing successful {test} result\n{errors}{output}",
    )
    return errors.splitlines()


def install(binary, first, count, run):
    output = rust_cases(binary, INSTALL, first, count, run, WEFT_REQUIRE_DBUS="1")
    summary(output, f"checked {count} tablet installs and {count} worker exits, first seed {first}", "installer")
    output = rust_cases(binary, HANDOFF, first, count, run)
    summary(output, f"checked {count} stopped handoffs, first seed {first}", "handoff")
    output = rust_cases(binary, PAIRED, first, count, run)
    summary(output, f"checked {count} paired restarts, first seed {first}", "paired restart")


def check_history(row, seed):
    error = f"Incomplete history at seed {seed}"
    require(isinstance(row, dict) and row.keys() ==
            {"seed", "history", "left", "right", "joined", "fileHash", "checkpointHash"}
            and row["seed"] == str(seed), error)
    for key in ("fileHash", "checkpointHash"):
        require(isinstance(row[key], str) and re.fullmatch("[0-9a-f]{64}", row[key]), error)
    history = row["history"]
    require(isinstance(history, list) and len(history) == 2, error)
    additions = []
    for branch in history:
        require(isinstance(branch, list) and branch, error)
        live, added = 2, 0
        for i, edit in enumerate(branch):
            require(isinstance(edit, dict) and len(edit) == 1, error)
            op, value = next(iter(edit.items()))
            if op == "Hide":
                require(value in ("Lower", "Upper") and i == len(branch) - 1, error)
            elif op == "Erase":
                require(type(value) is int and 0 <= value < live, error)
                live -= 1
            else:
                require(op in ("Draw", "Move") and isinstance(value, list) and len(value) == 2, error)
                layer, index = value if op == "Draw" else reversed(value)
                require(layer in ("Lower", "Upper") and type(index) is int
                        and 0 <= index < (256 if op == "Draw" else live), error)
                live += op == "Draw"
                added += 1
        additions.append(added)
    # Every move or draw adds a placement. Erases retain a tombstone.
    for key, count in zip(("left", "right", "joined"), (*additions, sum(additions))):
        kinds = page(row[key], seed, column=False)[2]
        require(kinds.count(5) == 4 + count, f"Missing or extra {key} placement at seed {seed}")
    return sum(map(len, history))


def generate(binary, path, first, count, run):
    output = rust_cases(binary, TEST, first, count, run, WEFT_HISTORY_EXPORT=str(path))
    digest = hashlib.sha256()
    edits = 0
    with path.open("rb") as source:
        for seed in range(first, first + count):
            line = source.readline()
            require(line.endswith(b"\n"), f"Incomplete export at seed {seed}")
            digest.update(line)
            edits += check_history(load_json(line), seed)
        require(not source.read(1), "Extra exported histories")
    summary(output, f"checked {count} histories, {edits} edits, first seed {first}", "Rust")
    return edits, digest.hexdigest()


def compare(command, binary, export, first, count, digest, run):
    env = {k: v for k, v in os.environ.items() if not k.startswith("WEFT_HISTORY_")}
    env["WEFT_HISTORY_TEST_BINARY"] = binary
    output, _ = run([command, export], env)
    expected = {"status": "equal", "first": str(first), "count": count, "sha256": digest}
    require(output.strip(), "Comparator did not return a receipt")
    receipt = load_json(output)
    require(
        receipt == expected and type(receipt["count"]) is int,
        "Comparator did not confirm this batch",
    )
    require(
        hashlib.sha256(export.read_bytes()).hexdigest() == digest, "Comparator changed its input"
    )


def save(path, state):
    temp = path.with_suffix(".tmp")
    with temp.open("w") as out:
        json.dump(state, out, sort_keys=True)
        out.write("\n")
        out.flush()
        os.fsync(out.fileno())
    temp.replace(path)
    directory = os.open(path.parent, os.O_RDONLY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


def resume(path, options):
    if not path.exists():
        require(
            not any(p.name != ".lock" for p in path.parent.iterdir()),
            "Start in an empty, dedicated run directory",
        )
        first = options.seed if options.seed is not None else secrets.randbits(64)
        return {
            "version": 1,
            "first": str(first),
            "next": str(first),
            "checked": 0,
            "installs": 0,
            "exits": 0,
            "handoffs": 0,
            "pairedRestarts": 0,
            "recordHistories": 0,
            "referenceHistories": 0,
            "recordReader": options.record_reader,
            "batches": 0,
            "pending": 0,
            "comparator": options.compare,
        }
    state = load_json(path.read_text())
    first = int(state["first"])
    checked, pending = state["checked"], state["pending"]
    # Earlier runs covered the codec or a reconstructed install only.
    state.setdefault("installs", 0)
    state.setdefault("exits", 0)
    state.setdefault("handoffs", 0)
    state.setdefault("pairedRestarts", 0)
    state.setdefault("recordHistories", 0)
    state.setdefault("referenceHistories", 0)
    state.setdefault("recordReader", None)
    require(
        state["version"] == 1
        and 0 <= first < LIMIT
        and str(first) == state["first"]
        and type(checked) is int
        and checked >= 0
        and type(state["installs"]) is int
        and type(state["exits"]) is int
        and type(state["handoffs"]) is int
        and type(state["pairedRestarts"]) is int
        and type(state["recordHistories"]) is int
        and type(state["referenceHistories"]) is int
        and 0 <= state["recordHistories"] <= checked
        and state["referenceHistories"] == (state["recordHistories"] if state["recordReader"] else 0)
        and 0 <= state["pairedRestarts"] <= state["handoffs"]
        and 0 <= state["handoffs"] <= state["exits"] <= state["installs"] <= checked
        and type(state["batches"]) is int
        and 0 <= state["batches"] <= checked
        and state["next"] == str((first + checked) % LIMIT)
        and type(pending) is int
        and 0 <= pending <= 512
        and int(state["next"]) + pending <= LIMIT,
        "Inconsistent progress file",
    )
    require(options.seed in (None, first), "Use the original seed or a new run directory")
    require(options.compare == state["comparator"], "Resume with the same comparator")
    require(options.record_reader == state["recordReader"], "Resume with the same record reader")
    require(
        options.count is None or pending <= options.count,
        f"Retry the entire pending batch with --count {pending} or more",
    )
    return state


def batches(options, lock):
    path = options.directory / "progress.json"
    state = resume(path, options)
    binary = build("weft-revisions", options.release)
    companion = build("rmsyncd", options.release)
    deadline = time.monotonic() + options.seconds

    remaining = options.count
    while remaining != 0:
        check_time(deadline)
        first = int(state["next"])
        count = state["pending"] or min(options.batch_size, remaining or LIMIT, LIMIT - first)
        state["pending"] = count
        save(path, state)
        print(f"Checking seeds {first}..{first + count - 1}", file=sys.stderr, flush=True)
        try:
            with tempfile.TemporaryDirectory(dir=path.parent) as work:

                def run(command, env):
                    env.update(TMPDIR=work, TMP=work, TEMP=work)
                    return invoke(command, work, env=env, deadline=deadline, pass_fds=(lock,))

                export = Path(work) / "histories.jsonl"
                edits, digest = generate(binary, export, first, count, run)
                require(state.get("digest", digest) == digest, "Pending export changed on replay")
                state["digest"] = digest
                save(path, state)
                rows, record_digest = records(
                    binary, Path(work) / "columns.jsonl", first, count, run, rust_cases
                )
                require(
                    state.get("recordDigest", record_digest) == record_digest,
                    "Pending column export changed on replay",
                )
                state["recordDigest"] = record_digest
                save(path, state)
                # All schedules consume this seed range. The installer uses
                # recorded pen boundaries and never touches a connected device.
                install(companion, first, count, run)
                if options.compare:
                    compare(options.compare, binary, export, first, count, digest, run)
                if options.record_reader:
                    compare_records(options.record_reader, binary, rows, Path(work), first, run, rust_cases)
            check_time(deadline)
        except BaseException:
            retry = [
                sys.executable,
                str(Path(__file__).resolve()),
                str(path.parent),
                "--count",
                str(count),
            ]
            if options.release:
                retry.append("--release")
            if options.compare:
                retry.extend(["--compare", options.compare])
            if options.record_reader:
                retry.extend(["--record-reader", options.record_reader])
            print("Retry with", shlex.join(retry), file=sys.stderr)
            raise
        state.pop("digest", None)
        state.pop("recordDigest", None)
        state.update(
            next=str((first + count) % LIMIT),
            pending=0,
            checked=state["checked"] + count,
            installs=state["installs"] + count,
            exits=state["exits"] + count,
            handoffs=state["handoffs"] + count,
            pairedRestarts=state["pairedRestarts"] + count,
            recordHistories=state["recordHistories"] + count,
            referenceHistories=state["referenceHistories"] + (count if options.record_reader else 0),
            batches=state["batches"] + 1,
        )
        save(path, state)
        print(
            json.dumps(
                {
                    "batch": state["batches"],
                    "first": str(first),
                    "count": count,
                    "edits": edits,
                    "compared": bool(options.compare),
                    "sha256": digest,
                    "next": state["next"],
                    "checked": state["checked"],
                    "installs": state["installs"],
                    "exits": state["exits"],
                    "handoffs": state["handoffs"],
                    "pairedRestarts": state["pairedRestarts"],
                    "recordSha256": record_digest,
                    "recordHistories": state["recordHistories"],
                    "referenceHistories": state["referenceHistories"],
                }
            ),
            flush=True,
        )
        if remaining is not None:
            remaining -= count


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path, help="new or existing progress directory")
    parser.add_argument("--release", action="store_true", help="use optimized test executables")
    parser.add_argument("--seed", type=int, help="initial u64 seed, random on a new run by default")
    parser.add_argument("--batch-size", type=int, default=32, help="1 to 512 cases, default 32")
    parser.add_argument("--count", type=int, help="maximum histories this invocation")
    parser.add_argument("--seconds", type=float, help="time limit after the offline build")
    parser.add_argument("--compare", type=Path, help="trusted local comparison executable")
    parser.add_argument("--record-reader", type=Path, help="trusted independent save/merge adapter for raw columns")
    options = parser.parse_args()
    if options.seed is not None and not 0 <= options.seed < LIMIT:
        parser.error("use an unsigned 64-bit seed")
    if not 1 <= options.batch_size <= 512 or options.count is not None and options.count < 1:
        parser.error("use a batch size from 1 to 512 and a positive count")
    if options.seconds is None:
        options.seconds = math.inf
    elif not math.isfinite(options.seconds) or options.seconds <= 0:
        parser.error("use a positive finite duration")
    for name in ("compare", "record_reader"):
        path = getattr(options, name)
        if path:
            if not path.is_file() or not os.access(path, os.X_OK):
                parser.error(f"choose a trusted executable file for --{name.replace('_', '-')}")
            setattr(options, name, str(path.resolve(strict=True)))
    options.directory = options.directory.resolve()
    options.directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (options.directory / ".lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            parser.error("this run directory is already in use")
        batches(options, lock.fileno())


if __name__ == "__main__":
    for name in (signal.SIGHUP, signal.SIGTERM, signal.SIGINT):
        signal.signal(name, request_stop)
    try:
        main()
    except Stopped as error:
        print(error, file=sys.stderr)
        sys.exit(128 + STOP if STOP else 0)
    except (OSError, ValueError, KeyError, TypeError) as error:
        sys.exit(str(error))

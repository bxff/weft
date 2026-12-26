"""Exercise the real history exporter and installation worker offline."""

import json
import os
import runpy
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

RUNNER = Path(__file__).with_name("history-batches.py").resolve()

# Exercise the comparator protocol independently of any external reader.
HOOK = """#!/usr/bin/env python3
import hashlib, json, os, sys, time
from pathlib import Path

assert len(sys.argv) == 2 and "WEFT_HISTORY_REPLAY" not in os.environ
assert Path(os.environ["TMPDIR"]).samefile(Path(sys.argv[1]).parent)
Path("scratch").touch()
data = Path(sys.argv[1]).read_bytes()
rows = [json.loads(line) for line in data.splitlines()]
first = rows[0]["seed"]
for i, row in enumerate(rows, int(first)):
    assert row["seed"] == str(i)
    assert all(row[k] for k in ("left", "right", "joined", "fileHash", "checkpointHash"))
mode = os.environ.get("MODE", "")
if mode == "fail" and first == "341":
    sys.exit("stopping at 341")
if mode == "skip":
    sys.exit(0)
if mode in ("pause", "observe") and first == "341":
    Path(os.environ["MARKER"]).write_text(str(os.getpid()))
    if mode == "pause":
        time.sleep(60)
count = len(rows) - int(mode == "partial")
digest = hashlib.sha256(data).hexdigest()
print(json.dumps(dict(status="equal", first=first, count=count, sha256=digest)))
"""


class HistoryBatches(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        self.work = root / "run"
        self.marker = root / "started"
        hook = root / "test comparator"
        hook.write_text(HOOK)
        hook.chmod(0o700)
        self.compare = ["--compare", str(hook)]
        self.command = [sys.executable, str(RUNNER), str(self.work)]

    def env(self, mode):
        return dict(os.environ, MODE=mode, MARKER=str(self.marker), WEFT_HISTORY_REPLAY="[[],[]]")

    def call(self, *args, mode="", failed=False):
        result = subprocess.run(
            [*self.command, *args],
            check=False,
            capture_output=True,
            text=True,
            env=self.env(mode),
            timeout=180,
        )
        self.assertEqual(result.returncode != 0, failed, result.stderr)
        self.assertEqual({p.name for p in self.work.iterdir()}, {".lock", "progress.json"})
        return result

    def progress(self):
        return json.loads((self.work / "progress.json").read_text())

    def test_published_trace_comes_from_the_exporter(self):
        runner = runpy.run_path(str(RUNNER))
        binary = runner["build"]("weft-revisions", False)
        trace = subprocess.run(
            [binary, "--exact", runner["TEST"], "--nocapture"],
            cwd=self.work.parent,
            env={**{k: v for k, v in os.environ.items() if not k.startswith("WEFT_")},
                 "WEFT_HISTORY_SEED": "340", "WEFT_HISTORY_TRACE": "1"},
            text=True, capture_output=True, check=True, timeout=60,
        ).stderr
        tree, checked, _ = trace.partition("\nchecked 1 histories, 7 edits, first seed 340")
        self.assertTrue(checked, trace)
        self.assertTrue(tree.startswith("seed 340\n"), trace)
        article = RUNNER.parents[1] / "apps/web/src/lib/docs/content/posts/fuzzing-weft-against-xochitl.md"
        self.assertIn("```text\n" + tree + "\n```", article.read_text(encoding="utf-8"))

    def test_range_limits_wrap_and_resume(self):
        first = str(2**64 - 2)
        result = self.call("--seed", first, "--batch-size", "3", "--count", "6")
        rows = list(map(json.loads, result.stdout.splitlines()))
        self.assertEqual([(r["first"], r["count"]) for r in rows], [(first, 2), ("0", 3), ("3", 1)])
        self.assertEqual(rows[-1]["next"], "4")
        self.assertEqual(rows[-1]["installs"], 6)
        self.assertEqual(rows[-1]["exits"], 6)
        self.assertEqual(rows[-1]["handoffs"], 6)
        self.assertEqual(rows[-1]["pairedRestarts"], 6)
        self.assertFalse(rows[-1]["compared"])
        self.call("--seed", "340", "--count", "1", failed=True)
        resumed = json.loads(self.call("--count", "1").stdout)
        self.assertEqual((resumed["first"], resumed["checked"]), ("4", 7))

    def test_older_progress_does_not_claim_installs(self):
        self.call("--seed", "732", "--count", "1")
        state = self.progress()
        del state["installs"]
        del state["exits"]
        del state["handoffs"]
        del state["pairedRestarts"]
        (self.work / "progress.json").write_text(json.dumps(state))
        resumed = json.loads(self.call("--count", "1").stdout)
        self.assertEqual((resumed["checked"], resumed["installs"]), (2, 1))

    def test_reconstructed_installs_are_not_counted_as_process_exits(self):
        self.call("--seed", "41", "--count", "2")
        state = self.progress()
        del state["exits"]
        del state["handoffs"]
        del state["pairedRestarts"]
        (self.work / "progress.json").write_text(json.dumps(state))
        resumed = json.loads(self.call("--count", "1").stdout)
        self.assertEqual((resumed["checked"], resumed["installs"], resumed["exits"]), (3, 3, 1))

    def test_resuming_an_exit_only_run_starts_handoffs_at_zero(self):
        self.call("--seed", "73", "--count", "1")
        state = self.progress()
        del state["handoffs"]
        del state["pairedRestarts"]
        (self.work / "progress.json").write_text(json.dumps(state))
        next_batch = json.loads(self.call("--count", "1").stdout)
        self.assertEqual((next_batch["exits"], next_batch["handoffs"]), (2, 1))

    def test_old_handoffs_do_not_count_as_paired_restarts(self):
        self.call("--seed", "5", "--count", "1")
        state = self.progress()
        del state["pairedRestarts"]
        (self.work / "progress.json").write_text(json.dumps(state))
        resumed = json.loads(self.call("--count", "1").stdout)
        self.assertEqual((resumed["handoffs"], resumed["pairedRestarts"]), (2, 1))

    def test_paired_restart_must_report_the_complete_matching_range_once(self):
        runner = runpy.run_path(str(RUNNER))
        installs = ["checked 2 tablet installs and 2 worker exits, first seed 7"]
        handoffs = ["checked 2 stopped handoffs, first seed 7"]
        ok = "checked 2 paired restarts, first seed 7"
        for summary in ([], [ok, ok], [ok.replace("seed 7", "seed 8")], [ok.replace("2 ", "1 ")]):
            results = {runner["INSTALL"]: installs, runner["HANDOFF"]: handoffs, runner["PAIRED"]: summary}
            with patch.dict(runner["install"].__globals__, rust_cases=lambda _, case, *a, **kw: results[case]):
                with self.assertRaisesRegex(ValueError, "Missing paired restart"):
                    runner["install"]("unused", 7, 2, None)

    def test_failed_install_retries_the_same_history_before_comparison(self):
        daemon = self.work.parent / "dbus-daemon"
        daemon.write_text('#!/bin/sh\ntouch "$MARKER.bus"\nexit 1\n')
        daemon.chmod(0o700)
        with patch.dict(os.environ, PATH=f"{daemon.parent}{os.pathsep}{os.environ['PATH']}"):
            self.call("--seed", "341", "--count", "1", *self.compare, mode="observe", failed=True)
        self.assertTrue(self.marker.with_suffix(".bus").exists())
        self.assertFalse(self.marker.exists())
        state = self.progress()
        self.assertEqual((state["checked"], state["installs"], state["pending"]), (0, 0, 1))
        self.assertEqual(state["exits"], 0)
        self.assertEqual(state["handoffs"], 0)
        self.assertEqual(state["pairedRestarts"], 0)
        self.assertEqual(state["next"], "341")
        retry = json.loads(self.call("--count", "1", *self.compare).stdout)
        self.assertEqual((retry["sha256"], retry["next"]), (state["digest"], "342"))
        self.assertEqual((retry["checked"], retry["installs"]), (1, 1))

    def test_random_start_is_durable(self):
        result = json.loads(self.call("--count", "1").stdout)
        first = int(result["first"])
        self.assertTrue(0 <= first < 2**64)
        self.assertEqual(self.progress()["first"], str(first))
        resumed = json.loads(self.call("--count", "1").stdout)
        self.assertEqual(resumed["first"], str((first + 1) % 2**64))

    def test_failed_or_unconfirmed_batch_retries_the_identical_range(self):
        result = self.call(
            "--seed",
            "339",
            "--batch-size",
            "2",
            "--count",
            "5",
            *self.compare,
            mode="fail",
            failed=True,
        )
        self.assertIn("stopping at 341", result.stderr)
        self.assertIn("Retry with", result.stderr)
        self.assertEqual(json.loads(result.stdout)["count"], 2)
        state = self.progress()
        self.assertEqual((state["next"], state["checked"], state["pending"]), ("341", 2, 2))
        self.assertEqual(state["installs"], 2)
        self.assertEqual(state["exits"], 2)
        self.assertEqual(state["handoffs"], 2)
        self.call("--count", "2", failed=True)
        self.call("--count", "1", *self.compare, failed=True)
        for mode in ("skip", "partial"):
            self.call("--count", "2", *self.compare, mode=mode, failed=True)
            self.assertEqual(self.progress(), state)
        replay = self.call("--count", "2", "--batch-size", "1", *self.compare)
        passed = json.loads(replay.stdout)
        self.assertEqual((passed["first"], passed["sha256"]), ("341", state["digest"]))
        self.assertEqual((passed["next"], passed["checked"]), ("343", 4))
        self.assertEqual(self.progress()["pending"], 0)

    def test_continuous_run_stops_and_retries_after_interrupt(self):
        command = [
            *self.command,
            "--seed",
            "340",
            "--batch-size",
            "1",
            "--seconds",
            "20",
            *self.compare,
        ]
        proc = subprocess.Popen(
            command,
            env=self.env("pause"),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        try:
            deadline = time.monotonic() + 120
            while not self.marker.exists() and proc.poll() is None and time.monotonic() < deadline:
                time.sleep(0.025)
            self.assertTrue(self.marker.exists())
            locked = subprocess.run(
                command + ["--count", "1"], check=False, text=True, capture_output=True, timeout=5
            )
            self.assertNotEqual(locked.returncode, 0)
            self.assertIn("already in use", locked.stderr)
        finally:
            proc.send_signal(signal.SIGINT)
            out, errors = proc.communicate(timeout=10)
        self.assertEqual(proc.returncode, 130, errors)
        self.assertEqual(json.loads(out)["edits"], 7)
        self.assertEqual({p.name for p in self.work.iterdir()}, {".lock", "progress.json"})
        with self.assertRaises(ProcessLookupError):
            os.kill(int(self.marker.read_text()), 0)
        state = self.progress()
        self.assertEqual((state["checked"], state["next"], state["pending"]), (1, "341", 1))
        retry = json.loads(self.call("--count", "1", *self.compare).stdout)
        self.assertEqual((retry["sha256"], retry["next"]), (state["digest"], "342"))

    def test_deadline_does_not_count_incomplete_batches(self):
        result = self.call(
            "--seed", "341", "--batch-size", "1", "--seconds", "0.5", *self.compare, mode="pause"
        )
        self.assertIn("time limit reached", result.stderr)
        self.assertEqual(result.stdout, "")
        self.assertEqual(self.progress()["checked"], 0)
        self.assertEqual(self.progress()["pending"], 1)
        if self.marker.exists():
            with self.assertRaises(ProcessLookupError):
                os.kill(int(self.marker.read_text()), 0)
        self.call("--count", "1", *self.compare)
        self.assertEqual(self.progress()["next"], "342")


if __name__ == "__main__":
    unittest.main()

"""Exercise the real history exporter and installation worker offline."""

import base64
import gzip
import hashlib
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

from record_oracle import RECORDS, check_observations, records, replay_requests, summary

RUNNER = Path(__file__).with_name("history-batches.py").resolve()
CORPUS = RUNNER.parents[1] / "fixtures" / "format-columns.jsonl.gz"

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


# A protocol double only. Use the archived responses as content, reproducing
# the count increments for single input saves and two-input merges. A bad
# adapter can give consistently wrong answers across *all* merge schedules.
READER = r"""#!/usr/bin/env python3
import base64, gzip, json, os, sys
from pathlib import Path
from record_oracle import HEADER, page

assert all(not k.startswith("WEFT_") for k in os.environ)
mode = os.environ["MODE"]
corpus = {s["seed"]: s for s in map(json.loads, gzip.decompress(Path(CORPUS_PATH).read_bytes()).splitlines())}
with open(sys.argv[2], "x") as dst:
    for line in Path(sys.argv[1]).read_text().splitlines():
        r = json.loads(line)
        key, pages = r["id"], r["pages"]
        seed, name = key.split("/")
        if mode == "missing" or (mode == "truncated" and name == "merged"):
            break
        reference = corpus[seed]
        entries = ("forward", "reverse", "joined", "merged_again", "merged")
        merged = name in entries
        counts = page(pages[0], key)[1]
        saved = bytearray(base64.b64decode(reference["merged" if merged else "first"]))
        i = len(HEADER)
        while i < len(saved):
            pos = i + 8 + saved[i + 4]
            end = pos + int.from_bytes(saved[i:i + 4], "little")
            if saved[i + 7] == 10:
                saved[pos+1:pos+5] = (counts[0] + int(mode != "unchanged")).to_bytes(4, "little")
                saved[pos+6:pos+10] = (counts[1] + len(pages) - 1).to_bytes(4, "little")
            if mode == "pen" and merged and saved[i + 7] == 5:
                saved[end-1] ^= 1
            if mode == "tombstone" and saved[i + 7] == 7:
                marker = bytes.fromhex("2f028080013f010e4f010f54")
                saved[saved.index(marker, pos, end) + len(marker)] = 2
            if mode == "erase" and saved[i + 7] == 7:
                # Seed 14 spells AB. Report the same valid deletion of A on
                # every route, even though all requests were saves or pen edits.
                a = bytes.fromhex("0c160000002f010e3f00004f000054000000006c03000000010141")
                assert saved.count(a) == 1
                saved = saved.replace(a, bytes.fromhex("0c0e0000002f010e3f00004f00005401000000"))
                for start in (i, pos + 4, pos + 9, pos + 14):
                    size = int.from_bytes(saved[start:start+4], "little")
                    saved[start:start+4] = (size - 8).to_bytes(4, "little")
                end -= 8
            i = end
        ans = {"id": "other" if mode == "wrong" else key, "page": base64.b64encode(saved).decode()}
        print(json.dumps(ans), file=dst)
        if mode == "duplicate":
            print(json.dumps(ans), file=dst)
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

    def test_archived_native_saves_and_exact_return_pages(self):
        # These are synthetic inputs and three independently recorded
        # Paper Pro 3.29 saves per seed. A shared mistake in the editor
        # and its reader cannot change the recorded answers on CI.
        runner = runpy.run_path(str(RUNNER))
        binary = runner["build"]("weft-revisions", False)
        folder = self.work.parent
        rows, _ = records(binary, folder / "columns", 0, 32,
                          lambda cmd, env: runner["invoke"](cmd, folder, env=env), runner["rust_cases"])
        data = gzip.decompress(CORPUS.read_bytes())
        check_observations(rows, data)
        # Pin the observed saves themselves. The replay can normalize away
        # changes to a counter and still produce identical outgoing pages.
        self.assertEqual(hashlib.sha256(data).hexdigest(),
                         "d4b974c4f635c2bf2c7782a18522ff1010ac1656e65f43af7136829da9f72d92")
        observed = folder / "observed"
        observed.write_bytes(data)
        digest = hashlib.sha256()
        for row in rows:
            for key in ("raw", "checkpoint", "left", "right", "joined"):
                digest.update(base64.b64decode(row[key], validate=True))
        self.assertEqual(digest.hexdigest(), "fc396f909bbedd6c4bdb5a081c3ca06ffa4994ac784d0233d74ffa37f77875fb")
        returned = folder / "returned"
        report = runner["rust_cases"](binary, RECORDS, 0, len(rows),
                                      lambda cmd, env: runner["invoke"](cmd, folder, env=env),
                                      WEFT_RECORD_OBSERVATIONS=str(observed), WEFT_AFTER_REWRITE=str(returned))
        summary(report, "checked 32 native rewrites, first seed 0", "rewrite")
        # Hash the actual pages fed back to the independent writer,
        # in order. Updating this requires another reference run.
        output = replay_requests(rows, returned.read_bytes())
        digest = hashlib.sha256()
        for entry in output:
            digest.update(base64.b64decode(entry["pages"][0], validate=True))
        self.assertEqual(digest.hexdigest(), "a1f8b00aeb0c6bd7a000e3f71265d3c8a69c057b1993b6aea996558596a7574b")

        # A missing second observation can be hidden by repeating the first.
        first = json.loads(data.splitlines()[0])
        first["again"] = first["first"]
        with self.assertRaisesRegex(ValueError, "save or merge count"):
            check_observations(rows[:1], (json.dumps(first) + "\n").encode())

        for requests in (output[:2], output[1::-1] + output[2:3], [output[0]] * 3,
                         [dict(output[0], pages=output[0]["pages"] * 2), *output[1:3]]):
            with self.assertRaises(ValueError):
                replay_requests(rows[:1], b"".join((json.dumps(r) + "\n").encode() for r in requests))

    def test_typed_exports_reject_partial_pages_and_repeated_writers(self):
        runner = runpy.run_path(str(RUNNER))
        binary = runner["build"]("weft-revisions", False)
        folder = self.work.parent
        def invoke(cmd, env):
            return runner["invoke"](cmd, folder, env=env)

        rows, _ = records(binary, folder / "columns", 0, 1, invoke, runner["rust_cases"])
        row = rows[0]
        malformed = [
            {**row, "raw": "x"}, {**row, "left": row["right"]}, {**row, "joined": row["left"]},
            {**row, "checkpoint": row["raw"][:-8]}, {**row, "column": {**row["column"], "pen": 1}},
        ]
        path = folder / "malformed"
        for item in malformed:
            path.write_text(json.dumps(item) + "\n")
            with self.assertRaises(ValueError):
                records("unused", path, 0, 1, None, lambda *a, **kw:
                        ["checked 1 native record histories, first seed 0"])

        path = folder / "ordinary"
        runner["generate"](binary, path, 0, 1, invoke)
        row = json.loads(path.read_bytes())
        left, right = row["history"]
        for item in (dict(row, joined=row["left"]), dict(row, fileHash="00"),
                     dict(row, left=True), dict(row, history=[left, []]),
                     dict(row, history=[[{"Move": [True, "Upper"]}, *left[1:]], right])):
            with self.assertRaises(ValueError):
                runner["check_history"](item, 0)
        with self.assertRaisesRegex(ValueError, "Duplicate JSON field"):
            runner["load_json"]('{"count":0,"count":1}')

    def test_no_credit_for_a_wrong_or_partial_native_reference(self):
        hook = self.work.parent / "record reader"
        hook.write_text(READER.replace("CORPUS_PATH", repr(str(CORPUS))).replace(
            "from record_oracle", f"sys.path.insert(0, {str(RUNNER.parent)!r})\nfrom record_oracle"))
        hook.chmod(0o700)
        args = ["--seed", "14", "--count", "1", "--record-reader", str(hook)]
        for mode, expected in (("missing", "missing reply"), ("wrong", "wrong reply"),
                               ("unchanged", "wrong save or merge count"),
                               ("pen", "Changed merged drawing"), ("truncated", "missing reply"),
                               ("duplicate", "wrong reply"), ("erase", "literal"),
                               ("tombstone", "Changed style or tombstone")):
            result = self.call(*args, mode=mode, failed=True)
            self.assertIn(expected, result.stderr)
            state = self.progress()
            self.assertEqual((state["next"], state["pending"], state["checked"]), ("14", 1, 0))
            self.assertEqual((state["recordHistories"], state["referenceHistories"]), (0, 0))
        self.assertIn("same record reader", self.call("--count", "1", failed=True).stderr)
        bad = {**state, "recordDigest": "0" * 64}
        (self.work / "progress.json").write_text(json.dumps(bad))
        self.assertIn("column export changed", self.call(*args, failed=True).stderr)
        (self.work / "progress.json").write_text(json.dumps(state))
        retry = json.loads(self.call(*args).stdout)
        self.assertEqual((retry["next"], retry["recordHistories"], retry["referenceHistories"]),
                         ("15", 1, 1))
        self.assertEqual(retry["recordSha256"], state["recordDigest"])

    def test_export_summary_cannot_replace_page_data(self):
        runner = runpy.run_path(str(RUNNER))
        export = self.work.parent / "export"
        export.write_text('{"seed":"8","history":[[],[]]}\n')
        summaries = ["checked 1 histories, 0 edits, first seed 8"]
        with patch.dict(runner["generate"].__globals__, rust_cases=lambda *a, **kw: summaries):
            with self.assertRaises(ValueError):
                runner["generate"]("unused", export, 8, 1, None)
        bad = dict.fromkeys(("raw", "checkpoint", "left", "right", "joined"), "x")
        export.write_text(json.dumps(dict(seed="8", **bad)) + "\n")
        with self.assertRaises(ValueError):
            records("unused", export, 8, 1, None, lambda *a, **kw:
                    ["checked 1 native record histories, first seed 8"])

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
        self.assertEqual((rows[-1]["recordHistories"], rows[-1]["referenceHistories"]), (6, 0))
        self.call("--seed", "340", "--count", "1", failed=True)
        resumed = json.loads(self.call("--count", "1").stdout)
        self.assertEqual((resumed["first"], resumed["checked"]), ("4", 7))

    def test_older_progress_does_not_claim_installs(self):
        self.call("--seed", "732", "--count", "1")
        state = self.progress()
        for key in ("recordHistories", "referenceHistories", "recordReader"):
            del state[key]
        del state["installs"]
        del state["exits"]
        del state["handoffs"]
        del state["pairedRestarts"]
        (self.work / "progress.json").write_text(json.dumps(state))
        resumed = json.loads(self.call("--count", "1").stdout)
        self.assertEqual((resumed["checked"], resumed["installs"]), (2, 1))
        self.assertEqual((resumed["recordHistories"], resumed["referenceHistories"]), (1, 0))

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
        for summary in ([], [ok, ok], [ok, ok.replace("2 ", "1 ")],
                        [ok.replace("seed 7", "seed 8")], [ok.replace("2 ", "1 ")]):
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

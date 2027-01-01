# Trusted local daemon test lanes

The hosted daemon CI stays unchanged. These optional local tools use the
actual original released binary, PostgreSQL, and Bun tests in a dedicated
Linux CI account or isolated guest. Keep the existing hosted workflow for
untrusted PRs. Never give these scripts production credentials, the host Docker
socket or personal directories.

Generate a plan from a **complete successful** actual JUnit baseline on the
same reviewed commit, not synthetic timings. The report directory must have
the companion filters' full enumerations (including unselected skipped
tests), all other revisions files, status, native capture/rollback and native
generation retention. The existing five original daemon groups can generate
these by adding Bun's JUnit reporter. No genuine skipped daemon case is
accepted; review any newly introduced skip explicitly. The expected source SHA
is the exact reviewed commit from that baseline.

```sh
python3 scripts/prepare-daemon-lanes.py /private/baseline-junit \
  --source-sha "$(git rev-parse HEAD)" --output /private/plan.json
# Existing CI's release/client builds, pinned tools and client typecheck first.
python3 scripts/run-daemon-lanes.py --plan /private/plan.json \
  --report /private/new-run-junit
```

Setup, artifact verification and client typecheck remain mandatory; this
runner is only the daemon test stage. It starts eight independent bounded
Bun processes, uses real timers, checks every observed identity, and fails
closed on omitted/duplicate/unexecuted cases, worker failure or resource
pressure. Each filtered companion run enumerates all companion names, so
missing names cannot silently pass. A new source SHA must get a fresh
calibration; a previous passing result can never substitute for executing the
tests. Timing weights are merely scheduling hints. No firmware, personal
data, logs, or executable artifacts are distributed here.

On an isolated ARM Linux guest on a MacBook Air M4, an identical 456-case
released-binary suite measured 246 s original, 66 s with eight initially
balanced lanes, 61 s with calibrated lanes, and 56 s after condition-based
cleanup (51.818 s test stage). This is a measured warm daemon job, not a
promise that the entire repository's CI or a cold run fits in a minute.
The full browser suite remains a separate critical path.

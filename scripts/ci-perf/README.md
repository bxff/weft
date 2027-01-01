# Mako performance summary reporting

The Mako benchmark is a trusted private runner workload, not a public fork
runner. The stock firmware, real traces, raw native pages, browser exports,
private relay data, per-sample operation IDs and machine paths remain private.
Only the strict aggregate contract in `mako_report.py` may be published.

The pinned tracked fixture is Mako P1 git blob
`726681bff5560a839969e3c499d55a13a98be3f8`. The mixed workload is
two rounds of 16 actual named operations (32 measured samples, separate seed).
The published label-only plan includes all 16 positions (first new-author paste plus 15 subsequent pastes), even though its runner's handshake list uses `plan.slice(1)`. The first paste and subsequent warm distribution are also reported separately. Partial or filtered workloads
cannot pass as a full result. The reducer must preserve actual trusted input
arrival, event-derived D-Bus timestamps and verified clock uncertainty;
upper-bound software emulation observations are explicitly labeled.

Normalize the private reducer contract and preview before sending anything:

    python3 scripts/ci-perf/mako_report.py --baseline private-baseline.json \
      --candidate private-candidate.json > sanitized-summary.json
    python3 scripts/ci-perf/mako_report.py --summary sanitized-summary.json \
      --current-head <exact-pr-head>

The same report can contain a bundle of model/scenario comparisons; no mixed
physical/QEMU deltas or mismatched firmware/workload/harness/run provenance.
Missing, stale, incomplete and correctness-failed results do not assert a
performance improvement. Both timing and correctness gate counts are validated.

The hosted manual-dispatch workflow publishes the sanitized summary to a
single bot-owned comment, updating it in place. It checks the actual PR head,
executes the trusted default-branch reporter only, and never downloads or
executes PR code, firmware or private runner artifacts with write permission.
The publication-run link is not a raw benchmark trace or a deployment
attestation. Do not dispatch the workflow with raw logs. CI deployment and
published-artifact provenance continue to run on their existing GitHub jobs.

    python3 -m unittest discover -s scripts/ci-perf -p 'test_*.py'

The reporter is not proof that the private emulator workload has run: only a
real qualified private reducer result can supply measurements.

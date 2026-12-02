# Dry-run storage retention comparison

Use a stopped offline copy of a file-backed relay database and its matching
blob directory. Invoke the comparison from the repository root.

```sh
bun run --cwd apps/cloud retention-shadow /offline-copy/weft.db ./scenario.json
```

The report compares colder-source rotation under the supplied account cap with a
50-day inactivity simulation for notebooks and PDFs. An optional incoming write
tests whether each policy would fit under the same cap. With no incoming write
the cap-only policy keeps the captured state. A confirmed Plus plan has no
inactivity cutoff. An unknown plan never nominates an age-based candidate.

Start with an input such as the following, then record evidence from the device
and an independently restored capture. Timestamps are Unix epoch milliseconds
and a cap of zero is unlimited.

```json
{
  "user": "synthetic-account",
  "plan": "free",
  "now": 1804406400000,
  "capBytes": 1073741824,
  "restoredBackups": ["/separate-restore/weft.db"],
  "evidence": [],
  "offlineOpens": []
}
```

Each evidence record identifies its catalogue document as `doc`. Supply one
latest `sync` observation with `result` equal to `complete` or `failed`,
`openedOnline`, `openedAt`, `completedAt`, and the exact observed `revision`.
A `tablet` observation needs that exact current revision and an explicit
`pendingEdits: false`. The report's revision is a comparison key for the
current native pages, their assets, and the source file. A report key, catalogue
open time, or fetch request alone does not prove what the tablet has synced.
Record known offline open attempts as `{ "doc": "...", "at": 1804406400000 }`.

The Free simulation first nominates eligible documents past the 50-day window.
If an incoming write still exceeds the cap, it can also rotate strictly colder
source files on in-window documents. Each proposed drop requires a completed
online sync, a current tablet copy with no pending edits and an independently
restored copy matching the catalogue entry, editable state and history. Early
rotation keeps the hosted ink, shapes and history. If verified colder files
cannot release enough bytes, the incoming write pauses. Plus and unknown plans
have no simulated age or early source drops.

The report fingerprints all retained checkpoint fields except relocatable file paths,
verifies checkpoint and image bytes, and compares per-image write metadata, operation history,
retry receipts, publication and replay floors, device change records, per-document
sync metadata, page retirements and covers alongside the current page data. Use a verified stopped restore
with its matching `weft.db-files` directory for each supplied backup. The
report counts the metered and stored payload bytes in the supplied copies.
Stored payload includes checkpoint erase metadata. It excludes receipt bookkeeping,
SQLite overhead, shared templates, and filesystem allocation. A copied relay database can contain account data, so handle the
scenario and results as private operator data.

The command reads the captured state and writes a report to stdout. It does not
set quotas, change the catalogue, request a device fetch, or remove hosted data.

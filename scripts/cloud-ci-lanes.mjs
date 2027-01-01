// Observed test-file costs guide scheduling, never which files are selected.
const seconds = {
    'backup.test.ts': 48.3, 'creem-billing.test.ts': 17.9,
    'sync-window.test.ts': 15.4, 'account-deletion-worker.test.ts': 10.6,
    'change-wait.test.ts': 10.0, 'packs.test.ts': 4.7,
    'encrypted-revisions.test.ts': 3.8, 'capacity.test.ts': 3.7,
    'deletion-witness.test.ts': 3.4, 'account-deletion-rotation.test.ts': 3.4,
    'postgres.test.ts': 2.8, 'verified-import.test.ts': 1.7,
    'account-export.test.ts': 1.2, 'shares.test.ts': 1.1,
    'offline-restore-ledger.test.ts': 1.0, 'encrypted-history.test.ts': 1.0,
    'embedded-relay.test.ts': 1.0, 'transfer-recovery.test.ts': 1.0,
    'limits.test.ts': 0.9, 'account-purge.test.ts': 0.8,
    'library-upgrades.test.ts': 0.7, 'audit-provider-replay.test.ts': 0.6,
    'selfhost-auth.test.ts': 0.5, 'schema-guard.test.ts': 0.5,
    'notebook-shell.test.ts': 0.2, 'content-encoding.test.ts': 0.2,
    'daemon-release.test.ts': 0.2,
}
export function balance(files, workers) {
    if (!Number.isInteger(workers) || workers < 1 || workers > 3) throw Error('expected 1–3 cloud workers')
    if (new Set(files).size !== files.length || !files.length) throw Error('invalid cloud test inventory')
    const weight = name => seconds[name.split('/').at(-1)] ?? 3
    const lanes = Array.from({ length: Math.min(workers, files.length) }, () => ({ files: [], estimate: 0 }))
    // Sort deterministically. New test files are never omitted: unknown files receive
    // a conservative default scheduling weight until measured.
    for (const file of [...files].sort((a, b) => weight(b) - weight(a) || a.localeCompare(b))) {
        const lane = lanes.reduce((best, next) => next.estimate < best.estimate ? next : best)
        lane.files.push(file)
        lane.estimate += weight(file)
    }
    if (lanes.flatMap(lane => lane.files).sort().join('\0') !== [...files].sort().join('\0')) throw Error('cloud test omitted')
    return lanes
}

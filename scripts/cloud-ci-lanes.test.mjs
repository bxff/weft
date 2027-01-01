import test from 'node:test'
import assert from 'node:assert/strict'
import { balance } from './cloud-ci-lanes.mjs'

test('every known and new test file is assigned once, regardless of discovery order', () => {
    const files = ['a/backup.test.ts', 'a/creem-billing.test.ts', 'a/new.spec.ts',
        'a/another_test.js', 'a/capacity.test.ts', 'b/nested/new.spec.ts']
    for (const workers of [1, 2, 3]) {
        const first = balance(files, workers)
        assert.equal(first.length, workers)
        assert.deepEqual(first.flatMap(l => l.files).sort(), [...files].sort())
        assert.deepEqual(first, balance([...files].reverse(), workers))
    }
    assert.throws(() => balance([...files, files[0]], 3), /inventory/)
})

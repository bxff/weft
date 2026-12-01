import assert from 'node:assert/strict'
import test from 'node:test'
import { eligibleUpdate } from './selfhost-update-channel.mjs'

const a = 'a'.repeat(40)
const b = 'b'.repeat(40)
const c = 'c'.repeat(40)
const approved = { from: a, tag: 'selfhost-v1.2.3', commit: b }
const channel = (...updates) => ({ schema: 1, updates })

test('only offers an exact, independently approved upgrade from the installed commit', () => {
  assert.equal(eligibleUpdate(channel(), a), null)
  assert.deepEqual(eligibleUpdate(channel(approved), a), approved)
  assert.equal(eligibleUpdate(channel(approved), b), null)
  assert.equal(eligibleUpdate(channel(approved), c), null)
})

test('rejects malformed versions, non-commit refs, and ambiguous channel entries', () => {
  for (const data of [
    null, [], { schema: 2, updates: [] },
    channel({ ...approved, tag: 'tablet-v1.2.3' }),
    channel({ ...approved, tag: 'selfhost-v1.2.3-beta' }),
    channel({ ...approved, commit: 'main' }),
    channel({ ...approved, from: a.slice(1) }),
    channel({ ...approved, commit: a }),
    channel(approved, { ...approved, commit: c }),
    channel(approved, { ...approved, from: b, commit: a }),
  ]) {
    assert.throws(() => eligibleUpdate(data, a), /Invalid|Cycle/)
  }
  assert.throws(() => eligibleUpdate(channel(approved), 'main'), /Invalid/)
})

test('does not skip steps in a chain of approved updates', () => {
  const onward = { from: b, tag: 'selfhost-v1.2.4', commit: c }
  assert.equal(eligibleUpdate(channel(onward, approved), a), approved)
  assert.equal(eligibleUpdate(channel(onward, approved), b), onward)
})

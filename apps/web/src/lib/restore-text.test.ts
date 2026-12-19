import { expect, test } from 'bun:test'
import { reachesRestoreLimit } from './restore-text'

const erased = (deletedLength: number) => ({ deletedLength, value: null })
const text = (value: string) => ({ deletedLength: 0, value })
const refusal = 'Page needs an earlier edit or an updated reader'
const book = {
    editorTip: () => 'live', editorUpdate: () => undefined,
    pending: async () => [], sameVersion: (a: string, b?: string) => a === b,
}

test('a full page can reach the native text budget exactly before the next revival exceeds it', async () => {
    const full = [text('a🌱z'.repeat(8192))]
    const past = [erased(32_768), erased(65_536)]
    expect(await reachesRestoreLimit(refusal, book, 'live', 'live', [erased(98_303)], full)).toBe(false)
    expect(await reachesRestoreLimit(refusal, book, 'live', 'live', past, full)).toBe(true)
    expect(await reachesRestoreLimit(refusal, book, 'live', 'live', [...past, erased(1)], full)).toBe(true)
    expect(await reachesRestoreLimit(refusal, book, 'live', 'live', [erased(131_072)], full)).toBe(true)
})

test('ambiguous text, a changed page, or a queued save must retain the normal recovery message', async () => {
    const full = [erased(131_072)], next = [text('A')]
    const check = (changes: Partial<Parameters<typeof reachesRestoreLimit>[1]>) =>
        reachesRestoreLimit(refusal, { ...book, ...changes }, 'live', 'live', full, next)
    expect(await check({ pending: async () => ['queued'] })).toBe(false)
    expect(await check({ pending: async () => { throw Error('storage') } })).toBe(false)
    expect(await check({ editorTip: () => 'later' })).toBe(false)
    expect(await check({ editorUpdate: () => 'new' })).toBe(false)
    expect(await reachesRestoreLimit(Error('offline'), book, 'live', 'live', full, next)).toBe(false)
    expect(await reachesRestoreLimit(refusal, book, 'old', 'live', full, next)).toBe(false)
    expect(await reachesRestoreLimit(refusal, book, 'live', 'live', [...full, ...next], next)).toBe(false)
    expect(await reachesRestoreLimit(refusal, book, 'live', 'live', full, [erased(10)])).toBe(false)
})

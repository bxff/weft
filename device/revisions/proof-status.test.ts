import { expect, test } from 'bun:test'
import { Branches } from './branches'
import { UpdateRequired } from './stream'

// Exercise scheduling and error propagation only. No saves or storage.
test('a version mismatch reaches the owner after other eligible streams get their turn', async () => {
    for (const error of [new UpdateRequired(), new Error('offline')]) {
        const attempted: string[] = []
        const pending = new Set(['first', 'second'])
        const manager: Branches = Object.assign(Object.create(Branches.prototype), {
            selection: async () => ({ records: [...pending].map(stream => ({ stream, state: 'active' })) }),
            log: {
                open: async ({stream}: {stream: string}) => ({
                    async sync() { attempted.push(stream); if (stream === 'first') throw error },
                    cache: { pending: async () => [] },
                }),
            },
        })
        const result = manager.resumePending(pending, new AbortController().signal)
        if (error instanceof UpdateRequired) await expect(result).rejects.toBe(error)
        else expect(await result).toBe(1)
        expect(attempted).toEqual(['first', 'second'])
    }
})

import { expect, spyOn, test } from 'bun:test'
import { disputedSlot, receiptError } from './stream-proof'
import { Stream, UpdateRequired } from './stream'

// Only range arithmetic and transport status codes. No journal or save data.
test('comparison passes prior disputes, short reads and gaps without changing the selection', async () => {
    const have = [{ writer: 'a', ranges: [[1, 2], [4, 4]] as [number, number][] },
        { writer: 'b', ranges: [[1, 1]] as [number, number][] }]
    const original = structuredClone(have)
    const compared: number[] = []
    const found = await disputedSlot(have, async remaining => {
        const { writer, ranges } = remaining[0]!
        return [{ writer, seq: ranges[0]![0] }]
    }, slot => {
        compared.push(slot.seq)
        return slot.seq !== 1
    }, async slot => slot.writer === 'a' ? undefined : 'available')
    expect(compared).toEqual([1, 2, 4, 1])
    expect(found).toEqual({ other: { writer: 'b', seq: 1 }, prior: 'available' })
    expect(have).toEqual(original)
})

test('matching positions yield no evidence and invalid replies stop comparison', async () => {
    const have = [{ writer: 'a', ranges: [[1, 2]] as [number, number][] }]
    const first = { writer: 'a', seq: 1 }, last = { writer: 'a', seq: 2 }
    expect(await disputedSlot(have, async () => [first, last], () => true, async () => undefined)).toBeUndefined()
    for (const batch of [[], [first, first], [last], [first, last, first], Array(501).fill(first)]) {
        await expect(disputedSlot(have, async () => batch, () => true, async () => undefined)).rejects.toThrow(/header/)
    }
})

test('426 and newer stream protocols ask for an upgrade without a retry or local writes', async () => {
    const stream: Stream = Object.assign(Object.create(Stream.prototype), {
        relay: 'https://example.invalid', path: '/api/encrypted/v3/',
        connection: { token: async () => 'unused' }, signal: new AbortController().signal,
    })
    const send = spyOn(globalThis, 'fetch').mockRejectedValue(Error('Unexpected fetch'))
    try {
        send.mockResolvedValueOnce(new Response(null, { status: 426 }))
            .mockResolvedValueOnce(Response.json({ version: 4 }))
            .mockResolvedValueOnce(Response.json({ version: '4' }))
        for (let i = 0; i < 2; i++) {
            const error = await stream.inventory().catch(e => e as Error)
            expect(error).toBeInstanceOf(UpdateRequired)
            expect(error).toMatchObject({ status: 426, message: 'Update Weft to resume syncing.' })
        }
        await expect(stream.inventory()).rejects.toThrow('Invalid stream inventory')
        expect(send).toHaveBeenCalledTimes(3)
    } finally { send.mockRestore() }
})

test('inspection propagates access and update errors but keeps mismatched history held during an outage', () => {
    for (const status of [401, 403, 404, 423, 426]) {
        const cause = Object.assign(Error(), { status })
        expect(receiptError(cause)).toBe(cause)
    }
    const outage = Object.assign(Error(), { status: 503 })
    expect(receiptError(outage)).toMatchObject({ message: 'The relay and local save receipts disagree', cause: outage })
})

import { expect, test } from 'bun:test'
import { watchChanges, type EventFeed } from './watch'

// Keep a real pending read, so closing the account has to wake the reader
// even when the response implementation doesn't observe fetch cancellation.
function fixture(id = 'stream', type = 'text/event-stream') {
    const lifetime = new AbortController()
    let wire!: ReadableStreamDefaultController<Uint8Array>
    let request: AbortSignal | undefined
    let cancelled = false
    const feed: EventFeed = {
        id, signal: lifetime.signal,
        async open(signal) {
            request = signal
            return new Response(new ReadableStream<Uint8Array>({
                start(controller) { wire = controller },
                cancel() { cancelled = true },
            }), { headers: { 'content-type': type } })
        },
    }
    return { feed, close: () => lifetime.abort(), send: (chunk: string) => wire.enqueue(new TextEncoder().encode(chunk)),
        aborted: () => !!request?.aborted, cancelled: () => cancelled }
}

test('only complete event frames wake the owner and both private feeds must stay live', async () => {
    const account = new AbortController()
    const book = fixture(), index = fixture('catalogue')
    let hints = 0, live = false
    const stop = watchChanges([book.feed, index.feed], account.signal, () => hints++, value => live = value)
    try {
        book.send(': connected\r\n\r')
        await Bun.sleep(0)
        expect(hints).toBe(0)
        book.send('\n')
        await Bun.sleep(0)
        expect(hints).toBe(1)
        expect(live).toBe(false)
        index.send(': connected\n\n')
        await Bun.sleep(0)
        expect(live).toBe(true)
        expect(hints).toBe(2)
        index.send(': keepalive\n\n')
        book.send('data: chan')
        await Bun.sleep(0)
        expect(hints).toBe(2)
        book.send('ged\n\ndata: changed\n\n')
        await Bun.sleep(0)
        expect(hints).toBe(3)
        book.close()
        await Bun.sleep(0)
        expect(live).toBe(false)
        expect(book.cancelled()).toBe(true)
        expect(index.aborted()).toBe(false)
        account.abort()
        await Bun.sleep(0)
        expect(index.aborted()).toBe(true)
        expect(index.cancelled()).toBe(true)
    } finally { stop() }
})

test('invalid, oversized and non-event responses cannot drive a refresh', async () => {
    for (const [type, body] of [
        ['text/plain', 'data: changed\n\n'],
        ['text/event-stream', 'data: not a change\n\n'],
        ['text/event-stream', 'data: ' + 'x'.repeat(512)],
    ] as const) {
        const source = fixture('stream', type)
        let hints = 0
        const stop = watchChanges([source.feed], new AbortController().signal, () => hints++, () => {})
        try {
            source.send(body)
            await Bun.sleep(0)
            expect(hints).toBe(0)
            expect(source.aborted()).toBe(true)
        } finally { stop() }
    }
})

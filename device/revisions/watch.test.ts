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

test('only an already live stream can omit a verified echo, even across split frames', async () => {
    const source = fixture()
    const token = '0.8.' + 'b'.repeat(64)
    const notice = 'data: changed ' + token + '\n\n'
    let hints = 0
    const covered: string[] = []
    const feed = { ...source.feed, covers: (id: string) => { covered.push(id); return id === token } }
    const stop = watchChanges([feed], new AbortController().signal, () => hints++, () => {})
    try {
        source.send(notice)
        await Bun.sleep(0)
        expect(hints).toBe(1) // a reconnect always checks
        expect(covered).toEqual([])
        source.send(notice.slice(0, 22))
        await Bun.sleep(0)
        source.send(notice.slice(22) + ': keepalive\n\n')
        await Bun.sleep(0)
        expect(hints).toBe(1)
        expect(covered).toEqual([token])
        for (const change of [notice.replace('0.8.', '0.9.'), 'data: changed\n\n',
            notice.replace('0.8.', '1.8.') + notice, 'data: changed\n\n' + notice]) {
            const before = hints
            source.send(change)
            await Bun.sleep(0)
            expect(hints).toBe(before + 1)
        }
        expect(source.aborted()).toBe(false)
    } finally { stop() }
})

test('invalid, oversized and non-event responses cannot drive a refresh', async () => {
    for (const [type, body] of [
        ['text/plain', 'data: changed\n\n'],
        ['text/event-stream', 'data: not a change\n\n'],
        ['text/event-stream', 'data: changed 0.7.bad\n\n'],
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

test('a queued notification cannot be dismissed after its stream disconnects', async () => {
    const source = fixture()
    let current = false
    let pending: (() => boolean) | undefined
    const stop = watchChanges([{ ...source.feed, covers: () => current }], new AbortController().signal,
        covered => { pending = covered }, () => {})
    try {
        source.send(': connected\n\n')
        await Bun.sleep(0)
        source.send('data: changed 0.1.' + 'b'.repeat(64) + '\n\n')
        await Bun.sleep(0)
        expect(pending?.()).toBe(false)
        current = true
        expect(pending?.()).toBe(true)
        source.send('invalid\n\n')
        await Bun.sleep(0)
        expect(source.aborted()).toBe(true)
        expect(pending?.()).toBe(false)
    } finally { stop() }
})

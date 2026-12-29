import { pause } from './offline'

// Event streams carry invalidations only. Even on a reconnect, the caller
// must fetch, verify and adopt changes with the ordinary sync machinery.
export type EventFeed = {
    id: string
    signal: AbortSignal
    open(signal: AbortSignal): Promise<Response>
    covers?(token: string): boolean
}
type Notice = 'live' | 'changed' | 'down'
type Report = (notice: Notice, token?: string) => void
const tagged = /^data: changed ((?:0|[1-9]\d{0,15})\.(?:0|[1-9]\d{0,15})\.[0-9a-f]{64})$/

// A request timeout left on the fetch would also interrupt a healthy long
// response. Arm an inactivity timer instead, renewed by valid frames only.
async function receive(feed: EventFeed, lifetime: AbortSignal, report: Report) {
    const stop = new AbortController()
    const signal = AbortSignal.any([lifetime, stop.signal])
    const cancel = () => stop.abort()
    let alarm = setTimeout(cancel, 15_000)
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    const release = () => { void reader?.cancel().catch(() => {}) }
    try {
        const response = await feed.open(signal)
        signal.throwIfAborted()
        if (response.status !== 200 || !response.body ||
            response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'text/event-stream') return
        reader = response.body.getReader()
        signal.addEventListener('abort', release, { once: true })
        const decoder = new TextDecoder('utf-8', { fatal: true })
        let pending = '', event: Notice | undefined, token: string | undefined
        while (!signal.aborted) {
            const { value, done } = await reader.read()
            if (done || signal.aborted || value.length > 65536) return
            const lines = (pending + decoder.decode(value, { stream: true })).split('\n')
            pending = lines.pop()!
            if (pending.length > 256) return
            let notice: Notice | undefined, single: string | undefined
            for (const raw of lines) {
                const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
                const match = tagged.exec(line)
                if (line === 'data: changed' || match) {
                    token = event ? undefined : match?.[1]
                    event = 'changed'
                }
                else if (line === ': connected' || line === ': keepalive') event ??= 'live'
                else if (line) return
                else {
                    // A coalesced burst may contain a different or legacy
                    // invalidation. Only a single change can be redundant.
                    if (event === 'changed') single = notice === 'changed' ? undefined : token
                    if (notice !== 'changed') notice = event ?? notice
                    event = undefined
                    token = undefined
                }
            }
            if (notice) {
                clearTimeout(alarm)
                alarm = setTimeout(cancel, 35_000)
                report(notice, single)
            }
        }
    } finally {
        clearTimeout(alarm)
        stop.abort()
        signal.removeEventListener('abort', release)
    }
}

// HTTP/1 browsers share a small connection pool between tabs. Leave room
// for uploads and navigation even when many different notebooks are open.
async function withSlot(signal: AbortSignal, open: () => Promise<void>) {
    if (!navigator.locks) return open()
    for (let i = 0; i < 4; i++) {
        signal.throwIfAborted()
        const used = await navigator.locks.request('weft-events-slot/' + i, { ifAvailable: true }, async lock => {
            if (!lock) return false
            signal.throwIfAborted()
            await open()
            return true
        })
        if (used) return
    }
}

async function follow(feed: EventFeed, signal: AbortSignal, update: Report) {
    const id = 'weft-events/' + feed.id
    let tabs: BroadcastChannel | undefined
    const publish: Report = (notice, token) => {
        if (signal.aborted) return
        update(notice, token)
        // Other tabs can run older readers and have their own receipts.
        tabs?.postMessage(notice)
    }
    const lead = async () => {
        publish('down')
        let backoff = 1000
        while (!signal.aborted) {
            const start = Date.now()
            try {
                await withSlot(signal, () => receive(feed, signal, publish))
                if (Date.now() - start > 25_000) backoff = 1000
            } catch (cause) {
                // Authorization may have expired. Reacquire a fresh bearer
                // on each attempt, with no credential or token in the URL.
                if ([401, 403, 409, 423, 429].includes((cause as { status?: number })?.status ?? 0))
                    backoff = Math.max(30_000, backoff)
            }
            if (signal.aborted) return
            publish('down')
            await pause(signal, backoff + Math.random() * 500)
            backoff = Math.min(60_000, backoff * 2)
        }
    }
    if (!navigator.locks) return lead()
    try { tabs = new BroadcastChannel(id) }
    catch { return lead() }
    // Queue one successor per visible tab. A hidden or terminated leader
    // releases the lock, and the next tab connects with its own authority.
    tabs.onmessage = ({ data }) => {
        if (data === 'live' || data === 'changed' || data === 'down') update(data)
    }
    try { await navigator.locks.request(id, { signal }, lead) }
    finally { tabs.close() }
}

export function watchChanges(feeds: EventFeed[], account: AbortSignal, changed: (covered?: () => boolean) => void, ready: (live: boolean) => void) {
    const stop = new AbortController()
    const live = new Set<EventFeed>()
    for (const feed of feeds) {
        const signal = AbortSignal.any([feed.signal, account, stop.signal])
        const update: Report = (notice, token) => {
            if (signal.aborted) return
            const was = live.has(feed)
            if (notice === 'down') live.delete(feed)
            else live.add(feed)
            if (was !== live.has(feed)) ready(live.size === feeds.length)
            // The first complete frame closes the gap between taking a
            // snapshot and registering its subscription, even on takeover.
            if (!was && notice !== 'down') changed()
            else if (notice === 'changed') {
                const covered = token && feed.covers ? () =>
                    !signal.aborted && live.has(feed) && !!feed.covers?.(token) : undefined
                if (!covered?.()) changed(covered)
            }
        }
        void follow(feed, signal, update).catch(() => {}).finally(() => {
            if (live.delete(feed) && !stop.signal.aborted && !account.aborted) ready(false)
        })
    }
    return () => stop.abort()
}

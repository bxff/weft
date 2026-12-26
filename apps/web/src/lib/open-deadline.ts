import type { ReplayProgress } from '../../../../device/revisions/stream'
export type { ReplayProgress }

// A fallback can replay the same local prefix. Main, catalogue and private
// branches count separately. Share this observer only until the first paint.
type Open<T> = (progress: () => void, replay: ReplayProgress) => Promise<T>
export function openNotebookWithDeadline<T>(stop: AbortController, signal: AbortSignal, load: Open<T>) {
    return openWithReplay(stop, signal, load, 120_000)
}

export function openLibraryWithDeadline<T>(stop: AbortController, signal: AbortSignal, load: Open<T>) {
    return openWithReplay(stop, signal, load, Infinity)
}

// Promise callbacks alone can replay a whole local history before the
// browser dispatches input. Give Cancel and the opening view a turn.
function inputTurn() {
    return new Promise<void>(resolve => {
        const { port1, port2 } = new MessageChannel()
        port1.onmessage = () => { port1.close(); port2.close(); resolve() }
        port2.postMessage(null)
    })
}

async function openWithReplay<T>(stop: AbortController, signal: AbortSignal, load: Open<T>, maximum: number) {
    const replay: ReplayProgress = {}
    try {
        return await openWithDeadline(stop, signal, (progress, synchronous) => {
            // One PDF save can require many separate hash-checked chunks.
            const objects = new Set<string>()
            replay.object = id => {
                if (objects.has(id)) return
                objects.add(id)
                progress()
            }
            const counts = new Map<string, number>()
            replay.verified = (stream, count) => {
                if (count <= (counts.get(stream) ?? 0)) return
                counts.set(stream, count)
                progress()
            }
            if (typeof MessageChannel !== 'undefined') replay.inputTurn = inputTurn
            if (maximum === Infinity) {
                replay.transferred = progress
                replay.synchronous = synchronous
            }
            return load(progress, replay)
        }, maximum)
    } finally {
        delete replay.inputTurn
        delete replay.verified
        delete replay.object
        delete replay.transferred
        delete replay.synchronous
    }
}

// IndexedDB opens and dynamic module loads can outlive a cancelled request.
// Release the UI even if a dependency cannot be interrupted. The caller
// keeps the successful journal alive and fences any late result by signal.
async function openWithDeadline<T>(stop: AbortController, signal: AbortSignal,
    load: (progress: () => void, synchronous: NonNullable<ReplayProgress['synchronous']>) => Promise<T>, maximum = Infinity) {
    signal.throwIfAborted()
    const start = performance.now()
    const idle = Math.min(20_000, maximum)
    let expires = start + idle
    let active = true
    const timeout = () => stop.abort(new DOMException('Opening timed out', 'TimeoutError'))
    function progress() {
        if (!active || signal.aborted) return
        const now = performance.now()
        if (now >= expires) return timeout()
        expires = Math.min(start + maximum, now + idle)
    }
    // A single WASM call can occupy the event loop longer than the idle
    // window. Preserve the remaining budget across that call only. Storage
    // and network waits still expire, even if the timer itself runs late.
    function synchronous<R>(work: () => R) {
        const before = performance.now()
        if (active && !signal.aborted && before >= expires) timeout()
        signal.throwIfAborted()
        try { return work() }
        finally { expires += performance.now() - before }
    }
    // One timer, even while replaying thousands of saved edits.
    function check() {
        if (!active || signal.aborted) return
        const remaining = expires - performance.now()
        if (remaining <= 0) return timeout()
        timer = setTimeout(check, Math.ceil(remaining))
    }
    let timer = setTimeout(check, idle)
    let reject!: (reason: unknown) => void
    const interrupted = new Promise<never>((_, fail) => { reject = fail })
    const cancel = () => reject(signal.reason)
    signal.addEventListener('abort', cancel, { once: true })
    try {
        const value = await Promise.race([load(progress, synchronous), interrupted])
        // Synchronous rendering can finish in a microtask before a
        // previously due timer gets its turn.
        if (performance.now() >= expires) timeout()
        signal.throwIfAborted()
        return value
    } catch (cause) {
        stop.abort()
        throw cause
    } finally {
        active = false
        clearTimeout(timer)
        signal.removeEventListener('abort', cancel)
    }
}

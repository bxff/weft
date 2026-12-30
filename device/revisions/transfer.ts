// A notebook and its directory share a foreground sync pass. Attribute
// progress to the exact signal passed to those reads, never to a connection
// that also serves background work, previews, or another account.
const passes = new WeakMap<AbortSignal, SyncPass>()

export function syncPass(signal?: AbortSignal) {
    return signal && passes.get(signal)
}

export class SyncPass {
    readonly signal: AbortSignal
    private readonly idle = new AbortController()
    private alarm: AbortSignal
    private renewedUntil = 0
    private readers = 0

    constructor(private readonly parent: AbortSignal, private readonly idleMs: number, maximum = 120_000) {
        this.signal = AbortSignal.any([parent, this.idle.signal, AbortSignal.timeout(maximum)])
        this.alarm = AbortSignal.timeout(idleMs)
        this.alarm.addEventListener('abort', this.check, { once: true })
        passes.set(this.signal, this)
    }

    // Concurrent books share cancellation and the outer total cap. A
    // moving child keeps the pass alive, never a stalled sibling.
    fork() { return new SyncPass(this.signal, this.idleMs) }

    get expired() {
        return this.signal.aborted && !this.parent.aborted && this.signal.reason?.name === 'TimeoutError'
    }
    get receiving() { return this.readers > 0 && !this.signal.aborted }

    // A single alarm checks the latest deadline. A large paste may arrive
    // in thousands of chunks, each too small to justify another timer.
    private check = () => {
        if (this.signal.aborted) return
        const remaining = this.renewedUntil - performance.now()
        if (remaining <= 0) return this.idle.abort(this.alarm.reason)
        this.alarm = AbortSignal.timeout(Math.ceil(remaining))
        this.alarm.addEventListener('abort', this.check, { once: true })
    }

    progress() {
        if (this.signal.aborted) return
        this.renewedUntil = performance.now() + this.idleMs
        syncPass(this.parent)?.progress()
    }

    private reading(delta: number) {
        this.readers += delta
        syncPass(this.parent)?.reading(delta)
    }

    async read<T>(load: (progress: () => void) => Promise<T>) {
        this.signal.throwIfAborted()
        let started = false
        try {
            const result = await load(() => {
                if (!started) this.reading(1)
                started = true
                this.progress()
            })
            this.signal.throwIfAborted()
            return result
        } finally {
            if (started) this.reading(-1)
        }
    }

    close() {
        this.alarm.removeEventListener('abort', this.check)
        passes.delete(this.signal)
        // One failed parallel fetch can return control while other tasks
        // are still using this pass. They must not outlive it.
        this.idle.abort()
    }
}

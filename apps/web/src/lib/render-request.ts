// A superseded preview may finish an uncancellable read, but it must never
// begin rasterizing or publish after its selection changes.
export function renderRequest<T>(parent: AbortSignal, work: (signal: AbortSignal) => Promise<T>) {
    const stop = new AbortController()
    const signal = AbortSignal.any([parent, stop.signal])
    const promise = Promise.resolve().then(async () => {
        signal.throwIfAborted()
        const result = await work(signal)
        signal.throwIfAborted()
        return result
    })
    // The UI installs its await handler on the next render.
    void promise.catch(() => {})
    return { promise, cancel: () => stop.abort() }
}

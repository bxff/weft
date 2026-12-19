// IndexedDB opens and dynamic module loads can outlive a cancelled request.
// Release the UI even if a dependency cannot be interrupted. The caller
// keeps the successful journal alive and fences any late result by signal.
export async function openWithDeadline<T>(stop: AbortController, signal: AbortSignal,
    load: (progress: () => void) => Promise<T>) {
    signal.throwIfAborted()
    let timer: ReturnType<typeof setTimeout>
    const progress = () => {
        clearTimeout(timer)
        timer = setTimeout(() => stop.abort(new DOMException('Opening timed out', 'TimeoutError')), 20_000)
    }
    progress()
    let reject!: (reason: unknown) => void
    const interrupted = new Promise<never>((_, fail) => { reject = fail })
    const cancel = () => reject(signal.reason)
    signal.addEventListener('abort', cancel, { once: true })
    try { return await Promise.race([load(progress), interrupted]) }
    catch (cause) {
        stop.abort()
        throw cause
    } finally {
        clearTimeout(timer!)
        signal.removeEventListener('abort', cancel)
    }
}

// A disposable worker owns both the password bytes and the Argon2 memory.
export async function passwordKey(password: string, salt: Uint8Array, signal: AbortSignal): Promise<CryptoKey> {
    signal.throwIfAborted()
    if (!password || salt.length !== 16) throw Error('Invalid password or salt')
    const worker = new Worker(new URL('./password.worker.ts', import.meta.url), { type: 'module' })
    const { promise, resolve, reject } = Promise.withResolvers<CryptoKey>()
    const cancel = () => reject(Error('Could not open library'))
    try {
        signal.addEventListener('abort', cancel)
        worker.onerror = worker.onmessageerror = cancel
        worker.onmessage = ({ data }) => data instanceof CryptoKey ? resolve(data) : cancel()
        const bytes = new TextEncoder().encode(password)
        worker.postMessage([bytes, salt], [bytes.buffer])
        return await promise
    } finally {
        signal.removeEventListener('abort', cancel)
        worker.terminate()
    }
}

export const syncUpdate = 'Update Weft to resume syncing.'
export const unsafeRestoreText = 'The tablet cannot safely reopen this restored text'

// Use a verified local copy during rate limits and temporary outages.
// Authorization, missing history and invalid data must still fail.
export function temporarilyUnavailable(response: unknown): boolean {
    const status = (response as { status?: number } | null)?.status
    return status === 429 || status === 502 || status === 503 || status === 504
}

// Wake on cancellation. The caller decides whether to stop or throw.
export function pause(signal: AbortSignal, ms: number) {
    return new Promise<void>(resolve => {
        if (signal.aborted) return resolve()
        const finish = () => {
            clearTimeout(timer)
            signal.removeEventListener('abort', finish)
            resolve()
        }
        const timer = setTimeout(finish, ms)
        signal.addEventListener('abort', finish, { once: true })
    })
}

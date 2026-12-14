// Use a verified local copy during rate limits and temporary outages.
// Authorization, missing history and invalid data must still fail.
export function temporarilyUnavailable(response: unknown): boolean {
    const status = (response as { status?: number } | null)?.status
    return status === 429 || status === 502 || status === 503 || status === 504
}

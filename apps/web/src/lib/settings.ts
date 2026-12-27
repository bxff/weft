const URL_KEY = 'weft-server-url'
export const relayChanged = 'weft-relay-changed'

function relayOverride(): string {
    return (localStorage.getItem(URL_KEY) ?? '').trim()
}

/** The tablet syncs through a relay. Read the override on each call so
 * a change in another tab takes precedence over the build's default. */
export function apiBase(): string {
    return (relayOverride() || import.meta.env.PUBLIC_CLOUD_URL || window.location.origin).trim().replace(/\/$/, '')
}

/** True when pointed at a self-hosted server (a stored override is set). */
export function isSelfHosted(): boolean {
    return relayOverride().length > 0
}

/** Set '' to fall back to the configured relay or same origin. Callers reload after. */
export function setCloudUrl(url: string): void {
    const before = apiBase()
    localStorage.setItem(URL_KEY, url.trim())
    if (apiBase() !== before) window.dispatchEvent(new Event(relayChanged))
}

export function watchRelayChange(onChange: () => void, signal: AbortSignal): void {
    window.addEventListener(relayChanged, onChange, { signal })
    window.addEventListener('storage', (event) => {
        if (event.key === URL_KEY || event.key === null) onChange()
    }, { signal })
}

export function clerkPublishableKey(): string {
    // runtime override lets one build exercise the Clerk-enabled path without rebuilding
    return localStorage.getItem('weft-clerk-pk') ?? import.meta.env.PUBLIC_CLERK_PUBLISHABLE_KEY ?? ''
}

/** Docs are native SvelteKit routes at /docs (same origin). */
export function docsUrl(): string {
    return '/docs'
}

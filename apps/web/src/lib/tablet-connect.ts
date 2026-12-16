const pending = 'weft-tablet-setup'
const lifetime = 600_000

// Preserve the one-use fragment in this tab across a sign-in redirect.
// A setup link can only target the installer on this computer.
export function tabletLink(hash: string) {
    const match = /^#tablet-connect=([1-9]\d{3,4})\.([a-f0-9]{64})$/.exec(hash)
    if (!match || Number(match[1]) > 65535) return
    return { port: Number(match[1]), key: match[2]! }
}

export function rememberInstaller(hash: string) {
    if (!tabletLink(hash)) return false
    try {
        sessionStorage.setItem(pending, String(Date.now() + lifetime) + hash)
        return true
    } catch { return false }
}

export function forgetInstaller() {
    try { sessionStorage.removeItem(pending) } catch { /* storage disabled */ }
}

export function installer() {
    const direct = tabletLink(location.hash)
    if (direct) return direct
    try {
        const saved = sessionStorage.getItem(pending) ?? ''
        const hash = saved.indexOf('#')
        if (hash > 0 && Number(saved.slice(0, hash)) > Date.now()) return tabletLink(saved.slice(hash))
        forgetInstaller()
    } catch { /* storage disabled */ }
}

export async function sendProfile(link: { port: number; key: string }, data: string) {
    const secret = Uint8Array.from(link.key.match(/../g)!, pair => parseInt(pair, 16))
    const key = await crypto.subtle.importKey('raw', secret, 'AES-GCM', false, ['encrypt'])
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(data))
    const result = await fetch('http://127.0.0.1:' + link.port + '/tablet', {
        method: 'POST', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
        body: new Blob([iv, sealed], { type: 'application/octet-stream' }), signal: AbortSignal.timeout(30000),
    })
    if (result.status !== 204) throw Error('Installer unavailable')
}

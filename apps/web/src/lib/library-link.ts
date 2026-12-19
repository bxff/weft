// The library ID is public. A link has no key, title or permission to open a book.
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i

export function place(hash: string): {
    scope: string | undefined; kind: 'app' | 'folder'; id: string; page: string | undefined; branch?: string
} | undefined {
    const parts = hash.slice(1).split('/')
    const scope = /^[0-9a-f]{32}$/.test(parts[0]!) ? parts.shift() : undefined
    const [kind, id, page] = parts
    if (!id || !uuid.test(id) && !(scope && kind === 'folder' && id === 'trash')) return
    if (kind === 'app' && scope && page === 'branch' && parts.length === 5 &&
        /^[0-9a-f]{32}$/.test(parts[3]!) && uuid.test(parts[4]!)) {
        return { scope, kind, id, branch: parts[3]!, page: parts[4] }
    }
    if (kind === 'folder' && parts.length === 2 ||
        kind === 'app' && (scope && parts.length === 2 || parts.length === 3 && page && uuid.test(page)))
        return { scope, kind, id, page }
}

export function legacyPlace(url: URL) {
    if (url.pathname.startsWith('/app/')) {
        const hash = '#' + url.pathname.slice(1).replace(/\/$/, '')
        if (place(hash)) return hash
    } else {
        const folder = url.searchParams.get('folder')
        if (folder && uuid.test(folder)) return '#folder/' + folder
    }
}

// A sign-in provider may encode the entire return URL as a query string.
// Give it a constant destination. The actual fragment stays in this tab.
const pending = 'weft-return-place'
export function signInPath() {
    if (place(location.hash)) {
        try {
            sessionStorage.setItem(pending, location.hash)
            return '/library#resume'
        } catch { /* Unlocking must still work without storage. */ }
    }
    return '/library'
}

export function selfHostSignIn(settings: boolean) {
    const next = settings ? '/settings' : signInPath()
    location.replace(next === '/library' ? '/login' : '/login?next=' + encodeURIComponent(next))
}

export function resumedPlace() {
    try {
        const hash = sessionStorage.getItem(pending)
        sessionStorage.removeItem(pending)
        if (hash && place(hash)) return hash
    } catch { /* The tab no longer has its pending link. */ }
    return ''
}
